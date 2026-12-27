/**
 * Declarative condition expressions for release gate rules.
 *
 * A rule may carry a bounded `condition` expression over the facts of one
 * manifest change. The language is a small CEL-style subset with no regular
 * expressions and no host evaluation:
 *
 * - Facts: `action`, `slot`, `version`, `fromVersion`, `entry`, `fromEntry`,
 *   `major`, `fromMajor` and `majorDelta`. Versions that are not semantic
 *   versions yield `null` for the numeric facts.
 * - Literals: single- or double-quoted strings with `\\`, `\'`, `\"`, `\n`,
 *   `\t` and `\r` escapes, decimal numbers, `true`, `false`, `null` and
 *   non-empty lists of strings or numbers.
 * - Operators, in precedence order: `.` string methods (`startsWith`,
 *   `endsWith`, `contains`), unary `!` and `-`, `*` `/` `%`, `+` `-`,
 *   comparisons `==` `!=` `<` `<=` `>` `>=` and membership `in`, then `&&` and
 *   `||`. Parentheses group; comparisons do not chain.
 * - Semantics: `null` propagates through arithmetic, unary operators and
 *   string methods, ordering comparisons with `null` answer `false`, equality
 *   treats `null` only as equal to `null`, and `&&`/`||`/`!` read a non-`true`
 *   operand as false. The expression is true only when it evaluates to exactly
 *   `true`, so `fromEntry.startsWith("legacy/")` is false for an added change.
 *
 * Sources are validated at policy load time: syntax, fact names, method names
 * and static operand types are checked once and compiled into a frozen tree.
 * Evaluation never throws, never interprets source text and is linear in the
 * tree size.
 */
import { ConfigError } from '../errors.ts';

/** Longest condition expression source a rule may declare. */
export const MAX_RELEASE_GATE_CONDITION_LENGTH = 512;

/** Largest number of lexical tokens one condition expression may have. */
export const MAX_RELEASE_GATE_CONDITION_TOKENS = 128;

/** Largest number of items one list literal in a condition may have. */
export const MAX_RELEASE_GATE_CONDITION_LIST_ITEMS = 32;

/** Fact names a condition expression may read. */
export const RELEASE_GATE_CONDITION_FACTS = Object.freeze([
  'action',
  'slot',
  'version',
  'fromVersion',
  'entry',
  'fromEntry',
  'major',
  'fromMajor',
  'majorDelta',
] as const);

export type ReleaseGateConditionFact = (typeof RELEASE_GATE_CONDITION_FACTS)[number];

/** String methods a condition expression may call on a string expression. */
export const RELEASE_GATE_CONDITION_METHODS = Object.freeze([
  'startsWith',
  'endsWith',
  'contains',
] as const);

export type ReleaseGateConditionMethod = (typeof RELEASE_GATE_CONDITION_METHODS)[number];

/** Facts of one manifest change supplied to a compiled condition. */
export interface ReleaseGateConditionFacts {
  readonly action: string;
  readonly slot: string;
  readonly version: string;
  readonly fromVersion: string | null;
  readonly entry: string;
  readonly fromEntry: string | null;
  /** Semantic major version of the target, or `null` when it is not semantic. */
  readonly major: number | null;
  /** Semantic major version of the previous version, or `null` when absent or not semantic. */
  readonly fromMajor: number | null;
  /** `major - fromMajor`, or `null` when either side has no semantic major. */
  readonly majorDelta: number | null;
}

export type ReleaseGateConditionBinaryOperator =
  | '=='
  | '!='
  | '<'
  | '<='
  | '>'
  | '>='
  | '&&'
  | '||'
  | 'in'
  | '+'
  | '-'
  | '*'
  | '/'
  | '%';

export type ReleaseGateConditionLiteral =
  | string
  | number
  | boolean
  | null
  | readonly string[]
  | readonly number[];

/** Compiled condition tree; produced by `parseReleaseGateCondition`. */
export type ReleaseGateConditionNode =
  | { readonly kind: 'literal'; readonly value: ReleaseGateConditionLiteral }
  | { readonly kind: 'fact'; readonly name: ReleaseGateConditionFact }
  | { readonly kind: 'list'; readonly items: readonly ReleaseGateConditionNode[] }
  | { readonly kind: 'unary'; readonly op: '!' | '-'; readonly operand: ReleaseGateConditionNode }
  | {
      readonly kind: 'binary';
      readonly op: ReleaseGateConditionBinaryOperator;
      readonly lhs: ReleaseGateConditionNode;
      readonly rhs: ReleaseGateConditionNode;
    }
  | {
      readonly kind: 'method';
      readonly method: ReleaseGateConditionMethod;
      readonly receiver: ReleaseGateConditionNode;
      readonly argument: ReleaseGateConditionNode;
    };

/** Validated, frozen condition expression ready for evaluation. */
export interface ReleaseGateCondition {
  /** Trimmed source text as declared by the policy. */
  readonly source: string;
  readonly node: ReleaseGateConditionNode;
}

/** Runtime value of a condition sub-expression. */
export type ReleaseGateConditionValue =
  | string
  | number
  | boolean
  | null
  | readonly (string | number)[];

type ScalarKind = 'string' | 'number' | 'bool' | 'null';
type ListKind = 'string-list' | 'number-list';
type ConditionKind = ScalarKind | ListKind;

interface ConditionType {
  readonly kind: ConditionKind;
  readonly nullable: boolean;
}

const FACT_TYPES = new Map<ReleaseGateConditionFact, ConditionType>([
  ['action', { kind: 'string', nullable: false }],
  ['slot', { kind: 'string', nullable: false }],
  ['version', { kind: 'string', nullable: false }],
  ['fromVersion', { kind: 'string', nullable: true }],
  ['entry', { kind: 'string', nullable: false }],
  ['fromEntry', { kind: 'string', nullable: true }],
  ['major', { kind: 'number', nullable: true }],
  ['fromMajor', { kind: 'number', nullable: true }],
  ['majorDelta', { kind: 'number', nullable: true }],
]);

const METHOD_NAMES = new Set<string>(RELEASE_GATE_CONDITION_METHODS);

const SCALAR_KINDS = new Set<ConditionKind>(['string', 'number', 'bool', 'null']);

type Punctuator =
  | '&&'
  | '||'
  | '=='
  | '!='
  | '<'
  | '<='
  | '>'
  | '>='
  | '+'
  | '-'
  | '*'
  | '/'
  | '%'
  | '!'
  | '('
  | ')'
  | '['
  | ']'
  | ','
  | '.';

const TWO_CHAR_PUNCTUATORS = new Set(['&&', '||', '==', '!=', '<=', '>=']);

const ONE_CHAR_PUNCTUATORS = new Set([
  '<',
  '>',
  '+',
  '-',
  '*',
  '/',
  '%',
  '!',
  '(',
  ')',
  '[',
  ']',
  ',',
  '.',
]);

const NUMBER_PATTERN = /^[0-9]$/;
const IDENT_START_PATTERN = /^[A-Za-z_]$/;
const IDENT_PART_PATTERN = /^[A-Za-z0-9_]$/;

type Token =
  | { readonly kind: 'number'; readonly value: number; readonly index: number }
  | { readonly kind: 'string'; readonly value: string; readonly index: number }
  | { readonly kind: 'ident'; readonly name: string; readonly index: number }
  | { readonly kind: 'punctuator'; readonly op: Punctuator; readonly index: number }
  | { readonly kind: 'eof'; readonly index: number };

const ESCAPES: Readonly<Record<string, string>> = {
  '\\': '\\',
  "'": "'",
  '"': '"',
  n: '\n',
  t: '\t',
  r: '\r',
};

function tokenize(source: string, path: string): readonly Token[] {
  const tokens: Token[] = [];
  const length = source.length;
  let index = 0;
  const push = (token: Token): void => {
    if (tokens.length >= MAX_RELEASE_GATE_CONDITION_TOKENS) {
      throw new ConfigError(
        path,
        `condition must use at most ${MAX_RELEASE_GATE_CONDITION_TOKENS} tokens`,
      );
    }
    tokens.push(token);
  };
  while (index < length) {
    const char = source.charAt(index);
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      index += 1;
      continue;
    }
    if (NUMBER_PATTERN.test(char)) {
      let end = index;
      while (NUMBER_PATTERN.test(source.charAt(end))) end += 1;
      if (source.charAt(end) === '.') {
        const fractionStart = end + 1;
        if (!NUMBER_PATTERN.test(source.charAt(fractionStart))) {
          throw new ConfigError(path, `condition has a malformed number at index ${index}`);
        }
        end = fractionStart;
        while (NUMBER_PATTERN.test(source.charAt(end))) end += 1;
      }
      push({ kind: 'number', value: Number(source.slice(index, end)), index });
      index = end;
      continue;
    }
    if (char === "'" || char === '"') {
      let end = index + 1;
      let text = '';
      while (true) {
        if (end >= length) {
          throw new ConfigError(
            path,
            `condition has an unterminated string literal at index ${index}`,
          );
        }
        const current = source.charAt(end);
        if (current === char) {
          end += 1;
          break;
        }
        if (current === '\\') {
          const mapped = ESCAPES[source.charAt(end + 1)];
          if (mapped === undefined) {
            throw new ConfigError(
              path,
              `condition has an unsupported escape sequence at index ${end}`,
            );
          }
          text += mapped;
          end += 2;
          continue;
        }
        if (current === '\n' || current === '\r') {
          throw new ConfigError(
            path,
            `condition has an unterminated string literal at index ${index}`,
          );
        }
        text += current;
        end += 1;
      }
      push({ kind: 'string', value: text, index });
      index = end;
      continue;
    }
    if (IDENT_START_PATTERN.test(char)) {
      let end = index + 1;
      while (IDENT_PART_PATTERN.test(source.charAt(end))) end += 1;
      push({ kind: 'ident', name: source.slice(index, end), index });
      index = end;
      continue;
    }
    const pair = source.slice(index, index + 2);
    if (TWO_CHAR_PUNCTUATORS.has(pair)) {
      push({ kind: 'punctuator', op: pair as Punctuator, index });
      index += 2;
      continue;
    }
    if (ONE_CHAR_PUNCTUATORS.has(char)) {
      push({ kind: 'punctuator', op: char as Punctuator, index });
      index += 1;
      continue;
    }
    throw new ConfigError(path, `condition has an unexpected character at index ${index}`);
  }
  push({ kind: 'eof', index });
  return tokens;
}

interface CompiledCondition {
  readonly node: ReleaseGateConditionNode;
  readonly type: ConditionType;
}

interface ParserState {
  readonly tokens: readonly Token[];
  readonly path: string;
  index: number;
}

function peek(parser: ParserState): Token {
  return parser.tokens[Math.min(parser.index, parser.tokens.length - 1)]!;
}

function nextToken(parser: ParserState): Token {
  const token = peek(parser);
  parser.index += 1;
  return token;
}

function isOp(token: Token, op: Punctuator): boolean {
  return token.kind === 'punctuator' && token.op === op;
}

function literalNode(value: ReleaseGateConditionLiteral, type: ConditionType): CompiledCondition {
  return { node: Object.freeze({ kind: 'literal', value }), type };
}

function binaryNode(
  op: ReleaseGateConditionBinaryOperator,
  left: CompiledCondition,
  right: CompiledCondition,
  path: string,
): CompiledCondition {
  return {
    node: Object.freeze({ kind: 'binary', op, lhs: left.node, rhs: right.node }),
    type: binaryType(op, left.type, right.type, path),
  };
}

function binaryType(
  op: ReleaseGateConditionBinaryOperator,
  left: ConditionType,
  right: ConditionType,
  path: string,
): ConditionType {
  if (op === '&&' || op === '||') {
    if (left.kind !== 'bool' || right.kind !== 'bool') {
      throw new ConfigError(path, `operator "${op}" requires boolean operands`);
    }
    return { kind: 'bool', nullable: false };
  }
  if (op === '==' || op === '!=') {
    if (!SCALAR_KINDS.has(left.kind) || !SCALAR_KINDS.has(right.kind)) {
      throw new ConfigError(path, `operator "${op}" requires scalar operands`);
    }
    if (left.kind !== right.kind && left.kind !== 'null' && right.kind !== 'null') {
      throw new ConfigError(
        path,
        `operator "${op}" cannot compare ${left.kind} with ${right.kind}`,
      );
    }
    return { kind: 'bool', nullable: false };
  }
  if (op === 'in') {
    if (left.kind !== 'string' && left.kind !== 'number') {
      throw new ConfigError(path, 'left side of "in" must be a string or number expression');
    }
    if (right.kind !== `${left.kind}-list`) {
      throw new ConfigError(path, `right side of "in" must be a list of ${left.kind} values`);
    }
    return { kind: 'bool', nullable: false };
  }
  if (op === '<' || op === '<=' || op === '>' || op === '>=') {
    const comparable =
      (left.kind === 'number' && right.kind === 'number') ||
      (left.kind === 'string' && right.kind === 'string');
    if (!comparable) {
      throw new ConfigError(path, `operator "${op}" requires two numbers or two strings`);
    }
    return { kind: 'bool', nullable: false };
  }
  if (left.kind !== 'number' || right.kind !== 'number') {
    throw new ConfigError(path, `operator "${op}" requires number operands`);
  }
  return { kind: 'number', nullable: left.nullable || right.nullable };
}

function unaryNode(
  op: '!' | '-',
  operand: CompiledCondition,
  path: string,
): CompiledCondition {
  if (op === '!') {
    if (operand.type.kind !== 'bool') {
      throw new ConfigError(path, 'operator "!" requires a boolean operand');
    }
    return {
      node: Object.freeze({ kind: 'unary', op, operand: operand.node }),
      type: { kind: 'bool', nullable: operand.type.nullable },
    };
  }
  if (operand.type.kind !== 'number') {
    throw new ConfigError(path, 'operator "-" requires a number operand');
  }
  return {
    node: Object.freeze({ kind: 'unary', op, operand: operand.node }),
    type: { kind: 'number', nullable: operand.type.nullable },
  };
}

function methodNode(
  method: ReleaseGateConditionMethod,
  receiver: CompiledCondition,
  argument: CompiledCondition,
  path: string,
): CompiledCondition {
  if (receiver.type.kind !== 'string') {
    throw new ConfigError(path, `method "${method}" requires a string receiver`);
  }
  if (argument.type.kind !== 'string') {
    throw new ConfigError(path, `method "${method}" requires a string argument`);
  }
  return {
    node: Object.freeze({ kind: 'method', method, receiver: receiver.node, argument: argument.node }),
    type: { kind: 'bool', nullable: receiver.type.nullable || argument.type.nullable },
  };
}

function parseList(parser: ParserState): CompiledCondition {
  const path = parser.path;
  const closing = peek(parser);
  if (isOp(closing, ']')) {
    throw new ConfigError(path, 'condition list literal must contain at least one item');
  }
  const items: CompiledCondition[] = [];
  let elementKind: ScalarKind | null = null;
  while (true) {
    const item = parseOr(parser);
    if (item.type.nullable || (item.type.kind !== 'string' && item.type.kind !== 'number')) {
      throw new ConfigError(path, 'condition list items must be non-null strings or numbers');
    }
    if (elementKind !== null && item.type.kind !== elementKind) {
      throw new ConfigError(path, 'condition list items must all have the same type');
    }
    elementKind = item.type.kind;
    items.push(item);
    const separator = peek(parser);
    if (isOp(separator, ',')) {
      nextToken(parser);
      if (isOp(peek(parser), ']')) {
        throw new ConfigError(path, 'condition list literal must not end with a comma');
      }
      continue;
    }
    if (isOp(separator, ']')) {
      nextToken(parser);
      break;
    }
    throw new ConfigError(path, `expected "," or "]" at index ${separator.index}`);
  }
  if (items.length > MAX_RELEASE_GATE_CONDITION_LIST_ITEMS) {
    throw new ConfigError(
      path,
      `condition list literal must have at most ${MAX_RELEASE_GATE_CONDITION_LIST_ITEMS} items`,
    );
  }
  return {
    node: Object.freeze({ kind: 'list', items: Object.freeze(items.map((item) => item.node)) }),
    type: { kind: `${elementKind}-list` as ListKind, nullable: false },
  };
}

function parsePrimary(parser: ParserState): CompiledCondition {
  const path = parser.path;
  const token = nextToken(parser);
  if (token.kind === 'number') {
    return literalNode(token.value, { kind: 'number', nullable: false });
  }
  if (token.kind === 'string') {
    return literalNode(token.value, { kind: 'string', nullable: false });
  }
  if (token.kind === 'ident') {
    if (token.name === 'true') {
      return literalNode(true, { kind: 'bool', nullable: false });
    }
    if (token.name === 'false') {
      return literalNode(false, { kind: 'bool', nullable: false });
    }
    if (token.name === 'null') {
      return literalNode(null, { kind: 'null', nullable: true });
    }
    const factType = FACT_TYPES.get(token.name as ReleaseGateConditionFact);
    if (factType !== undefined) {
      return {
        node: Object.freeze({ kind: 'fact', name: token.name as ReleaseGateConditionFact }),
        type: factType,
      };
    }
    throw new ConfigError(
      path,
      `condition references unknown identifier "${token.name}" at index ${token.index}`,
    );
  }
  if (token.kind === 'punctuator' && token.op === '(') {
    const inner = parseOr(parser);
    const closing = peek(parser);
    if (!isOp(closing, ')')) {
      throw new ConfigError(path, `expected ")" at index ${closing.index}`);
    }
    nextToken(parser);
    return inner;
  }
  if (token.kind === 'punctuator' && token.op === '[') {
    return parseList(parser);
  }
  if (token.kind === 'eof') {
    throw new ConfigError(path, 'condition is incomplete: expected an expression');
  }
  throw new ConfigError(path, `condition has an unexpected token at index ${token.index}`);
}

function parsePostfix(parser: ParserState): CompiledCondition {
  const path = parser.path;
  let receiver = parsePrimary(parser);
  while (isOp(peek(parser), '.')) {
    nextToken(parser);
    const nameToken = nextToken(parser);
    if (nameToken.kind !== 'ident' || !METHOD_NAMES.has(nameToken.name)) {
      throw new ConfigError(path, 'condition calls an unsupported string method');
    }
    const open = peek(parser);
    if (!isOp(open, '(')) {
      throw new ConfigError(path, `expected "(" after method name at index ${open.index}`);
    }
    nextToken(parser);
    const argument = parseOr(parser);
    const close = peek(parser);
    if (!isOp(close, ')')) {
      throw new ConfigError(path, `expected ")" at index ${close.index}`);
    }
    nextToken(parser);
    receiver = methodNode(nameToken.name as ReleaseGateConditionMethod, receiver, argument, path);
  }
  return receiver;
}

function parseUnary(parser: ParserState): CompiledCondition {
  const token = peek(parser);
  if (token.kind === 'punctuator' && (token.op === '!' || token.op === '-')) {
    nextToken(parser);
    const operand = parseUnary(parser);
    return unaryNode(token.op, operand, parser.path);
  }
  return parsePostfix(parser);
}

function parseMultiplicative(parser: ParserState): CompiledCondition {
  let left = parseUnary(parser);
  while (true) {
    const token = peek(parser);
    if (token.kind !== 'punctuator') break;
    if (token.op !== '*' && token.op !== '/' && token.op !== '%') break;
    nextToken(parser);
    left = binaryNode(token.op, left, parseUnary(parser), parser.path);
  }
  return left;
}

function parseAdditive(parser: ParserState): CompiledCondition {
  let left = parseMultiplicative(parser);
  while (true) {
    const token = peek(parser);
    if (token.kind !== 'punctuator') break;
    if (token.op !== '+' && token.op !== '-') break;
    nextToken(parser);
    left = binaryNode(token.op, left, parseMultiplicative(parser), parser.path);
  }
  return left;
}

function parseComparison(parser: ParserState): CompiledCondition {
  const left = parseAdditive(parser);
  const token = peek(parser);
  let op: ReleaseGateConditionBinaryOperator | null = null;
  if (token.kind === 'punctuator') {
    if (
      token.op === '==' ||
      token.op === '!=' ||
      token.op === '<' ||
      token.op === '<=' ||
      token.op === '>' ||
      token.op === '>='
    ) {
      op = token.op;
    }
  } else if (token.kind === 'ident' && token.name === 'in') {
    op = 'in';
  }
  if (op === null) return left;
  nextToken(parser);
  return binaryNode(op, left, parseAdditive(parser), parser.path);
}

function parseAnd(parser: ParserState): CompiledCondition {
  let left = parseComparison(parser);
  while (isOp(peek(parser), '&&')) {
    nextToken(parser);
    left = binaryNode('&&', left, parseComparison(parser), parser.path);
  }
  return left;
}

function parseOr(parser: ParserState): CompiledCondition {
  let left = parseAnd(parser);
  while (isOp(peek(parser), '||')) {
    nextToken(parser);
    left = binaryNode('||', left, parseAnd(parser), parser.path);
  }
  return left;
}

/**
 * Validate and compile one rule condition. Non-strings, empty sources, sources
 * longer than `MAX_RELEASE_GATE_CONDITION_LENGTH`, surrounding whitespace,
 * syntax errors, unknown facts or methods, non-boolean expressions and type
 * mismatches are refused with `ConfigError` at `path`.
 */
export function parseReleaseGateCondition(value: unknown, path: string): ReleaseGateCondition {
  if (typeof value !== 'string') {
    throw new ConfigError(path, 'must be a condition expression string');
  }
  if (value.length === 0) {
    throw new ConfigError(path, 'must not be empty');
  }
  if (value.length > MAX_RELEASE_GATE_CONDITION_LENGTH) {
    throw new ConfigError(
      path,
      `must be at most ${MAX_RELEASE_GATE_CONDITION_LENGTH} characters`,
    );
  }
  if (value !== value.trim()) {
    throw new ConfigError(path, 'must not have leading or trailing whitespace');
  }
  const parser: ParserState = { tokens: tokenize(value, path), path, index: 0 };
  const compiled = parseOr(parser);
  const trailing = peek(parser);
  if (trailing.kind !== 'eof') {
    throw new ConfigError(path, `condition has unexpected trailing input at index ${trailing.index}`);
  }
  if (compiled.type.kind !== 'bool') {
    throw new ConfigError(path, 'condition must be a boolean expression');
  }
  return Object.freeze({ source: value, node: compiled.node });
}

function equalValues(left: ReleaseGateConditionValue, right: ReleaseGateConditionValue): boolean {
  if (left === null || right === null) return left === right;
  return left === right;
}

function evaluateNode(
  node: ReleaseGateConditionNode,
  facts: ReleaseGateConditionFacts,
): ReleaseGateConditionValue {
  switch (node.kind) {
    case 'literal':
      return node.value;
    case 'fact':
      return facts[node.name];
    case 'list':
      return node.items.map((item) => evaluateNode(item, facts) as string | number);
    case 'unary': {
      const operand = evaluateNode(node.operand, facts);
      if (operand === null) return null;
      if (node.op === '!') return operand !== true;
      return -(operand as number);
    }
    case 'method': {
      const receiver = evaluateNode(node.receiver, facts);
      const argument = evaluateNode(node.argument, facts);
      if (receiver === null || argument === null) return null;
      const text = receiver as string;
      const part = argument as string;
      if (node.method === 'startsWith') return text.startsWith(part);
      if (node.method === 'endsWith') return text.endsWith(part);
      return text.includes(part);
    }
    case 'binary': {
      const op = node.op;
      if (op === '&&' || op === '||') {
        const left = evaluateNode(node.lhs, facts) === true;
        if (op === '&&' && !left) return false;
        if (op === '||' && left) return true;
        return evaluateNode(node.rhs, facts) === true;
      }
      const left = evaluateNode(node.lhs, facts);
      const right = evaluateNode(node.rhs, facts);
      switch (op) {
        case '==':
          return equalValues(left, right);
        case '!=':
          return !equalValues(left, right);
        case 'in':
          if (left === null) return false;
          return (right as readonly (string | number)[]).includes(left as string | number);
        case '<':
        case '<=':
        case '>':
        case '>=': {
          if (left === null || right === null) return false;
          const comparableLeft = left as string | number;
          const comparableRight = right as string | number;
          if (op === '<') return comparableLeft < comparableRight;
          if (op === '<=') return comparableLeft <= comparableRight;
          if (op === '>') return comparableLeft > comparableRight;
          return comparableLeft >= comparableRight;
        }
        case '+':
        case '-':
        case '*':
        case '/':
        case '%': {
          if (left === null || right === null) return null;
          const first = left as number;
          const second = right as number;
          if (op === '+') return first + second;
          if (op === '-') return first - second;
          if (op === '*') return first * second;
          if (op === '/') return first / second;
          return first % second;
        }
      }
    }
  }
}

/**
 * Evaluate a compiled condition against the facts of one manifest change.
 * Returns `true` only when the expression yields exactly `true`; `false` and
 * `null` both answer `false`.
 */
export function evaluateReleaseGateCondition(
  condition: ReleaseGateCondition,
  facts: ReleaseGateConditionFacts,
): boolean {
  return evaluateNode(condition.node, facts) === true;
}

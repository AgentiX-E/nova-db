import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError } from '../src/errors.ts';
import {
  MAX_RELEASE_GATE_CONDITION_LENGTH,
  MAX_RELEASE_GATE_CONDITION_LIST_ITEMS,
  MAX_RELEASE_GATE_CONDITION_TOKENS,
  RELEASE_GATE_CONDITION_FACTS,
  RELEASE_GATE_CONDITION_METHODS,
  evaluateReleaseGateCondition,
  parseReleaseGateCondition,
  type ReleaseGateCondition,
  type ReleaseGateConditionFacts,
} from '../src/http/release-gate-condition.ts';

const FACTS: ReleaseGateConditionFacts = Object.freeze({
  action: 'updated',
  slot: 'ai',
  version: '2.0.0',
  fromVersion: '1.0.0',
  entry: '/srv/ai/2.0.0/index.js',
  fromEntry: '/srv/ai/1.0.0/index.js',
  major: 2,
  fromMajor: 1,
  majorDelta: 1,
});

function compile(source: string): ReleaseGateCondition {
  return parseReleaseGateCondition(source, 'condition');
}

function holds(source: string, overrides: Partial<ReleaseGateConditionFacts> = {}): boolean {
  return evaluateReleaseGateCondition(compile(source), { ...FACTS, ...overrides });
}

function rejects(value: unknown, pattern: RegExp, path = 'condition'): void {
  assert.throws(
    () => parseReleaseGateCondition(value, path),
    (error: unknown) =>
      error instanceof ConfigError && error.path === path && pattern.test(error.message),
  );
}

test('release gate conditions compile frozen trees and expose their closed vocabulary', () => {
  assert.equal(MAX_RELEASE_GATE_CONDITION_LENGTH, 512);
  assert.equal(MAX_RELEASE_GATE_CONDITION_TOKENS, 128);
  assert.equal(MAX_RELEASE_GATE_CONDITION_LIST_ITEMS, 32);
  assert.deepEqual(
    [...RELEASE_GATE_CONDITION_FACTS],
    ['action', 'slot', 'version', 'fromVersion', 'entry', 'fromEntry', 'major', 'fromMajor', 'majorDelta'],
  );
  assert.deepEqual([...RELEASE_GATE_CONDITION_METHODS], ['startsWith', 'endsWith', 'contains']);

  const condition = compile('action == "updated" && majorDelta >= 1');
  assert.equal(condition.source, 'action == "updated" && majorDelta >= 1');
  assert.equal(Object.isFrozen(condition), true);
  assert.equal(Object.isFrozen(condition.node), true);
});

test('release gate conditions evaluate literals, facts, operators and null semantics', () => {
  // Literals, logical operators, precedence and grouping.
  assert.equal(holds('true'), true);
  assert.equal(holds('false'), false);
  assert.equal(holds('!false'), true);
  assert.equal(holds('!!true'), true);
  assert.equal(holds('true && true'), true);
  assert.equal(holds('true && false'), false);
  assert.equal(holds('false || !false'), true);
  assert.equal(holds('false || false'), false);
  assert.equal(holds('true || false && false'), true);
  assert.equal(holds('false && true || !false'), true);
  assert.equal(holds('(false || !false) && false'), false);
  assert.equal(holds('(((true)))'), true);

  // Facts of every scalar type.
  assert.equal(holds('action == "updated"'), true);
  assert.equal(holds("action == 'updated'"), true);
  assert.equal(holds('slot == "ai"'), true);
  assert.equal(holds('version == "2.0.0"'), true);
  assert.equal(holds('fromVersion == "1.0.0"'), true);
  assert.equal(holds('entry == "/srv/ai/2.0.0/index.js"'), true);
  assert.equal(holds('fromEntry == "/srv/ai/1.0.0/index.js"'), true);
  assert.equal(holds('major == 2'), true);
  assert.equal(holds('fromMajor == 1'), true);
  assert.equal(holds('majorDelta == 1'), true);

  // String methods.
  assert.equal(holds('entry.endsWith("index.js")'), true);
  assert.equal(holds('entry.endsWith("index.ts")'), false);
  assert.equal(holds('fromEntry.startsWith("/srv/ai/")'), true);
  assert.equal(holds('fromEntry.startsWith("/opt/")'), false);
  assert.equal(holds('entry.contains("/2.0.0/")'), true);
  assert.equal(holds('entry.contains("/1.0.0/")'), false);

  // Equality across scalars and null.
  assert.equal(holds('action == null'), false);
  assert.equal(holds('fromVersion == null'), false);
  assert.equal(holds('null == null'), true);
  assert.equal(holds('null != 1'), true);
  assert.equal(holds('true == true'), true);
  assert.equal(holds('true != false'), true);
  assert.equal(holds('1 != 2'), true);
  assert.equal(holds('1 == 1.0'), true);
  assert.equal(holds('majorDelta == 1 && majorDelta != 2'), true);

  // Membership lists.
  assert.equal(holds('action in ["added", "updated"]'), true);
  assert.equal(holds('action in ["removed"]'), false);
  assert.equal(holds('major in [1, 2]'), true);
  assert.equal(holds('major in [3, 4]'), false);
  assert.equal(holds('majorDelta in [1.5, 2.5]'), false);
  assert.equal(holds('slot in [slot]'), true);
  assert.equal(holds('slot in ["ai", slot]'), true);

  // Ordering for numbers and strings.
  assert.equal(holds('1 < 2'), true);
  assert.equal(holds('2 < 1'), false);
  assert.equal(holds('2 <= 2'), true);
  assert.equal(holds('1 <= 0'), false);
  assert.equal(holds('3 > 2'), true);
  assert.equal(holds('1 > 2'), false);
  assert.equal(holds('2 >= 2'), true);
  assert.equal(holds('1 >= 2'), false);
  assert.equal(holds('action < "zzz"'), true);
  assert.equal(holds('action > "zzz"'), false);
  assert.equal(holds('"a" <= "a"'), true);
  assert.equal(holds('"b" >= "a"'), true);
  assert.equal(holds('fromMajor < major'), true);

  // Arithmetic, associativity and unary minus.
  assert.equal(holds('majorDelta + 1 == 2'), true);
  assert.equal(holds('major * 2 - fromMajor == 3'), true);
  assert.equal(holds('major / 2 == 1'), true);
  assert.equal(holds('major % 2 == 0'), true);
  assert.equal(holds('-fromMajor + 2 == 1'), true);
  assert.equal(holds('1 + 2 * 3 == 7'), true);
  assert.equal(holds('10 - 2 - 3 == 5'), true);
  assert.equal(holds('8 / 4 / 2 == 1'), true);
  assert.equal(holds('majorDelta >= 1.5'), false);
  assert.equal(holds('majorDelta > 0.5'), true);
  assert.equal(holds('1.25 + 1.25 == 2.5'), true);

  // String escapes and inner whitespace.
  assert.equal(holds(String.raw`entry == "a\"b"`, { entry: 'a"b' }), true);
  assert.equal(holds(String.raw`entry == 'it\'s'`, { entry: "it's" }), true);
  assert.equal(holds(String.raw`entry == "a\\b"`, { entry: 'a\\b' }), true);
  assert.equal(holds(String.raw`entry == "a\tb"`, { entry: 'a\tb' }), true);
  assert.equal(holds(String.raw`entry == "a\nb"`, { entry: 'a\nb' }), true);
  assert.equal(holds(String.raw`entry == "a\rb"`, { entry: 'a\rb' }), true);
  assert.equal(holds('action\r==\t"updated"\n&& true'), true);

  // Null propagates through arithmetic, unary operators and string methods.
  assert.equal(holds('fromMajor > 0', { fromMajor: null }), false);
  assert.equal(holds('fromMajor < 10', { fromMajor: null }), false);
  assert.equal(holds('fromMajor + 1 == 1', { fromMajor: null }), false);
  assert.equal(holds('-fromMajor == -1', { fromMajor: null }), false);
  assert.equal(holds('fromEntry.startsWith("/srv/")', { fromEntry: null }), false);
  assert.equal(holds('action.startsWith(fromVersion)', { fromVersion: null }), false);
  assert.equal(holds('!fromEntry.startsWith("/srv/")', { fromEntry: null }), false);
  assert.equal(holds('fromEntry == null', { fromEntry: null }), true);
  assert.equal(holds('fromEntry.contains("x")', { fromEntry: null }), false);
  assert.equal(holds('fromEntry in ["a"]', { fromEntry: null }), false);

  // Logical operators read null as false.
  assert.equal(holds('fromEntry.startsWith("/srv/") && true', { fromEntry: null }), false);
  assert.equal(
    holds('fromEntry.startsWith("/srv/") || action == "updated"', { fromEntry: null }),
    true,
  );
  assert.equal(
    holds('action == "added" || fromEntry.startsWith("/srv/")', { fromEntry: null }),
    false,
  );
  assert.equal(
    holds('action.startsWith("up") && fromEntry == null', { fromEntry: null }),
    true,
  );
});

test('release gate conditions reject malformed sources with ConfigError at the field path', () => {
  const path = 'extensionReleases.gate.rules[0].condition';
  rejects(7, /must be a condition expression string/, path);
  rejects(null, /must be a condition expression string/, path);
  rejects(undefined, /must be a condition expression string/, path);
  rejects({}, /must be a condition expression string/, path);
  rejects('', /must not be empty/, path);
  rejects('x'.repeat(513), /at most 512 characters/, path);
  rejects(' true', /leading or trailing whitespace/, path);
  rejects('true ', /leading or trailing whitespace/, path);
  rejects('true\n', /leading or trailing whitespace/, path);
  rejects('action', /must be a boolean expression/, path);
  rejects('1 + 2', /must be a boolean expression/, path);
  rejects('action == "x" action', /unexpected trailing input/, path);
  rejects('action ==', /incomplete: expected an expression/, path);
  rejects('action == )', /unexpected token/, path);
  rejects('status == "ok"', /unknown identifier "status"/, path);
  rejects('!action', /operator "!" requires a boolean operand/, path);
  rejects('-"a"', /operator "-" requires a number operand/, path);
  rejects('1 && true', /operator "&&" requires boolean operands/, path);
  rejects('true && 1', /operator "&&" requires boolean operands/, path);
  rejects('1 || 2', /operator "\|\|" requires boolean operands/, path);
  rejects('[1] == [1]', /operator "==" requires scalar operands/, path);
  rejects('1 == [1]', /operator "==" requires scalar operands/, path);
  rejects('1 == "a"', /cannot compare number with string/, path);
  rejects('"a" < 1', /requires two numbers or two strings/, path);
  rejects('true < false', /requires two numbers or two strings/, path);
  rejects('"a" + 1', /operator "\+" requires number operands/, path);
  rejects('1 + "a"', /operator "\+" requires number operands/, path);
  rejects('1 - "a"', /operator "-" requires number operands/, path);
  rejects('true in ["a"]', /left side of "in" must be a string or number expression/, path);
  rejects('"a" in [1]', /right side of "in" must be a list of string values/, path);
  rejects('1 in ["a"]', /right side of "in" must be a list of number values/, path);
  rejects('major.startsWith("1")', /method "startsWith" requires a string receiver/, path);
  rejects('action.startsWith(1)', /method "startsWith" requires a string argument/, path);
  rejects('action.foo("x")', /unsupported string method/, path);
  rejects('action.("x")', /unsupported string method/, path);
  rejects('action.startsWith', /expected "\(" after method name/, path);
  rejects('action.startsWith("x"', /expected "\)"/, path);
  rejects('(action == "x"', /expected "\)"/, path);
  rejects('slot in []', /list literal must contain at least one item/, path);
  rejects('slot in [true]', /list items must be non-null strings or numbers/, path);
  rejects('slot in [fromVersion]', /list items must be non-null strings or numbers/, path);
  rejects('slot in ["a", 1]', /list items must all have the same type/, path);
  rejects('slot in ["a",]', /list literal must not end with a comma/, path);
  rejects('slot in ["a" "b"]', /expected "," or "\]"/, path);
  rejects(
    `slot in [${Array.from({ length: 33 }, () => '"a"').join(', ')}]`,
    /list literal must have at most 32 items/,
    path,
  );
});

test('release gate conditions reject lexical errors, token overflow and list overflow', () => {
  rejects('action == "abc', /unterminated string literal/);
  rejects('action == "abc\ndef"', /unterminated string literal/);
  rejects('action == "abc\rdef"', /unterminated string literal/);
  rejects(String.raw`action == "a\q"`, /unsupported escape sequence/);
  rejects('action == "a\\', /unsupported escape sequence/);
  rejects('major == 1.', /malformed number/);
  rejects('major @ 1', /unexpected character/);
  rejects('major & 1', /unexpected character/);
  rejects(`${'!'.repeat(130)}true`, /at most 128 tokens/);
});

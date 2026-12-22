/**
 * AWS-shaped queue resource policies for the MQS extension.
 *
 * `SetQueueAttributes` accepts a JSON policy document (`Version`, `Id`,
 * `Statement`) whose statements combine a principal (or `NotPrincipal`), an
 * `SQS:<Action>` list (or `NotAction`), a queue resource expression and an
 * optional `Condition` block. Condition operators accept the IAM
 * `ForAnyValue:`/`ForAllValues:` set prefixes and the `IfExists` suffix (set
 * quantifiers and `IfExists` are rejected on `Null`). Parsing is strict and
 * fail-closed: unknown fields, unsupported principals, malformed action or
 * resource entries and unknown or malformed condition operators are rejected
 * instead of being silently ignored. Evaluation returns the decisive
 * statement effect; an explicit `Deny` wins over every `Allow`.
 */

export const SQS_PERMISSION_ACTIONS: ReadonlySet<string> = new Set([
  '*',
  'AddPermission',
  'ChangeMessageVisibility',
  'ChangeMessageVisibilityBatch',
  'CreateQueue',
  'DeleteMessage',
  'DeleteMessageBatch',
  'DeleteQueue',
  'GetQueueAttributes',
  'GetQueueUrl',
  'ListDeadLetterSourceQueues',
  'ListQueueTags',
  'ListQueues',
  'PurgeQueue',
  'ReceiveMessage',
  'RemovePermission',
  'Seek',
  'SendMessage',
  'SendMessageBatch',
  'SetQueueAttributes',
  'TagQueue',
  'UntagQueue',
]);

export const SQS_POLICY_CONDITION_OPERATORS: ReadonlySet<string> = new Set([
  'ArnEquals',
  'ArnLike',
  'ArnNotEquals',
  'ArnNotLike',
  'Bool',
  'DateEquals',
  'DateGreaterThan',
  'DateGreaterThanEquals',
  'DateLessThan',
  'DateLessThanEquals',
  'DateNotEquals',
  'Null',
  'NumericEquals',
  'NumericGreaterThan',
  'NumericGreaterThanEquals',
  'NumericLessThan',
  'NumericLessThanEquals',
  'NumericNotEquals',
  'StringEquals',
  'StringEqualsIgnoreCase',
  'StringLike',
  'StringNotEquals',
  'StringNotEqualsIgnoreCase',
  'StringNotLike',
]);

const NEGATED_OPERATORS: ReadonlySet<string> = new Set([
  'ArnNotEquals',
  'ArnNotLike',
  'DateNotEquals',
  'NumericNotEquals',
  'StringNotEquals',
  'StringNotEqualsIgnoreCase',
  'StringNotLike',
]);

const NUMERIC_OPERATORS: ReadonlySet<string> = new Set([
  'NumericEquals',
  'NumericGreaterThan',
  'NumericGreaterThanEquals',
  'NumericLessThan',
  'NumericLessThanEquals',
  'NumericNotEquals',
]);

const DATE_OPERATORS: ReadonlySet<string> = new Set([
  'DateEquals',
  'DateGreaterThan',
  'DateGreaterThanEquals',
  'DateLessThan',
  'DateLessThanEquals',
  'DateNotEquals',
]);

const SQS_ACTION_NAMES: ReadonlySet<string> = new Set(
  [...SQS_PERMISSION_ACTIONS].map((action) => action.toLowerCase()),
);
const POLICY_VERSION_PATTERN = /^(?:2008-10-17|2012-10-17)$/;
const SID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const ACCOUNT_ID_PATTERN = /^\d{12}$/;
const IAM_ARN_PATTERN =
  /^arn:aws:iam::\d{12}:(?:root|(?:user|role)\/[A-Za-z0-9+=,.@_-]+(?:\/[A-Za-z0-9+=,.@_-]+)*)$/;
const ACTION_PATTERN = /^(?:\*|sqs:\*|sqs:[A-Za-z]+)$/i;
const CONDITION_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _.:/+=@-]{0,255}$/;
const NUMERIC_PATTERN = /^-?\d+(?:\.\d+)?$/;
const DATE_ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const DATE_EPOCH_PATTERN = /^\d+$/;
const ARN_PATTERN = /^arn:[^:\s]+:[^:\s]*:[^:\s]*:[^:\s]*:\S+$/;
const ARN_LIKE_PATTERN = /^arn:[^:\s]*:[^:\s]*:[^:\s]*:[^:\s]*:\S+$/;

export interface MqsQueuePolicyConditionEntry {
  readonly key: string;
  readonly values: readonly string[];
}

export type MqsQueuePolicyConditionSetOperator = 'ForAnyValue' | 'ForAllValues';

export interface MqsQueuePolicyCondition {
  readonly operator: string;
  readonly setOperator: MqsQueuePolicyConditionSetOperator | null;
  readonly ifExists: boolean;
  readonly entries: readonly MqsQueuePolicyConditionEntry[];
}

export interface MqsQueuePolicyStatement {
  readonly sid: string | null;
  readonly effect: 'Allow' | 'Deny';
  readonly principals: readonly string[];
  readonly notPrincipal: boolean;
  readonly actions: readonly string[];
  readonly notAction: boolean;
  readonly resources: readonly string[];
  readonly conditions: readonly MqsQueuePolicyCondition[];
}

export interface MqsQueuePolicyDocument {
  readonly raw: string;
  readonly version: string;
  readonly id: string | null;
  readonly statements: readonly MqsQueuePolicyStatement[];
}

export type MqsQueuePolicyParse =
  | { readonly ok: true; readonly document: MqsQueuePolicyDocument }
  | { readonly ok: false; readonly message: string };

export type MqsQueuePolicyContextValue = string | boolean | readonly string[];

export interface MqsQueuePolicyEvaluationInput {
  readonly principal: string;
  readonly action: string;
  readonly resourceArn: string;
  readonly context?: Readonly<Record<string, MqsQueuePolicyContextValue>>;
}

export interface MqsQueuePolicyVerdict {
  readonly effect: 'allow' | 'deny' | 'none';
  readonly sid: string | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unknownField(
  record: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): string | null {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) return `${label} field ${key} is not supported`;
  }
  return null;
}

type StringList = { readonly list: readonly string[] } | { readonly message: string };

function readStringList(value: unknown, label: string): StringList {
  if (typeof value === 'string') {
    if (value.length === 0) return { message: `${label} must not be empty` };
    return { list: [value] };
  }
  if (!Array.isArray(value) || value.length === 0) {
    return { message: `${label} must be a string or a non-empty string array` };
  }
  const list: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0) {
      return { message: `${label} entries must be non-empty strings` };
    }
    list.push(entry);
  }
  return { list };
}

function isSupportedPrincipal(entry: string): boolean {
  return entry === '*' || ACCOUNT_ID_PATTERN.test(entry) || IAM_ARN_PATTERN.test(entry);
}

function parsePrincipal(raw: unknown, label: string): StringList {
  if (typeof raw === 'string') {
    return raw === '*' ? { list: ['*'] } : { message: `Statement ${label} string must be *` };
  }
  if (!isPlainObject(raw)) {
    return { message: `Statement ${label} must be * or an object with an AWS key` };
  }
  const keys = Object.keys(raw);
  if (keys.length !== 1 || keys[0] !== 'AWS') {
    return { message: `Statement ${label} supports only the AWS key` };
  }
  const value = raw['AWS'];
  let list: readonly string[];
  if (typeof value === 'string') list = [value];
  else if (Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === 'string')) {
    list = value as readonly string[];
  } else {
    return { message: `Statement ${label} AWS must be a string or a non-empty string array` };
  }
  for (const entry of list) {
    if (!isSupportedPrincipal(entry)) {
      return { message: `Statement ${label} entry ${entry} is not a supported AWS principal` };
    }
  }
  return { list };
}

function parseActions(raw: unknown, label: string): StringList {
  const parsed = readStringList(raw, `Statement ${label}`);
  if ('message' in parsed) return parsed;
  for (const entry of parsed.list) {
    if (!ACTION_PATTERN.test(entry)) {
      return { message: `Statement ${label} entry ${entry} is not an SQS action` };
    }
    if (entry !== '*') {
      const name = entry.slice('sqs:'.length).toLowerCase();
      if (name !== '*' && !SQS_ACTION_NAMES.has(name)) {
        return { message: `Statement ${label} entry ${entry} is not a supported SQS action` };
      }
    }
  }
  return parsed;
}

function parseResources(raw: unknown): StringList {
  if (raw === undefined) return { message: 'Statement Resource is required' };
  const parsed = readStringList(raw, 'Statement Resource');
  if ('message' in parsed) return parsed;
  for (const entry of parsed.list) {
    if (entry !== '*' && !entry.startsWith('arn:aws:sqs:')) {
      return { message: `Statement Resource entry ${entry} is not a queue ARN` };
    }
  }
  return parsed;
}

function parseNumeric(raw: string): number | null {
  if (!NUMERIC_PATTERN.test(raw)) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function parseDate(raw: string): number | null {
  if (DATE_EPOCH_PATTERN.test(raw)) {
    const seconds = Number(raw);
    return Number.isFinite(seconds) ? seconds * 1000 : null;
  }
  if (!DATE_ISO_PATTERN.test(raw)) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function readConditionValues(
  raw: unknown,
  label: string,
  operator: string,
  key: string,
): { readonly list: readonly string[] } | { readonly message: string } {
  let slice: readonly unknown[];
  if (Array.isArray(raw)) {
    if (raw.length === 0) return { message: `Statement Condition ${label} ${key} values must not be empty` };
    slice = raw;
  } else {
    slice = [raw];
  }
  const values: string[] = [];
  for (const entry of slice) {
    if (typeof entry !== 'string' && typeof entry !== 'boolean' && typeof entry !== 'number') {
      return { message: `Statement Condition ${label} ${key} value must be a string, number or boolean` };
    }
    let value = String(entry);
    if (operator === 'Bool' || operator === 'Null') {
      value = value.toLowerCase();
      if (value !== 'true' && value !== 'false') {
        return { message: `Statement Condition ${label} ${key} must be true or false` };
      }
    } else if (NUMERIC_OPERATORS.has(operator)) {
      if (parseNumeric(value) === null) {
        return { message: `Statement Condition ${label} ${key} must be numeric` };
      }
    } else if (DATE_OPERATORS.has(operator)) {
      if (parseDate(value) === null) {
        return { message: `Statement Condition ${label} ${key} must be a date` };
      }
    } else if (operator === 'ArnEquals' || operator === 'ArnNotEquals') {
      if (!ARN_PATTERN.test(value)) {
        return { message: `Statement Condition ${label} ${key} must be an ARN` };
      }
    } else if (operator === 'ArnLike' || operator === 'ArnNotLike') {
      if (!ARN_LIKE_PATTERN.test(value)) {
        return { message: `Statement Condition ${label} ${key} must be an ARN pattern` };
      }
    }
    values.push(value);
  }
  if ((operator === 'Bool' || operator === 'Null') && values.length !== 1) {
    return { message: `Statement Condition ${label} ${key} must contain exactly one value` };
  }
  return { list: values };
}

interface ParsedConditionOperator {
  readonly operator: string;
  readonly setOperator: MqsQueuePolicyConditionSetOperator | null;
  readonly ifExists: boolean;
}

function parseConditionOperator(raw: string): ParsedConditionOperator | null {
  let rest = raw;
  let ifExists = false;
  if (rest.endsWith('IfExists')) {
    ifExists = true;
    rest = rest.slice(0, -'IfExists'.length);
  }
  let setOperator: MqsQueuePolicyConditionSetOperator | null = null;
  if (rest.startsWith('ForAnyValue:')) {
    setOperator = 'ForAnyValue';
    rest = rest.slice('ForAnyValue:'.length);
  } else if (rest.startsWith('ForAllValues:')) {
    setOperator = 'ForAllValues';
    rest = rest.slice('ForAllValues:'.length);
  }
  if (!SQS_POLICY_CONDITION_OPERATORS.has(rest)) return null;
  if (rest === 'Null' && (setOperator !== null || ifExists)) return null;
  return { operator: rest, setOperator, ifExists };
}

function parseCondition(
  raw: unknown,
  index: number,
): { readonly conditions: readonly MqsQueuePolicyCondition[] } | { readonly message: string } {
  if (raw === undefined) return { conditions: [] };
  if (!isPlainObject(raw)) return { message: `Statement ${index} Condition must be an object` };
  const operators = Object.keys(raw);
  if (operators.length === 0) {
    return { message: `Statement ${index} Condition must contain at least one operator` };
  }
  const conditions: MqsQueuePolicyCondition[] = [];
  for (const label of operators) {
    const parsedOperator = parseConditionOperator(label);
    if (parsedOperator === null) {
      return { message: `Statement ${index} Condition operator ${label} is not supported` };
    }
    const body = raw[label];
    if (!isPlainObject(body)) return { message: `Statement ${index} Condition ${label} must be an object` };
    const keys = Object.keys(body);
    if (keys.length === 0) {
      return { message: `Statement ${index} Condition ${label} must contain at least one key` };
    }
    const entries: MqsQueuePolicyConditionEntry[] = [];
    for (const key of keys) {
      if (!CONDITION_KEY_PATTERN.test(key)) {
        return { message: `Statement ${index} Condition key ${key} is invalid` };
      }
      const parsed = readConditionValues(body[key], label, parsedOperator.operator, key);
      if ('message' in parsed) return { message: `Statement ${index} ${parsed.message.slice('Statement '.length)}` };
      entries.push({ key, values: Object.freeze([...parsed.list]) });
    }
    conditions.push({
      operator: parsedOperator.operator,
      setOperator: parsedOperator.setOperator,
      ifExists: parsedOperator.ifExists,
      entries: Object.freeze(entries),
    });
  }
  return { conditions: Object.freeze(conditions) };
}

function parseStatement(
  raw: unknown,
  index: number,
): { readonly statement: MqsQueuePolicyStatement } | { readonly message: string } {
  if (!isPlainObject(raw)) return { message: `Statement ${index} must be an object` };
  const unknown = unknownField(
    raw,
    ['Sid', 'Effect', 'Principal', 'NotPrincipal', 'Action', 'NotAction', 'Resource', 'Condition'],
    'Statement',
  );
  if (unknown !== null) return { message: unknown };
  const sidRaw = raw['Sid'];
  let sid: string | null = null;
  if (sidRaw !== undefined) {
    if (typeof sidRaw !== 'string' || !SID_PATTERN.test(sidRaw)) {
      return { message: `Statement ${index} Sid must match ${String(SID_PATTERN)}` };
    }
    sid = sidRaw;
  }
  const effect = raw['Effect'];
  if (effect !== 'Allow' && effect !== 'Deny') {
    return { message: `Statement ${index} Effect must be Allow or Deny` };
  }
  const hasPrincipal = raw['Principal'] !== undefined;
  const hasNotPrincipal = raw['NotPrincipal'] !== undefined;
  if (!hasPrincipal && !hasNotPrincipal) {
    return { message: `Statement ${index} Principal is required` };
  }
  if (hasPrincipal && hasNotPrincipal) {
    return { message: `Statement ${index} must specify only one of Principal or NotPrincipal` };
  }
  const principalLabel = hasPrincipal ? 'Principal' : 'NotPrincipal';
  const principal = parsePrincipal(raw[principalLabel], principalLabel);
  if ('message' in principal) return { message: `Statement ${index} ${principal.message.slice('Statement '.length)}` };
  const hasAction = raw['Action'] !== undefined;
  const hasNotAction = raw['NotAction'] !== undefined;
  if (!hasAction && !hasNotAction) {
    return { message: `Statement ${index} Action is required` };
  }
  if (hasAction && hasNotAction) {
    return { message: `Statement ${index} must specify only one of Action or NotAction` };
  }
  const actionLabel = hasAction ? 'Action' : 'NotAction';
  const action = parseActions(raw[actionLabel], actionLabel);
  if ('message' in action) return { message: `Statement ${index} ${action.message.slice('Statement '.length)}` };
  const resource = parseResources(raw['Resource']);
  if ('message' in resource) return { message: `Statement ${index} ${resource.message.slice('Statement '.length)}` };
  const condition = parseCondition(raw['Condition'], index);
  if ('message' in condition) return { message: condition.message };
  return {
    statement: {
      sid,
      effect,
      principals: Object.freeze([...principal.list]),
      notPrincipal: hasNotPrincipal,
      actions: Object.freeze([...action.list]),
      notAction: hasNotAction,
      resources: Object.freeze([...resource.list]),
      conditions: condition.conditions,
    },
  };
}

/** Parse and strictly validate a queue `Policy` attribute document. */
export function parseQueuePolicy(raw: string): MqsQueuePolicyParse {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return { ok: false, message: 'Policy must be a JSON document' };
  }
  if (!isPlainObject(decoded)) return { ok: false, message: 'Policy must be a JSON object' };
  const unknown = unknownField(decoded, ['Version', 'Id', 'Statement'], 'Policy');
  if (unknown !== null) return { ok: false, message: unknown };
  const versionRaw = decoded['Version'];
  let version = '2012-10-17';
  if (versionRaw !== undefined) {
    if (typeof versionRaw !== 'string' || !POLICY_VERSION_PATTERN.test(versionRaw)) {
      return { ok: false, message: 'Policy Version must be 2008-10-17 or 2012-10-17' };
    }
    version = versionRaw;
  }
  const idRaw = decoded['Id'];
  let id: string | null = null;
  if (idRaw !== undefined) {
    if (typeof idRaw !== 'string' || idRaw.length === 0) {
      return { ok: false, message: 'Policy Id must be a non-empty string' };
    }
    id = idRaw;
  }
  const statementRaw = decoded['Statement'];
  const entries =
    statementRaw !== undefined && !Array.isArray(statementRaw)
      ? [statementRaw]
      : Array.isArray(statementRaw) && statementRaw.length > 0
        ? statementRaw
        : null;
  if (entries === null || entries.length === 0) {
    return { ok: false, message: 'Policy Statement must be an object or a non-empty array' };
  }
  const statements: MqsQueuePolicyStatement[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const parsed = parseStatement(entries[index], index);
    if ('message' in parsed) return { ok: false, message: parsed.message };
    statements.push(parsed.statement);
  }
  return {
    ok: true,
    document: { raw, version, id, statements: Object.freeze(statements) },
  };
}

function accountOf(principal: string): string | null {
  if (ACCOUNT_ID_PATTERN.test(principal)) return principal;
  const match = /^arn:aws:iam::(\d{12}):/.exec(principal);
  return match === null ? null : match[1]!;
}

function principalMatches(entry: string, principal: string): boolean {
  if (entry === '*' || entry === principal) return true;
  const account = accountOf(principal);
  if (account === null) return false;
  if (entry === account) return true;
  const root = /^arn:aws:iam::(\d{12}):root$/.exec(entry);
  return root !== null && root[1] === account;
}

function actionMatches(entry: string, action: string): boolean {
  const lower = entry.toLowerCase();
  if (lower === '*' || lower === 'sqs:*') return true;
  return lower === `sqs:${action.toLowerCase()}`;
}

function resourceMatches(entry: string, resourceArn: string): boolean {
  if (entry === '*' || entry === resourceArn) return true;
  return entry.endsWith('*') && resourceArn.startsWith(entry.slice(0, -1));
}

function globMatches(pattern: string, value: string): boolean {
  let patternIndex = 0;
  let valueIndex = 0;
  let starIndex = -1;
  let starValueIndex = 0;
  while (valueIndex < value.length) {
    if (
      patternIndex < pattern.length &&
      (pattern[patternIndex] === '?' || pattern[patternIndex] === value[valueIndex])
    ) {
      patternIndex += 1;
      valueIndex += 1;
    } else if (patternIndex < pattern.length && pattern[patternIndex] === '*') {
      starIndex = patternIndex;
      starValueIndex = valueIndex;
      patternIndex += 1;
    } else if (starIndex !== -1) {
      patternIndex = starIndex + 1;
      starValueIndex += 1;
      valueIndex = starValueIndex;
    } else {
      return false;
    }
  }
  while (patternIndex < pattern.length && pattern[patternIndex] === '*') patternIndex += 1;
  return patternIndex === pattern.length;
}

function compareNumeric(operator: string, expected: number, actual: number): boolean {
  if (operator === 'NumericEquals' || operator === 'NumericNotEquals') return actual === expected;
  if (operator === 'NumericLessThan') return actual < expected;
  if (operator === 'NumericLessThanEquals') return actual <= expected;
  if (operator === 'NumericGreaterThan') return actual > expected;
  return actual >= expected;
}

function compareDate(operator: string, expected: number, actual: number): boolean {
  if (operator === 'DateEquals' || operator === 'DateNotEquals') return actual === expected;
  if (operator === 'DateLessThan') return actual < expected;
  if (operator === 'DateLessThanEquals') return actual <= expected;
  if (operator === 'DateGreaterThan') return actual > expected;
  return actual >= expected;
}

function compareCondition(operator: string, expected: string, actual: string): boolean | null {
  if (operator === 'StringEquals' || operator === 'StringNotEquals') return actual === expected;
  if (operator === 'StringEqualsIgnoreCase' || operator === 'StringNotEqualsIgnoreCase') {
    return actual.toLowerCase() === expected.toLowerCase();
  }
  if (operator === 'StringLike' || operator === 'StringNotLike') return globMatches(expected, actual);
  if (operator === 'Bool') return actual.toLowerCase() === expected;
  if (operator === 'ArnEquals' || operator === 'ArnNotEquals') return actual === expected;
  if (operator === 'ArnLike' || operator === 'ArnNotLike') return globMatches(expected, actual);
  if (NUMERIC_OPERATORS.has(operator)) {
    const actualNumber = parseNumeric(actual);
    if (actualNumber === null) return null;
    return compareNumeric(operator, Number(expected), actualNumber);
  }
  const actualDate = parseDate(actual);
  if (actualDate === null) return null;
  return compareDate(operator, parseDate(expected)!, actualDate);
}

function contextValues(
  context: Readonly<Record<string, MqsQueuePolicyContextValue>>,
  key: string,
): readonly string[] | undefined {
  const raw = context[key];
  if (raw === undefined) return undefined;
  if (typeof raw === 'string') return [raw];
  if (typeof raw === 'boolean') return [raw ? 'true' : 'false'];
  return raw;
}

function singleValueMatches(
  operator: string,
  negated: boolean,
  expectedValues: readonly string[],
  actual: string,
): boolean | null {
  let matched = false;
  for (const expected of expectedValues) {
    const result = compareCondition(operator, expected, actual);
    if (result === null) return null;
    if (result) matched = true;
  }
  return negated ? !matched : matched;
}

function conditionEntryMatches(
  condition: MqsQueuePolicyCondition,
  entry: MqsQueuePolicyConditionEntry,
  context: Readonly<Record<string, MqsQueuePolicyContextValue>>,
): boolean {
  const operator = condition.operator;
  const present = Object.prototype.hasOwnProperty.call(context, entry.key);
  if (operator === 'Null') return entry.values[0] === 'true' ? !present : present;
  if (!present && condition.ifExists) return true;
  const values = contextValues(context, entry.key);
  const negated = NEGATED_OPERATORS.has(operator);
  if (condition.setOperator === 'ForAllValues') {
    if (values === undefined) return true;
    return values.every((actual) => singleValueMatches(operator, negated, entry.values, actual) === true);
  }
  if (condition.setOperator === 'ForAnyValue') {
    if (values === undefined) return false;
    return values.some((actual) => singleValueMatches(operator, negated, entry.values, actual) === true);
  }
  if (values === undefined) return negated;
  let matched = false;
  for (const actual of values) {
    for (const expected of entry.values) {
      const result = compareCondition(operator, expected, actual);
      if (result === null) return false;
      if (result) matched = true;
    }
  }
  return negated ? !matched : matched;
}

function conditionsMatch(
  conditions: readonly MqsQueuePolicyCondition[],
  context: Readonly<Record<string, MqsQueuePolicyContextValue>>,
): boolean {
  for (const condition of conditions) {
    for (const entry of condition.entries) {
      if (!conditionEntryMatches(condition, entry, context)) return false;
    }
  }
  return true;
}

function statementMatches(statement: MqsQueuePolicyStatement, input: MqsQueuePolicyEvaluationInput): boolean {
  const principalMatched = statement.principals.some((entry) => principalMatches(entry, input.principal));
  if (statement.notPrincipal ? principalMatched : !principalMatched) return false;
  const actionMatched = statement.actions.some((entry) => actionMatches(entry, input.action));
  if (statement.notAction ? actionMatched : !actionMatched) return false;
  if (!statement.resources.some((entry) => resourceMatches(entry, input.resourceArn))) return false;
  return statement.conditions.length === 0 || conditionsMatch(statement.conditions, input.context ?? {});
}

/** Evaluate parsed statements: an explicit Deny wins, then Allow, else none. */
export function evaluateQueuePolicy(
  statements: readonly MqsQueuePolicyStatement[],
  input: MqsQueuePolicyEvaluationInput,
): MqsQueuePolicyVerdict {
  let allowed = false;
  let allowSid: string | null = null;
  for (const statement of statements) {
    if (!statementMatches(statement, input)) continue;
    if (statement.effect === 'Deny') return { effect: 'deny', sid: statement.sid };
    if (!allowed) {
      allowed = true;
      allowSid = statement.sid;
    }
  }
  return allowed ? { effect: 'allow', sid: allowSid } : { effect: 'none', sid: null };
}

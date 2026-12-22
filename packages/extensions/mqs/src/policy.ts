/**
 * AWS-shaped queue resource policies for the MQS extension.
 *
 * `SetQueueAttributes` accepts a JSON policy document (`Version`, `Id`,
 * `Statement`) whose statements combine a principal, an `SQS:<Action>` list
 * and a queue resource expression. Parsing is strict and fail-closed: unknown
 * fields (including `Condition`), unsupported principals and malformed action
 * or resource entries are rejected instead of being silently ignored.
 * Evaluation returns the decisive statement effect; an explicit `Deny` wins
 * over every `Allow`.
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

const SQS_ACTION_NAMES: ReadonlySet<string> = new Set(
  [...SQS_PERMISSION_ACTIONS].map((action) => action.toLowerCase()),
);
const POLICY_VERSION_PATTERN = /^(?:2008-10-17|2012-10-17)$/;
const SID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const ACCOUNT_ID_PATTERN = /^\d{12}$/;
const IAM_ARN_PATTERN =
  /^arn:aws:iam::\d{12}:(?:root|(?:user|role)\/[A-Za-z0-9+=,.@_-]+(?:\/[A-Za-z0-9+=,.@_-]+)*)$/;
const ACTION_PATTERN = /^(?:\*|sqs:\*|sqs:[A-Za-z]+)$/i;

export interface MqsQueuePolicyStatement {
  readonly sid: string | null;
  readonly effect: 'Allow' | 'Deny';
  readonly principals: readonly string[];
  readonly actions: readonly string[];
  readonly resources: readonly string[];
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

export interface MqsQueuePolicyEvaluationInput {
  readonly principal: string;
  readonly action: string;
  readonly resourceArn: string;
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

function parsePrincipal(raw: unknown): { readonly list: readonly string[] } | { readonly message: string } {
  if (raw === undefined) return { message: 'Statement Principal is required' };
  if (typeof raw === 'string') {
    return raw === '*' ? { list: ['*'] } : { message: 'Statement Principal string must be *' };
  }
  if (!isPlainObject(raw)) {
    return { message: 'Statement Principal must be * or an object with an AWS key' };
  }
  const keys = Object.keys(raw);
  if (keys.length !== 1 || keys[0] !== 'AWS') {
    return { message: 'Statement Principal supports only the AWS key' };
  }
  const value = raw['AWS'];
  let list: readonly string[];
  if (typeof value === 'string') list = [value];
  else if (Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === 'string')) {
    list = value as readonly string[];
  } else {
    return { message: 'Statement Principal AWS must be a string or a non-empty string array' };
  }
  for (const entry of list) {
    if (!isSupportedPrincipal(entry)) {
      return { message: `Statement Principal entry ${entry} is not a supported AWS principal` };
    }
  }
  return { list };
}

function parseActions(raw: unknown): StringList {
  if (raw === undefined) return { message: 'Statement Action is required' };
  const parsed = readStringList(raw, 'Statement Action');
  if ('message' in parsed) return parsed;
  for (const entry of parsed.list) {
    if (!ACTION_PATTERN.test(entry)) {
      return { message: `Statement Action entry ${entry} is not an SQS action` };
    }
    if (entry !== '*') {
      const name = entry.slice('sqs:'.length).toLowerCase();
      if (name !== '*' && !SQS_ACTION_NAMES.has(name)) {
        return { message: `Statement Action entry ${entry} is not a supported SQS action` };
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

function parseStatement(
  raw: unknown,
  index: number,
): { readonly statement: MqsQueuePolicyStatement } | { readonly message: string } {
  if (!isPlainObject(raw)) return { message: `Statement ${index} must be an object` };
  const unknown = unknownField(raw, ['Sid', 'Effect', 'Principal', 'Action', 'Resource'], 'Statement');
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
  const principal = parsePrincipal(raw['Principal']);
  if ('message' in principal) return { message: `Statement ${index} ${principal.message}` };
  const action = parseActions(raw['Action']);
  if ('message' in action) return { message: `Statement ${index} ${action.message}` };
  const resource = parseResources(raw['Resource']);
  if ('message' in resource) return { message: `Statement ${index} ${resource.message}` };
  return {
    statement: {
      sid,
      effect,
      principals: Object.freeze([...principal.list]),
      actions: Object.freeze([...action.list]),
      resources: Object.freeze([...resource.list]),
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

function statementMatches(statement: MqsQueuePolicyStatement, input: MqsQueuePolicyEvaluationInput): boolean {
  return (
    statement.actions.some((entry) => actionMatches(entry, input.action)) &&
    statement.resources.some((entry) => resourceMatches(entry, input.resourceArn)) &&
    statement.principals.some((entry) => principalMatches(entry, input.principal))
  );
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

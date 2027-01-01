/**
 * Persisted download approvals for the Workbench extension.
 *
 * One atomically replaced schema 3 document (`0600`) under `dataDir` holds
 * the bounded approval table in creation order. A download without a usable
 * approval opens (or reuses) one pending record bound to the download kind
 * and canonical query fingerprint, its required approver count and its
 * collected decisions. Distinct approvers approve or reject it inside its
 * lifetime, its requester may withdraw it while it is pending, and an
 * approval that reached its required count is redeemed exactly once by the
 * download it was requested for. Each guarded download kind may carry a
 * resolved policy that overrides the node-wide lifetime, quorum, self-approval
 * rule and approver roles, applied when the approval is requested and decided.
 * Expiry is derived from the clock, so a
 * restart neither revives nor loses an approval. Schema 1 documents that
 * predate quorums load as one-approver records and schema 2 documents load
 * unchanged; malformed, unreadable or inconsistent documents load as an empty
 * table. Persistence is best effort: a failed write leaves the in-memory
 * table intact.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_DELIVERY_INTERVAL_MS,
  DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_BASE_DELAY_MS,
  DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_MAX_ATTEMPTS,
  DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TIMEOUT_MS,
  DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_QUORUM,
  DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_TTL_MS,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_DELIVERY_INTERVAL_MS,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_BASE_DELAY_MS,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_MAX_ATTEMPTS,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TIMEOUT_MS,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TOKEN_LENGTH,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_URL_LENGTH,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_POLICIES,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_QUORUM,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_RECORDS,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_TTL_MS,
  MIN_WORKBENCH_DOWNLOAD_APPROVAL_DELIVERY_INTERVAL_MS,
  MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_BASE_DELAY_MS,
  MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TIMEOUT_MS,
  MIN_WORKBENCH_DOWNLOAD_APPROVAL_TTL_MS,
  WORKBENCH_DOWNLOAD_APPROVAL_KINDS,
  formatWorkbenchDownloadApproval,
  isWorkbenchDownloadApprovalId,
  isWorkbenchDownloadApprovalKind,
  parseWorkbenchDownloadApprovalRecords,
  resolveWorkbenchDownloadApprovalState,
  workbenchDownloadApprovalPolicyFor,
  type WorkbenchDownloadApproval,
  type WorkbenchDownloadApprovalDecision,
  type WorkbenchDownloadApprovalDecisionEntry,
  type WorkbenchDownloadApprovalKind,
  type WorkbenchDownloadApprovalPolicy,
  type WorkbenchDownloadApprovalRecord,
} from '@agentix-e/novadb-extension-workbench';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';
import { parseWorkbenchOverviewAlertRoles } from './workbench-overview-alert-silence-roles.ts';

/** File inside `dataDir` holding the persisted download approvals. */
export const WORKBENCH_DOWNLOAD_APPROVAL_FILE = 'workbench-download-approvals.json';

/** Schema version written to the approval document. */
export const WORKBENCH_DOWNLOAD_APPROVAL_STORE_SCHEMA = 3;

const OPTION_KEYS: ReadonlySet<string> = new Set([
  'enabled',
  'ttlMs',
  'requiredApprovals',
  'allowSelfApproval',
  'bypassRoles',
  'approverRoles',
  'readRoles',
  'policies',
  'notify',
]);
const NOTIFY_OPTION_KEYS: ReadonlySet<string> = new Set([
  'url',
  'token',
  'maxAttempts',
  'baseDelayMs',
  'timeoutMs',
]);
const POLICY_OPTION_KEYS: ReadonlySet<string> = new Set([
  'kind',
  'ttlMs',
  'requiredApprovals',
  'allowSelfApproval',
  'approverRoles',
]);
const POLICY_OVERRIDE_KEYS = [
  'ttlMs',
  'requiredApprovals',
  'allowSelfApproval',
  'approverRoles',
] as const;
const DOCUMENT_KEYS: ReadonlySet<string> = new Set(['schema', 'approvals']);
const ACCEPTED_SCHEMAS: ReadonlySet<unknown> = new Set([1, 2, 3]);

/** Server option enabling the download approval interceptor. */
export interface WorkbenchDownloadApprovalOptions {
  /** Set to `false` to disable an otherwise configured interceptor. */
  readonly enabled?: boolean;
  /** Approval lifetime in milliseconds (1000..86400000, default 600000). */
  readonly ttlMs?: number;
  /** Distinct approvals required before a download is released (1..5, default 1). */
  readonly requiredApprovals?: number;
  /** Whether the requester may decide their own approval (default `false`). */
  readonly allowSelfApproval?: boolean;
  /** Roles that download without approval; empty bypasses nobody. */
  readonly bypassRoles?: readonly string[];
  /** Roles that decide approvals; empty permits any caller. */
  readonly approverRoles?: readonly string[];
  /** Roles that list approvals; empty permits any caller. */
  readonly readRoles?: readonly string[];
  /** Per-kind overrides of lifetime, quorum, self-approval and approver roles. */
  readonly policies?: readonly WorkbenchDownloadApprovalPolicyOptions[];
  /** Optional outbound webhook notified about approval lifecycle events. */
  readonly notify?: WorkbenchDownloadApprovalNotifyOptions;
}

/** Raw outbound notification webhook accepted as a server option. */
export interface WorkbenchDownloadApprovalNotifyOptions {
  /** Absolute http or https URL that receives one JSON payload per event. */
  readonly url: string;
  /** Optional bearer token sent in the `authorization` header. */
  readonly token?: string;
  /** Attempts before a notification becomes dead (1..10, default 5). */
  readonly maxAttempts?: number;
  /** First retry delay in milliseconds (10..60000, default 1000). */
  readonly baseDelayMs?: number;
  /** Timeout of one webhook attempt in milliseconds (100..30000, default 5000). */
  readonly timeoutMs?: number;
}

/** Validated, frozen outbound notification webhook settings. */
export interface WorkbenchDownloadApprovalNotifySettings {
  readonly url: string;
  readonly token: string | null;
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly timeoutMs: number;
}

/** Raw per-kind approval policy override accepted as a server option. */
export interface WorkbenchDownloadApprovalPolicyOptions {
  readonly kind: WorkbenchDownloadApprovalKind;
  readonly ttlMs?: number;
  readonly requiredApprovals?: number;
  readonly allowSelfApproval?: boolean;
  readonly approverRoles?: readonly string[];
}

/** Validated, frozen download approval settings. */
export interface WorkbenchDownloadApprovalSettings {
  readonly ttlMs: number;
  readonly requiredApprovals: number;
  readonly allowSelfApproval: boolean;
  readonly bypassRoles: readonly string[];
  readonly approverRoles: readonly string[];
  readonly readRoles: readonly string[];
  readonly policies: readonly WorkbenchDownloadApprovalPolicy[];
  readonly notify: WorkbenchDownloadApprovalNotifySettings | null;
}

/** One download awaiting or holding an approval. */
export interface WorkbenchDownloadApprovalRequest {
  readonly kind: WorkbenchDownloadApprovalKind;
  readonly fingerprint: string;
  readonly subject: string;
  readonly actor: string;
}

/** Options accepted by {@link WorkbenchDownloadApprovalStore}. */
export interface WorkbenchDownloadApprovalStoreOptions {
  /** Optional document path; when set, approvals are loaded and persisted there. */
  readonly filePath?: string;
  readonly settings: WorkbenchDownloadApprovalSettings;
  /** Optional clock returning epoch milliseconds; defaults to `Date.now`. */
  readonly now?: () => number;
  /** Optional identifier generator; defaults to eight random bytes. */
  readonly newId?: () => string;
  /** Optional table bound (1..500); defaults to {@link MAX_WORKBENCH_DOWNLOAD_APPROVAL_RECORDS}. */
  readonly maxRecords?: number;
}

function parseRoleList(value: unknown, path: string): readonly string[] {
  if (value === undefined) return Object.freeze([]);
  return parseWorkbenchOverviewAlertRoles(value, path)!;
}

function parseApprovalTtlMs(value: unknown, path: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < MIN_WORKBENCH_DOWNLOAD_APPROVAL_TTL_MS ||
    value > MAX_WORKBENCH_DOWNLOAD_APPROVAL_TTL_MS
  ) {
    throw new ConfigError(
      path,
      `must be an integer between ${MIN_WORKBENCH_DOWNLOAD_APPROVAL_TTL_MS} and ${MAX_WORKBENCH_DOWNLOAD_APPROVAL_TTL_MS}`,
    );
  }
  return value;
}

function parseApprovalQuorum(value: unknown, path: string, fallback: number): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_WORKBENCH_DOWNLOAD_APPROVAL_QUORUM
  ) {
    throw new ConfigError(
      path,
      `must be an integer between 1 and ${MAX_WORKBENCH_DOWNLOAD_APPROVAL_QUORUM}`,
    );
  }
  return value;
}

function parseApprovalBoolean(value: unknown, path: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    throw new ConfigError(path, 'must be a boolean');
  }
  return value;
}

interface DownloadApprovalPolicyDefaults {
  readonly ttlMs: number;
  readonly requiredApprovals: number;
  readonly allowSelfApproval: boolean;
  readonly approverRoles: readonly string[];
}

function parseDownloadApprovalPolicies(
  value: unknown,
  defaults: DownloadApprovalPolicyDefaults,
): readonly WorkbenchDownloadApprovalPolicy[] {
  if (value === undefined) return Object.freeze([]);
  const path = 'workbenchDownloadApproval.policies';
  if (!Array.isArray(value)) {
    throw new ConfigError(path, 'must be an array of policy objects');
  }
  if (value.length > MAX_WORKBENCH_DOWNLOAD_APPROVAL_POLICIES) {
    throw new ConfigError(
      path,
      `must contain at most ${MAX_WORKBENCH_DOWNLOAD_APPROVAL_POLICIES} policies`,
    );
  }
  const seen = new Set<string>();
  const policies: WorkbenchDownloadApprovalPolicy[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    const entryPath = `${path}[${index}]`;
    if (!isPlainObject(entry)) {
      throw new ConfigError(entryPath, 'must be an object');
    }
    for (const key of Object.keys(entry)) {
      if (!POLICY_OPTION_KEYS.has(key)) {
        throw new ConfigError(`${entryPath}.${key}`, 'is not a supported option');
      }
    }
    const kind = entry['kind'];
    if (!isWorkbenchDownloadApprovalKind(kind)) {
      throw new ConfigError(
        `${entryPath}.kind`,
        `must be one of ${WORKBENCH_DOWNLOAD_APPROVAL_KINDS.join(', ')}`,
      );
    }
    if (seen.has(kind)) {
      throw new ConfigError(`${entryPath}.kind`, `duplicates the policy of ${kind}`);
    }
    seen.add(kind);
    if (POLICY_OVERRIDE_KEYS.every((key) => entry[key] === undefined)) {
      throw new ConfigError(entryPath, 'must override at least one policy field');
    }
    const rawRoles = entry['approverRoles'];
    const approverRoles =
      rawRoles === undefined
        ? defaults.approverRoles
        : parseWorkbenchOverviewAlertRoles(rawRoles, `${entryPath}.approverRoles`)!;
    policies.push(
      Object.freeze({
        kind,
        ttlMs: parseApprovalTtlMs(entry['ttlMs'], `${entryPath}.ttlMs`, defaults.ttlMs),
        requiredApprovals: parseApprovalQuorum(
          entry['requiredApprovals'],
          `${entryPath}.requiredApprovals`,
          defaults.requiredApprovals,
        ),
        allowSelfApproval: parseApprovalBoolean(
          entry['allowSelfApproval'],
          `${entryPath}.allowSelfApproval`,
          defaults.allowSelfApproval,
        ),
        approverRoles,
      }),
    );
  }
  return Object.freeze(policies);
}

function notifyUrlError(path: string): ConfigError {
  return new ConfigError(
    path,
    `must be an http or https URL of at most ${MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_URL_LENGTH} characters`,
  );
}

function parseNotifyInteger(
  value: unknown,
  path: string,
  minimum: number,
  maximum: number,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new ConfigError(path, `must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

function parseDownloadApprovalNotify(
  value: unknown,
): WorkbenchDownloadApprovalNotifySettings | null {
  if (value === undefined) return null;
  const path = 'workbenchDownloadApproval.notify';
  if (!isPlainObject(value)) {
    throw new ConfigError(path, 'must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!NOTIFY_OPTION_KEYS.has(key)) {
      throw new ConfigError(`${path}.${key}`, 'is not a supported option');
    }
  }
  const url = value['url'];
  if (typeof url !== 'string') throw notifyUrlError(`${path}.url`);
  if (
    url.length < 1 ||
    url.length > MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_URL_LENGTH ||
    /\s/.test(url) ||
    !/^https?:\/\//i.test(url)
  ) {
    throw notifyUrlError(`${path}.url`);
  }
  try {
    new URL(url);
  } catch {
    throw notifyUrlError(`${path}.url`);
  }
  const rawToken = value['token'];
  let token: string | null = null;
  if (rawToken !== undefined) {
    if (
      typeof rawToken !== 'string' ||
      rawToken.length < 1 ||
      rawToken.length > MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TOKEN_LENGTH ||
      !/^[\x21-\x7e]+$/.test(rawToken)
    ) {
      throw new ConfigError(
        `${path}.token`,
        `must be 1..${MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TOKEN_LENGTH} visible ASCII characters`,
      );
    }
    token = rawToken;
  }
  const maxAttempts = parseNotifyInteger(
    value['maxAttempts'],
    `${path}.maxAttempts`,
    1,
    MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_MAX_ATTEMPTS,
    DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_MAX_ATTEMPTS,
  );
  const baseDelayMs = parseNotifyInteger(
    value['baseDelayMs'],
    `${path}.baseDelayMs`,
    MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_BASE_DELAY_MS,
    MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_BASE_DELAY_MS,
    DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_BASE_DELAY_MS,
  );
  const timeoutMs = parseNotifyInteger(
    value['timeoutMs'],
    `${path}.timeoutMs`,
    MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TIMEOUT_MS,
    MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TIMEOUT_MS,
    DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TIMEOUT_MS,
  );
  return Object.freeze({ url, token, maxAttempts, baseDelayMs, timeoutMs });
}

/**
 * Resolve the optional `workbenchDownloadApprovalDeliveryIntervalMs` server
 * option. Absent leaves the default interval (5000 ms) when notification
 * delivery is configured and `null` otherwise; any provided value must be an
 * integer between the minimum and maximum scheduler intervals, and requires a
 * configured `workbenchDownloadApproval.notify` webhook.
 */
export function resolveWorkbenchDownloadApprovalDeliveryInterval(
  value: unknown,
  settings: WorkbenchDownloadApprovalSettings | null,
): number | null {
  const configured = settings !== null && settings.notify !== null;
  if (value === undefined) {
    return configured ? DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_DELIVERY_INTERVAL_MS : null;
  }
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < MIN_WORKBENCH_DOWNLOAD_APPROVAL_DELIVERY_INTERVAL_MS ||
    value > MAX_WORKBENCH_DOWNLOAD_APPROVAL_DELIVERY_INTERVAL_MS
  ) {
    throw new ConfigError(
      'workbenchDownloadApprovalDeliveryIntervalMs',
      `must be an integer between ${MIN_WORKBENCH_DOWNLOAD_APPROVAL_DELIVERY_INTERVAL_MS} and ${MAX_WORKBENCH_DOWNLOAD_APPROVAL_DELIVERY_INTERVAL_MS}`,
    );
  }
  if (!configured) {
    throw new ConfigError(
      'workbenchDownloadApprovalDeliveryIntervalMs',
      'requires workbenchDownloadApproval.notify to be configured',
    );
  }
  return value;
}

/**
 * Validate the optional `workbenchDownloadApproval` server option. Returns
 * `null` when the option is absent or disabled; invalid values raise
 * `ConfigError` at startup. Each accepted policy entry resolves against the
 * node-wide defaults, so an omitted field inherits the global setting.
 */
export function parseWorkbenchDownloadApprovalOptions(
  value: unknown,
): WorkbenchDownloadApprovalSettings | null {
  if (value === undefined) return null;
  if (!isPlainObject(value)) {
    throw new ConfigError('workbenchDownloadApproval', 'must be an object');
  }
  for (const key of Object.keys(value)) {
    if (!OPTION_KEYS.has(key)) {
      throw new ConfigError(
        `workbenchDownloadApproval.${key}`,
        'is not a supported option',
      );
    }
  }
  const enabled = value['enabled'];
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    throw new ConfigError('workbenchDownloadApproval.enabled', 'must be a boolean');
  }
  if (enabled === false) return null;
  const ttlMs = parseApprovalTtlMs(
    value['ttlMs'],
    'workbenchDownloadApproval.ttlMs',
    DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_TTL_MS,
  );
  const requiredApprovals = parseApprovalQuorum(
    value['requiredApprovals'],
    'workbenchDownloadApproval.requiredApprovals',
    DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_QUORUM,
  );
  const allowSelfApproval = parseApprovalBoolean(
    value['allowSelfApproval'],
    'workbenchDownloadApproval.allowSelfApproval',
    false,
  );
  const bypassRoles = parseRoleList(value['bypassRoles'], 'workbenchDownloadApproval.bypassRoles');
  const approverRoles = parseRoleList(
    value['approverRoles'],
    'workbenchDownloadApproval.approverRoles',
  );
  const readRoles = parseRoleList(value['readRoles'], 'workbenchDownloadApproval.readRoles');
  const policies = parseDownloadApprovalPolicies(value['policies'], {
    ttlMs,
    requiredApprovals,
    allowSelfApproval,
    approverRoles,
  });
  const notify = parseDownloadApprovalNotify(value['notify']);
  return Object.freeze({
    ttlMs,
    requiredApprovals,
    allowSelfApproval,
    bypassRoles,
    approverRoles,
    readRoles,
    policies,
    notify,
  });
}

function decodeDocument(value: unknown): readonly WorkbenchDownloadApprovalRecord[] | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!DOCUMENT_KEYS.has(key)) return null;
  }
  if (!ACCEPTED_SCHEMAS.has(value['schema'])) return null;
  try {
    return parseWorkbenchDownloadApprovalRecords(value['approvals']);
  } catch {
    return null;
  }
}

function randomApprovalId(): string {
  return `dlv-${randomBytes(8).toString('hex')}`;
}

/** Bounded, persisted table of Workbench download approvals. */
export class WorkbenchDownloadApprovalStore {
  readonly #filePath: string | null;
  readonly #settings: WorkbenchDownloadApprovalSettings;
  readonly #now: () => number;
  readonly #newId: () => string;
  readonly #maxRecords: number;
  #records: readonly WorkbenchDownloadApprovalRecord[] = Object.freeze([]);

  constructor(options: WorkbenchDownloadApprovalStoreOptions) {
    this.#filePath = options.filePath ?? null;
    this.#settings = options.settings;
    this.#now = options.now ?? (() => Date.now());
    this.#newId = options.newId ?? randomApprovalId;
    const maxRecords = options.maxRecords ?? MAX_WORKBENCH_DOWNLOAD_APPROVAL_RECORDS;
    if (
      !Number.isSafeInteger(maxRecords) ||
      maxRecords < 1 ||
      maxRecords > MAX_WORKBENCH_DOWNLOAD_APPROVAL_RECORDS
    ) {
      throw new RangeError(
        `maxRecords must be an integer between 1 and ${MAX_WORKBENCH_DOWNLOAD_APPROVAL_RECORDS}`,
      );
    }
    this.#maxRecords = maxRecords;
    this.#restore();
  }

  #restore(): void {
    if (this.#filePath === null) return;
    let text: string;
    try {
      text = readFileSync(this.#filePath, 'utf8');
    } catch {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const records = decodeDocument(parsed);
    if (records === null) return;
    this.#records = records;
  }

  #save(): void {
    if (this.#filePath === null) return;
    const payload = `${JSON.stringify({
      schema: WORKBENCH_DOWNLOAD_APPROVAL_STORE_SCHEMA,
      approvals: this.#records,
    })}\n`;
    const temporary = `${this.#filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(this.#filePath), { recursive: true });
      writeFileSync(temporary, payload, { encoding: 'utf8', mode: 0o600 });
      renameSync(temporary, this.#filePath);
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // A write that failed before creating the temporary file leaves nothing to remove.
      }
    }
  }

  #allocateId(): string {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = this.#newId();
      if (!isWorkbenchDownloadApprovalId(candidate)) {
        throw new RangeError('download approval identifier generator returned a malformed identifier');
      }
      if (!this.#records.some((entry) => entry.approvalId === candidate)) return candidate;
    }
    throw new Error('download approval identifier generator exhausted unique identifiers');
  }

  #append(record: WorkbenchDownloadApprovalRecord, now: number): void {
    const next = [...this.#records, record];
    while (next.length > this.#maxRecords) {
      const index = next.findIndex((entry) => {
        const state = resolveWorkbenchDownloadApprovalState(entry, now);
        return state === 'rejected' || state === 'consumed' || state === 'expired';
      });
      next.splice(index >= 0 ? index : 0, 1);
    }
    this.#records = Object.freeze(next);
    this.#save();
  }

  /**
   * Open the approval of one download on behalf of `actor`, or reuse the live
   * pending or approved approval that actor already holds for the same kind
   * and fingerprint. Reusing keeps repeated requests (a page reload, for
   * example) from flooding the table with duplicates.
   */
  request(input: WorkbenchDownloadApprovalRequest): WorkbenchDownloadApproval {
    const now = this.#now();
    const existing = this.#records.find((entry) => {
      if (
        entry.kind !== input.kind ||
        entry.fingerprint !== input.fingerprint ||
        entry.requestedBy !== input.actor
      ) {
        return false;
      }
      const state = resolveWorkbenchDownloadApprovalState(entry, now);
      return state === 'pending' || state === 'approved';
    });
    if (existing !== undefined) return formatWorkbenchDownloadApproval(existing, now);
    const policy = workbenchDownloadApprovalPolicyFor(this.#settings.policies, input.kind);
    const ttlMs = policy === null ? this.#settings.ttlMs : policy.ttlMs;
    const requiredApprovals =
      policy === null ? this.#settings.requiredApprovals : policy.requiredApprovals;
    const record: WorkbenchDownloadApprovalRecord = Object.freeze({
      approvalId: this.#allocateId(),
      kind: input.kind,
      fingerprint: input.fingerprint,
      subject: input.subject,
      requestedBy: input.actor,
      requestedAt: now,
      expiresAt: now + ttlMs,
      requiredApprovals,
      state: 'pending',
      decidedBy: null,
      decidedAt: null,
      reason: null,
      decisions: Object.freeze([]),
      consumedAt: null,
    });
    this.#append(record, now);
    return formatWorkbenchDownloadApproval(record, now);
  }

  /**
   * Approve or reject one approval on behalf of `actor`. Each distinct
   * approver records at most one decision: repeating the same decision is an
   * idempotent duplicate while the approval is still pending, and reversing it
   * is a conflict. An approval stays pending until the configured number of
   * distinct approvals is reached; the first rejection rejects it at once.
   * Deciding a consumed or expired approval and self-approval raise
   * `E_VIEW_CONFLICT` or `E_VIEW_FORBIDDEN`. An unknown identifier raises
   * `E_VIEW_NOT_FOUND`.
   */
  decide(
    approvalId: string,
    decision: WorkbenchDownloadApprovalDecision,
    reason: string | null,
    actor: string,
  ): WorkbenchDownloadApproval {
    const index = this.#records.findIndex((entry) => entry.approvalId === approvalId);
    if (index < 0) {
      throw new NovaError('E_VIEW_NOT_FOUND', `download approval ${approvalId} was not found`);
    }
    const record = this.#records[index]!;
    const now = this.#now();
    const state = resolveWorkbenchDownloadApprovalState(record, now);
    if (state === 'expired') {
      throw new NovaError('E_VIEW_CONFLICT', `download approval ${approvalId} has expired`);
    }
    if (state === 'consumed') {
      throw new NovaError('E_VIEW_CONFLICT', `download approval ${approvalId} was already used`);
    }
    const target = decision === 'approve' ? 'approved' : 'rejected';
    if (state === target) return formatWorkbenchDownloadApproval(record, now);
    if (state !== 'pending') {
      throw new NovaError(
        'E_VIEW_CONFLICT',
        `download approval ${approvalId} is already ${state}`,
      );
    }
    const policy = workbenchDownloadApprovalPolicyFor(this.#settings.policies, record.kind);
    if (
      !(policy === null ? this.#settings.allowSelfApproval : policy.allowSelfApproval) &&
      actor === record.requestedBy
    ) {
      throw new NovaError(
        'E_VIEW_FORBIDDEN',
        `download approval ${approvalId} cannot be decided by its requester`,
      );
    }
    const previous = record.decisions.find((entry) => entry.actor === actor);
    if (previous !== undefined) {
      if (previous.decision === decision) return formatWorkbenchDownloadApproval(record, now);
      throw new NovaError(
        'E_VIEW_CONFLICT',
        `download approval ${approvalId} was already approved by ${actor}`,
      );
    }
    const recorded: WorkbenchDownloadApprovalDecisionEntry = Object.freeze({
      actor,
      decision,
      reason,
      at: now,
    });
    const decisions = Object.freeze([...record.decisions, recorded]);
    const approvals = decisions.filter((entry) => entry.decision === 'approve').length;
    let updated: WorkbenchDownloadApprovalRecord;
    if (decision === 'reject') {
      updated = Object.freeze({
        ...record,
        state: 'rejected',
        decidedBy: actor,
        decidedAt: now,
        reason,
        decisions,
      });
    } else if (approvals >= record.requiredApprovals) {
      updated = Object.freeze({
        ...record,
        state: 'approved',
        decidedBy: actor,
        decidedAt: now,
        reason,
        decisions,
      });
    } else {
      updated = Object.freeze({ ...record, decisions });
    }
    this.#records = Object.freeze(
      this.#records.map((entry, position) => (position === index ? updated : entry)),
    );
    this.#save();
    return formatWorkbenchDownloadApproval(updated, now);
  }

  /**
   * Withdraw one pending approval on behalf of its requester. Only the actor
   * that opened the approval may withdraw it; any other actor raises
   * `E_VIEW_FORBIDDEN` for every record state. Repeating a withdrawal is
   * idempotent and keeps the first withdrawal time and reason, while
   * withdrawing an expired, approved, rejected or consumed approval raises
   * `E_VIEW_CONFLICT`; an unknown identifier raises `E_VIEW_NOT_FOUND`.
   */
  withdraw(approvalId: string, reason: string | null, actor: string): WorkbenchDownloadApproval {
    const index = this.#records.findIndex((entry) => entry.approvalId === approvalId);
    if (index < 0) {
      throw new NovaError('E_VIEW_NOT_FOUND', `download approval ${approvalId} was not found`);
    }
    const record = this.#records[index]!;
    if (actor !== record.requestedBy) {
      throw new NovaError(
        'E_VIEW_FORBIDDEN',
        `download approval ${approvalId} can only be withdrawn by its requester`,
      );
    }
    const now = this.#now();
    const state = resolveWorkbenchDownloadApprovalState(record, now);
    if (state === 'expired') {
      throw new NovaError('E_VIEW_CONFLICT', `download approval ${approvalId} has expired`);
    }
    if (state === 'consumed') {
      throw new NovaError('E_VIEW_CONFLICT', `download approval ${approvalId} was already used`);
    }
    if (state === 'withdrawn') return formatWorkbenchDownloadApproval(record, now);
    if (state !== 'pending') {
      throw new NovaError(
        'E_VIEW_CONFLICT',
        `download approval ${approvalId} is already ${state}`,
      );
    }
    const updated: WorkbenchDownloadApprovalRecord = Object.freeze({
      ...record,
      state: 'withdrawn',
      decidedBy: actor,
      decidedAt: now,
      reason,
    });
    this.#records = Object.freeze(
      this.#records.map((entry, position) => (position === index ? updated : entry)),
    );
    this.#save();
    return formatWorkbenchDownloadApproval(updated, now);
  }

  /**
   * Redeem one approved approval for the download it authorizes, consuming it
   * so it can never authorize a second download. A different kind or
   * fingerprint, an expired, consumed, pending, withdrawn or rejected approval
   * raises `E_VIEW_CONFLICT` or `E_VIEW_FORBIDDEN`; an unknown identifier
   * raises `E_VIEW_NOT_FOUND`.
   */
  authorize(
    approvalId: string,
    kind: WorkbenchDownloadApprovalKind,
    fingerprint: string,
  ): WorkbenchDownloadApproval {
    const index = this.#records.findIndex((entry) => entry.approvalId === approvalId);
    if (index < 0) {
      throw new NovaError('E_VIEW_NOT_FOUND', `download approval ${approvalId} was not found`);
    }
    const record = this.#records[index]!;
    const now = this.#now();
    if (record.kind !== kind || record.fingerprint !== fingerprint) {
      throw new NovaError(
        'E_VIEW_CONFLICT',
        `download approval ${approvalId} does not authorize this download`,
      );
    }
    const state = resolveWorkbenchDownloadApprovalState(record, now);
    if (state === 'pending') {
      throw new NovaError('E_VIEW_FORBIDDEN', `download approval ${approvalId} is still pending`);
    }
    if (state === 'rejected') {
      throw new NovaError('E_VIEW_FORBIDDEN', `download approval ${approvalId} was rejected`);
    }
    if (state === 'withdrawn') {
      throw new NovaError('E_VIEW_FORBIDDEN', `download approval ${approvalId} was withdrawn`);
    }
    if (state === 'expired') {
      throw new NovaError('E_VIEW_CONFLICT', `download approval ${approvalId} has expired`);
    }
    if (state === 'consumed') {
      throw new NovaError('E_VIEW_CONFLICT', `download approval ${approvalId} was already used`);
    }
    const updated: WorkbenchDownloadApprovalRecord = Object.freeze({
      ...record,
      state: 'consumed',
      consumedAt: now,
    });
    this.#records = Object.freeze(
      this.#records.map((entry, position) => (position === index ? updated : entry)),
    );
    this.#save();
    return formatWorkbenchDownloadApproval(updated, now);
  }

  /** Return every retained approval, most recent first. */
  list(): readonly WorkbenchDownloadApproval[] {
    const now = this.#now();
    return Object.freeze(
      [...this.#records].reverse().map((entry) => formatWorkbenchDownloadApproval(entry, now)),
    );
  }

  /** Return the retained approval of one identifier, or `null`. */
  get(approvalId: string): WorkbenchDownloadApprovalRecord | null {
    return this.#records.find((entry) => entry.approvalId === approvalId) ?? null;
  }

  /** Number of approvals currently retained. */
  get size(): number {
    return this.#records.length;
  }
}

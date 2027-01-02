import { createHash } from 'node:crypto';

export const DVS_CONNECTOR_AUDIT_ACTIONS = ['register', 'update', 'remove'] as const;
export type DvsConnectorAuditAction = (typeof DVS_CONNECTOR_AUDIT_ACTIONS)[number];

export const MAX_DVS_CONNECTOR_AUDIT = 512;
export const MIN_DVS_CONNECTOR_AUDIT_CAPACITY = 1;
export const DEFAULT_DVS_CONNECTOR_AUDIT_LIMIT = 100;
export const MAX_DVS_CONNECTOR_AUDIT_LIMIT = 200;
export const DVS_CONNECTOR_AUDIT_GENESIS = '0'.repeat(64);
export const DVS_CONNECTOR_AUDIT_FORMATS = ['json', 'jsonl'] as const;
export type DvsConnectorAuditFormat = (typeof DVS_CONNECTOR_AUDIT_FORMATS)[number];
export const DVS_CONNECTOR_AUDIT_DIGEST_PATTERN = /^[0-9a-f]{64}$/;

/** Subject of one connector mutation recorded in the audit chain. */
export interface DvsConnectorAuditSubject {
  readonly id: string;
  readonly kind: string;
  readonly location: string;
  readonly credentialsRef: string | null;
  readonly priority: number;
  /** Pull approval policy fields are digested when the registry provides them. */
  readonly pullApproval?: 'none' | 'required';
  readonly pullApprovalQuorum?: number | null;
  readonly pullApprovalApprovers?: readonly string[] | null;
  readonly pullApprovalTtlMs?: number | null;
}

/** Chain link identifying the newest audit entry, including trimmed entries. */
export interface DvsConnectorAuditAnchor {
  readonly seq: number;
  readonly hash: string;
}

/** One hash-chained connector registry mutation. */
export interface DvsConnectorAuditEntry {
  readonly seq: number;
  readonly at: number;
  readonly action: DvsConnectorAuditAction;
  readonly connectorId: string;
  readonly connectorKind: string;
  readonly digest: string;
  readonly prev: string;
  readonly hash: string;
}

/**
 * Persisted audit chain: the retained entries plus the anchor of the trimmed
 * prefix so verification can resume at the first retained entry.
 */
export interface DvsConnectorAuditLog {
  readonly anchor: DvsConnectorAuditAnchor | null;
  readonly entries: readonly DvsConnectorAuditEntry[];
  /** False when a stored snapshot carried no usable audit log. */
  readonly intact: boolean;
}

/** Closed query for the connector audit trail listing route. */
export interface DvsConnectorAuditQuery {
  readonly action?: DvsConnectorAuditAction;
  readonly connectorId?: string;
  readonly after?: number;
  readonly limit?: number;
}

/** One page of connector audit entries; `matched` counts entries past the cursor. */
export interface DvsConnectorAuditPage {
  readonly entries: readonly DvsConnectorAuditEntry[];
  readonly nextAfter: number | null;
  readonly matched: number;
  readonly head: DvsConnectorAuditAnchor | null;
  readonly anchor: DvsConnectorAuditAnchor | null;
  readonly intact: boolean;
}

/** Result of recomputing one audit chain segment from its optional anchor. */
export interface DvsConnectorAuditVerification {
  readonly valid: boolean;
  readonly checked: number;
  readonly head: DvsConnectorAuditAnchor | null;
  readonly anchor: DvsConnectorAuditAnchor | null;
  readonly brokenAt: number | null;
  readonly reason: string | null;
}

export interface CreateDvsConnectorAuditOptions {
  readonly now?: () => number;
  readonly capacity?: number;
  /** Stored audit log restored before any mutation is recorded. */
  readonly snapshot?: unknown;
}

export interface DvsConnectorAuditLogHandle {
  append(action: DvsConnectorAuditAction, subject: DvsConnectorAuditSubject): DvsConnectorAuditEntry;
  page(query?: DvsConnectorAuditQuery): DvsConnectorAuditPage;
  verify(): DvsConnectorAuditVerification;
  snapshot(): DvsConnectorAuditLog;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Deterministic canonical JSON (sorted object keys) used for every digest. */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function isAction(value: unknown): value is DvsConnectorAuditAction {
  return typeof value === 'string' && (DVS_CONNECTOR_AUDIT_ACTIONS as readonly string[]).includes(value);
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && DVS_CONNECTOR_AUDIT_DIGEST_PATTERN.test(value);
}

/** Digest of the mutated connector registration stored in place of its body. */
export function dvsConnectorAuditDigest(subject: DvsConnectorAuditSubject): string {
  return sha256(canonicalJson(subject));
}

/** Digest chaining one entry to its predecessor and to its mutated subject. */
export function dvsConnectorAuditEntryHash(entry: Omit<DvsConnectorAuditEntry, 'hash'>): string {
  return sha256(canonicalJson(entry));
}

function cloneEntry(entry: DvsConnectorAuditEntry): DvsConnectorAuditEntry {
  return Object.freeze({ ...entry });
}

function cloneAnchor(anchor: DvsConnectorAuditAnchor | null): DvsConnectorAuditAnchor | null {
  return anchor === null ? null : Object.freeze({ ...anchor });
}

function emptyLog(intact = true): DvsConnectorAuditLog {
  return Object.freeze({ anchor: null, entries: Object.freeze([]), intact });
}

function parseStoredAnchor(value: unknown): DvsConnectorAuditAnchor | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const seq = value['seq'];
  const hash = value['hash'];
  if (!isPositiveInteger(seq) || !isHash(hash)) return undefined;
  return Object.freeze({ seq, hash });
}

function parseStoredEntry(value: unknown): DvsConnectorAuditEntry | null {
  if (!isRecord(value)) return null;
  const seq = value['seq'];
  const at = value['at'];
  const action = value['action'];
  const connectorId = value['connectorId'];
  const connectorKind = value['connectorKind'];
  const digest = value['digest'];
  const prev = value['prev'];
  const hash = value['hash'];
  if (!isPositiveInteger(seq) || !isTimestamp(at) || !isAction(action)) return null;
  if (typeof connectorId !== 'string' || connectorId.length === 0) return null;
  if (typeof connectorKind !== 'string' || connectorKind.length === 0) return null;
  if (!isHash(digest) || !isHash(prev) || !isHash(hash)) return null;
  return Object.freeze({ seq, at, action, connectorId, connectorKind, digest, prev, hash });
}

function parseStoredLog(value: unknown): DvsConnectorAuditLog {
  const broken = (): DvsConnectorAuditLog =>
    Object.freeze({ anchor: null, entries: Object.freeze([]), intact: false });
  if (!isRecord(value)) return broken();
  const anchor = parseStoredAnchor(value['anchor']);
  if (anchor === undefined) return broken();
  const raw = value['entries'];
  if (!Array.isArray(raw) || raw.length > MAX_DVS_CONNECTOR_AUDIT) return broken();
  const entries: DvsConnectorAuditEntry[] = [];
  for (const item of raw) {
    const entry = parseStoredEntry(item);
    if (entry === null) return broken();
    entries.push(entry);
  }
  return Object.freeze({
    anchor,
    entries: Object.freeze(entries),
    intact: value['intact'] !== false,
  });
}

function failure(
  checked: number,
  head: DvsConnectorAuditAnchor | null,
  anchor: DvsConnectorAuditAnchor | null,
  brokenAt: number,
  reason: string,
): DvsConnectorAuditVerification {
  return Object.freeze({ valid: false, checked, head, anchor, brokenAt, reason });
}

/**
 * Verify one audit chain segment against its optional trimmed-prefix anchor.
 * The first checked entry must continue at anchor.seq + 1 and chain from
 * anchor.hash (or from the genesis digest when no anchor exists).
 */
export function verifyDvsConnectorAudit(
  entries: readonly DvsConnectorAuditEntry[],
  anchor: DvsConnectorAuditAnchor | null = null,
): DvsConnectorAuditVerification {
  let previous = anchor === null ? DVS_CONNECTOR_AUDIT_GENESIS : anchor.hash;
  let expectedSeq = anchor === null ? 1 : anchor.seq + 1;
  let head: DvsConnectorAuditAnchor | null = anchor === null ? null : Object.freeze({ ...anchor });
  let checked = 0;
  for (const entry of entries) {
    checked += 1;
    if (entry.seq !== expectedSeq) {
      return failure(checked, head, anchor, entry.seq, 'audit sequence gap');
    }
    if (entry.prev !== previous) {
      return failure(checked, head, anchor, entry.seq, 'previous digest mismatch');
    }
    if (
      dvsConnectorAuditEntryHash({
        seq: entry.seq,
        at: entry.at,
        action: entry.action,
        connectorId: entry.connectorId,
        connectorKind: entry.connectorKind,
        digest: entry.digest,
        prev: entry.prev,
      }) !== entry.hash
    ) {
      return failure(checked, head, anchor, entry.seq, 'digest mismatch');
    }
    previous = entry.hash;
    expectedSeq += 1;
    head = Object.freeze({ seq: entry.seq, hash: entry.hash });
  }
  return Object.freeze({ valid: true, checked, head, anchor, brokenAt: null, reason: null });
}

/** Render audit entries as newline-delimited JSON, one complete entry per line. */
export function formatDvsConnectorAuditJsonl(entries: readonly DvsConnectorAuditEntry[]): string {
  if (entries.length === 0) return '';
  return `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`;
}

function normalizeCapacity(capacity: number | undefined): number {
  if (capacity === undefined) return MAX_DVS_CONNECTOR_AUDIT;
  if (
    !Number.isInteger(capacity) ||
    capacity < MIN_DVS_CONNECTOR_AUDIT_CAPACITY ||
    capacity > MAX_DVS_CONNECTOR_AUDIT
  ) {
    return MAX_DVS_CONNECTOR_AUDIT;
  }
  return capacity;
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_DVS_CONNECTOR_AUDIT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_DVS_CONNECTOR_AUDIT_LIMIT) {
    return DEFAULT_DVS_CONNECTOR_AUDIT_LIMIT;
  }
  return limit;
}

export function createDvsConnectorAuditLog(
  options: CreateDvsConnectorAuditOptions = {},
): DvsConnectorAuditLogHandle {
  const now = options.now ?? ((): number => Date.now());
  const capacity = normalizeCapacity(options.capacity);
  const restored = options.snapshot === undefined ? emptyLog() : parseStoredLog(options.snapshot);
  const entries: DvsConnectorAuditEntry[] = [...restored.entries];
  let anchor: DvsConnectorAuditAnchor | null = cloneAnchor(restored.anchor);
  const intact = restored.intact;
  let nextSeq =
    entries.length > 0 ? (entries[entries.length - 1] as DvsConnectorAuditEntry).seq + 1 : anchor === null ? 1 : anchor.seq + 1;

  const head = (): DvsConnectorAuditAnchor | null => {
    const last = entries[entries.length - 1];
    if (last !== undefined) return Object.freeze({ seq: last.seq, hash: last.hash });
    return cloneAnchor(anchor);
  };

  const snapshot = (): DvsConnectorAuditLog =>
    Object.freeze({
      anchor: cloneAnchor(anchor),
      entries: Object.freeze(entries.map(cloneEntry)),
      intact,
    });

  return {
    append(action, subject) {
      const body: Omit<DvsConnectorAuditEntry, 'hash'> = {
        seq: nextSeq,
        at: now(),
        action,
        connectorId: subject.id,
        connectorKind: subject.kind,
        digest: dvsConnectorAuditDigest(subject),
        prev:
          entries[entries.length - 1]?.hash ??
          (anchor === null ? DVS_CONNECTOR_AUDIT_GENESIS : anchor.hash),
      };
      const entry: DvsConnectorAuditEntry = Object.freeze({
        ...body,
        hash: dvsConnectorAuditEntryHash(body),
      });
      entries.push(entry);
      nextSeq += 1;
      while (entries.length > capacity) {
        const trimmed = entries.shift() as DvsConnectorAuditEntry;
        anchor = Object.freeze({ seq: trimmed.seq, hash: trimmed.hash });
      }
      return cloneEntry(entry);
    },
    page(query = {}) {
      const after = query.after ?? 0;
      const limit = normalizeLimit(query.limit);
      const matched = entries.filter(
        (entry) =>
          entry.seq > after &&
          (query.action === undefined || entry.action === query.action) &&
          (query.connectorId === undefined || entry.connectorId === query.connectorId),
      );
      const pageEntries = matched.slice(0, limit);
      return Object.freeze({
        entries: Object.freeze(pageEntries.map(cloneEntry)),
        nextAfter: matched.length > pageEntries.length ? pageEntries[pageEntries.length - 1]!.seq : null,
        matched: matched.length,
        head: head(),
        anchor: cloneAnchor(anchor),
        intact,
      });
    },
    verify() {
      const verification = verifyDvsConnectorAudit(entries, anchor);
      if (intact) return verification;
      return Object.freeze({
        ...verification,
        valid: false,
        reason: 'audit log was missing or malformed in the stored snapshot',
      });
    },
    snapshot,
  };
}

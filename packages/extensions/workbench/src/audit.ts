import { createHash } from 'node:crypto';
import type {
  JsonValue,
  ReplayTrailEntry,
  WorkbenchAuditEntry,
  WorkbenchAuditVerification,
  WorkbenchReplayResult,
} from '@agentix-e/novadb-specs';
import { isPlainObject } from './support/primitives.ts';
import { NovaError } from './errors.ts';
import {
  workbenchStateCorrupt,
  workbenchStateCount,
  workbenchStateText,
} from './state.ts';

export const AUDIT_GENESIS = '0000000000000000000000000000000000000000000000000000000000000000';
const AUDIT_ENTRY_KEYS = new Set(['seq', 'tick', 'op', 'target', 'subject', 'roles', 'digest', 'prev', 'hash']);
const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface AuditAppendInput {
  readonly tick: number;
  readonly op: string;
  readonly target: string;
  readonly subject?: string;
  readonly roles?: readonly string[];
  readonly result: JsonValue;
}

type AuditBody = Omit<WorkbenchAuditEntry, 'hash'>;

/** Deterministic canonical JSON (sorted object keys) used for every digest. */
export function canonicalJson(value: JsonValue): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key] as JsonValue)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Digest of an operation result; audit entries store this digest, never the result. */
export function digestResult(result: JsonValue): string {
  return sha256(canonicalJson(result));
}

function hashBody(body: AuditBody): string {
  return sha256(canonicalJson(body as unknown as JsonValue));
}

function cloneEntry(entry: WorkbenchAuditEntry): WorkbenchAuditEntry {
  return { ...entry, roles: [...entry.roles] };
}

/**
 * Verify the hash chain: dense sequence numbers from 1, `prev` chaining to the
 * previous entry hash and each entry hash recomputed from its recorded fields.
 * Returns the first broken position (1-based) when the chain does not hold.
 */
export function verifyAuditChain(entries: readonly WorkbenchAuditEntry[]): WorkbenchAuditVerification {
  let previous = AUDIT_GENESIS;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    const body: AuditBody = {
      seq: entry.seq,
      tick: entry.tick,
      op: entry.op,
      target: entry.target,
      ...(entry.subject === undefined ? {} : { subject: entry.subject }),
      roles: entry.roles,
      digest: entry.digest,
      prev: entry.prev,
    };
    const valid =
      entry.seq === index + 1 &&
      entry.prev === previous &&
      Array.isArray(entry.roles) &&
      entry.hash === hashBody(body);
    if (!valid) return { ok: false, brokenAt: index + 1 };
    previous = entry.hash;
  }
  return { ok: true };
}

/**
 * Recompute every recorded operation with the supplied handler and compare each
 * result digest. A broken chain refuses before running any handler; a digest
 * mismatch names the first diverging sequence number.
 */
export function replayAudit(
  entries: readonly WorkbenchAuditEntry[],
  handler: (entry: WorkbenchAuditEntry) => JsonValue,
): WorkbenchReplayResult {
  const verification = verifyAuditChain(entries);
  if (!verification.ok) {
    throw new NovaError('E_AUDIT_CHAIN_BROKEN', `audit chain is broken at position ${verification.brokenAt}`, {
      brokenAt: verification.brokenAt,
    });
  }
  const trail: ReplayTrailEntry[] = [];
  for (const entry of entries) {
    let actual: string;
    try {
      actual = digestResult(handler(cloneEntry(entry)));
    } catch (error) {
      if (error instanceof NovaError && error.code === 'E_AUDIT_UNKNOWN_OP') throw error;
      throw new NovaError('E_REPLAY_DIVERGED', `replay failed at seq ${entry.seq}: ${(error as Error).message}`, {
        seq: entry.seq,
        expected: entry.digest,
        actual: null,
      });
    }
    if (actual !== entry.digest) {
      throw new NovaError('E_REPLAY_DIVERGED', `replay diverged at seq ${entry.seq}`, {
        seq: entry.seq,
        expected: entry.digest,
        actual,
      });
    }
    trail.push({ seq: entry.seq, tick: entry.tick, op: entry.op, target: entry.target, digest: actual });
  }
  return { ok: true, applied: trail.length, trail, head: entries.at(-1)?.hash ?? AUDIT_GENESIS };
}

/** Per-session hash-chained audit log; ticks are logical and caller-supplied. */
export class WorkbenchAuditLog {
  readonly #entries: WorkbenchAuditEntry[] = [];

  get length(): number {
    return this.#entries.length;
  }

  get head(): string {
    return this.#entries.at(-1)?.hash ?? AUDIT_GENESIS;
  }

  entries(): readonly WorkbenchAuditEntry[] {
    return this.#entries.map(cloneEntry);
  }

  append(input: AuditAppendInput): WorkbenchAuditEntry {
    if (!Number.isInteger(input.tick) || input.tick < 0) {
      throw new NovaError('E_VIEW_BAD_INPUT', 'audit tick must be a non-negative integer');
    }
    if (input.op.length === 0 || input.target.length === 0) {
      throw new NovaError('E_VIEW_BAD_INPUT', 'audit op and target must be non-empty');
    }
    const body: AuditBody = {
      seq: this.#entries.length + 1,
      tick: input.tick,
      op: input.op,
      target: input.target,
      ...(input.subject === undefined ? {} : { subject: input.subject }),
      roles: [...(input.roles ?? [])],
      digest: digestResult(input.result),
      prev: this.head,
    };
    const entry: WorkbenchAuditEntry = { ...body, hash: hashBody(body) };
    this.#entries.push(entry);
    return cloneEntry(entry);
  }

  exportState(): readonly WorkbenchAuditEntry[] {
    return this.entries();
  }

  verify(): WorkbenchAuditVerification {
    return verifyAuditChain(this.#entries);
  }

  restoreState(value: unknown): void {
    if (!Array.isArray(value)) throw workbenchStateCorrupt('audit must be an array');
    const parsed: WorkbenchAuditEntry[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const field = `audit[${index}]`;
      const raw = value[index];
      if (!isPlainObject(raw)) throw workbenchStateCorrupt(`${field} must be an object`);
      for (const key of Object.keys(raw)) {
        if (!AUDIT_ENTRY_KEYS.has(key)) throw workbenchStateCorrupt(`unknown ${field} key ${key}`);
      }
      const seq = workbenchStateCount(raw.seq, `${field}.seq`);
      if (seq !== index + 1) throw workbenchStateCorrupt(`${field}.seq must be ${index + 1}`);
      const tick = workbenchStateCount(raw.tick, `${field}.tick`);
      const op = workbenchStateText(raw.op, `${field}.op`);
      const target = workbenchStateText(raw.target, `${field}.target`);
      const subject =
        raw.subject === undefined ? undefined : workbenchStateText(raw.subject, `${field}.subject`);
      if (!Array.isArray(raw.roles) || raw.roles.some((role) => typeof role !== 'string')) {
        throw workbenchStateCorrupt(`${field}.roles must be an array of strings`);
      }
      const digest = workbenchStateText(raw.digest, `${field}.digest`);
      const prev = workbenchStateText(raw.prev, `${field}.prev`);
      const hash = workbenchStateText(raw.hash, `${field}.hash`);
      for (const [name, text] of [
        ['digest', digest],
        ['prev', prev],
        ['hash', hash],
      ] as const) {
        if (!SHA256_HEX.test(text)) {
          throw workbenchStateCorrupt(`${field}.${name} must be a sha256 hex digest`);
        }
      }
      parsed.push({
        seq,
        tick,
        op,
        target,
        ...(subject === undefined ? {} : { subject }),
        roles: [...(raw.roles as string[])],
        digest,
        prev,
        hash,
      });
    }
    const verification = verifyAuditChain(parsed);
    if (!verification.ok) {
      throw workbenchStateCorrupt(`audit chain is broken at position ${verification.brokenAt}`);
    }
    this.#entries.length = 0;
    this.#entries.push(...parsed);
  }
}

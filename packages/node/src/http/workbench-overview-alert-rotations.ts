/**
 * Persisted previous HMAC signing secrets retained during receiver
 * signing-secret rotation windows.
 *
 * One atomically replaced schema 1 document (`0600`) under `dataDir` holds
 * at most one entry per receiver: the replaced secret and the epoch
 * millisecond instant at which it stops being accepted. Expired entries are
 * pruned whenever the store is read or mutated and the pruned document is
 * rewritten. Malformed or unreadable documents load as an empty rotation
 * table. Persistence is best effort: a failed write leaves the in-memory
 * table intact.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS,
  isWorkbenchOverviewAlertReceiverName,
} from '@agentix-e/novadb-extension-workbench';
import { isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';
import type { WorkbenchOverviewAlertSecretRotation } from './workbench-overview-alert-outbox.ts';

/** File inside `dataDir` holding previous signing secrets during rotation windows. */
export const WORKBENCH_OVERVIEW_ALERT_ROTATIONS_FILE = 'workbench-overview-alert-rotations.json';

/** Schema version written to the rotation document. */
export const WORKBENCH_OVERVIEW_ALERT_ROTATIONS_SCHEMA = 1;

/** Largest previous signing secret accepted in a rotation entry. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_ROTATION_SECRET_LENGTH = 512;

const DOCUMENT_KEYS: ReadonlySet<string> = new Set(['schema', 'rotations']);
const ROTATION_KEYS: ReadonlySet<string> = new Set(['receiver', 'previousSecret', 'expiresAt']);
const WHITESPACE_PATTERN = /\s/;

/** Options accepted by {@link WorkbenchOverviewAlertSecretRotationStore}. */
export interface WorkbenchOverviewAlertSecretRotationStoreOptions {
  /** Optional document path; when set, rotations are loaded and persisted there. */
  readonly filePath?: string;
}

function parseRotationEntry(value: unknown): WorkbenchOverviewAlertSecretRotation | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!ROTATION_KEYS.has(key)) return null;
  }
  const receiver = value['receiver'];
  const previousSecret = value['previousSecret'];
  const expiresAt = value['expiresAt'];
  if (!isWorkbenchOverviewAlertReceiverName(receiver)) return null;
  if (
    typeof previousSecret !== 'string' ||
    previousSecret.length === 0 ||
    previousSecret.length > MAX_WORKBENCH_OVERVIEW_ALERT_ROTATION_SECRET_LENGTH ||
    WHITESPACE_PATTERN.test(previousSecret)
  ) {
    return null;
  }
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
    return null;
  }
  return Object.freeze({ receiver, previousSecret, expiresAt });
}

function decodeDocument(value: unknown): readonly WorkbenchOverviewAlertSecretRotation[] | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!DOCUMENT_KEYS.has(key)) return null;
  }
  if (value['schema'] !== WORKBENCH_OVERVIEW_ALERT_ROTATIONS_SCHEMA) return null;
  const raw = value['rotations'];
  if (!Array.isArray(raw) || raw.length > MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS) return null;
  const rotations: WorkbenchOverviewAlertSecretRotation[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    const rotation = parseRotationEntry(raw[index]);
    if (rotation === null) return null;
    if (seen.has(rotation.receiver)) return null;
    seen.add(rotation.receiver);
    rotations.push(rotation);
  }
  return Object.freeze(rotations);
}

/** Bounded rotation table of previous signing secrets with one JSON document. */
export class WorkbenchOverviewAlertSecretRotationStore {
  readonly #filePath: string | null;
  #rotations: readonly WorkbenchOverviewAlertSecretRotation[] = Object.freeze([]);

  constructor(options: WorkbenchOverviewAlertSecretRotationStoreOptions = {}) {
    this.#filePath = options.filePath ?? null;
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
    const decoded = decodeDocument(parsed);
    if (decoded !== null) this.#rotations = decoded;
  }

  #save(): void {
    if (this.#filePath === null) return;
    const payload = `${JSON.stringify({
      schema: WORKBENCH_OVERVIEW_ALERT_ROTATIONS_SCHEMA,
      rotations: this.#rotations,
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

  #prune(now: number): void {
    const active = this.#rotations.filter((rotation) => rotation.expiresAt > now);
    if (active.length === this.#rotations.length) return;
    this.#rotations = Object.freeze(active);
    this.#save();
  }

  /** Drop expired rotations and return the remaining frozen rotations. */
  list(now: number): readonly WorkbenchOverviewAlertSecretRotation[] {
    this.#prune(now);
    return this.#rotations;
  }

  /**
   * Store the previous signing secret of one receiver, replacing any earlier
   * rotation for the same receiver after pruning expired entries. Malformed
   * entries raise 422 `E_VIEW_BAD_INPUT`.
   */
  set(
    rotation: WorkbenchOverviewAlertSecretRotation,
    now: number,
  ): readonly WorkbenchOverviewAlertSecretRotation[] {
    const validated = parseRotationEntry(rotation);
    if (validated === null) {
      throw new NovaError('E_VIEW_BAD_INPUT', 'rotation must carry a receiver, previous secret and expiry');
    }
    this.#prune(now);
    const next = this.#rotations.filter((entry) => entry.receiver !== validated.receiver);
    next.push(validated);
    this.#rotations = Object.freeze(next);
    this.#save();
    return this.#rotations;
  }

  /** Remove the rotation of one receiver; returns whether one existed. */
  remove(receiver: string, now: number): boolean {
    this.#prune(now);
    const next = this.#rotations.filter((entry) => entry.receiver !== receiver);
    if (next.length === this.#rotations.length) return false;
    this.#rotations = Object.freeze(next);
    this.#save();
    return true;
  }
}

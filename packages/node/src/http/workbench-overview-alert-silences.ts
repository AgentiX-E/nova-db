/**
 * Persisted Workbench overview alert silences.
 *
 * One atomically replaced schema 3 document (`0600`) under `dataDir` holds
 * time-boxed silences with optional label matchers and the creating
 * principal. Schema 1 documents (no matchers) and schema 2 documents (no
 * creator) still load and are rewritten as schema 3 on the next save.
 * Malformed or unreadable documents load as an empty list, expired silences
 * are pruned whenever the store is read or mutated, duplicate identifiers
 * answer 409 `E_VIEW_ALREADY_EXISTS` and a full list answers 422
 * `E_VIEW_BAD_INPUT`. Persistence is best effort: a failed write leaves the
 * previous document untouched and is retried on the next save.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_SILENCES,
  parseWorkbenchOverviewAlertSilences,
  type WorkbenchOverviewAlertSilence,
} from '@agentix-e/novadb-extension-workbench';
import { isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';

/** File inside `dataDir` holding persisted alert silences. */
export const WORKBENCH_OVERVIEW_ALERT_SILENCES_FILE = 'workbench-overview-alert-silences.json';

/** Schema version written to the silence document. */
export const WORKBENCH_OVERVIEW_ALERT_SILENCES_SCHEMA = 3;

/** Earliest schema accepted on load and rewritten as the current schema. */
export const WORKBENCH_OVERVIEW_ALERT_SILENCES_LEGACY_SCHEMA = 1;

/** Second schema accepted on load and rewritten as the current schema. */
export const WORKBENCH_OVERVIEW_ALERT_SILENCES_SECOND_SCHEMA = 2;

const DOCUMENT_KEYS: ReadonlySet<string> = new Set(['schema', 'silences']);

/** Options accepted by {@link WorkbenchOverviewAlertSilenceStore}. */
export interface WorkbenchOverviewAlertSilenceStoreOptions {
  /** Optional document path; when set, silences are loaded and persisted there. */
  readonly filePath?: string;
}

function decodeDocument(value: unknown): readonly WorkbenchOverviewAlertSilence[] | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!DOCUMENT_KEYS.has(key)) return null;
  }
  const schema = value['schema'];
  if (
    schema !== WORKBENCH_OVERVIEW_ALERT_SILENCES_SCHEMA &&
    schema !== WORKBENCH_OVERVIEW_ALERT_SILENCES_SECOND_SCHEMA &&
    schema !== WORKBENCH_OVERVIEW_ALERT_SILENCES_LEGACY_SCHEMA
  ) {
    return null;
  }
  try {
    return parseWorkbenchOverviewAlertSilences({ silences: value['silences'] });
  } catch {
    return null;
  }
}

/** Frozen, bounded alert silences with a single JSON document. */
export class WorkbenchOverviewAlertSilenceStore {
  readonly #filePath: string | null;
  #silences: readonly WorkbenchOverviewAlertSilence[] = Object.freeze([]);

  constructor(options: WorkbenchOverviewAlertSilenceStoreOptions = {}) {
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
    if (decoded !== null) this.#silences = decoded;
  }

  #save(): void {
    if (this.#filePath === null) return;
    const payload = `${JSON.stringify({
      schema: WORKBENCH_OVERVIEW_ALERT_SILENCES_SCHEMA,
      silences: this.#silences,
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
    const active = this.#silences.filter((silence) => silence.endsAt > now);
    if (active.length === this.#silences.length) return;
    this.#silences = Object.freeze(active);
    this.#save();
  }

  /** Drop expired silences and return the remaining frozen list. */
  list(now: number): readonly WorkbenchOverviewAlertSilence[] {
    this.#prune(now);
    return this.#silences;
  }

  /**
   * Append one validated silence after pruning expired entries. Rejects a
   * duplicate identifier with 409 `E_VIEW_ALREADY_EXISTS` and a full list
   * with 422 `E_VIEW_BAD_INPUT`.
   */
  add(silence: WorkbenchOverviewAlertSilence, now: number): readonly WorkbenchOverviewAlertSilence[] {
    this.#prune(now);
    if (this.#silences.some((entry) => entry.id === silence.id)) {
      throw new NovaError('E_VIEW_ALREADY_EXISTS', `silence ${silence.id} already exists`);
    }
    if (this.#silences.length >= MAX_WORKBENCH_OVERVIEW_ALERT_SILENCES) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `at most ${MAX_WORKBENCH_OVERVIEW_ALERT_SILENCES} active silences are supported`,
      );
    }
    this.#silences = Object.freeze([...this.#silences, silence]);
    this.#save();
    return this.#silences;
  }

  /** Remove one silence by identifier; returns whether it existed. */
  remove(id: string, now: number): boolean {
    this.#prune(now);
    const next = this.#silences.filter((silence) => silence.id !== id);
    if (next.length === this.#silences.length) return false;
    this.#silences = Object.freeze(next);
    this.#save();
    return true;
  }

  /**
   * Replace one existing silence (same identifier) after pruning expired
   * entries. Returns the stored silence, or `null` when no silence carries the
   * identifier.
   */
  update(
    silence: WorkbenchOverviewAlertSilence,
    now: number,
  ): WorkbenchOverviewAlertSilence | null {
    this.#prune(now);
    const index = this.#silences.findIndex((entry) => entry.id === silence.id);
    if (index === -1) return null;
    const next = [...this.#silences];
    next[index] = silence;
    this.#silences = Object.freeze(next);
    this.#save();
    return silence;
  }
}

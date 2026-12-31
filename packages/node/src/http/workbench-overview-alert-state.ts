/**
 * Persisted Workbench overview alert lifecycle state.
 *
 * One atomically replaced JSON document under `dataDir` holds the active
 * pending/firing states of configured rules and a bounded transition log.
 * Loading validates the schema and every entry through the Workbench parser;
 * a missing, unreadable, malformed or inconsistent document loads as `null`.
 * Persistence is best effort: a failed write leaves the previous document
 * untouched and is retried on the next save.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  parseWorkbenchOverviewAlertTrackerSnapshot,
  type WorkbenchOverviewAlertTrackerSnapshot,
} from '@agentix-e/novadb-extension-workbench';
import { isPlainObject } from '../envelope.ts';

/** File inside `dataDir` holding the persisted overview alert state. */
export const WORKBENCH_OVERVIEW_ALERT_STATE_FILE = 'workbench-overview-alert-state.json';

/** Schema version written to the alert state document. */
export const WORKBENCH_OVERVIEW_ALERT_STATE_SCHEMA = 1;

const DOCUMENT_KEYS: ReadonlySet<string> = new Set(['schema', 'rules', 'history']);

/** Options accepted by {@link WorkbenchOverviewAlertStateStore}. */
export interface WorkbenchOverviewAlertStateStoreOptions {
  /** Optional document path; when set, state is loaded and persisted there. */
  readonly filePath?: string;
}

function decodeDocument(value: unknown): WorkbenchOverviewAlertTrackerSnapshot | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!DOCUMENT_KEYS.has(key)) return null;
  }
  if (value['schema'] !== WORKBENCH_OVERVIEW_ALERT_STATE_SCHEMA) return null;
  try {
    return parseWorkbenchOverviewAlertTrackerSnapshot({
      rules: value['rules'],
      history: value['history'],
    });
  } catch {
    return null;
  }
}

/** Frozen, bounded alert tracker persistence with a single JSON document. */
export class WorkbenchOverviewAlertStateStore {
  readonly #filePath: string | null;
  #lastPayload: string | null = null;

  constructor(options: WorkbenchOverviewAlertStateStoreOptions = {}) {
    this.#filePath = options.filePath ?? null;
  }

  /**
   * Load and validate the persisted snapshot. Returns `null` when no path is
   * configured, the file is absent or any part of the document is invalid.
   */
  load(): WorkbenchOverviewAlertTrackerSnapshot | null {
    if (this.#filePath === null) return null;
    let text: string;
    try {
      text = readFileSync(this.#filePath, 'utf8');
    } catch {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    return decodeDocument(parsed);
  }

  /**
   * Persist the snapshot atomically. Identical consecutive snapshots are
   * skipped; write failures are swallowed and retried on the next call.
   */
  save(snapshot: WorkbenchOverviewAlertTrackerSnapshot): void {
    if (this.#filePath === null) return;
    const payload = `${JSON.stringify({
      schema: WORKBENCH_OVERVIEW_ALERT_STATE_SCHEMA,
      rules: snapshot.rules,
      history: snapshot.history,
    })}\n`;
    if (payload === this.#lastPayload) return;
    const temporary = `${this.#filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(this.#filePath), { recursive: true });
      writeFileSync(temporary, payload, { encoding: 'utf8', mode: 0o600 });
      renameSync(temporary, this.#filePath);
      this.#lastPayload = payload;
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // A write that failed before creating the temporary file leaves nothing to remove.
      }
    }
  }
}

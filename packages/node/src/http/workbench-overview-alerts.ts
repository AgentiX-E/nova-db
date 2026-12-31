/**
 * Persisted Workbench overview alert rules.
 *
 * Rules are a small bounded list stored in one atomically replaced JSON
 * document under `dataDir`. Loading validates the schema and every rule
 * through the Workbench parser; a missing, unreadable, malformed or
 * inconsistent document loads as an empty rule set. Persistence is best
 * effort: a failed write leaves the previous document untouched.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  parseWorkbenchOverviewAlertRules,
  type WorkbenchOverviewAlertRule,
} from '@agentix-e/novadb-extension-workbench';
import { isPlainObject } from '../envelope.ts';

/** File inside `dataDir` holding the persisted overview alert rules. */
export const WORKBENCH_OVERVIEW_ALERT_RULES_FILE = 'workbench-overview-alerts.json';

/** Schema version written to the alert rule document. */
export const WORKBENCH_OVERVIEW_ALERT_RULES_SCHEMA = 1;

/** Options accepted by {@link WorkbenchOverviewAlertStore}. */
export interface WorkbenchOverviewAlertStoreOptions {
  /** Optional document path; when set, rules are loaded and persisted there. */
  readonly filePath?: string;
}

function validateStoredRules(value: unknown): readonly WorkbenchOverviewAlertRule[] | null {
  if (!isPlainObject(value) || value['schema'] !== WORKBENCH_OVERVIEW_ALERT_RULES_SCHEMA) {
    return null;
  }
  try {
    return parseWorkbenchOverviewAlertRules({ rules: value['rules'] });
  } catch {
    return null;
  }
}

/** Frozen, bounded rule set with optional single-document persistence. */
export class WorkbenchOverviewAlertStore {
  readonly #filePath: string | null;
  #rules: readonly WorkbenchOverviewAlertRule[] = Object.freeze([]);

  constructor(options: WorkbenchOverviewAlertStoreOptions = {}) {
    this.#filePath = options.filePath ?? null;
    this.#restore();
  }

  /** Number of stored rules. */
  get size(): number {
    return this.#rules.length;
  }

  /** Frozen list of stored rules in configuration order. */
  list(): readonly WorkbenchOverviewAlertRule[] {
    return this.#rules;
  }

  /**
   * Validate and replace the whole rule set, then persist it. Invalid rules
   * throw `E_VIEW_BAD_INPUT` and leave the current rules untouched.
   */
  replace(rules: readonly WorkbenchOverviewAlertRule[]): readonly WorkbenchOverviewAlertRule[] {
    const normalized = parseWorkbenchOverviewAlertRules({ rules: [...rules] });
    this.#rules = normalized;
    this.#persist();
    return normalized;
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
    const rules = validateStoredRules(parsed);
    if (rules === null) return;
    this.#rules = rules;
  }

  #persist(): void {
    if (this.#filePath === null) return;
    const temporary = `${this.#filePath}.${process.pid}.${randomUUID()}.tmp`;
    const payload = `${JSON.stringify({
      schema: WORKBENCH_OVERVIEW_ALERT_RULES_SCHEMA,
      rules: this.#rules,
    })}\n`;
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
}

/**
 * Persisted saved views for the Workbench overview history.
 *
 * One atomically replaced schema 1 document (`0600`) under `dataDir` holds
 * every saved view. A missing, unreadable, malformed or duplicate-bearing
 * document loads empty. Saving validates the view name and preset, keeps the
 * original `createdAt` when a view is overwritten and stamps `updatedAt`; a
 * full inventory raises 422 `E_VIEW_BAD_INPUT`, and a failed write raises 500
 * `E_WORKBENCH_STATE_PERSIST_FAILED` while leaving memory unchanged.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  MAX_WORKBENCH_OVERVIEW_HISTORY_VIEWS,
  MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_NAME_LENGTH,
  isWorkbenchOverviewHistoryViewName,
  parseWorkbenchOverviewHistoryView,
  parseWorkbenchOverviewHistoryViewBody,
  parseWorkbenchOverviewHistoryViews,
  type WorkbenchOverviewHistoryView,
} from '@agentix-e/novadb-extension-workbench';
import { isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';

/** File inside `dataDir` holding saved overview history views. */
export const WORKBENCH_OVERVIEW_HISTORY_VIEWS_FILE = 'workbench-overview-history-views.json';

/** Schema version written to the saved views document. */
export const WORKBENCH_OVERVIEW_HISTORY_VIEWS_SCHEMA = 1;

const DOCUMENT_KEYS: ReadonlySet<string> = new Set(['schema', 'views']);

/** Options accepted by {@link WorkbenchOverviewHistoryViewStore}. */
export interface WorkbenchOverviewHistoryViewStoreOptions {
  /** Optional document path; without it views live in memory only. */
  readonly filePath?: string | null;
}

function serializeView(view: WorkbenchOverviewHistoryView): Record<string, unknown> {
  return {
    name: view.name,
    rangeMs: view.rangeMs,
    step: view.step,
    aggregate: view.aggregate,
    limit: view.limit,
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
  };
}

function decodeDocument(value: unknown): readonly WorkbenchOverviewHistoryView[] | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!DOCUMENT_KEYS.has(key)) return null;
  }
  if (value['schema'] !== WORKBENCH_OVERVIEW_HISTORY_VIEWS_SCHEMA) return null;
  try {
    return parseWorkbenchOverviewHistoryViews(value['views']);
  } catch {
    return null;
  }
}

/** Saved overview history views with one atomically replaced JSON document. */
export class WorkbenchOverviewHistoryViewStore {
  readonly #filePath: string | null;
  #views: readonly WorkbenchOverviewHistoryView[] = Object.freeze([]);

  constructor(options: WorkbenchOverviewHistoryViewStoreOptions = {}) {
    this.#filePath = options.filePath ?? null;
    const restored = this.#restore();
    if (restored !== null) this.#views = restored;
  }

  #restore(): readonly WorkbenchOverviewHistoryView[] | null {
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

  #persist(next: readonly WorkbenchOverviewHistoryView[]): void {
    if (this.#filePath === null) return;
    const payload = `${JSON.stringify({
      schema: WORKBENCH_OVERVIEW_HISTORY_VIEWS_SCHEMA,
      views: next.map(serializeView),
    })}\n`;
    const temporary = `${this.#filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(this.#filePath), { recursive: true });
      writeFileSync(temporary, payload, { encoding: 'utf8', mode: 0o600 });
      renameSync(temporary, this.#filePath);
    } catch (cause) {
      try {
        unlinkSync(temporary);
      } catch {
        // A write that failed before creating the temporary file leaves nothing to remove.
      }
      const message = (cause as Error).message;
      throw new NovaError(
        'E_WORKBENCH_STATE_PERSIST_FAILED',
        `failed to persist overview history views: ${message}`,
      );
    }
  }

  /** Frozen saved views in creation order. */
  list(): readonly WorkbenchOverviewHistoryView[] {
    return this.#views;
  }

  /**
   * Create or overwrite one named view. Missing preset fields default through
   * {@link parseWorkbenchOverviewHistoryViewBody}; an invalid name, preset or
   * a full inventory raises 422 `E_VIEW_BAD_INPUT`; a failed write raises 500
   * `E_WORKBENCH_STATE_PERSIST_FAILED` and leaves memory unchanged.
   */
  save(name: string, value: unknown, now: number): WorkbenchOverviewHistoryView {
    if (!isWorkbenchOverviewHistoryViewName(name)) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `name must be a non-empty string of at most ${MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_NAME_LENGTH} printable characters without surrounding whitespace`,
      );
    }
    const preset = parseWorkbenchOverviewHistoryViewBody(value, 'body');
    const index = this.#views.findIndex((view) => view.name === name);
    if (index === -1 && this.#views.length >= MAX_WORKBENCH_OVERVIEW_HISTORY_VIEWS) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `at most ${MAX_WORKBENCH_OVERVIEW_HISTORY_VIEWS} overview history views are supported`,
      );
    }
    const createdAt = index === -1 ? now : this.#views[index]!.createdAt;
    const view = parseWorkbenchOverviewHistoryView(
      {
        name,
        rangeMs: preset.rangeMs,
        step: preset.step,
        aggregate: preset.aggregate,
        limit: preset.limit,
        createdAt,
        updatedAt: now,
      },
      'view',
    );
    const next = [...this.#views];
    if (index === -1) next.push(view);
    else next[index] = view;
    const frozen = Object.freeze(next);
    this.#persist(frozen);
    this.#views = frozen;
    return view;
  }

  /** Remove one saved view by name; returns whether it existed. */
  remove(name: string): boolean {
    const next = this.#views.filter((view) => view.name !== name);
    if (next.length === this.#views.length) return false;
    const frozen = Object.freeze(next);
    this.#persist(frozen);
    this.#views = frozen;
    return true;
  }
}

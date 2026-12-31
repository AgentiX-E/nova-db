/**
 * Persisted saved views for the Workbench overview history.
 *
 * One atomically replaced schema 1 document (`0600`) under `dataDir` holds
 * every saved view. A missing, unreadable, malformed or duplicate-bearing
 * document loads empty. Saving validates the view name, preset and
 * visibility, keeps the original `createdAt` and owner when a view is
 * overwritten and stamps `updatedAt`; private views belong to the acting
 * principal, a full inventory raises 422 `E_VIEW_BAD_INPUT`, attempts to
 * overwrite or remove another principal's private view (or to take over a
 * shared view owned by someone else as private) raise 403 `E_VIEW_FORBIDDEN`,
 * and a failed write raises 500 `E_WORKBENCH_STATE_PERSIST_FAILED` while
 * leaving memory unchanged.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  MAX_WORKBENCH_OVERVIEW_HISTORY_VIEWS,
  MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_NAME_LENGTH,
  MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_OWNER_LENGTH,
  isWorkbenchOverviewHistoryViewName,
  isWorkbenchOverviewHistoryViewOwner,
  parseWorkbenchOverviewHistoryView,
  parseWorkbenchOverviewHistoryViewSave,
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
    owner: view.owner,
    visibility: view.visibility,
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
   * Create or overwrite one named view on behalf of `actor`. Missing preset
   * fields default through {@link parseWorkbenchOverviewHistoryViewSave};
   * missing `visibility` defaults to `shared`. Private views require an
   * authenticated actor and belong to it; another principal's private view
   * cannot be overwritten, and a shared view owned by another principal
   * cannot be turned into a private view. An invalid name, preset or
   * visibility, an anonymous private save or a full inventory raises 422
   * `E_VIEW_BAD_INPUT`; unauthorized overwrites raise 403 `E_VIEW_FORBIDDEN`;
   * a failed write raises 500 `E_WORKBENCH_STATE_PERSIST_FAILED` and leaves
   * memory unchanged.
   */
  save(name: string, value: unknown, now: number, actor = ''): WorkbenchOverviewHistoryView {
    if (!isWorkbenchOverviewHistoryViewName(name)) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `name must be a non-empty string of at most ${MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_NAME_LENGTH} printable characters without surrounding whitespace`,
      );
    }
    if (!isWorkbenchOverviewHistoryViewOwner(actor)) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `actor must be a string of at most ${MAX_WORKBENCH_OVERVIEW_HISTORY_VIEW_OWNER_LENGTH} printable characters without surrounding whitespace`,
      );
    }
    const save = parseWorkbenchOverviewHistoryViewSave(value, 'body');
    if (save.visibility === 'private' && actor === '') {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        'private history views require an authenticated principal',
      );
    }
    const index = this.#views.findIndex((view) => view.name === name);
    const existing = index === -1 ? undefined : this.#views[index]!;
    if (existing !== undefined && existing.visibility === 'private' && existing.owner !== actor) {
      throw new NovaError('E_VIEW_FORBIDDEN', `overview history view ${name} is private`, {
        name,
      });
    }
    const visibility =
      save.visibility ?? (existing === undefined ? 'shared' : existing.visibility);
    if (
      existing !== undefined &&
      visibility === 'private' &&
      existing.owner !== '' &&
      existing.owner !== actor
    ) {
      throw new NovaError(
        'E_VIEW_FORBIDDEN',
        `overview history view ${name} belongs to another principal`,
        { name },
      );
    }
    if (existing === undefined && this.#views.length >= MAX_WORKBENCH_OVERVIEW_HISTORY_VIEWS) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `at most ${MAX_WORKBENCH_OVERVIEW_HISTORY_VIEWS} overview history views are supported`,
      );
    }
    const preset = save.preset;
    const owner =
      visibility === 'private' ? actor : existing === undefined ? actor : existing.owner;
    const createdAt = existing === undefined ? now : existing.createdAt;
    const view = parseWorkbenchOverviewHistoryView(
      {
        name,
        owner,
        visibility,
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

  /**
   * Remove one saved view by name on behalf of `actor`; returns whether it
   * existed. Removing another principal's private view raises 403
   * `E_VIEW_FORBIDDEN`.
   */
  remove(name: string, actor = ''): boolean {
    const existing = this.#views.find((view) => view.name === name);
    if (existing === undefined) return false;
    if (existing.visibility === 'private' && existing.owner !== actor) {
      throw new NovaError('E_VIEW_FORBIDDEN', `overview history view ${name} is private`, {
        name,
      });
    }
    const next = this.#views.filter((view) => view.name !== name);
    const frozen = Object.freeze(next);
    this.#persist(frozen);
    this.#views = frozen;
    return true;
  }
}

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isPlainObject } from './support/primitives.ts';
import { NovaError } from './errors.ts';

export const WORKBENCH_STATE_VERSION = 2;
export const WORKBENCH_STATE_FILENAME = 'workbench-state.json';

/** Persisted workbench state: per-tenant link buses, audit chains, views and cached result sets. */
export interface PersistedWorkbenchState {
  readonly version: typeof WORKBENCH_STATE_VERSION;
  readonly tenants: Readonly<Record<string, unknown>>;
}

const SUPPORTED_STATE_VERSIONS: ReadonlySet<unknown> = new Set<number>([1, WORKBENCH_STATE_VERSION]);

export function workbenchStateCorrupt(detail: string): NovaError {
  return new NovaError('E_WORKBENCH_STATE_CORRUPT', detail);
}

export function workbenchStateRecord(value: unknown, field: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw workbenchStateCorrupt(`${field} must be an object`);
  return value;
}

export function workbenchStateCount(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw workbenchStateCorrupt(`${field} must be a non-negative integer`);
  }
  return value;
}

export function workbenchStateText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw workbenchStateCorrupt(`${field} must be a non-empty string`);
  }
  return value;
}

/**
 * Atomic JSON state file for workbench session state. Reads reject malformed
 * envelopes and writes replace the target through a temporary file in the same
 * directory so a crash never leaves a half-written state file in place.
 */
export class WorkbenchStateStore {
  readonly #enabled: boolean;
  readonly #path: string;

  constructor(options: { readonly enabled: boolean; readonly path: string }) {
    this.#enabled = options.enabled;
    this.#path = options.path;
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  get path(): string {
    return this.#path;
  }

  load(): PersistedWorkbenchState | null {
    if (!this.#enabled || !existsSync(this.#path)) return null;
    let text: string;
    try {
      text = readFileSync(this.#path, 'utf8');
    } catch (error) {
      throw workbenchStateCorrupt(`state file cannot be read: ${String(error)}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw workbenchStateCorrupt('state file is not valid JSON');
    }
    if (!isPlainObject(parsed)) throw workbenchStateCorrupt('state must be a JSON object');
    for (const key of Object.keys(parsed)) {
      if (key !== 'version' && key !== 'tenants') {
        throw workbenchStateCorrupt(`unknown state key ${key}`);
      }
    }
    if (!SUPPORTED_STATE_VERSIONS.has(parsed.version)) {
      throw workbenchStateCorrupt('state version is not supported');
    }
    const tenants = workbenchStateRecord(parsed.tenants, 'state.tenants');
    return { version: WORKBENCH_STATE_VERSION, tenants };
  }

  save(state: PersistedWorkbenchState): void {
    if (!this.#enabled) return;
    const temporary = `${this.#path}.tmp`;
    try {
      mkdirSync(dirname(this.#path), { recursive: true });
      writeFileSync(temporary, `${JSON.stringify(state)}\n`, { encoding: 'utf8', mode: 0o600 });
      renameSync(temporary, this.#path);
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch {
        // The temporary path may not exist or may itself be a directory.
      }
      throw new NovaError(
        'E_WORKBENCH_STATE_PERSIST_FAILED',
        `unable to persist workbench state: ${String(error)}`,
      );
    }
  }
}

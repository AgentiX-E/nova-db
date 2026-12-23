import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { isPlainObject } from './support/primitives.ts';
import { NovaError } from './errors.ts';

export const AI_STATE_VERSION = 1;
export const AI_STATE_FILENAME = 'ai-state.json';

/** Persisted AI state: usage ledger, embedding cache and API registrations. */
export interface PersistedAiState {
  readonly version: typeof AI_STATE_VERSION;
  readonly ledger: unknown;
  readonly cache: unknown;
  /** Optional since semantic caching shipped after the initial state format. */
  readonly semanticCache?: unknown;
  readonly providers: {
    readonly llm: readonly unknown[];
    readonly embedding: readonly unknown[];
  };
}

export function stateCorrupt(detail: string): NovaError {
  return new NovaError('E_AI_STATE_CORRUPT', detail);
}

export function stateRecord(value: unknown, field: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw stateCorrupt(`${field} must be an object`);
  return value;
}

export function stateCount(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw stateCorrupt(`${field} must be a non-negative integer`);
  }
  return value;
}

export function stateText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw stateCorrupt(`${field} must be a non-empty string`);
  }
  return value;
}

/**
 * Atomic JSON state file for the AI plane. Reads reject malformed state and
 * writes replace the target through a temporary file in the same directory.
 */
export class AiStateStore {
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

  load(): PersistedAiState | null {
    if (!this.#enabled || !existsSync(this.#path)) return null;
    let text: string;
    try {
      text = readFileSync(this.#path, 'utf8');
    } catch (error) {
      throw stateCorrupt(`state file cannot be read: ${String(error)}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw stateCorrupt('state file is not valid JSON');
    }
    if (!isPlainObject(parsed)) throw stateCorrupt('state must be a JSON object');
    for (const key of Object.keys(parsed)) {
      if (
        key !== 'version' &&
        key !== 'ledger' &&
        key !== 'cache' &&
        key !== 'semanticCache' &&
        key !== 'providers'
      ) {
        throw stateCorrupt(`unknown state key ${key}`);
      }
    }
    if (parsed.version !== AI_STATE_VERSION) {
      throw stateCorrupt('state version is not supported');
    }
    const providers = stateRecord(parsed.providers, 'state.providers');
    for (const key of Object.keys(providers)) {
      if (key !== 'llm' && key !== 'embedding') {
        throw stateCorrupt(`unknown state.providers key ${key}`);
      }
    }
    const llm = providers.llm;
    const embedding = providers.embedding;
    if (!Array.isArray(llm) || !Array.isArray(embedding)) {
      throw stateCorrupt('state.providers.llm and state.providers.embedding must be arrays');
    }
    return {
      version: AI_STATE_VERSION,
      ledger: parsed.ledger,
      cache: parsed.cache,
      ...(parsed.semanticCache === undefined ? {} : { semanticCache: parsed.semanticCache }),
      providers: { llm, embedding },
    };
  }

  save(state: PersistedAiState): void {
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
        'E_AI_STATE_PERSIST_FAILED',
        `unable to persist AI state: ${String(error)}`,
      );
    }
  }
}

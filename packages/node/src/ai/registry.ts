import { NovaError } from '../errors.ts';

export const LLM_TOKEN = 'novadb.ai.llm';
export const LLM_TOKEN_ALIAS = 'novadb.llm.provider';
export const EMBEDDING_TOKEN = 'novadb.ai.embedding';
export const EMBEDDING_TOKEN_ALIAS = 'novadb.embedding.provider';

const TOKEN_ALIASES: Readonly<Record<string, string>> = {
  [LLM_TOKEN_ALIAS]: LLM_TOKEN,
  [EMBEDDING_TOKEN_ALIAS]: EMBEDDING_TOKEN,
};

export interface ProviderCandidate {
  readonly id: string;
  readonly kind: string;
  readonly priority: number;
}

export interface ProviderRecord<T> {
  readonly token: string;
  readonly id: string;
  readonly kind: string;
  readonly priority: number;
  readonly instance: T;
  readonly summary: Readonly<Record<string, unknown>>;
}

export interface ProviderRegistration<T> {
  readonly id: string;
  readonly kind: string;
  readonly priority: number;
  readonly summary?: Readonly<Record<string, unknown>>;
  readonly instance: T;
}

/** Priority-ordered provider registry keyed by token, with legacy aliases. */
export class ProviderRegistry {
  readonly #tokens = new Map<string, ProviderRecord<unknown>[]>();

  canonical(token: string): string {
    return TOKEN_ALIASES[token] ?? token;
  }

  register<T>(token: string, registration: ProviderRegistration<T>): ProviderRecord<T> {
    const canonical = this.canonical(token);
    const entries = this.#tokens.get(canonical) ?? [];
    if (entries.some((entry) => entry.id === registration.id)) {
      throw new NovaError(
        'E_AI_PROVIDER_DUPLICATE',
        `provider ${registration.id} is already registered for ${canonical}`,
        { token: canonical, id: registration.id },
      );
    }
    const summary = registration.summary ?? {
      id: registration.id,
      kind: registration.kind,
      priority: registration.priority,
    };
    const record: ProviderRecord<T> = {
      token: canonical,
      id: registration.id,
      kind: registration.kind,
      priority: registration.priority,
      instance: registration.instance,
      summary,
    };
    entries.push(record as ProviderRecord<unknown>);
    entries.sort((left, right) => right.priority - left.priority);
    this.#tokens.set(canonical, entries);
    return record;
  }

  candidates(token: string): readonly ProviderCandidate[] {
    const entries = this.#tokens.get(this.canonical(token)) ?? [];
    return entries.map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      priority: entry.priority,
    }));
  }

  has(token: string): boolean {
    return (this.#tokens.get(this.canonical(token)) ?? []).length > 0;
  }

  first<T>(token: string): T | null {
    const entries = this.#tokens.get(this.canonical(token)) ?? [];
    return entries.length === 0 ? null : (entries[0]!.instance as T);
  }

  resolve<T>(token: string): {
    readonly record: ProviderRecord<T>;
    readonly candidates: readonly ProviderCandidate[];
  } {
    const canonical = this.canonical(token);
    const entries = (this.#tokens.get(canonical) ?? []) as ProviderRecord<T>[];
    if (entries.length === 0) {
      throw new NovaError(
        'E_AI_PROVIDER_NOT_FOUND',
        `no provider is registered for token ${canonical}`,
        { token: canonical },
      );
    }
    const candidates = this.candidates(canonical);
    const top = entries[0] as ProviderRecord<T>;
    const second = entries[1];
    if (second !== undefined && second.priority === top.priority) {
      throw new NovaError(
        'E_AI_PROVIDER_TIE',
        `priority ${top.priority} tie on token ${canonical}`,
        { token: canonical, candidates },
      );
    }
    return { record: top, candidates };
  }
}

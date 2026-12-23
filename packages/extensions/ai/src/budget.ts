import type {
  AiBudgetConfig,
  AiBudgetSnapshot,
  AiTenantUsage,
  LlmUsage,
} from '@agentix-e/novadb-specs';
import { NovaError } from './errors.ts';
import { stateCount, stateRecord, stateText } from './state.ts';

interface TenantLedger {
  llm: {
    calls: number;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    costMicros: number;
  };
  embedding: {
    requests: number;
    cachedRequests: number;
    tokens: number;
    cachedTokensSaved: number;
    costMicros: number;
  };
  runs: Map<string, number>;
}

export interface PersistedLedgerState {
  readonly tenants: Readonly<Record<string, PersistedTenantLedger>>;
}

export interface PersistedTenantLedger {
  readonly llm: {
    readonly calls: number;
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly totalTokens: number;
    readonly costMicros: number;
  };
  readonly embedding: {
    readonly requests: number;
    readonly cachedRequests: number;
    readonly tokens: number;
    readonly cachedTokensSaved: number;
    readonly costMicros: number;
  };
  readonly runs: Readonly<Record<string, number>>;
}

function compareNames(left: readonly [string, unknown], right: readonly [string, unknown]): number {
  return left[0] < right[0] ? -1 : 1;
}

function emptyLedger(): TenantLedger {
  return {
    llm: { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, costMicros: 0 },
    embedding: { requests: 0, cachedRequests: 0, tokens: 0, cachedTokensSaved: 0, costMicros: 0 },
    runs: new Map<string, number>(),
  };
}


function exportLedgerTenants(map: ReadonlyMap<string, TenantLedger>): PersistedLedgerState {
  const tenants: Record<string, PersistedTenantLedger> = {};
  for (const [tenant, ledger] of [...map.entries()].sort(compareNames)) {
    const runs: Record<string, number> = {};
    for (const [runId, tokens] of [...ledger.runs.entries()].sort(compareNames)) {
      runs[runId] = tokens;
    }
    tenants[tenant] = {
      llm: { ...ledger.llm },
      embedding: { ...ledger.embedding },
      runs,
    };
  }
  return { tenants };
}

function parseLedgerTenants(value: unknown): Map<string, TenantLedger> {
  const root = stateRecord(value, 'ledger');
  const tenants = stateRecord(root.tenants, 'ledger.tenants');
  const restored = new Map<string, TenantLedger>();
  for (const [tenant, raw] of Object.entries(tenants)) {
    stateText(tenant, 'ledger.tenants key');
    const base = `ledger.tenants.${tenant}`;
    const entry = stateRecord(raw, base);
    const llmRaw = stateRecord(entry.llm, `${base}.llm`);
    const llm = {
      calls: stateCount(llmRaw.calls, `${base}.llm.calls`),
      promptTokens: stateCount(llmRaw.promptTokens, `${base}.llm.promptTokens`),
      completionTokens: stateCount(llmRaw.completionTokens, `${base}.llm.completionTokens`),
      totalTokens: stateCount(llmRaw.totalTokens, `${base}.llm.totalTokens`),
      costMicros: stateCount(llmRaw.costMicros, `${base}.llm.costMicros`),
    };
    const embeddingRaw = stateRecord(entry.embedding, `${base}.embedding`);
    const embedding = {
      requests: stateCount(embeddingRaw.requests, `${base}.embedding.requests`),
      cachedRequests: stateCount(embeddingRaw.cachedRequests, `${base}.embedding.cachedRequests`),
      tokens: stateCount(embeddingRaw.tokens, `${base}.embedding.tokens`),
      cachedTokensSaved: stateCount(
        embeddingRaw.cachedTokensSaved,
        `${base}.embedding.cachedTokensSaved`,
      ),
      costMicros: stateCount(embeddingRaw.costMicros, `${base}.embedding.costMicros`),
    };
    const runsRaw = stateRecord(entry.runs, `${base}.runs`);
    const runs = new Map<string, number>();
    for (const [runId, tokens] of Object.entries(runsRaw)) {
      stateText(runId, `${base}.runs key`);
      runs.set(runId, stateCount(tokens, `${base}.runs.${runId}`));
    }
    restored.set(tenant, { llm, embedding, runs });
  }
  return restored;
}

/** Validate and normalize a persisted ledger state or additive ledger delta. */
export function parseLedgerState(value: unknown): PersistedLedgerState {
  return exportLedgerTenants(parseLedgerTenants(value));
}

/**
 * Merge ledger deltas recorded since the last successful persist onto the
 * state currently on disk. Counters are additive so concurrent processes do
 * not lose each other's token usage or cost attribution. Both sides are
 * strictly validated so a corrupt delta is rejected instead of accumulated.
 */
export function mergeLedgerState(
  current: unknown,
  pending: PersistedLedgerState,
): PersistedLedgerState {
  const merged = parseLedgerTenants(current);
  for (const [tenant, delta] of parseLedgerTenants(pending)) {
    let base = merged.get(tenant);
    if (base === undefined) {
      base = emptyLedger();
      merged.set(tenant, base);
    }
    base.llm.calls += delta.llm.calls;
    base.llm.promptTokens += delta.llm.promptTokens;
    base.llm.completionTokens += delta.llm.completionTokens;
    base.llm.totalTokens += delta.llm.totalTokens;
    base.llm.costMicros += delta.llm.costMicros;
    base.embedding.requests += delta.embedding.requests;
    base.embedding.cachedRequests += delta.embedding.cachedRequests;
    base.embedding.tokens += delta.embedding.tokens;
    base.embedding.cachedTokensSaved += delta.embedding.cachedTokensSaved;
    base.embedding.costMicros += delta.embedding.costMicros;
    for (const [runId, tokens] of delta.runs) {
      base.runs.set(runId, (base.runs.get(runId) ?? 0) + tokens);
    }
  }
  return exportLedgerTenants(merged);
}

/** Per-tenant AI token ledger with hard tenant and run token budgets. */
export class AiUsageLedger {
  readonly #budget: AiBudgetConfig;
  readonly #ledgers = new Map<string, TenantLedger>();
  readonly #pending = new Map<string, TenantLedger>();

  constructor(budget: AiBudgetConfig) {
    this.#budget = budget;
  }

  #ledger(tenant: string): TenantLedger {
    let ledger = this.#ledgers.get(tenant);
    if (ledger === undefined) {
      ledger = emptyLedger();
      this.#ledgers.set(tenant, ledger);
    }
    return ledger;
  }

  #delta(tenant: string): TenantLedger {
    let ledger = this.#pending.get(tenant);
    if (ledger === undefined) {
      ledger = emptyLedger();
      this.#pending.set(tenant, ledger);
    }
    return ledger;
  }

  check(tenant: string, runId: string | undefined): void {
    if (!this.#budget.enabled) return;
    const ledger = this.#ledger(tenant);
    const used = ledger.llm.totalTokens + ledger.embedding.tokens;
    const tenantCap = this.#budget.maxTokensPerTenant;
    if (tenantCap > 0 && used >= tenantCap) {
      throw new NovaError(
        'E_AI_BUDGET_EXCEEDED',
        `tenant ${tenant} used ${used} of ${tenantCap} tokens`,
        { scope: 'tenant', tenant, usedTokens: used, limitTokens: tenantCap },
      );
    }
    const runCap = this.#budget.maxTokensPerRun;
    if (runId !== undefined && runCap > 0) {
      const runUsed = ledger.runs.get(runId) ?? 0;
      if (runUsed >= runCap) {
        throw new NovaError(
          'E_AI_BUDGET_EXCEEDED',
          `run ${runId} used ${runUsed} of ${runCap} tokens`,
          { scope: 'run', tenant, runId, usedTokens: runUsed, limitTokens: runCap },
        );
      }
    }
  }

  #recordLlmInto(target: TenantLedger, runId: string | undefined, usage: LlmUsage): void {
    target.llm.calls += 1;
    target.llm.promptTokens += usage.promptTokens;
    target.llm.completionTokens += usage.completionTokens;
    target.llm.totalTokens += usage.totalTokens;
    target.llm.costMicros += Math.round(
      usage.promptTokens * this.#budget.promptPerMillionCny +
        usage.completionTokens * this.#budget.completionPerMillionCny,
    );
    if (runId !== undefined) {
      target.runs.set(runId, (target.runs.get(runId) ?? 0) + usage.totalTokens);
    }
  }

  recordLlm(tenant: string, runId: string | undefined, usage: LlmUsage): void {
    this.#recordLlmInto(this.#ledger(tenant), runId, usage);
    this.#recordLlmInto(this.#delta(tenant), runId, usage);
  }

  recordEmbedding(tenant: string, tokens: number): void {
    for (const target of [this.#ledger(tenant), this.#delta(tenant)]) {
      target.embedding.requests += 1;
      target.embedding.tokens += tokens;
      target.embedding.costMicros += Math.round(tokens * this.#budget.embeddingPerMillionCny);
    }
  }

  recordEmbeddingCacheHit(tenant: string, savedTokens: number): void {
    for (const target of [this.#ledger(tenant), this.#delta(tenant)]) {
      target.embedding.cachedRequests += 1;
      target.embedding.cachedTokensSaved += savedTokens;
    }
  }

  exportState(): PersistedLedgerState {
    return exportLedgerTenants(this.#ledgers);
  }

  exportPendingState(): PersistedLedgerState {
    return exportLedgerTenants(this.#pending);
  }

  clearPending(): void {
    this.#pending.clear();
  }

  restoreState(value: unknown): void {
    const restored = parseLedgerTenants(value);
    this.#ledgers.clear();
    for (const [tenant, ledger] of restored) this.#ledgers.set(tenant, ledger);
  }

  snapshot(tenant: string): AiTenantUsage {
    const ledger = this.#ledger(tenant);
    const usedTokens = ledger.llm.totalTokens + ledger.embedding.tokens;
    const costMicros = ledger.llm.costMicros + ledger.embedding.costMicros;
    const tenantCap = this.#budget.maxTokensPerTenant;
    const budget: AiBudgetSnapshot = {
      enabled: this.#budget.enabled,
      maxTokensPerTenant: tenantCap,
      maxTokensPerRun: this.#budget.maxTokensPerRun,
      usedTokens,
      costMicros,
      costCny: costMicros / 1_000_000,
      remainingTokens: tenantCap > 0 ? Math.max(0, tenantCap - usedTokens) : null,
      exhausted: this.#budget.enabled && tenantCap > 0 && usedTokens >= tenantCap,
      runs: [...ledger.runs.entries()].map(([runId, tokens]) => ({ runId, tokens })),
    };
    return {
      tenant,
      llm: { ...ledger.llm },
      embedding: { ...ledger.embedding },
      budget,
    };
  }
}

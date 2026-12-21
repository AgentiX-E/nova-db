import type {
  AiBudgetConfig,
  AiBudgetSnapshot,
  AiTenantUsage,
  LlmUsage,
} from '@agentix-e/novadb-specs';
import { NovaError } from '../errors.ts';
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

/** Per-tenant AI token ledger with hard tenant and run token budgets. */
export class AiUsageLedger {
  readonly #budget: AiBudgetConfig;
  readonly #ledgers = new Map<string, TenantLedger>();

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

  recordLlm(tenant: string, runId: string | undefined, usage: LlmUsage): void {
    const ledger = this.#ledger(tenant);
    ledger.llm.calls += 1;
    ledger.llm.promptTokens += usage.promptTokens;
    ledger.llm.completionTokens += usage.completionTokens;
    ledger.llm.totalTokens += usage.totalTokens;
    ledger.llm.costMicros += Math.round(
      usage.promptTokens * this.#budget.promptPerMillionCny +
        usage.completionTokens * this.#budget.completionPerMillionCny,
    );
    if (runId !== undefined) {
      ledger.runs.set(runId, (ledger.runs.get(runId) ?? 0) + usage.totalTokens);
    }
  }

  recordEmbedding(tenant: string, tokens: number): void {
    const ledger = this.#ledger(tenant);
    ledger.embedding.requests += 1;
    ledger.embedding.tokens += tokens;
    ledger.embedding.costMicros += Math.round(tokens * this.#budget.embeddingPerMillionCny);
  }

  recordEmbeddingCacheHit(tenant: string, savedTokens: number): void {
    const ledger = this.#ledger(tenant);
    ledger.embedding.cachedRequests += 1;
    ledger.embedding.cachedTokensSaved += savedTokens;
  }

  exportState(): PersistedLedgerState {
    const tenants: Record<string, PersistedTenantLedger> = {};
    const ordered = [...this.#ledgers.entries()].sort(compareNames);
    for (const [tenant, ledger] of ordered) {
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

  restoreState(value: unknown): void {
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

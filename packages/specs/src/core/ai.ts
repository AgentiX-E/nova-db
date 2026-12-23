/** Provider kinds and reasoning styles for the AI extension plane. */
export type LlmReasoningStyle = 'generic' | 'deepseek';
export type LlmTier = 'strong' | 'weak';
export type LlmRole = 'system' | 'user' | 'assistant' | 'tool';

export interface LlmConfig {
  readonly enabled: boolean;
  readonly provider: string;
  readonly baseUrl: string | null;
  readonly apiKeyRef: string | null;
  readonly model: string | null;
  readonly reasoningStyle: LlmReasoningStyle;
  readonly timeoutMs: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly priority: number;
}

export interface EmbeddingConfig {
  readonly enabled: boolean;
  readonly provider: string;
  readonly baseUrl: string | null;
  readonly apiKeyRef: string | null;
  readonly model: string | null;
  readonly dimensions: number | null;
  readonly batchSize: number;
  readonly waitTimeMillis: number;
  readonly maxPending: number;
  readonly priority: number;
}

export interface AiTransportConfig {
  readonly maxRetries: number;
  readonly timeoutMs: number;
  readonly retryBudgetMs: number;
}

export interface AiBudgetConfig {
  readonly enabled: boolean;
  readonly maxTokensPerTenant: number;
  readonly maxTokensPerRun: number;
  readonly promptPerMillionCny: number;
  readonly completionPerMillionCny: number;
  readonly embeddingPerMillionCny: number;
}

export interface AiRoutingConfig {
  readonly enabled: boolean;
  readonly strongModel: string | null;
  readonly weakModel: string | null;
  readonly strongReasoningStyle: LlmReasoningStyle | null;
  readonly weakReasoningStyle: LlmReasoningStyle | null;
}

export interface AiEmbeddingCacheConfig {
  readonly enabled: boolean;
  readonly scope: 'tenant';
  readonly maxEntries: number;
}

export interface AiSemanticCacheConfig {
  readonly enabled: boolean;
  readonly scope: 'tenant';
  readonly threshold: number;
  readonly maxEntries: number;
}

export interface AiAgentConfig {
  readonly maxSteps: number;
  readonly budgetChars: number;
}

export interface AiUsageConfig {
  readonly scope: 'tenant';
}

export interface AiPersistenceConfig {
  readonly enabled: boolean;
}

/** Validated AI extension configuration (transport, budget, routing, cache, agent). */
export interface AiConfig {
  readonly transport: AiTransportConfig;
  readonly budget: AiBudgetConfig;
  readonly routing: AiRoutingConfig;
  readonly embedding: { readonly cache: AiEmbeddingCacheConfig };
  readonly semanticCache: AiSemanticCacheConfig;
  readonly agent: AiAgentConfig;
  readonly usage: AiUsageConfig;
  readonly persistence: AiPersistenceConfig;
}

export interface LlmToolCallFunction {
  readonly name: string;
  readonly arguments: string;
}

export interface LlmToolCall {
  readonly id: string;
  readonly type: 'function';
  readonly function: LlmToolCallFunction;
}

export interface LlmToolCallFunctionDelta {
  readonly name?: string;
  readonly arguments?: string;
}

export interface LlmToolCallDelta {
  readonly index: number;
  readonly id?: string;
  readonly type?: 'function';
  readonly function?: LlmToolCallFunctionDelta;
}

export interface LlmChatMessage {
  readonly role: LlmRole;
  readonly content: string;
  readonly name?: string;
  readonly toolCallId?: string;
  readonly toolCalls?: readonly LlmToolCall[];
  readonly reasoningContent?: string;
}

export interface LlmReasoningRequest {
  readonly enabled?: boolean;
  readonly effort?: string;
}

export interface LlmChatRequest {
  readonly messages: readonly LlmChatMessage[];
  readonly model?: string;
  readonly tier?: LlmTier;
  readonly temperature?: number;
  readonly topP?: number;
  readonly maxTokens?: number;
  readonly reasoning?: LlmReasoningRequest;
  readonly tools?: readonly unknown[];
  readonly toolChoice?: unknown;
  readonly responseFormat?: 'json' | 'text';
  readonly runId?: string;
}

export interface LlmUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly reasoningTokens?: number;
}

export interface LlmChatResponse {
  readonly content: string;
  readonly reasoningContent: string | null;
  readonly finishReason: string;
  readonly model: string;
  readonly toolCalls?: readonly LlmToolCall[];
  readonly usage: LlmUsage;
  /** True when the response was served from the semantic cache without a provider call. */
  readonly cached?: boolean;
}

export interface AiProviderCandidate {
  readonly id: string;
  readonly kind: string;
  readonly priority: number;
}

export interface AiResolveResult {
  readonly token: string;
  readonly selected: string;
  readonly priority: number;
  readonly candidates: readonly AiProviderCandidate[];
}

export interface AiLlmCapabilities {
  readonly enabled: boolean;
  readonly configured: boolean;
  readonly provider: string;
  readonly token: string;
  readonly alias: string;
  readonly model: string | null;
  readonly reasoningStyle: LlmReasoningStyle;
  readonly priority: number;
  readonly capabilities: readonly string[];
  readonly candidates: readonly AiProviderCandidate[];
  readonly routing: {
    readonly enabled: boolean;
    readonly strongModel: string | null;
    readonly weakModel: string | null;
  };
  readonly budget: {
    readonly enabled: boolean;
    readonly maxTokensPerTenant: number;
    readonly maxTokensPerRun: number;
  };
}

export interface AiEmbeddingCapabilities {
  readonly enabled: boolean;
  readonly configured: boolean;
  readonly provider: string;
  readonly token: string;
  readonly alias: string;
  readonly model: string | null;
  readonly dimensions: number | null;
  readonly batchSize: number;
  readonly maxPending: number;
  readonly priority: number;
  readonly capabilities: readonly string[];
  readonly candidates: readonly AiProviderCandidate[];
  readonly cache: {
    readonly enabled: boolean;
    readonly scope: 'tenant';
    readonly maxEntries: number;
    readonly entries: number;
  };
}

export interface AiEmbeddingUsage {
  readonly tokens: number;
  readonly requests: number;
  readonly cacheHits: number;
}

export interface AiEmbeddingResponse {
  readonly vectors: readonly number[][];
  readonly model: string;
  readonly dimensions: number;
  readonly usage: AiEmbeddingUsage;
}

export interface AiBudgetSnapshot {
  readonly enabled: boolean;
  readonly maxTokensPerTenant: number;
  readonly maxTokensPerRun: number;
  readonly usedTokens: number;
  readonly costMicros: number;
  readonly costCny: number;
  readonly remainingTokens: number | null;
  readonly exhausted: boolean;
  readonly runs: readonly { readonly runId: string; readonly tokens: number }[];
}

export interface AiTenantUsage {
  readonly tenant: string;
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
  readonly budget: AiBudgetSnapshot;
}

export interface AiEmbeddingCacheSnapshot {
  readonly enabled: boolean;
  readonly scope: 'tenant';
  readonly maxEntries: number;
  readonly entries: number;
  readonly hits: number;
  readonly misses: number;
  readonly savedTokens: number;
}

export interface AiSemanticCacheSnapshot {
  readonly enabled: boolean;
  readonly scope: 'tenant';
  readonly threshold: number;
  readonly maxEntries: number;
  readonly entries: number;
  readonly hits: number;
  readonly misses: number;
  readonly savedTokens: number;
}

export interface AiUsageResponse {
  readonly usage: AiTenantUsage;
  readonly cache: AiEmbeddingCacheSnapshot;
  readonly semanticCache: AiSemanticCacheSnapshot;
}

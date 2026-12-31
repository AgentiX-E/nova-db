# NovaDB AI Extension — User Guide

The AI extension is part of the kernel, not a sidecar. It exposes ontology learning,
ontology grounding, and inference-ready query planning as projections over the same commit
log used by the rest of NovaDB.

## 1. What you get

| Capability | What it does | Output |
|---|---|---|
| Ontology learning | Proposes concepts and relations from data and texts | Candidate list with statistics, presented for review as diffs |
| Ontology grounding | Maps logical ontology terms to physical tables, columns, and paths | Grounded model, versioned and rebindable |
| Query planning | Chooses between zero-model SQL/BGP paths and model-assisted agentic paths | Plan with an explicit strategy tag |
| Agent runtime | Executes plans as bounded steps with a closed tool set | Run record, checkpoints, step count |
| Skill runtime | Stores, retrieves, and evolves reusable procedures behind four gates | Skill entries with evidence of lift |
| Memory | Tenant-scoped remember / recall / revise / forget | Memory entries, erasure respected |

Nothing in this extension holds state outside the log. A model call is always a proposal,
never a commit.

## 2. Provider configuration

### 2.1 LLM

| Key | Level | Default | Notes |
|---|---|---|---|
| `llm.enabled` | startup | `true` | Setting it to `false` disables the configured provider without changing `llm.provider` |
| `llm.provider` | startup | `openai-compatible` | `openai-compatible`, `noop`, or an extension name `x-*` supplied by injection |
| `llm.baseUrl` | startup | — | Base URL of an OpenAI-compatible endpoint, without `/chat/completions`; may be absent with `llm.enabled: false` |
| `llm.apiKeyRef` | startup | — | Environment variable name or `env://NAME`; plaintext keys are forbidden |
| `llm.model` | startup | — | Model identifier; must be set together with `llm.baseUrl` when the provider is enabled |
| `llm.reasoningStyle` | startup | `generic` | `deepseek` sends `thinking` and `reasoning_effort` and omits `temperature` while reasoning is enabled; `generic` sends only `reasoning_effort` when enabled |
| `llm.timeoutMs` | startup | `30000` | Per-request timeout (time to response headers for streaming); timeout is a named error, not a hang |
| `llm.headers.<name>` | startup | `{}` | Extra non-credential headers only; credential headers (`authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key`, `api-key`, case-insensitive) and multi-line values are refused |
| `llm.priority` | startup | `0` | Tie-break weight among instances on the same token; equal priority with different instances is refused by name |

Reference configurations include DeepSeek (`llm.reasoningStyle: deepseek`) and any
OpenAI-compatible gateway. A user-supplied provider is accepted by implementing the same
provider interface; no kernel code branches on vendor identity. Weak and strong models
are both supported: the contract's deterministic paths work with a weak model, and richer
reasoning styles improve results with a strong model without changing the API. A paired Tier A reading on `reasoning-v1` (45 items) under fixed `deepseek-flash`
measured 42/45 (93.33%) with `thinking` disabled versus 45/45 (100%) with `thinking`
enabled at effort `high` (three identical runs; +6.67 points, three strong-only and no
weak-only items, exact McNemar p = 0.25; median cost CNY 0.020100 versus 0.033120). The
benchmark scripts mirror `toWireBody` and live outside the published packages; the
product contract itself is covered by the AI extension tests.

### 2.2 Embeddings

| Key | Level | Default | Notes |
|---|---|---|---|
| `embedding.enabled` | startup | `true` | Setting it to `false` disables the configured provider without changing `embedding.provider` |
| `embedding.provider` | startup | `noop` | `http`, `local-hash`, `noop`, or an extension name `x-*` supplied by injection |
| `embedding.baseUrl` / `embedding.apiKeyRef` / `embedding.model` | startup | — | HTTP provider endpoint, key reference (environment name or `env://NAME`) and model; `baseUrl` and `model` must be set together when the HTTP provider is enabled |
| `embedding.dimensions` | startup | provider-defined | A dimension mismatch is refused on write (`E_AI_DIMENSION_MISMATCH`); never truncated or padded; `local-hash` defaults to `384` |
| `embedding.batchSize` | startup | `64` | Maximum items per batch; must not exceed `embedding.maxPending` |
| `embedding.waitTimeMillis` / `embedding.maxPending` | startup | `50` / `1024` | Batching window and pending cap; overflow is refused with `E_AI_BATCH_LIMIT` |
| `embedding.priority` | startup | `0` | Same semantics as LLM |

Embedding calls are cached by content digest (`sha256` over tenant, effective model,
dimensionality and text), scoped per tenant. The cache scope is frozen to `tenant`; a
global scope is refused because content-addressed keys carry no tenant tag. Cache behavior
is configured through `ai.embedding.cache.enabled` (default `true`), `scope` (only
`tenant`) and `maxEntries` (default `1024`, range `1..100000`). Cache hits are recorded
with saved token counts and never call the provider.

Semantic response cache (D-N9n, `ai.semanticCache`; streaming support D-N9o) reuses
near-duplicate chat completions. It is disabled by default (`enabled: false`), scoped to
`tenant`, matches vectors at or above `threshold` (default `0.92`, range `(0, 1]`) and keeps
at most `maxEntries` completions (default `256`, range `1..100000`). For an eligible chat
request (no `tools` or `toolChoice`, last user message present, an embedding provider
registered) the last user message is embedded through the existing embedding cache and
provider, its tokens are recorded in the ledger, and only completions stored in the same
bucket -- model, reasoning style, sampling fields, response format, reasoning flags,
embedding model and vector width -- are compared by cosine similarity. A hit returns the
stored completion with `cached: true` without an LLM call, refreshes LRU order and adds its
total tokens to `savedTokens`; a miss calls the LLM and stores the validated completion.
Missing or failing embeddings fail open and skip the cache. Both non-streaming
`POST /llm/chat` and streaming `POST /llm/chat/stream` (including the OpenAI facade's
`stream: true` path) participate in the same bucket space, so a completion learned from one
mode serves the other. A streaming hit is replayed as a single synthetic delta carrying the
stored `content`, `reasoningContent`, `toolCalls` and `finishReason` plus `cached: true` on
the internal `/llm/chat/stream` SSE frame, with no provider call; a streaming miss relays
the provider deltas and stores the validated terminal completion when the stream ends, for
both stream-capable providers and the complete-only single-shot fallback. Invalid terminal
completions, provider failures and early aborts do not store, and OpenAI facade stream
chunks keep the standard OpenAI chunk shape without the NovaDB cache marker.

### 2.3 Ontology and agent settings

| Key | Level | Default | Notes |
|---|---|---|---|
| `ontology.learning.enabled` | startup | `false` | When off, behavior is identical to a kernel without the merge |
| `ontology.learning.stopwords` | startup | `[]` | Candidate extraction stop words |
| `ontology.learning.minCount` / `maxWords` / `minCohesion` | startup | `1` / `3` / `0.5` | Folding thresholds; out-of-range values refused |
| `ontology.learning.maxRepair` | startup | `0` | Automatic re-proposal attempts after a rejection; `0` hands directly to human review |
| `ontology.mapping.shortlistSize` | startup | `8` | Maximum candidates given to the model for symbol reduction |
| `ontology.mapping.sync.enabled` | HTTP | `false` | Drift scan switch; proposals still require approval |
| `ontology.mapping.sync.intervalMillis` | HTTP | `60000` | Drift scan period |
| `ontology.mapping.sync.autoPublish` | frozen | `false` | Always false; calibration proposes, approval publishes |
| `ontology.projection.entailment.default` | startup | `none` | Default entailment regime; `rl` or `rdfs` must be explicit or policy-allowed |
| `ontology.projection.epochFence` | frozen | `true` | Reading a pinned stale epoch returns 409 |
| `ai.transport.maxRetries` | startup | `8` | Ladder retries for 429 and 5xx, bounded also by the retry budget |
| `ai.transport.timeoutMs` | startup | `60000` | Per-attempt timeout for embedding HTTP providers |
| `ai.transport.retryBudgetMs` | startup | `120000` | Wall-clock ceiling of the whole retry ladder |
| `ai.budget.enabled` | startup | `false` | Enables token budget enforcement and pricing |
| `ai.budget.maxTokensPerTenant` / `ai.budget.maxTokensPerRun` | startup | `0` / `0` | Caps over LLM plus embedding tokens; at least one must be non-zero when the budget is enabled (`0` means unlimited) |
| `ai.budget.promptPerMillionCny` / `ai.budget.completionPerMillionCny` / `ai.budget.embeddingPerMillionCny` | startup | `0` | CNY price per million tokens in `[0, 10000]`; cost is recorded as integer micros with `Math.round` |
| `ai.routing.enabled` | startup | `false` | Enables strong/weak tier model selection; at least one of `strongModel` / `weakModel` is required when enabled |
| `ai.routing.strongModel` / `ai.routing.weakModel` | startup | `null` | Model identifiers selected by `tier` or reasoning state |
| `ai.routing.strongReasoningStyle` / `ai.routing.weakReasoningStyle` | startup | `null` | Optional reasoning style override per tier (`generic` or `deepseek` or `null` to keep the provider style) |
| `ai.embedding.cache.enabled` / `scope` / `maxEntries` | startup | `true` / `tenant` / `1024` | Per-tenant content-addressed LRU embedding cache; `scope` is frozen to `tenant` |
| `ai.semanticCache.enabled` / `scope` / `threshold` / `maxEntries` | startup | `false` / `tenant` / `0.92` / `256` | Per-tenant embedding-backed LRU response cache shared by streaming and non-streaming chat; `threshold` in `(0, 1]`, `maxEntries` in `1..100000`, `scope` frozen to `tenant` |
| `ai.agent.maxSteps` | HTTP | `0` | Model calls per question; `0` performs seed retrieval only, zero model calls |
| `ai.agent.budgetChars` | HTTP | `40000` | Total prompt character budget across multi-step retrieval |
| `ai.usage.scope` | frozen | `tenant` | Usage tallies are per tenant and cannot be aggregated across tenants; other values are refused |
| `ai.persistence.enabled` | startup | `true` | Atomically persists the usage ledger, embedding cache, semantic response cache and runtime-registered providers to `ai-state.json` under the data directory (mode `0600`, writers merged under an exclusive lock file), restores them on restart; when `false` the plane stays in process memory |

Provider configuration (`llm`, `embedding`, `ai`) is validated at startup with a closed
key set: unknown keys, out-of-range values, credential headers, malformed key references
and inconsistent URL/model pairs fail fast before any socket is opened. Besides startup
configuration, providers can be resolved and registered at runtime through the admin
routes described in section 9.

## 3. Extension API

The extension object exposes the following methods. All of them share the same log and the
same authorization checks; read-only methods write zero log entries.

| Method | Semantics |
|---|---|
| `runAgent({tenant, goal, input, runId, verdictFor, maxSteps})` | Executes a plan through the agent loop; records the run, plan, checkpoints, repairs, and completion entries; returns status, steps, and entry count |
| `ask(payload)` | Submits an AskUser envelope and suspends; releases the execution slot; non-blocking |
| `memoryCommand({command, ...})` | `remember`, `recall`, `revise`, or `forget`; cross-tenant attempts are refused |
| `publishSkill(skill)` | Freezes the skill, passes four gates, registers it in the skill wiki, and writes `SkillRegistered` in one commit; failure writes nothing |
| `retrieveSkill(query)` | BM25 retrieval within the configured character budget |
| `proposeOntology(patch)` | Deterministic validation (base digest, dangling references, duplicate entities) then a single log append |
| `planAnswer(question)` | `metric` uses zero-model SQL, `structured` uses zero-model BGP, `agentic` may call the model; authorization denial is terminal |
| `replayProjection()` | Read-only projection and counters; zero log writes |
| `spanFor(operation)` | Observability span marked `authoritative: false` with tenant attributes |

Agent limits: `agent.maxRepair` is `2`, `agent.maxGenerations` is `4` (exceeded returns
`E_AGENT_GENERATION_CAP`), `agent.threshold` is `0.6`, and `ask.timeoutTicks` is `12`
ticks. Behavior records that attempt to carry optimization fields are rejected with
`E_AGENT_OPTIMIZATION_FORBIDDEN`; the seven forbidden field names are frozen.

## 4. StoragePort contract

Model-facing state (agent memory, proposal journals, skill registries, checkpoints) is
persisted through a nine-method abstraction implemented over NovaDB:

```
append · read · position · fold · checkpoint · fence · mirror · view · promote
```

Three implementations share identical semantics:

| `operon.storage.provider` | Topology |
|---|---|
| `novadb-node` | Single-node local log |
| `novadb-cluster` | Three-process mTLS cluster with leader routing and epoch fencing |
| `novadb-federation` | Dual-datacenter federation; `active-active` accepts writes on both sides, and a `primary-standby` standby with `acceptLocalWrites: false` is read-only for local writes |

The write ordering is fixed: **idempotent fold → epoch fence → compare-and-swap**. A batch
containing new and duplicate entries folds duplicates in place without appending them
again. Error codes form a closed set drawn from the published Operon specification:
`E_STORAGE_IDEMPOTENCY_CONFLICT`, `E_STORAGE_EPOCH_FENCED`,
`E_STORAGE_POSITION_CONFLICT`, `E_STORAGE_READ_ONLY`, `E_STORAGE_SCHEMA`,
`E_STORAGE_UNSUPPORTED`, and `E_STORAGE_NOT_FOUND`.

## 5. Authorization

Two layers are evaluated on every action:

1. **Tenant vocabulary (db-stack style).** Operation names are derived as
   `${resourceType}:${verb}` from a closed vocabulary; the data plane checks each request
   against the caller's bindings and writes an audit entry with the previous digest.
2. **Policy decisions (Operon style).** Effects are `permit`, `deny`, or `escalate`.
   An explicit `deny` always wins; `escalate` requires approval and re-evaluation after
   approval. Approvals are bound to `(planDigest, stepId, action, resource)`; any mismatch
   is refused (`E_APPROVAL_STEP_MISMATCH`, `E_APPROVAL_PLAN_MISMATCH`,
   `E_APPROVAL_SELF`, `E_APPROVAL_ROLE`, `E_APPROVAL_EXPIRED`).

## 6. Data-plane endpoints

| Path | Method | Surface | Purpose |
|---|---|---|---|
| `/ontology/learn` | POST | control | Create a learning job; accepts `Idempotency-Key` |
| `/ontology/candidates` | GET | control | List candidates |
| `/ontology/candidates/{id}` | GET | control | Candidate detail with axioms and statistics |
| `/ontology/candidates/{id}/review` | POST | control | Submit a review decision |
| `/ontology/candidates/{id}/stream` | GET | event (SSE) | Live candidate event stream |
| `/ontology/jobs/{jobId}` | GET | control | Learning job status, result and failure detail |
| `/ontology/runs/{runId}/resume` | POST | event (SSE) | Resolve a pending review interrupt; six dense SSE frames |
| `/ontology/ground` | POST | control | Create a grounding job for an approved candidate |
| `/ontology/grounding/{model}` | GET | control | Read a semantic model |
| `/ontology/grounding/{model}/rebind` | POST | control | Rebind physical locations |

### 6.1 Example: start learning and review a candidate

```bash
curl -sS -X POST https://novadb.example/ontology/learn \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: learn-1' \
  -d '{"tables": ["Orders"], "texts": ["contract-terms"], "maxCandidates": 50}'

curl -sS https://novadb.example/ontology/candidates

curl -sS https://novadb.example/ontology/jobs/job-learn-1

curl -sN https://novadb.example/ontology/candidates/<candidateId>/stream

curl -sS -X POST https://novadb.example/ontology/candidates/<candidateId>/review \
  -H 'Content-Type: application/json' \
  -d '{"decision": "approve", "note": "matches domain glossary"}'
```

`POST /ontology/learn` validates a closed body (`sourceId`, `tables`, `texts`, `mode`
`propose-and-ground`, `maxRepair`, `maxCandidates`, `reasoning`), answers `202` with
`{jobId, state}` and `Location: /ontology/jobs/{jobId}`, and honours an `Idempotency-Key`
(same digest replays with `duplicate: true`; different digest `409 E_IDEMPOTENCY_CONFLICT`).
The job runs as `RUNNING` then `SUCCEEDED` or `FAILED` and persists one `IN_REVIEW`
candidate; learning is deterministic and reports zero model calls in `stats`. Review accepts
`decision` `approve`, `reject` or `edit` (`edit` requires `editedAxioms`; `approve`/`reject`
refuse them) on `IN_REVIEW` candidates only, moving `IN_REVIEW -> APPROVED/REJECTED`, with
`edit` creating a new `IN_REVIEW` candidate and marking the old one `SUPERSEDED`. Illegal
transitions and lost concurrent writes answer `409 E_HITL_ILLEGAL_TRANSITION`; duplicate
axiom IRIs answer `409 E_LEARNING_DUPLICATE_ENTITY`. The whole plane is disabled by default
and answers `404 E_ONTOLOGY_LEARNING_DISABLED` until `ontology.learning.enabled` is true.

`POST /ontology/ground` accepts `{ontologyRef, connectorId, model?, compiler?, metrics?}`
for an `APPROVED` candidate, defaults `model` to the candidate id, closes `compiler` to
`ossie`, refuses an existing model with `409 E_GROUNDING_MODEL_EXISTS`, honours a 1..128
character `Idempotency-Key` (same digest replays with `duplicate: true`, a different digest
answers `409 E_IDEMPOTENCY_CONFLICT`) and answers `202` with `{jobId, state}` plus
`Location: /ontology/jobs/{jobId}`. Jobs and idempotency claims are stored in the
tenant-scoped `novadb_ontology_control` table, so they survive restarts and a contended
ordinal allocation answers `409 E_ONTOLOGY_JOB_CONTENTION`. The `ONTOLOGY_GROUND` job
infers dataset columns and primary keys from the learned tables, stores dataset locations
as `novadb://<connectorId>/<table>` and persists one document in
`novadb_grounding_models`; compiler rejections stay on the model and are returned by
`GET /ontology/grounding/{model}`. `POST /ontology/runs/{runId}/resume` takes
`{interruptId, actor?, decision, note?, editedAxioms?}` for the `learn-{candidateId}` run
and its `int-{candidateId}` interrupt (both advertised by the candidate stream's
`on_interrupt` event), applies the review state machine and streams six dense SSE frames
(`RUN_STARTED`, `CUSTOM on_interrupt_resolved`, `STEP_STARTED hitl`, `STATE_DELTA`,
`STEP_FINISHED hitl`, `RUN_FINISHED`); unknown runs or interrupts answer
`404 E_INTERRUPT_UNKNOWN`.

### 6.2 Agent and memory calls

```javascript
const ext = createAiExtension({ /* startup configuration */ });

const run = await ext.runAgent({
  tenant: "acme",
  goal: "answer_question",
  input: { question: "Which open orders exceed the credit limit?" },
  runId: "run-7f3a",
  maxSteps: 4
});

const recalled = await ext.memoryCommand({
  command: "recall",
  tenant: "acme",
  query: "credit limit policy",
  limit: 5
});
```

## 7. Error codes

All data-plane errors use `application/problem+json` and leave the five-key envelope
unchanged.

| Code | Status | Meaning |
|---|---|---|
| `E_STORAGE_IDEMPOTENCY_CONFLICT` | 409 | Same idempotency key with different content; same checkpoint folds with `duplicate: true` |
| `E_STORAGE_EPOCH_FENCED` | 409 | Epoch below `maxEpoch`, checked before CAS |
| `E_STORAGE_POSITION_CONFLICT` | 409 | Expected position differs from current |
| `E_STORAGE_READ_ONLY` | 409 | Write or checkpoint on a read-only federation node |
| `E_STORAGE_SCHEMA` | 400 | Empty batch, malformed remote entry, or unparseable request row |
| `E_STORAGE_UNSUPPORTED` | 400 | Unknown storage operation |
| `E_NOT_LEADER` | 409 | Non-leader received a direct write or forwarded write |
| `E_TOOL_UNRESOLVED` | 422 | Tool unresolved; includes `instancePath` |
| `E_UNSUPPORTED_TASK` | 422 | Unsupported task type such as `fork` |
| `E_DEFINITION_VALIDATION` | 422 | Definition validation failure |
| `E_AGENT_VERDICT_PARSE` | 422 | Malformed verdict |
| `E_AGENT_GENERATION_CAP` | 409 | Generation ceiling reached |
| `E_AGENT_OPTIMIZATION_FORBIDDEN` | 403 | Behavior record attempted to carry optimization fields |
| `E_ASK_DUPLICATE_ANSWER`, `E_ASK_CLOSED`, `E_ASK_GENERATION_MISMATCH`, `E_ASK_EXPIRED`, `E_ASK_UNAUTHORIZED_ACTOR`, `E_ASK_UNKNOWN_FIELD`, `E_ASK_MISSING_REQUIRED` | 409/410/403/422 | AskUser refusals, evaluated in a fixed order |
| `E_SKILL_UNSAFE`, `E_SKILL_UNEXECUTABLE`, `E_SKILL_INCOMPLETE`, `E_SKILL_NO_LIFT` | 422 | Skill quality gates |
| `E_SKILL_ALIAS_CYCLE` | 409 | Alias ledger cycle |
| `E_REVIEW_ANCHOR`, `E_REVIEW_UNRESOLVED` | 422 / 409 | Invalid anchor or unresolved blocker |
| `E_MEMORY_TENANT_SCOPE` | 403 | Cross-tenant memory command |
| `E_EXPLICITLY_DENIED`, `E_APPROVAL_PENDING`, `E_NOT_PERMITTED` | 403 | Policy outcomes |
| `E_APPROVAL_SELF`, `E_APPROVAL_ROLE`, `E_APPROVAL_EXPIRED`, `E_APPROVAL_STEP_MISMATCH`, `E_APPROVAL_PLAN_MISMATCH` | 403 | Approval binding refusals |
| `E_ONTOLOGY_LEARNING_DISABLED` | 404 | Ontology learning route called while `ontology.learning.enabled` is false |
| `E_CANDIDATE_NOT_FOUND` | 404 | Learning candidate id is unknown in the caller's tenant |
| `E_GROUNDING_MODEL_EXISTS` | 409 | Grounding job targets a model name that already exists in the tenant |
| `E_INTERRUPT_UNKNOWN` | 404 | Resume names an unknown learning run, candidate or pending interrupt |
| `E_LEARNING_DUPLICATE_ENTITY` | 409 | Edited candidate axioms repeat an IRI |
| `E_HITL_ILLEGAL_TRANSITION` | 409 | Review decision on a non-`IN_REVIEW` candidate or a lost concurrent version race |
| `E_IDEMPOTENCY_CONFLICT` | 409 | Same `Idempotency-Key` reused with a different request digest |
| `E_ONTOLOGY_JOB_CONTENTION` | 409 | Four conditional job ordinal allocation attempts failed; retryable |

## 8. Cost control

- Set budgets explicitly: `ai.transport.retryBudgetMs` bounds retries,
  `ai.agent.maxSteps` bounds model calls per question, and `ai.agent.budgetChars` bounds
  prompt size.
- Prefer the zero-model paths: `metric` and `structured` plans issue no model call at all.
- Usage is tallied per tenant and is available for quota enforcement; the extension does
  not perform any background model call that is not attached to an explicit job or run.
- A provider quota error (for example HTTP 429) is surfaced as a retryable error after the
  retry budget is exhausted; it never silently falls back to a different model unless a
  fallback provider is configured explicitly by the operator.
- The implemented product ledger enforces `ai.budget.maxTokensPerTenant` and
  `ai.budget.maxTokensPerRun` before every LLM and embedding call when
  `ai.budget.enabled` is true; a refused call answers `429 E_AI_BUDGET_EXCEEDED` with
  `context.scope` equal to `tenant` or `run` and no provider request is issued. Usage
  records LLM calls, prompt/completion/total tokens, embedding requests, cached requests,
  saved tokens and integer CNY micros priced at `Math.round(tokens * perMillionPrice)`;
  `GET /ai/usage` reports `costCny = costMicros / 1,000,000`. Budget exhausts only block
  subsequent calls, so one admitted call can carry usage past the cap.

## 9. Product AI extension HTTP plane

The product implementation mounts the provider plane on the same NovaDB gateway and
authorizes it through the existing tenancy vocabulary. Requests without `X-Nova-Tenant`
operate on the bootstrap `default` namespace and are admitted without tenant bindings;
requests for a named tenant require `novadb.extension.llm:invoke` for the LLM, usage and
LLM admin routes, or `novadb.extension.embedding:query` for the embedding and embedding
admin routes. Reserved roles `tenant-admin` and `member` do not include those operations;
a tenant administrator must define a custom role and bind it.

| Route | Purpose |
|---|---|
| `POST /llm/chat` | Validate a chat request, apply tier/model routing, consult the semantic response cache when enabled (returning `{...completion, cached: true}` on a hit), otherwise call the resolved LLM provider, record usage and return the normalized completion |
| `POST /llm/chat/stream` | Same closed chat body over SSE; when the semantic response cache is enabled, a hit replays one synthetic delta with `cached: true` and no provider call, and a miss stores the validated terminal completion when the stream ends |
| `POST /embedding/embed` | Deduplicate input texts, serve cached vectors, batch the rest through the resolved embedding provider, record usage and return vectors in input order |
| `GET /ai/usage` | Per-tenant LLM and embedding counters, budget snapshot (used tokens, cost micros/CNY, remaining tokens, exhaustion flag, per-run tokens), embedding cache counters and the `semanticCache` snapshot (`enabled`, `scope`, `threshold`, `maxEntries`, `entries`, `hits`, `misses`, `savedTokens`) |
| `GET /admin/llm/capabilities` | LLM configuration summary, top provider capabilities, priority-ordered candidates, routing summary and budget settings |
| `POST /admin/llm/resolve` | Resolve the selected provider for a token (body `{"token": "novadb.ai.llm"}` or alias `novadb.llm.provider`); answers `409 E_AI_PROVIDER_TIE` on equal top priorities |
| `POST /admin/llm/providers` | Register an OpenAI-compatible LLM provider at runtime (`id`, `baseUrl`, `model`, optional `kind`, `apiKeyRef`, `reasoningStyle`, `timeoutMs`, `headers`, `priority`); returns `{provider}` with the stored summary |
| `GET /admin/embedding/capabilities` | Embedding configuration summary, top provider capabilities, candidates and cache status |
| `POST /admin/embedding/resolve` | Resolve the selected embedding provider for `novadb.ai.embedding` or alias `novadb.embedding.provider` |
| `POST /admin/embedding/providers` | Register an `http` (requiring `baseUrl` and `model`, optional `apiKeyRef`, `dimensions`, `priority`) or `local-hash` (optional `model`, `dimensions` default `384`, `priority`; `baseUrl`/`apiKeyRef` refused) provider at runtime |

Registry semantics: providers are held under canonical tokens `novadb.ai.llm` and
`novadb.ai.embedding` with aliases `novadb.llm.provider` and `novadb.embedding.provider`;
registering an existing id on a token fails with `409 E_AI_PROVIDER_DUPLICATE`; the highest
priority wins and an equal top priority is refused with `409 E_AI_PROVIDER_TIE`; resolving a
token with no provider fails with `404 E_AI_PROVIDER_NOT_FOUND`. Startup configuration
creates an OpenAI-compatible provider when `llm.provider` is `openai-compatible` (with
`baseUrl` and `model`) and an embedding provider when `embedding.provider` is `http` or
`local-hash`.

`POST /llm/chat` accepts a closed body: non-empty `messages` (`role` in `system`, `user`,
`assistant`, `tool`; string `content`; optional `name`, `toolCallId`, `toolCalls` on
`assistant` messages, `reasoningContent`), optional `model`, `tier` (`strong` or `weak`;
requires `ai.routing.enabled`), `temperature` (`0..2`), `topP` (`0..1`), `maxTokens`
(positive integer), `reasoning` (`enabled` boolean and `effort`, with aliases
`minimal`/`low`, `medium`/`high`/`xhigh`, `max`/`ultra` normalized to `low`/`high`/`max`),
`tools`, `toolChoice`, `responseFormat` (`json` or `text`) and `runId`. A `toolCalls` entry
is `{id, type: "function", function: {name, arguments}}`; it is forwarded as `tool_calls`
on the upstream message, and `toolCallId` is forwarded as `tool_call_id`. When routing is
enabled and no explicit `model` is given, the tier (defaulting to `strong` when reasoning
is enabled and `weak` otherwise) selects the configured model and optional reasoning-style
override. Responses carry `{content, reasoningContent, finishReason, model, toolCalls?,
usage}`, with `toolCalls` present when the provider returned tool calls (a null upstream
content with tool calls normalizes to empty `content`) and `usage.reasoningTokens` when
reported by the provider.

`POST /llm/chat/stream` accepts the same closed chat body and answers `text/event-stream`
with `Cache-Control: no-store` and `X-Accel-Buffering: no`. Each delta frame is
`data: {"content"?: string, "reasoningContent"?: string, "finishReason"?: string,
"toolCalls"?: [...]}\n\n`; a `toolCalls` delta entry carries `index` and optional `id`,
`type: "function"` and `function: {name?, arguments?}` fragments, and the stream ends with
`data: [DONE]\n\n`. The built-in provider aggregates upstream tool-call fragments per
index (in index order) into the completed provider result while still emitting each
fragment as a delta. Pre-stream failures use the regular
`application/problem+json` response. A failure after the stream has started emits
`data: {"error":{"code","detail"?,"retryable"}}\n\n` followed by `data: [DONE]\n\n`;
usage is recorded only when the stream completes successfully. Built-in providers stream
upstream OpenAI-compatible SSE chunks with `stream: true` and
`stream_options: {include_usage: true}`; injected providers without a `stream` method fall
back to a single-shot `complete` call delivered as one delta frame.

`POST /v1/llm/*` and `POST /v1/embedding/*` are prefix aliases of the same handlers and RBAC
operations (for example `/v1/llm/chat`, `/v1/llm/chat/stream`, `/v1/embedding/embed`).

OpenAI-compatible client facade: the gateway also serves `POST /v1/chat/completions`,
`POST /v1/embeddings` and `GET /v1/models` with the OpenAI wire shapes so official OpenAI
SDK clients can connect with a base URL of `<server>/v1`. `POST /v1/chat/completions`
accepts the closed OpenAI subset `model` (required), non-empty `messages` (`role` in
`system`, `developer`, `user`, `assistant`, `tool`; string `content`, or null/omitted
content on an assistant message carrying `tool_calls`; optional `name`, `tool_call_id`,
`tool_calls` on assistant messages, `refusal` string or null metadata, `reasoning_content`),
`temperature` (`0..2`), `top_p` (`0..1`), `max_tokens` or `max_completion_tokens`, `stream`,
`stream_options.include_usage` (requires `stream: true`), `reasoning_effort`
(alias-normalized to `low`/`high`/`max`), `tools`, `tool_choice`, `response_format` (`text`
or `json_object`) and `n` (must be `1`); `developer` messages are mapped to `system` and
unknown fields are refused with `422 E_AI_BAD_REQUEST`.
Non-streaming calls return `chat.completion` with `choices[0].message` (including
`reasoning_content` when the provider returns it, `tool_calls` when the provider returned
tool calls, and `content: null` when content is empty alongside tool calls) and `usage`
(`prompt_tokens`, `completion_tokens`, `total_tokens`, optional
`completion_tokens_details.reasoning_tokens`). Streaming calls return `chat.completion.chunk`
frames (a role chunk, content/`reasoning_content`/`tool_calls` delta chunks, a finish chunk
and, when `stream_options.include_usage` is true, a final usage-only chunk with
`choices: []`) followed by `[DONE]`.
`POST /v1/embeddings` maps `model` plus string or string-array `input` onto the embedding
plane and answers the `list` shape with per-item `embedding` in `float` or `base64` encoding
(`encoding_format`); `dimensions` and token-array inputs are not supported. `GET
/v1/models` lists the configured and registered LLM, routing and embedding model ids as
`model` objects. Failures on these three paths use the OpenAI error envelope
`{"error":{"message","type","param","code"}}` where `code` is the NovaDB named code (for
example `E_AI_BAD_REQUEST`, `E_AI_BUDGET_EXCEEDED` or `E_AI_LLM_HTTP_STATUS`) and `type`
maps 400/409/422 to `invalid_request_error`, 401 to `authentication_error`, 403 to
`permission_error`, 404 to `not_found_error`, 429 to `rate_limit_error` and 5xx to
`server_error`; mid-stream failures emit `data: {"error":{...}}` followed by `[DONE]`. The
facade enforces the same tenant header, rate limits, budgets and `novadb.extension.llm:invoke`
/ `novadb.extension.embedding:query` authorization as the native routes. Interoperability
is covered by tests that drive the official `openai` npm SDK (`baseURL: <server>/v1`) for
non-streaming chat, streaming chat with and without usage, tool-call round-trips (assistant
`tool_calls` with null content, tool results and streamed `tool_calls` deltas), embeddings
(float, base64 and cache hits), model listing and SDK error decoding; the SDK is a
dev-only dependency and the product runtime imports no external AI SDK.

`POST /embedding/embed` accepts `{input, model?}` where `input` is a non-empty string or an
array of non-empty strings no longer than `embedding.maxPending`; duplicates are embedded
once and expanded back to input order. Responses carry `{vectors, model, dimensions, usage:
{tokens, requests, cacheHits}}`. A dimension mismatch from the provider answers `422
E_AI_DIMENSION_MISMATCH`; a batch over the pending cap answers `422 E_AI_BATCH_LIMIT`.

Provider injection: `createAiPlane(config, {credentialResolver, llmProvider,
embeddingProvider})` (exposed on the server as `createNovaServer(config, {ai})`) accepts a
custom credential resolver and custom `LlmProvider` / `EmbeddingProvider` implementations
that satisfy the same interfaces as the built-in OpenAI-compatible and embedding providers.
The default credential resolver reads the named environment variable at call time, stripping
an `env://` prefix; missing or empty credentials fail with `503 E_AI_LLM_NOT_CONFIGURED` or
`503 E_AI_EMBEDDING_NOT_CONFIGURED` before any request is sent.

| Code | Status | Meaning |
|---|---|---|
| `E_AI_BAD_REQUEST` | 422 | Chat, embedding or provider registration body is malformed |
| `E_AI_LLM_NOT_CONFIGURED` / `E_AI_EMBEDDING_NOT_CONFIGURED` | 503 | No provider is configured for the token, or the credential reference did not resolve |
| `E_AI_LLM_BAD_RESPONSE` / `E_AI_EMBEDDING_BAD_RESPONSE` | 502 | Provider response is not valid JSON or fails completion shape/usage validation |
| `E_AI_LLM_TIMEOUT` / `E_AI_EMBEDDING_TIMEOUT` | 504 | Per-attempt timeout; retryable |
| `E_AI_LLM_HTTP_STATUS` / `E_AI_EMBEDDING_HTTP_STATUS` | 502 | Provider answered a non-2xx status that is not a retrying 429/5xx; upstream body is truncated to 200 characters |
| `E_AI_LLM_TRANSPORT` / `E_AI_EMBEDDING_TRANSPORT` | 502 | Connection failure or provider threw a non-typed failure; retryable |
| `E_AI_LLM_QUOTA_EXHAUSTED` / `E_AI_EMBEDDING_QUOTA_EXHAUSTED` | 429 | Provider rate limit survived the retry budget; carries `attempts` and, when present, `retryAfterSeconds` |
| `E_AI_PROVIDER_NOT_FOUND` | 404 | No provider is registered for the token |
| `E_AI_PROVIDER_TIE` | 409 | Two providers share the highest priority on a token |
| `E_AI_PROVIDER_DUPLICATE` | 409 | Provider id is already registered for the token |
| `E_AI_BUDGET_EXCEEDED` | 429 | Tenant or run token budget is exhausted; `context.scope` is `tenant` or `run` |
| `E_AI_DIMENSION_MISMATCH` | 422 | Embedding vector width differs from the configured or provider-declared width |
| `E_AI_BATCH_LIMIT` | 422 | Embedding input length exceeds `embedding.maxPending` |
| `E_AI_STATE_CORRUPT` | 500 | Persisted AI state failed schema, version, range or provider validation on startup or merge |
| `E_AI_STATE_LOCKED` | 409 | Another process holds a fresh `ai-state.json.lock` past the lock wait timeout; retryable |
| `E_AI_STATE_PERSIST_FAILED` | 500 | Persisted AI state could not be written atomically; in-memory state is retained and the error is retryable |

Retries: the shared transport retries HTTP 429 and 5xx up to `ai.transport.maxRetries`
while the wall-clock budget `ai.transport.retryBudgetMs` remains, honoring `Retry-After`
(delta-seconds or HTTP date) when it fits in the remaining budget and otherwise applying a
capped exponential backoff starting at 10 ms; a 429 that exhausts retries maps to the quota
error with `Retry-After` context so the problem response carries that header. Other 4xx
responses and malformed JSON are not retried.

Implementation limits: with `ai.persistence.enabled` (default `true`) the registry
additions, token ledger, embedding cache and semantic response cache are persisted to `ai-state.json` in the data
directory with a temporary-file write and atomic rename (`0600`); frequent changes append
single delta records to `ai-state.json.journal` (mode `0600`, folded into the base snapshot
and removed at `journalCompactBytes`, default 64 KiB) so ordinary usage and cache updates no
longer rewrite the whole state file (D-N9u), while a compacted rewrite still happens at the
threshold; writers are serialized by an
exclusive `ai-state.json.lock` file (stale locks older than 30 s are reclaimed and a lock
wait timeout answers 409 `E_AI_STATE_LOCKED`), and each write merges pending ledger,
embedding-cache, semantic-cache and provider-registration deltas onto the persisted
document under the lock so concurrent processes do not clobber each other; the merged state
is adopted back into memory and a stale process converges on its next successful write.
Each read path (`chat`, `chatStream`, `embed`, `usage`, capabilities, resolution and model
listing) stats `ai-state.json` first and reloads it only when the file signature changed,
merging pending deltas onto the loaded document, so another process's usage counts against
tenant budgets, its cached completions and embeddings answer as hits, and a corrupt file
surfaces `E_AI_STATE_CORRUPT` on read while memory state is kept until the file is restored
or removed (D-N9t).
The journal carries a lineage id shared with the base snapshot: a torn tail record is dropped
and rewritten cleanly, a journal from another lineage is ignored and cleaned, and malformed
records fail with `E_AI_STATE_CORRUPT`; `save()` still writes an atomic base snapshot without
journal metadata and clears the journal (D-N9u).
Restored providers whose id collides with a
startup-configured provider are skipped in favour of configuration; state files carry only
`apiKeyRef` names, never key material; streaming responses are not persisted or resumable and
client disconnects do not cancel an in-flight upstream generation; the semantic cache only
covers streaming and non-streaming chat through the same buckets, compares vectors within a fixed attribute bucket and does not
revalidate cached completions against `maxTokens` outside the bucket key; a provider that requires
an older wire format may reject `stream_options`; with persistence disabled, registration at
runtime mutates only the current process; custom provider headers may not carry credentials;
and no vendor SDK or external library is required to call the plane; official OpenAI SDK
clients can connect through the `/v1/chat/completions`, `/v1/embeddings` and `/v1/models`
facade, which implements a closed subset of the OpenAI request fields (`stream_options`
supports only `include_usage`, `n` must be `1`, embeddings accept strings only, and
`dimensions`, penalties and token accounting fields are refused with `E_AI_BAD_REQUEST`);
the provider plane aggregates streamed upstream `tool_calls` fragments per index into its
completed result while the facade forwards each fragment to SDK clients for assembly, and
`/v1/responses`, multimodal content arrays and stream resumption remain unsupported.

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
| `llm.provider` | startup | `openai-compatible` | Use `noop` to disable explicitly |
| `llm.baseUrl` | startup | — | Base URL of an OpenAI-compatible endpoint, without `/chat/completions` |
| `llm.apiKeyRef` | startup | — | Name of an environment variable or secret-store key; plaintext keys are forbidden |
| `llm.model` | startup | — | Model identifier |
| `llm.reasoningStyle` | startup | `generic` | `deepseek` sends `thinking` and `reasoning_effort` and omits `temperature`; `generic` sends only `reasoning_effort` when enabled |
| `llm.timeoutMs` | startup | `30000` | Per-request timeout; timeout is a named error, not a hang |
| `llm.headers.<name>` | startup | — | Extra non-credential headers only |
| `llm.priority` | startup | `0` | Tie-break weight among instances on the same token; equal priority with different instances is refused by name |

Reference configurations include DeepSeek (`llm.reasoningStyle: deepseek`) and any
OpenAI-compatible gateway. A user-supplied provider is accepted by implementing the same
provider interface; no kernel code branches on vendor identity. Weak and strong models
are both supported: the contract's deterministic paths work with a weak model, and richer
reasoning styles improve results with a strong model without changing the API.

### 2.2 Embeddings

| Key | Level | Default | Notes |
|---|---|---|---|
| `embedding.provider` | startup | `noop` | `http`, `local-hash`, or `noop` |
| `embedding.baseUrl` / `embedding.apiKeyRef` / `embedding.model` | startup | — | HTTP provider endpoint and key reference |
| `embedding.dimensions` | startup | provider-defined | A dimension mismatch is refused on write; never truncated or padded |
| `embedding.batchSize` | startup | `64` | Maximum items per batch |
| `embedding.waitTimeMillis` / `embedding.maxPending` | startup | `50` / `1024` | Batching window and pending cap; overflow is a named refusal |
| `embedding.priority` | startup | `0` | Same semantics as LLM |

Embedding calls are cached by content digest, scoped per tenant. The cache scope is frozen
to `tenant`; a global scope is refused because content-addressed keys carry no tenant tag.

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
| `ai.transport.maxRetries` | startup | `8` | Ladder retries for 429 and 5xx |
| `ai.transport.timeoutMs` | startup | `60000` | Per-attempt timeout |
| `ai.transport.retryBudgetMs` | startup | `120000` | Wall-clock ceiling of the whole retry ladder |
| `ai.agent.maxSteps` | HTTP | `0` | Model calls per question; `0` performs seed retrieval only, zero model calls |
| `ai.agent.budgetChars` | HTTP | `40000` | Total prompt character budget across multi-step retrieval |
| `ai.usage.scope` | frozen | `tenant` | Usage tallies are per tenant and cannot be aggregated across tenants |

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
| `novadb-federation` | Dual-datacenter mirror; the non-home side is read-only for local writes |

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
| `/ontology/runs/{runId}/resume` | POST | event (SSE) | Resume a run with a decision |
| `/ontology/ground` | POST | control | Create a grounding job |
| `/ontology/grounding/{model}` | GET | control | Read a semantic model |
| `/ontology/grounding/{model}/rebind` | POST | control | Rebind physical locations |
| `/ontology/jobs/{jobId}` | GET | control | Job status and statistics |

### 6.1 Example: start learning and review a candidate

```bash
curl -sS -X POST https://novadb.example/ontology/learn \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: learn-1' \
  -d '{"tables": ["Orders"], "texts": ["contract-terms"], "maxCandidates": 50}'

curl -sS https://novadb.example/ontology/candidates

curl -sS -X POST https://novadb.example/ontology/candidates/cand-408ea5166211/review \
  -H 'Content-Type: application/json' \
  -d '{"decision": "approve", "reason": "matches domain glossary"}'
```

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
| `E_STORAGE_READ_ONLY` | 409 | Write or checkpoint on a non-home mirror |
| `E_STORAGE_SCHEMA` | 400 | Empty batch, malformed remote entry, or unparseable request row |
| `E_STORAGE_UNSUPPORTED` | 400 | Unknown storage operation |
| `E_NOT_LEADER` | 409 | Non-leader received a direct write or mirror |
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

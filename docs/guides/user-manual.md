# NovaDB User Manual

This manual describes the externally visible contract. Paths, envelope keys, error codes,
and configuration names are stable; adding a capability never changes the meaning of an
existing one.

## 1. Onboarding in one minute

1. **Model your data as tables.** A table holds one class of records and owns indexes,
   lifecycle rules, and analytical policies.
2. **Write items.** Every write is a single-resource operation: `PUT /tables/{table}/items/{key}`
   or an atomic batch through `POST /tables/{table}/items`.
3. **Register views for semantics.** A view is a named, immutable recipe (`sql`, `cypher`,
   `ontology`, `shape`, or `rules`) that defines how stored bytes are interpreted.
4. **Query through one endpoint.** `POST /queries` with `lang` set to `sql`, `cypher`,
   `sparql`, or `assess`. All languages share the same normalization and projection path.
5. **Use jobs for background work.** Creation, loading, closure rebuilds, archiving,
   backfills, and compaction are `POST /jobs` with a `kind`. Jobs are idempotent and
   observable. `POST /tables` and `PATCH /tables/{table}` answer `202` with a `Location`
   header pointing at the job that carries the work.

## 2. Base URLs and transport

| Surface | Base |
|---|---|
| Data plane and control plane | `https://<host>` |
| Operations plane | `https://<host>/control` (separate management port) |
| SQL | PostgreSQL wire protocol on a dedicated port parallel to HTTPS |

- All traffic is HTTPS. Credentials are injected by the deployment gateway; the user-facing
  API does not define credential fields in request bodies.
- Requests and responses are UTF-8 JSON with `Content-Type: application/json`.
- Timestamps use ISO 8601 and are audit metadata only; they never participate in
  consistency decisions.
- Paths use plural nouns and kebab-case; verbs live in the HTTP method. Singleton resources
  are singular: `/cluster`, `/runtime`.

## 3. Core resources

| Resource | Path | Purpose |
|---|---|---|
| Table | `/tables`, `/tables/{table}` | Data container, capacity, indexes, lifecycle, analytics policy |
| Item | `/tables/{table}/items/{key}` | One record addressed by primary key |
| View | `/views`, `/views/{name}` | Immutable semantic recipe |
| Query | `/queries` | One read-only analytical action across SQL, Cypher, SPARQL, and assessment |
| Job | `/jobs`, `/jobs/{jobId}` | Background work with status, cancellation, and idempotency |
| Tenant | `/tenants` and nested role, binding, quota, audit, support-grant paths | Multi-tenant administration |
| Manifest | `/manifests/{id}` | Frozen, directly addressable snapshot descriptor |

## 4. Response envelope

Native control-plane and Workbench success responses carry exactly five keys, independent
of order:

```json
{
  "results": [],
  "applied": null,
  "degraded": null,
  "checks": [],
  "explain": {}
}
```

External protocols (SQL wire, Kafka wire, S3-style, OTLP) receive protocol-native payloads.
The gateway maps the envelope at the protocol boundary; the five reserved keys never cross it.

## 5. Errors

Errors use `application/problem+json`:

```json
{
  "type": "https://novadb.dev/problems/watermark-not-reached",
  "title": "WATERMARK_NOT_REACHED",
  "status": 409,
  "detail": "The just-committed write has not entered the analytical projection yet.",
  "publishedWatermark": 88231,
  "requestedWatermark": 88240,
  "retryable": true,
  "fallback": "GET /tables/Orders/items/42"
}
```

| Field | Meaning |
|---|---|
| `type` | Stable problem type URI |
| `title` | Machine-readable error name |
| `status` | HTTP status code |
| `detail` | Human-readable explanation |
| Extension fields | Error-specific data such as watermarks, manifest ids, `hint`, `cause`, `degraded` |
| `retryable` | Whether an identical retry may succeed |
| `fallback` | An action that can be taken immediately instead |

### 5.1 Status codes

| Code | Meaning |
|---|---|
| 200 | Success with body |
| 201 | Resource created (view registration, read-barrier creation) |
| 202 | Job accepted; `Location` points to `/jobs/{jobId}` |
| 204 | Success without body (delete, close) |
| 400 | Shape validation failure with field details |
| 404 | Resource or view not found |
| 409 | Conflict: watermark, epoch fence, conditional check, view conflict, stale closure epoch |
| 412 | `If-Match` precondition failed |
| 422 | Semantic refusal: wall-clock predicate, cross-group operator, backfill required, query budget, boundary hit |
| 429 | Capacity or federation quota exhausted; `Retry-After` is present |
| 503 | Analytical execution domain or remote side unavailable; carries `jobId` or `cause` |

### 5.2 Selected named errors

| Error | Status | When |
|---|---|---|
| `WATERMARK_NOT_REACHED` | 409 | A read requirement exceeds the projection watermark |
| `E_STORAGE_EPOCH_FENCED` | 409 | Write epoch is behind the fence, or a promote did not advance the epoch |
| `E_STORAGE_IDEMPOTENCY_CONFLICT` | 409 | Same idempotency key reused for different content; same-key duplicate checkpoints fold with `duplicate: true` |
| `E_STORAGE_POSITION_CONFLICT` | 409 | Expected log position differs from current position |
| `E_STORAGE_READ_ONLY` | 409 | Local write attempted on a read-only mirror |
| `E_STORAGE_SCHEMA` | 400 | Malformed storage request or batch |
| `E_STORAGE_UNSUPPORTED` | 400 | Unknown storage operation |
| `E_NOT_LEADER` | 409 | Non-leader received a direct write |
| `E_ANALYTICS_UNAVAILABLE` | 503 | Externalized consistency detail; inspect `/jobs/{jobId}` |

## 6. Idempotency, pagination, and limits

- **Idempotency.** Send `Idempotency-Key` on writes, jobs, and queries. The first result is
  stored and returned for every replay; an identical key with different content is refused
  with `E_STORAGE_IDEMPOTENCY_CONFLICT`.
- **Pagination.** Collection reads and `/queries` use cursor pagination returning
  `nextCursor` and a `Link: <...>; rel="next"` header. Cursors are bound to an epoch; after
  an epoch change a stale cursor fails with `409 EPOCH_FENCED` rather than silently
  re-routing.
- **Offset.** `OFFSET` in full algebraic queries is always refused (`SPARQL_OFFSET_FORBIDDEN`)
  because it requires full materialization.
- **Rate limiting.** Per-table ledgers account for `rcu`, `wcu`, `evaluatedItems`,
  `returnedItems`, `evaluatedBytes`, and `tier`. Exceeding a limit returns `429` with
  `Retry-After`. Analytical work is bounded by a separate background budget attached to an
  isolated process pool and never consumes the online budget.

## 7. Common workflows

### 7.1 Create a table and write items

```bash
curl -sS -X POST https://novadb.example/tables \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: create-orders-1' \
  -d '{
    "tableName": "Orders",
    "key": {"partitionKey": "customerId", "sortKey": "orderId"},
    "billingMode": "PROVISIONED",
    "rcu": 200,
    "wcu": 200,
    "indexes": [],
    "lifecycleRule": {"tierAfterSeconds": 86400, "archiveRetentionSeconds": 2592000}
  }'

curl -sS -X PUT https://novadb.example/tables/Orders/items/42 \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: item-42-v1' \
  -d '{"customerId": "c-9", "orderId": 42, "total": 125.50, "status": "open"}'
```

### 7.2 Register a view and query it

```bash
curl -sS -X POST https://novadb.example/views \
  -H 'Content-Type: application/json' \
  -d '{"name": "orders_by_total", "lang": "sql",
       "columns": {"customerId": "STRING", "orderId": "INT64", "total": "FLOAT", "status": "STRING"}}'

curl -sS -X POST https://novadb.example/queries \
  -H 'Content-Type: application/json' \
  -d '{"lang": "sql", "text": "SELECT customerId, sum(total) AS spend FROM orders_by_total WHERE status = :s GROUP BY customerId",
       "params": {"s": "open"}, "tables": ["Orders"], "freshness": "READ_YOUR_WRITES"}'
```

Graph queries use `lang: "cypher"`; semantic queries use `lang: "sparql"` with the same
`POST /queries` entry. A query may pin a frozen snapshot with `manifestId`; otherwise the
response carries the watermark that produced it.

### 7.3 Run a background job

```bash
curl -sS -X POST https://novadb.example/jobs \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: backfill-1' \
  -d '{"kind": "ANALYTICS_BACKFILL", "tableName": "Orders", "fromLsn": 0}'
# -> 202 Accepted, Location: /jobs/{jobId}

curl -sS https://novadb.example/jobs/{jobId}
```

### 7.4 Self-service tenant administration

A Tenant Admin manages roles, bindings, and quotas inside its own tenant:

```bash
curl -sS -X PUT https://novadb.example/tenants/acme/roles/analyst \
  -H 'Content-Type: application/json' \
  -d '{"permissions": ["table:read", "query:execute"]}'

curl -sS -X PUT https://novadb.example/tenants/acme/bindings/alice/analyst
```

Cross-tenant support access requires a tenant-approved, time-limited grant created through
`POST /tenants/{tenant}/support-grants`; there is no implicit platform read path.

## 8. Configuration

Configuration follows a three-level permission model: **frozen** (immutable after startup),
**startup** (read from environment or config file at boot), and **HTTP** (hot-updatable
through the control plane).

| Area | Representative keys | Level | Default |
|---|---|---|---|
| LLM provider | `llm.provider`, `llm.baseUrl`, `llm.apiKeyRef`, `llm.model`, `llm.reasoningStyle`, `llm.timeoutMs` | startup | provider `openai-compatible`; key reference required for real calls |
| Embeddings | `embedding.provider`, `embedding.baseUrl`, `embedding.apiKeyRef`, `embedding.model`, `embedding.dimensions`, `embedding.batchSize` | startup | provider `noop` |
| Ontology learning | `ontology.learning.enabled`, `ontology.learning.minCount`, `ontology.learning.maxWords`, `ontology.learning.minCohesion` | startup | disabled, `1`, `3`, `0.5` |
| Mapping and calibration | `ontology.mapping.shortlistSize`, `ontology.mapping.sync.enabled`, `ontology.mapping.sync.intervalMillis` | startup / HTTP | `8`, disabled, `60000` |
| Transport and retries | `ai.transport.maxRetries`, `ai.transport.timeoutMs`, `ai.transport.retryBudgetMs` | startup | `8`, `60000`, `120000` |
| Query defaults | `ontology.projection.entailment.default` | startup | `none` |

Secret material is never stored in configuration values: `llm.apiKeyRef` and
`embedding.apiKeyRef` name an environment variable or secret-store key. The value is
resolved at call time and never written to logs, tables, or response bodies.

## 9. Operational surface

- `GET /cluster` — group topology, leadership, and per-group status. The single-node build
  reports one group (`1`), one leader (`node-1`) and honest empty sections; `include` accepts
  `topology | balance | liveness | pools | manifests | views | jobs | groups | federation |
  dl | drift | capacity` or `all`.
- `GET /tables/{table}/diagnostics` — read-only per-table health and projection lag.
- `POST /barriers` — synchronous read barrier; `201` with `barrierId`, `readBarrier:
  "READ_INDEX"`, `consistencyLevel`, `lsn`, `epoch` (alias of `POST /cluster {"kind":"READ_BARRIER"}`).
- `POST /transactions` — atomic operations (`PUT`/`DELETE`) across tables in group `1`; a
  `groups` list that names any other group is refused with `409
  E_CROSS_GROUP_ATOMIC_DISABLED` (alias of `POST /cluster {"kind":"CROSS_GROUP_TX"}`).
- `DELETE /runtime` — graceful shutdown (`204`; alias of `POST /cluster {"kind":"SHUTDOWN","drain":true}`).
- `GET /tenants/{tenant}/audit` — hash-chained audit entries for the tenant.

### 9.1 Single-node implementation limits

The current single-node build implements the following job kinds durably:
`CREATE_TABLE`, `CREATE_INDEX`, `DROP_INDEX`, `ANALYTICS_BACKFILL`. All other kinds in the
public vocabulary (`ARCHIVE_UNIT`, `COMPACT`, `RESHARD`, `PURGE`, `ONTOLOGY_LOAD`,
`CLOSURE_REBUILD`, `READ_BARRIER`, `CROSS_GROUP_TX`, `SHUTDOWN`) are refused with `422
E_SEMANTIC_UNSUPPORTED` rather than silently accepted. Single-node jobs commit to a terminal
state inside the accepting request, so `DELETE /jobs/{jobId}` answers `409 E_JOB_TERMINAL`
with the terminal state in `context`; in-flight cancellation arrives with the clustered
runtime. Views are validated per language (`sql` requires a non-empty `columns` type map;
`cypher` requires typed `nodes` and optional `edges` that connect declared labels;
`ontology` requires `ruleSetId` and optional `imports`; `shape` requires `targetClass` and
typed `constraints`; `rules` requires non-empty `rules` and a `closurePolicy` of `NONE`,
`RDFS` or `OWL_RL`).

## 10. Compatibility notes

- Views are immutable: register a new name to change semantics.
- Snapshots and manifests are immutable; restoring creates a new position.
- Unknown fields in configuration parsing and unknown tier combinations are refused by name,
  never ignored.

# NovaDB — Architecture, User Documentation and Implementation

NovaDB is a multi-model data service with a single commit chain: one replicated log is
the only source of truth, and every query surface — relational SQL, property-graph Cypher,
SPARQL with a third ontology projection, vector search, and AI-assisted ontology learning —
reads a consistent projection of that same log. There is no second write path and no second
truth.

This repository is the public, English-only home for NovaDB. It contains the external design
documentation (high-level architecture, user manual, AI extension guide, evaluation protocol)
and the production implementation packages. Internal working documents — competitive landscape,
optimization roadmap, audit reports and progress tracking — live in a separate repository and
are deliberately kept out of this one.

## Target architecture and conformance

The frozen target architecture is the single-log, multi-model design in
[docs/architecture/overview.md](docs/architecture/overview.md) and the NovaDB white paper. Its
delivery packages are `@agentix-e/novadb-node` (`packages/node`, which also contains the
kernel ontology projection under `src/ontology/` with its `ontology-worker` and
`federated-worker` bins), `@agentix-e/novadb-cluster` (`packages/cluster`, built on the
npm-installed `@agentix-e/db-cluster@3.0.0`) and `@agentix-e/novadb-federation`
(`packages/federation`, built on the npm-installed `@agentix-e/db-federation@3.0.0`) in the
one-way chain `specs <- node <- cluster <- federation`; `@agentix-e/novadb-specs` is the
type-only contract base.
The cluster package owns the cluster HTTP data plane and a federation extension port, and the
federation package injects its runtime factory into it instead of the cluster importing upward.
The Workbench and AI extension packages live in `packages/extensions/workbench`
(`@agentix-e/novadb-extension-workbench`, one `workbench-gateway` bin, `./ui` exports) and
`packages/extensions/ai` (`@agentix-e/novadb-extension-ai`, zero runtime dependencies, five
capability bits) (D-N8m). D-N8n created the remaining frozen-layout packages:
`packages/extensions/monitor` (`@agentix-e/novadb-extension-monitor`),
`packages/extensions/aws` (`@agentix-e/novadb-extension-aws`),
`packages/extensions/gcp` (`@agentix-e/novadb-extension-gcp`),
`packages/extensions/mqs` (`@agentix-e/novadb-extension-mqs`) and `packages/extensions/dvs`
(`@agentix-e/novadb-extension-dvs`). All five declare an empty runtime dependency closure,
a single `.` export with `types`/`development`/`import` conditions, no bin, and their own
catalogued error classes; the node composition root injects their gateways through
`createMonitorGateway`, `createAwsGateway`, `createGcpGateway`, `createMqsGateway` and
`createVirtualizationGateway` under `config.extensions.{monitor,aws,gcp,mqs,virtualization}`.
The only remaining layout deviation in the gate ledger is
`packages/node/src/ontology/grounding`.

The package boundary and base-dependency declarations are restored (D-N8b), and the cluster
consensus runtime now delegates to `@agentix-e/db-cluster@3.0.0` primitives (D-N8c): each
group runs on the base `RaftGroup`/`RaftAdapter` consensus runtime, durable `SqliteStorage`
(SQLite WAL with `synchronous = FULL`), base chunked snapshots and the base fencing token
primitives, while NovaDB keeps its deterministic KV state machine, idempotency ledger,
authority validation, group routing and HTTP surface. The federation runtime adopts the
`db-federation` HLC contract (D-N8d): `active-active` and `primary-standby` topologies over
immutable HLC-stamped envelopes, last-writer-wins convergence ordered by HLC stamp with a
content-digest and tombstone tie-break on equal stamps, dual deduplication on
`(origin, group, lsn)` positions and per-group key watermarks, and relay suppression for
already-ingested entries. Read-only standby nodes can declare outbound peers as subscription
targets, poll `POST /federation/watermark`, and report per-origin subscription lag (D-N8e);
SPARQL `SUM` aggregates over rows joined from cross-DC `SERVICE` fan-out are refused with
`FANOUT_SUM_REJECTED`. Federation peer traffic now runs over mutual TLS when `federation.tls`
is configured (D-N8f): a `TcpSecureTransport` from `@agentix-e/db-federation/transport`
binds the mTLS listener, exchanges JSON RPC frames for the four peer routes, maps handler
failures to named federation errors, derives numeric wire ids from `transportNodeId` or the
cluster id, requires `https` peers with unique wire ids, and makes the HTTP peer bridge answer
`403 E_FEDERATION_FORBIDDEN` while `/federation/status`, `/federation/sync` and
`/federation/retry` remain on HTTP. Federation now also persists an object-level CDC ledger
keyed by `(dc, uri, watermark)` (D-N8g): SET/DELETE envelopes derive
`novadb://<group>/<key>` and a SHA-256 change digest, the inbox stores the highest applied
canonical HLC stamp per origin and object (older stamps are stale, equal stamps with the
same digest are duplicates or reapplying drifted repairs, equal-stamp entry conflicts fail
with `409 E_FEDERATION_CDC_CONFLICT`, and equal-stamp repairs still resolve by value digest
and tombstones), `GET /federation/status` reports `cdc.tracked` and `GET /federation/cdc`
serves the persisted ledger. Independent per-DC three-replica Raft group sets federating
through gateways, leader-loss survival, and a dual-DC multi-process active-active peer-loss
test with exhausted retry budgets, dead letters, restart and `POST /federation/retry`
recovery are covered by real tests. Consensus groups now share the single-node table, item,
view, job and tenancy commit chain (D-N8h): each group replica embeds the deterministic
engine data plane, engine records travel through the same Raft log, snapshot (format v2) and
replica digest as KV commands, and `RaftGroup.executeResource` stages and commits typed
engine operations through the shared log. The cluster HTTP gateway now exposes that data
plane under `/engine/<groupId>/...` (D-N8i, extended by D-N8j): tables (create job, patch,
list, detail with diagnostics), items (batch write, scan and conditional put/patch/delete
with `ETag`, `If-Match`, `If-None-Match` and `Idempotency-Key`), views, jobs (create, list,
get, cancel), manifests, queries (SQL, Cypher and SPARQL evaluated on the applied replica),
read barriers, transactions and complete tenant administration (tenants, admins, roles,
bindings, quotas, audit chains and support grants with the single-node `via: tenancy`
envelope and tenancy checks). Reads take the group lease/read-index proof before serving
the applied replica engine, writes run on the leader staging planner and commit through the
shared group log, and followers forward both reads and writes to the group leader over the
typed `forwardEngine` message while preserving catalog error codes; requests pass the
single-node tenant data-plane authorization and concurrency gate. The kernel ontology projection lives inside the single-node package (D-N8l): Turtle/N-Triples
parsing, the SPARQL algebra and evaluation engine, RDFS/OWL-RL/OWL-EL closure and assessment,
SHACL-style closed shapes, the `SERVICE` federation client and shared RDF indexing live under
`packages/node/src/ontology/{semantics,algebra,reasoning,shacl,federation,grounding,projection,support}`, and the
node package exports three bins: `novadb`, plus two JSON-Lines stdio capability bins
`bin/ontology-worker.mjs` (capability `ontology`; deterministic evaluation, never imports
`src/ontology/federation/`) and `bin/federated-worker.mjs` (capability `federatedService`;
federation I/O, never imports `src/ontology/algebra/` or `src/ontology/semantics/`).
`planOntologySpawns` maps the closed capability set (`ontology`, `federatedService`) to those
bins and refuses unknown capabilities; ontology modules import the single node error catalogue
from `src/errors.ts`. The extension planes moved out of the node package: Workbench and AI (D-N8m), then Monitor,
AWS, GCP, MQS and Virtualization (D-N8n). `packages/extensions/workbench` owns the
view/session backend, browser assets and the single JSON-Lines stdio `workbench-gateway` bin;
`packages/extensions/ai` owns the provider plane with an empty runtime dependency closure and
no bin; Monitor, AWS, GCP, MQS and Virtualization are dependency-free packages with a
single `.` export and no bin. Every extension package carries its own catalogued `NovaError`
class (structurally recognised across the package boundary), exposes a `development` export
condition for source-level tests, and never imports the node package; the node HTTP
composition root injects their gateways through `createWorkbenchGateway`, `createAiGateway`,
`createMonitorGateway`, `createAwsGateway`, `createGcpGateway`, `createMqsGateway` and
`createVirtualizationGateway` only when the matching `config.extensions.*` switch is
enabled, so a disabled capability removes its routes and `/capabilities` entry.
`scripts/layout-gate.mjs` enforces the documented package locations, the extension package
manifests, bins, exports and import isolation, the node ontology module directories and bin
isolation, and records the remaining known deviations in an explicit ledger.
The remaining
design-conformance debt is recorded in
[docs/architecture/design-conformance.md](docs/architecture/design-conformance.md):
cross-group atomic coordination, OWL 2 DL classification, the remaining PostgreSQL wire
and extension surfaces and the cluster consensus transport mTLS are not complete. Those
are open P1 items and are not claimed as conforming.

## Status

| Item | State |
|---|---|
| Architecture contract | Frozen and documented (see [docs/architecture/overview.md](docs/architecture/overview.md)) |
| Single-node implementation | `@agentix-e/novadb-specs` (type-only contracts) and `@agentix-e/novadb-node` (config, checksummed WAL, item engine, jobs, views, transactions, queries, manifests, tenancy, HTTP gateway) implemented and covered by tests |
| Single-cluster Multi-Raft runtime (db-cluster base runtime adopted; shared engine commit chain unified) | `@agentix-e/novadb-cluster` in `packages/cluster` (depending on npm-installed `@agentix-e/db-cluster@3.0.0` and `@agentix-e/novadb-node`) and the `novadb-cluster` CLI implement real-TCP Multi-Raft groups over the base `RaftGroup`/`RaftAdapter` consensus runtime, durable per-group `SqliteStorage` (SQLite WAL with `synchronous = FULL`; per-commit WAL fsync kept, per-write `wal_checkpoint(TRUNCATE)` replaced by a WAL-only barrier so heartbeats are not blocked past election timeouts, WAL compaction left to SQLite autocheckpoint and `close()`), base chunked snapshot capture/install, base fencing token minting/admission (`mintFencingToken`, `FencingTokenGuard`), base read barriers, and a shared-transport adapter (`ClusterRaftTransport`) that carries base Raft wire messages inside the frozen 4-byte length prefix plus 30-byte `SCDB` frame (`magic`, `layout`, `shardId`, `u64 index`, `u64 term`, CRC32 computed through the `db-cluster` base helper) while preserving binary snapshot payloads. NovaDB retains the deterministic KV state machine and idempotency ledger (`KvReplica`), command/fencing validation, election NOOP barrier, group routing/forwarding, partition injection and HTTP gateway. Each group replica also embeds the deterministic single-node engine data plane (`Engine.openReplica`): engine records (tables, items, views, jobs, tenants, roles, bindings, quotas, grants, audit, manifests, ontologies, usage and the idempotency ledger) travel through the same Raft log, version-2 snapshot and replica digest as KV commands (`parseReplicatedPayload`), and `RaftGroup.executeResource` stages typed single-node engine operations on a leader-side `Engine.openStaging` planner and commits each captured record through the shared log with serialised proposals and revision-based planner resynchronisation. The HTTP gateway adds `/engine/<groupId>/...` engine routes (D-N8i, extended by D-N8j) for tables, items, views, jobs, manifests, queries, read barriers, transactions and full tenant administration (tenants, admins, roles, bindings, quotas, audit and support grants) with leader forwarding, lease/read-index read barriers, tenant authorization, tenancy envelope checks, and conditional ETag semantics. Exercised by single-process, three-node, five-node and spawned-CLI multi-process E2E tests including leader kill/restart catch-up and partitions, plus shared-data-plane convergence, snapshot/restart, leader-switch and forwarded engine HTTP tests. Cross-group atomic coordination, OWL 2 DL classification, remaining PostgreSQL wire features and the cluster transport mTLS remain open P1 items |
| Multi-cluster federation runtime (symmetric HLC federation, mTLS transport, standby watermark subscriptions, fan-out SUM refusal, per-DC group sets and CDC watermark ledger) | `@agentix-e/novadb-federation` in `packages/federation` (depending on npm-installed `@agentix-e/db-federation@3.0.0` and injected into the cluster through the cluster extension port; `novadb-federation` CLI) implements symmetric `active-active` and `primary-standby` topologies with immutable HLC-stamped envelopes, durable per-peer outboxes, per-node inbox ledgers persisted at version 2 (log-entry positions keyed by `(origin, group, lsn)`, per-key HLC watermarks with value digests, the restored HLC clock and a persisted `(dc, uri, watermark)` CDC ledger with change digests exposed through `GET /federation/cdc` and `status.cdc.tracked`), last-writer-wins convergence ordered by HLC stamp with content-digest and tombstone tie-break on equal stamps, relay suppression for ingested `fed:`/`fed-ae:` entries, Merkle-bucket anti-entropy repair and quota admission, read-only standby watermark subscriptions (`POST /federation/watermark`, periodic polling with per-origin `remoteApplied`/`localApplied`/`lag` status over the peer's `exportedIndex` stream), SPARQL `FANOUT_SUM_REJECTED` refusal of `SUM` over cross-DC `SERVICE` fan-out rows, and optional mutual-TLS peer transport (`federation.tls` binds `TcpSecureTransport` from `@agentix-e/db-federation/transport` for JSON RPC frames on the four peer routes, requires `https` peers and unique numeric wire ids derived from `transportNodeId` or cluster-id digits, reports `transport: "mtls"` and answers `403 E_FEDERATION_FORBIDDEN` on the HTTP peer bridge), exercised by in-process, three-node mTLS, independent two-process active-active/primary-standby, independent per-DC three-replica Raft group-set and dual-DC peer-loss/dead-letter/retry-recovery E2E tests |
| Kernel ontology projection | Owned by `@agentix-e/novadb-node` under `packages/node/src/ontology` (D-N8l): Turtle 1.1 and N-Triples parsing, the SPARQL 1.1 query engine, RDFS/OWL-RL/OWL-EL closure and assessment, SHACL-style closed shapes, shared RDF indexing, the 22 ontology error codes in the single node error catalogue, and the `SERVICE` federation client, exposed through two JSON-Lines stdio bins in `packages/node/bin`: `ontology-worker.mjs` (capability `ontology`; operations `ping`, `parse-turtle`, `evaluate-sparql` with a default 1024-step path budget, `evaluate-assessment`) and `federated-worker.mjs` (capability `federatedService`; operations `ping`, `normalize-service-endpoint`, `fetch-sparql` over a real `ServiceFederationClient`). `planOntologySpawns` validates the closed capability set and returns `{capability, worker, entry}` records; tests assert the two runtime import graphs are disjoint (`ontology-worker` never reaches `src/ontology/federation/`, `federated-worker` never reaches `src/ontology/algebra/` or `src/ontology/semantics/`), that ontology modules only import inside `src/ontology` or `src/errors.ts`, and that the node `bin` manifest exposes `novadb` plus the two worker bins |
| Query algebra slice | `POST /queries` implements the SQL/Cypher subset plus a read-only SPARQL 1.1 query profile (BGP, OPTIONAL, UNION, FILTER, BIND with typed value expressions and SPARQL built-ins plus `STRDT`, `STRLANG`, `STRSTARTS`, `STRENDS`, `CONTAINS`, `STRBEFORE`, `STRAFTER`, `SUBSTR`, `REPLACE`, `ENCODE_FOR_URI`, `LANGMATCHES`, `SAMETERM`, `ISNUMERIC`, `ABS`, `CEIL`, `FLOOR`, `ROUND`, inline VALUES data blocks with UNDEF and trailing VALUES clauses, MINUS, aggregates `COUNT`/`SUM`/`AVG`/`MIN`/`MAX`/`GROUP_CONCAT`/`SAMPLE` with `DISTINCT` arguments and typed value-expression arguments, expression projections `(expr AS ?v)`, `GROUP BY` variables and expressions, `HAVING`, forward, inverse and negated property paths, subqueries, DISTINCT/REDUCED, ORDER BY, LIMIT/OFFSET slices, IN/NOT IN, EXISTS/NOT EXISTS, predicate/object lists, `@lang` tags, BASE resolution, ASK, CONSTRUCT graph templates, DESCRIBE IRI/variable/wildcard graph results, and live `SERVICE` / `SERVICE SILENT` federation; group-scoped `FILTER` evaluation, independent `UNION`/nested-group joins, exact scaled-decimal `SUM` and `AVG`, and multiset-preserving property paths are covered by local regressions and a pinned W3C SPARQL 1.1 harness run), four-metric local vector `nearest` search, durable tenant-scoped `ONTOLOGY_LOAD` with N-Triples and Turtle 1.1 (`ttl`) parsing and WAL replay, and bounded runtime ontology assessment (`rdfs`, `owl2rl`, `owl2el` profiles, disjointness detection, closed SHACL-style node shapes); tested by real HTTP/WAL/remote-endpoint tests with four-dimension coverage ≥95% per source file. `SERVICE` fetches run under a `federation` allowlist with `authToken`, `timeoutMs`, `quotaPerMinute` and `maxPathNodes` admission, require an ETag snapshot anchor, return frozen anchors with `federated: true` and `verdict: UNVERIFIED`, and rewrite `SERVICE SILENT` failures to `FEDERATED_SILENT_REJECTED`; a `SUM` aggregate whose group members include variables bound by a `SERVICE` slice is refused with `422 FANOUT_SUM_REJECTED` (local `SUM` and non-`SUM` aggregates such as `COUNT` remain available); variable service endpoints, `FROM`/`GRAPH`, blank-node query/template patterns, expressions inside CONSTRUCT templates and SPARQL Update are not implemented |
| Ontology assessment | `lang: "assess"` runs deterministic closure for the three runtime profiles, disjointness and closed shapes, and refuses online (`owl2dl`) and frozen (`owl2dl-frozen`) DL reasoning by name |
| Workbench and browser axis | `@agentix-e/novadb-extension-workbench` in `packages/extensions/workbench` (D-N8m; `workbench-gateway` bin, `ui/` browser assets, `./ui` exports, injected by the node composition root through `config.extensions.workbench`) implements the Workbench view layer and its session layer: closed-key `ViewDescriptor` validation with JSON-only payloads that reject backend field names at any depth, SHA-256 derived view ids, ACL field redaction and fail-closed row scoping (`applyViewAcl`), a deterministic `RendererRegistry` with capability negotiation (`require`, `prefer`, `strict`/`degrade`) over the built-in `chart-board`, `table-board`, `layout-board` and `chart-server` renderers (with deployment-configured supported contract majors, opt-in third-party registration and a default priority), dense-sequence AG-UI events and SSE framing with `id:` lines, server-compiled `chart.board` descriptors through the npm-installed `@agentix-e/nl2charts-core`, `-chart`, `-openui` and `-spec` packages (1.0.0), data-by-reference (`queryRef` payloads plus `GET /workbench/data/{queryRef}`), bounded per-tenant LRU result and view stores, `json`/`openui` adapters, a registry-derived UI manifest and CSP-protected reference browser assets (`/workbench/ui/`) with manifest-driven browser renderers for `chart.board`, `workbench.table` and `workbench.layout` (composed panels loading rows by `queryRef` through a generic runtime context), a reference page form that renders any stored view by id while honoring the server-negotiated renderer (`requiredPayload`/`acceptsMajors` manifest entries let the fallback path mirror payload and contract-major arbitration, and a negotiated server-only renderer fails closed with `E_UI_NO_MODULE`), third-party registered kinds rendered through the same manifest path, and `table-board` sortable column headers (`aria-sort` cycle ascending/descending/none) with optional `payload.pageSize` paging (previous/next controls and a polite live page status) exercised by headless Chromium and axe-core tests at both desktop and 420×900 mobile viewports with zero accessibility violations. The session layer adds deployment-declared link channels with typed values (`id`, `ids`, `filter`, `scalar`), normalisation, dense sequence numbers, self-delivery suppression, cycle and hop-budget refusal, handler isolation and epoch fencing (`GET`/`POST /workbench/link`, `POST /workbench/link/rebase`); transport catalog negotiation over `sse`, `long-poll` and `websocket` with capability floors, `strict`/`degrade`, distinct unknown/not-acceptable/unsatisfied codes, four-way event classification and counted extension dropping, and `Last-Event-ID` stream resume (`GET /workbench/transports`, `GET /workbench/stream`); and an opt-in hash-chained audit log of stream and action digests whose replay recomputes each entry and names chain breaks, unknown ops or the first diverging sequence (`GET /workbench/audit`, `POST /workbench/replay`). The control plane adds stored descriptors (`POST /workbench/views`), layout composition (`POST /workbench/layouts`, `GET /workbench/layouts/{layoutId}`), window pagination (`field`, `cursor`, `limit`), locale copy catalogues (`locale`) and view action dispatch (`POST /workbench/actions`) whose audit entry carries the action id as `subject`; third-party renderers can be registered and removed at runtime (`POST`/`DELETE /workbench/renderers`) when `workbench.allowThirdPartyRenderers` is enabled. Event shapes and the SSE data binding follow AG-UI protocol 1.0 (`TEXT_MESSAGE_CONTENT` carries a string `delta`, `RUN_FINISHED` carries a `TokenUsage[]` usage array, and `STATE_DELTA` operations are validated against the JSON Patch op set `add`/`remove`/`replace`/`move`/`copy`/`test` with required `value`/`from` fields), are checked against the official `@ag-ui/core@1.0.6` EventSchema, and are consumed end-to-end by the official `@ag-ui/client@1.0.6` `HttpAgent`/`runHttpRequest`/`transformHttpEventStream`/`verifyEvents`/`parseSSEStream` pipeline (including `Last-Event-ID` resume and rejection of legacy `content`-only text deltas). With `workbench.persistence.enabled` (default `true`) the per-tenant link buses (epoch, dense sequence and channel values) and hash-chained audit logs are written atomically to `workbench-state.json` under the data directory (mode `0600`) and restored with strict validation on restart, so links and audit chains survive a shutdown; corrupt or unwritable state fails with `500 E_WORKBENCH_STATE_CORRUPT` or `500 E_WORKBENCH_STATE_PERSIST_FAILED` (memory state is retained) and `workbench.persistence.enabled: false` keeps session state in process memory. Stored view descriptors (including layouts) and cached result sets are persisted alongside links and audit chains in the same version 2 state file (D-N9c), restored with strict validation, and served after restart without re-storing descriptors; legacy version 1 state files load and normalise. Third-party renderer registration is refused with `403 E_THIRD_PARTY_RENDERER_DISABLED` unless `workbench.allowThirdPartyRenderers` is enabled; the reference page renders any stored view kind covered by a manifest renderer (including third-party kinds whose module is a same-origin asset served within the CSP) and honors the server-negotiated renderer on `GET /workbench/views/{viewId}`, failing closed with `E_UI_NO_MODULE` when that renderer has no browser module; action dispatch returns a `CUSTOM workbench.action` event, and for whitelisted ontology actions (`approve`/`reject`/`edit` with `candidateId`, `rebind` with `model`) reports the `forwarded` control-plane target and executes it in-process through the host router with addressing fields removed from the body, returning the target's `execution: {status, results}` and failing closed with `404 E_ACTION_TARGET_UNAVAILABLE` when the target route is not registered (D-N9j); the reference browser page also embeds a same-origin AG-UI 1.0 SSE client (an Event stream form that opens `GET /workbench/stream?viewId=...`, lists each event with its type and human-readable summary, joins `TEXT_MESSAGE_CONTENT.delta` fragments into a live transcript, sends `Last-Event-ID` when resuming from the last seen event, and surfaces `E_VIEW_BAD_INPUT`/`E_VIEW_NOT_FOUND` errors in an alert), exercised by a headless Chromium test covering open, error, resume and mobile accessibility; transcript export is served by `GET /workbench/transcript` (D-N9f); `table-board` supports `payload.columnWidths` with pointer/keyboard resizing and `payload.serverSort` delegating ordering to `GET /workbench/data/{queryRef}?sort=...&order=...` (D-N9g); a long-lived incremental subscription served by `GET /workbench/stream?viewId=...&follow=true` (D-N9i: bounded `maxEvents` 1-100 default 10 and `timeoutMs` 1-120000 default 30000, initial open snapshot optionally resumed through `Last-Event-ID`, one `CUSTOM workbench.link` event per tenant link publish/rebase, `RUN_FINISHED` on limit/timeout/view deletion/explicit close, and a replayable `view.subscribe` audit entry); real OpenUI host rendering and multi-process state merging remain open |
| AI extension provider plane | `@agentix-e/novadb-extension-ai` in `packages/extensions/ai` (D-N8m; zero runtime dependencies, no bin, four export entry points, five capability bits, injected by the node composition root through `config.extensions.ai`) implements the product-facing AI plane over the same HTTP gateway: a shared JSON-over-HTTP transport with bounded retries for HTTP 429 and 5xx, `Retry-After` parsing, per-attempt timeouts, a wall-clock retry budget and named failures, plus a streaming POST that requires an upstream `text/event-stream` response; a priority-ordered provider registry keyed by canonical tokens (`novadb.ai.llm`, `novadb.ai.embedding`) with legacy aliases (`novadb.llm.provider`, `novadb.embedding.provider`), duplicate-id refusal and tie refusal; an OpenAI-compatible chat provider that translates `generic` and DeepSeek `deepseek` reasoning styles (`thinking` and `reasoning_effort`, omitting `temperature` while reasoning is enabled), validates completion shapes and usage including assistant `tool_calls` (with `content: null` accepted when calls are present), and streams upstream SSE chunks (`stream: true`, `stream_options.include_usage`, strict chunk/sentinel validation, aggregate usage and per-index aggregation of streamed `tool_calls` deltas); a deterministic offline `local-hash` embedding provider and an HTTP embedding provider with batch requests and dimension enforcement; a content-addressed per-tenant LRU embedding cache; and a per-tenant token ledger that enforces tenant and run budgets, records usage and prices tokens in CNY micros. The HTTP surface adds ten routes: `POST /llm/chat`, `POST /llm/chat/stream`, `POST /embedding/embed`, `GET /ai/usage`, `GET /admin/llm/capabilities`, `POST /admin/llm/resolve`, `POST /admin/llm/providers`, `GET /admin/embedding/capabilities`, `POST /admin/embedding/resolve` and `POST /admin/embedding/providers`, with `/v1/llm/*` and `/v1/embedding/*` prefix aliases over the same handlers and authorization, plus an OpenAI-compatible client facade on `POST /v1/chat/completions`, `POST /v1/embeddings` and `GET /v1/models` that serves the OpenAI wire shapes over the same registry, ledger, routing and cache (`chat.completion` responses and `chat.completion.chunk` SSE frames with `tool_calls` and optional `stream_options.include_usage` usage chunks, float or base64 embeddings, model listing and OpenAI error envelopes, including assistant tool-call round-trips and streamed tool deltas), verified in tests against the official `openai@7.80.0` npm package as a dev-only dependency while product runtime imports no external AI SDK; new `llm`, `embedding` and `ai` configuration blocks; and twenty-one named error codes (`E_AI_*`). Strong/weak tier routing is opt-in through `ai.routing.enabled`, budgets are opt-in through `ai.budget.enabled`, embedding caching is on by default with tenant-scoped keys, and cross-restart state persistence is on by default through `ai.persistence.enabled`: the usage ledger, embedding cache and runtime-registered providers are written atomically to `ai-state.json` under the data directory (mode `0600`, never containing API keys) and restored with validation on startup. API keys are never stored in configuration or response bodies: providers resolve `llm.apiKeyRef` and `embedding.apiKeyRef` from environment/secret references at call time, reject credential-bearing custom headers, and support injected provider and credential-resolver interfaces. State is persisted per process on every recorded usage or runtime registration (the whole state file is rewritten atomically, and corrupt or unwritable state surfaces as `500 E_AI_STATE_CORRUPT` or `500 E_AI_STATE_PERSIST_FAILED`); providers without a `stream` method fall back to a single-shot completion; mid-stream failures terminate the SSE response with an error frame and `[DONE]` without recording usage |
| Monitor, AWS, GCP, MQS and Virtualization extension packages | `@agentix-e/novadb-extension-monitor`, `-aws`, `-gcp`, `-mqs` in `packages/extensions/*` and `@agentix-e/novadb-extension-dvs` in `packages/extensions/dvs` (D-N8n, relocated by D-N8s; empty runtime dependency closure, single `.` export, no bin, injected by the node composition root through `config.extensions.{monitor,aws,gcp,mqs,virtualization}` which all default to `true`) implement the initial control-plane slices of the frozen extension layout: Monitor exposes five ingest routes (`POST /ingestion/{logs,metrics,otlp,traces,alarms}`) with OTLP-shaped payload adaptation into `obs_logs`/`obs_metrics`/`obs_spans`/`obs_alarms`, SHA-256 derived item ids, per-item idempotency through the node commit host, five capability bits, six read views and `422 E_MONITOR_BAD_PAYLOAD` for malformed payloads or unsupported query parameters; AWS exposes `GET`/`POST /admin/aws/credentials` over a closed provider chain (`default`, `env`, `ini`, `instance-metadata`, `token-file`), refuses embedded secrets with `422 E_AWS_BAD_CREDENTIALS`, and lists nine connectors with direction capabilities (`sns`, `kinesis`, `dynamodb`, `opensearch`, and the batch read/write default); GCP exposes `GET`/`POST /admin/gcp/credentials` with its own closed provider and secret-refusal validation (`422 E_GCP_BAD_CREDENTIALS`) and three connectors (`pubsub`, `bigquery`, `gcs`); MQS provides a shared queue store (optionally persisted to `mqs-state.json` under the node data directory) with topic/named-subscription/snapshot management across `/v1/projects/{project}/...`, a super-admin governance plane under `/control/mqs/{quotas,policies,principals,resources,bindings,decisions,validate,summary}` (db-stack tenancy vocabulary registration, all-or-nothing operation-set bindings, fail-closed XACML-style policies, a log-materialized super-admin set and a prevDigest-linked decision chain with `?replay=1` verification), per-request data-plane authorization on the Pub/Sub, SQS and Kafka faces (SQS 403 `AccessDenied`, project-plane 403 `E_ACCESS_DENIED`, Kafka error code 29), subscription filters with independent watermarks, leases and fan-out through `:pull`/`:acknowledge`/`:modifyAckDeadline`/`:seek` custom methods, plus an SQS-compatible protocol entry on `POST /` with all twenty actions including `Seek`, `AddPermission` and `RemovePermission` over persisted queue state, and a Kafka binary wire listener on plaintext and TLS 1.3 mTLS ports with SASL PLAIN (D-N8q, D-N8r, D-N8t, D-N8u, D-N8v); Virtualization provides a deterministic connector registry (built-in kinds plus `x-*` third-party kinds, priority ordering, conflict and unknown-kind errors) over `GET`/`POST /control/connectors` and `POST /control/connectors/resolve`. Disabling a switch removes its routes and capability entry (`404 E_NOT_FOUND`). These slices cover configuration, validation, routing and tenancy-bound state; the remaining protocol surfaces described in the per-extension design documents (queue URL alignment, `SetQueueAttributes` policy upload, cross-account IAM evaluation, queue WAL integration and CDC, Kafka record batches/compression, Monitor alerting and prediction, AWS/GCP provider data planes, Trino) remain future work |
| PostgreSQL wire read-only surface | `packages/node/src/pg` and the `pg` configuration block add a dedicated listener speaking PostgreSQL protocol v3.0: startup negotiation (`SSLRequest` upgraded in place to TLS 1.3 with ALPN `postgresql`, `GSSENCRequest` answered `N`), `trust`, `SCRAM-SHA-256`, `SCRAM-SHA-256-PLUS` with `tls-server-end-point` (RFC 5929) and `tls-exporter` (RFC 9266) channel binding plus GS2 downgrade protection, `cert` client-certificate authentication, `pg.requireTls`, first-match `pg_hba` rules with IPv4/IPv6 CIDR, `!` negation and `channel_binding=disable|prefer|require`, simple and extended query framing, read-only transaction blocks (`BEGIN`/`START TRANSACTION`/`COMMIT`/`END`/`ROLLBACK`/`ABORT`), savepoints (`SAVEPOINT`/`RELEASE`/`ROLLBACK TO SAVEPOINT`, `3B001`, `25P01`) and `SET TRANSACTION`/`SET SESSION CHARACTERISTICS AS TRANSACTION`, with `ReadyForQuery` status `I`/`T`/`E`, `25P02` failed-transaction refusals and PostgreSQL warnings `25001`/`25P01`, session variables and hint comments mapped onto `POST /queries`, SQLSTATE refusals for writes and unsupported statements, `COPY (query) TO STDOUT` streaming (`text` and `csv` formats with `HEADER`, `DELIMITER`, `NULL`, `QUOTE` and `ESCAPE` options, real `CopyOutResponse`/`CopyData`/`CopyDone` framing and `COPY n` tags), `CancelRequest` and the five-key envelope projected into a `NoticeResponse` (`M=novadb.envelope`). Interoperability is exercised with real `psql` 16 (`verify-full`, `channel_binding=require`, `cert`, extended `\bind`, multi-statement transaction scripts and `\copy`). `OAUTHBEARER`, delegated `pg_hba` methods, `clientcert`/`map`/`include` options, direct TLS without `SSLRequest`, `COPY ... FROM`, `COPY <table>`, binary `COPY` and `SET TRANSACTION SNAPSHOT` are not yet implemented |
| Ontology grounding plane (kernel third projection) | `packages/node/src/ontology/grounding` implements the deterministic grounding face (D-N8o): `normalizeSurface` (trim, collapse whitespace, lower-case, locale-free), `declareIds` (closed identity set, duplicate ids rejected), `groundMentions` (grounded via `proposed`/`label`/`alias`, held with closed reasons `unknown-identifier`/`label-mismatch`/`unknown-label`/`ambiguous-label`/`empty-surface`/`not-a-mention`, `fabricated` always 0, configurable mention limit default 256), `parseGroundingDocument`/`compileModel` (catalog + vocabulary to semantic model with `E_MAPPING_UNKNOWN_TERM` rejections, SHA-256 catalog digest and model fingerprint), `resolveTerm` (`404 E_ONTOLOGY_UNKNOWN_IRI`, `422 E_MAPPING_UNKNOWN_TERM` for vanished columns), `rebindDocument` (longest-prefix location rewrite, unbound datasets reported, logical IRIs unchanged), `enumerateBridges` (eight closed reasons, bridge only for a two-foreign-key composite key), and `detectDrift` (`column-missing`/`unknown-table`/`unbound-property`/`unbound-column`, deterministic sort). The node gateway exposes `POST|GET /ontology/grounding/:model` (model storage entry), `POST /ontology/grounding/:model/rebind`, and the data-plane routes `POST /v1/ontology/grounding/{ground,resolve,bridges}` mapped to `novadb.ontology.grounding:{ground,resolve,read}` and returning `explain.projection: "ontology"`; models are stored per tenant in the `novadb_grounding_models` table. Kernel catalog, audit/explanation and error catalog additions: `E_ONTOLOGY_BAD_QUERY` (422), `E_ONTOLOGY_UNKNOWN_IRI` (404) and `E_MAPPING_UNKNOWN_TERM` (422). The layout gate ledger has no known deviations; the query/reasoning/document faces are delivered separately by D-N8p (next row), while catalog/binding/vocabulary commit artifacts, ontology mapping sync jobs, HITL/learning jobs and attribute-level masking remain future work |
| Third projection faces (query, reasoning, document) | `packages/node/src/ontology/projection` (D-N8p) exposes five HTTP faces over the tenant's committed `ONTOLOGY_LOAD` ontologies: `POST /v1/ontology/query` (SPARQL over the projected graph under a closed entailment regime `none`/`rdfs`/`rl`; five-key envelope with `checks.{closureEpoch,closureDigest,entailment,assertions}`, `explain.{face:"query",operators,regime}`, `422 E_ONTOLOGY_BAD_QUERY` for unknown body keys, malformed `epoch` or mapped SPARQL refusals and `409 E_ONTOLOGY_EPOCH_FENCED` with `context.publishedClosureEpoch` when `epoch` disagrees), `POST /v1/ontology/reasoning/entail` (OWL 2 RL closure reporting `consistent/derived/asserted/iterations/reachedFixpoint/inconsistencies/coverage/fingerprint`, `via: "owl2-rl"`), `POST /v1/ontology/reasoning/validate` (closed SHACL-style shapes over the RL closure of asserted plus optional `data` N-Triples, `via: "shacl-over-rl-closure"`, `{conforms,results,byComponent,focusCensus}`), `POST /v1/ontology/reasoning/traverse` (typed traversal over the class/property document with inheritance-closed domain/range admission, `hopCap`, `truncated` and `{expanded,refused,external,revisits}` census, `via: "typed-traversal"`, `404 E_ONTOLOGY_UNKNOWN_IRI` for an unknown start and `422 E_ONTOLOGY_BAD_QUERY` for invalid `start`/`hopCap`) and `GET /v1/ontology/documents/current` (class/property document view, `explain.face: "document"`, `checks.masked: []`). The closure epoch is the sum of the tenant's committed ontology closure epochs; document, closure and asserted digests chain canonical JSON through SHA-256. The `ontology.*` startup block covers `projection.{enabled,entailment.default,epochFence,closure.maxIterations}`, `grounding.{maxMentions,caseFold}` and `mapping.sync.{enabled,intervalMillis,autoPublish}`, and the data-plane operations `novadb.ontology.projection:{query,entail,validate}` plus `novadb.ontology.document:read` are part of the delegated vocabulary. Honest gaps: the in-kernel RL saturation implements 17 of 78 OWL 2 RL rules and 1 of 17 false-headed rules, reported verbatim in `coverage`; the document view applies no attribute-level masking (`redacted: false`, `masked: []`) and `checks.authz.bindingId` is not emitted; projected graphs come only from `ONTOLOGY_LOAD` records (no catalog/binding/vocabulary generation or ABox materialisation); `ontology.mapping.sync` is parsed but has no scanner yet |
| SQS-compatible MQS protocol surface | `packages/extensions/mqs/src/{wire.ts,sqs.ts}` (D-N8q) adds an AWS SQS-compatible protocol entry on `POST /` with two wire encodings over one queue plane: AWS JSON 1.0 (`x-amz-target: AmazonSQS.<Action>`, `application/x-amz-json-1.0`, error body `__type: com.amazonaws.sqs#<Code>` with `x-amzn-query-error: <Code>;Sender` and `x-amzn-requestid`) and the legacy Query encoding (`Action` in a form body or query string, XML `<ActionResponse>`/`<ErrorResponse>`). 17 actions are dispatched: `CreateQueue`, `GetQueueUrl`, `ListQueues` (prefix, `MaxResults` 1-1000, `NextToken`), `DeleteQueue`, `GetQueueAttributes`, `SetQueueAttributes`, `SendMessage`, `SendMessageBatch`, `ReceiveMessage`, `DeleteMessage`, `DeleteMessageBatch`, `ChangeMessageVisibility`, `ChangeMessageVisibilityBatch`, `PurgeQueue`, `TagQueue`, `UntagQueue`, `ListQueueTags` and rejected names such as unknown actions (`InvalidAction`). Every rejection uses the native SQS error code (`InvalidAction`, `InvalidAddress`, `MissingAction`, `MissingParameter`, `InvalidParameterValue`, `InvalidAttributeValue`, `InvalidAttributeName`, `QueueDoesNotExist`, `QueueNameExists`, `EmptyBatchRequest`, `TooManyEntriesInBatchRequest`, `InvalidBatchEntryId`, `BatchEntryIdsNotDistinct`, `ReceiptHandleIsInvalid`, `MessageTooLong`, `PurgeQueueInProgress`, `TagLimitExceeded`, `InternalError`). Queue attributes are a closed set with range checks (`VisibilityTimeout` 0-43200, `DelaySeconds` 0-900, `MaximumMessageSize` 1024-1048576, `MessageRetentionPeriod` 60-1209600, `ReceiveMessageWaitTimeSeconds` 0-20, `ContentBasedDeduplication`, `FifoQueue` create-only) plus computed `QueueArn`, `CreatedTimestamp`, `LastModifiedTimestamp` and approximate message counts; receipt handles bind tenant, queue, sequence, receive attempt and visibility deadline, so a stale handle fails `ReceiptHandleIsInvalid`; visibility timeout 0 redelivers immediately; delays, retention expiry, purge cooldown (60 s), tags (50 cap), batch entry validation (10 cap, distinct ids) and FIFO message groups with explicit or content-based deduplication (5 minute window, 20-digit sequence numbers) are enforced; message and system attributes validate `DataType` (`String`/`Number`/`Binary` with custom suffix) and report body, attribute and system-attribute MD5 digests. The node HTTP body reader now parses `application/x-www-form-urlencoded` bodies for the Query encoding. Verified end to end with the official `@aws-sdk/client-sqs@3.1195.0` client against a real `createNovaServer` listener (JSON protocol, error classes, queue/message/tag/FIFO/batch flows) and raw HTTP Query/XML calls sharing state across encodings and isolating tenants. Honest limits: the queue plane is in-memory per process (no WAL persistence or CDC yet), `WaitTimeSeconds` is validated but receive does not long-poll, the surface has no data-plane tenancy operation mapping or governance bindings yet, and Kafka binary wire and Pub/Sub subscription-control REST remain future work |
| MQS shared queue store, named subscriptions, seek and persistence | `packages/extensions/mqs/src/{store.ts,filter.ts}` and rewritten `plane.ts`/`sqs.ts`/`gateway.ts` (D-N8r) unify the Pub/Sub management plane and the SQS queue plane over one shared per-tenant store: named subscriptions carry a compiled filter (`attributes.<name>=<value>` clauses joined by `&&`), an independent watermark, an acknowledged set, per-message leases with attempt counters, first-receive timestamps and retention limits; fan-out delivers the same message log to every matching subscription, with filter misses auto-acknowledged and watermarks advancing only over contiguous acknowledgements; four custom methods dispatch on the `POST /v1/projects/{project}/subscriptions/{id}` path suffix (`:pull` with `maxMessages` 1-100, `:acknowledge` over active leases, `:modifyAckDeadline` 0-600 seconds, and `:seek` by `offset`, `time` or snapshot with `replayableAcked`); the SQS entry adds the `Seek` action (`Offset`/`Time`/`Snapshot` exactly one, `SeekedTo`/`ReplayableAcked`), shares the queue log with named subscriptions and persists queues, subscriptions, messages, leases and snapshots atomically to `mqs-state.json` (temp file plus rename) so a restarted server resumes watermarks, filters, visibility and snapshots; new catalogued errors `E_MQS_SEEK_BEYOND_RETENTION` (422) and `E_MQS_SNAPSHOT_NOT_FOUND` (404) are registered in the node error catalogue. Verified by `subscriptions.test.ts` (6 unit tests) and `mqs-subscriptions-http.test.ts` (2 real HTTP tests including a server restart), 512 real tests, 111 source files at or above 95 percent in all four dimensions (98 at 100 percent), lint clean across 219 modules, the layout gate and the documentation gate. Honest limits: no WAL integration or CDC, no `WaitTimeSeconds` long polling, no data-plane governance binding, and Kafka wire and `AddPermission`/`RemovePermission` remained open at the end of D-N8r (both actions landed in D-N8t) |
| MQS queue permissions and policy projection | `packages/extensions/mqs/src/{sqs.ts,wire.ts,store.ts}` (D-N8t) completes the twenty-action SQS surface with `AddPermission` and `RemovePermission`: each queue stores labeled access statements (at most twenty statements, fifty twelve-digit account ids and seven actions per statement, closed action names including `*`, 8192-byte policy ceiling) in the shared store and persists them with `mqs-state.json` (legacy files without statements load with an empty ACL); `GetQueueAttributes` projects statements into an AWS-shaped `Policy` attribute (`Sid`, `Effect`, `Principal.AWS` root ARNs, `SQS:` action names, queue ARN) and omits it when none exist, while `RemovePermission` is idempotent; the Query/XML decoder maps `AWSAccountId.N`/`ActionName.N` onto `AWSAccountIds`/`Actions`. Verified by extended `sqs.test.ts` (permission validation matrix, limits and policy projection), `subscriptions.test.ts` (permission persistence and legacy state), `mqs-sqs-http.test.ts` (official SDK and Query/XML permission flows) and the real restart HTTP test. 515 real tests, 111 source files at or above 95 percent in all four dimensions (98 at 100 percent), lint clean across 219 modules, the layout gate and the documentation gate. Honest limits: cross-account IAM evaluation and `SetQueueAttributes` policy upload remain unimplemented; no WAL integration or CDC; no `WaitTimeSeconds` long polling; no data-plane governance binding; Kafka binary wire remains open |
| MQS Kafka binary wire, mTLS and SASL PLAIN | `packages/extensions/mqs/src/kafka.ts` (D-N8u) adds a dependency-free Kafka non-flexible wire listener over the same shared queue store: a plaintext TCP port plus an optional TLS 1.3 mTLS port (`requestCert: true`, `rejectUnauthorized: true`, SASL required), framing requests as a 4-byte length prefix over the int16 `apiKey`/int16 `apiVersion`/int32 `correlationId` header. It advertises eight ApiKeys (Produce 0-2, Fetch 0-2, ListOffsets 0-1, Metadata 0-1, SaslHandshake 0, ApiVersions 0, CreateTopics 0, SaslAuthenticate 0) and rejects unsupported versions with error code 35. Metadata reports the broker, controller, topic partitions and error code 3 for unknown topics; CreateTopics validates SQS queue names (42 for invalid names), detects `.fifo`, creates queues and persists them; Produce decodes magic-1 message sets with CRC32 checks and maps record timestamps to message `sentAtMs` (zero uses server time) returning base offsets; Fetch returns offset slices of at most 100 records with the high watermark; ListOffsets answers `-1` with the latest offset and other timestamps with 0; errors use Kafka codes 3/33/34/35/42/58. SASL PLAIN authenticates `\0user\0password` against SHA-256 digests with constant-time comparison, rejects unauthenticated business requests (34), unsupported mechanisms (33) and failed authentication (58), and switches the session to the authenticated user's tenant. Kafka Produce is visible to SQS `ReceiveMessage` and Pub/Sub `:pull`, SQS `SendMessage` is visible to Kafka Fetch, and queues, records and offsets survive restart through `mqs-state.json`. Configuration is validated under `mqs.kafka` (`enabled`, `host`, `port`, `tenant`, `requireSasl`, `users` with SHA-256 password digests only, optional `tls` with matched key/cert and parsable CA; `enabled` requires `extensions.mqs`). Verified by `packages/extensions/mqs/test/kafka.test.ts` (5 tests), configuration tests in `packages/node/test/config.test.ts` and `packages/node/test/mqs-kafka-wire.test.ts` (2 real TCP and TLS 1.3 server tests with generated CA and client certificates covering mTLS rejection and acceptance, TLS-side SASL gating and tenant switch, both cross-protocol directions and restart recovery). 523 real tests, 112 source files at or above 95 percent in all four dimensions (98 at 100 percent), lint clean across 222 modules, the layout gate and the documentation gate. Honest limits: records are single-record magic-1 message sets (no compressed or v2 record batches, transactions, idempotent producers or consumer groups), the listener runs on a single logical partition per queue and maps SASL identities and certificates to tenants without per-resource governance authorization bindings yet (no broker-side error code 29 path), and the queue plane still lacks WAL/CDC integration |
| MQS governance plane and per-request authorization | `packages/extensions/mqs/src/governance.ts` and rewritten `sqs.ts`/`gateway.ts`/`kafka.ts`/`plane.ts` (D-N8v) add a per-tenant governance document persisted in `mqs-state.json`: declared `mqs.queue` (10 operations) and `mqs.subscription` (8 operations) resources with validated attributes, all-or-nothing operation-set bindings, fail-closed XACML-style policies (`deny` and `indeterminate` short-circuit, `permit` falls through to bindings), a log-materialized super-admin set (`root`, `root@platform` by default) and a `prevDigest`-linked SHA-256 decision chain verified by `GET /control/mqs/decisions?replay=1`. The extension owns the vocabulary contract and a `MqsAuthzPrimitives` port while the node composition root binds it to the installed `@agentix-e/db-node@3.0.0` `auth`/`audit` primitives (`packages/node/src/mqs-authz.ts`), keeping the extension runtime dependency closure empty. Fourteen super-admin routes live under `/control/mqs/{quotas,policies,principals,resources,bindings,decisions,validate,summary}` (403 `E_SUPERADMIN_REQUIRED` for other principals); every data-plane request is evaluated before acting: the Pub/Sub project routes return 403 `E_ACCESS_DENIED`, SQS actions return 403 `AccessDenied` (JSON `x-amzn-query-error` or XML error), Kafka Produce/Fetch answer error code 29, and ListQueues/subscription listings filter by per-resource permission. New catalogued error codes cover governance validation (`E_ACCESS_DENIED`, `E_ALREADY_REGISTERED`, `E_INVALID_EFFECT`, `E_UNKNOWN_UNIT`, `E_MISSING_UNITS`, `E_DUPLICATE_UNITS`, `E_RANGE_HOLE`, `E_PARTIAL_FAILURE`, `E_RESOURCE_TYPE_UNKNOWN`, `E_ATTRIBUTE_UNKNOWN`, `E_ATTRIBUTE_ENUM`, `E_INVALID_RESOURCE_ID`, `E_UNKNOWN_SOURCE`, `E_MISSING_INTEGRITY`, `E_CONDITION_INVALID`). Verified by `packages/extensions/mqs/test/governance.test.ts` (10 tests), `packages/extensions/mqs/test/authz-harness.ts` (real db-stack primitives), an extended `packages/extensions/mqs/test/kafka.test.ts`, `packages/node/test/mqs-governance-http.test.ts` (2 real HTTP lifecycle tests including restart) and the migrated `sqs.test.ts`/`subscriptions.test.ts`/`mqs-extension.test.ts`/`mqs-kafka-wire.test.ts`/`extension-packages-http.test.ts`. 536 real tests, 114 source files at or above 95 percent in all four dimensions (99 at 100 percent; `governance.ts` branches 99.66 percent), lint clean across 227 modules, the layout gate (11 documented packages, 0 known deviations) and the documentation gate. Honest limits: Kafka Metadata/ListOffsets/CreateTopics are not yet authorized, policy `combining` algorithms are recorded but evaluation is deny/indeterminate short-circuit plus binding evaluation, `SetQueueAttributes` policy upload and cross-account IAM evaluation remain open, and WAL/CDC, true long polling and the design-doc queue URL shape are still pending |
| MQS policy combining, decision pagination and complete Kafka authorization | `packages/extensions/mqs/src/{governance.ts,gateway.ts,kafka.ts}` (D-N8w) evaluate the four XACML-style combining algorithms over matching rules: `deny-overrides` (deny > indeterminate > permit), `permit-overrides` (permit > indeterminate > deny), `first-applicable` (first matching rule) and `only-one-applicable` (exactly one matching rule, otherwise indeterminate with `E_INDETERMINATE_DENY`); `permit` and not-applicable outcomes still delegate to resource bindings, while `deny`/`indeterminate` answer `E_POLICY_DENY`/`E_INDETERMINATE_DENY` with `plan: {policyId, ruleId}`. `GET /control/mqs/decisions` accepts `limit` (1-100, default 20) and the `before` sequence cursor, returning ascending `entries` plus `page: {limit, before, hasMore, nextBefore}` (422 `E_MQS_BAD_REQUEST` for malformed values) alongside `chainValid`/`length`/`headDigest`/`replayValid`. The Kafka listener now authorizes every API: Metadata filters requested and listed topics by `mqs.queue:describe`, ListOffsets answers error code 29 with offset `-1` when `describe` is denied, and CreateTopics requires `mqs.queue:create` (code 29 `not authorized` after the name check 42) before creating or registering anything. Verified by adding policy-combining and decision-page tests to `governance.test.ts`, a new `kafka.test.ts` Metadata/ListOffsets/CreateTopics matrix, gateway pagination validation tests and extended `mqs-kafka-wire.test.ts` governance-to-TLS-Kafka checks. 539 real tests, 114 source files at or above 95 percent in all four dimensions (99 at 100 percent; `governance.ts` branches 99.7 percent, `kafka.ts` branches 99.55 percent), lint clean across 227 modules, the layout gate (11 documented packages, 0 known deviations) and the documentation gate |
| MQS forward decision paging, true SQS long polling and per-topic Kafka Metadata errors | `packages/extensions/mqs/src/{governance.ts,gateway.ts,sqs.ts,kafka.ts}` (D-N8x) extend `GET /control/mqs/decisions` with a forward `after` cursor and range paging: `after` (non-negative integer; `0` starts at the first entry) selects `seq > after` and returns the earliest `limit` matches in ascending order with `page: {limit, before, after, hasMore, nextBefore, nextAfter}`; with both cursors the page is bounded to `(after, before)` and `after >= before` answers `422 E_MQS_BAD_REQUEST`, while tail pages keep `after: null` and `nextAfter: null`. SQS `ReceiveMessage` now truly long-polls: `WaitTimeSeconds` (0-20) overrides the queue's `ReceiveMessageWaitTimeSeconds` (explicit `0` forces a short poll), and when no message is visible the request waits in 25 ms steps without blocking the event loop until a message is committed or the deadline expires (`{Messages: []}`); immediate results remain synchronous and the node HTTP server awaits only pending waits, and legacy state missing the wait attribute falls back to `0`. Kafka `Metadata` answers explicit topics with per-topic error codes instead of omitting them: existing but unauthorized topics answer `29` (`TOPIC_AUTHORIZATION_FAILED`) with zero partitions, missing topics answer `3`, authorized topics answer `0`; the `-1` all-topics listing still returns only authorized queues sorted by name. Verified by forward/range cursor tests in `governance.test.ts`, a long-poll test in `sqs.test.ts` (arrival, deadline, queue attribute, explicit zero, legacy attribute fallback), gateway pagination validation tests, updated `kafka.test.ts` and `mqs-kafka-wire.test.ts` Metadata matrices, a real HTTP forward-page lifecycle assertion in `mqs-governance-http.test.ts` and a real `@aws-sdk/client-sqs@3.1195.0` HTTP long-poll test in `mqs-sqs-http.test.ts`. 541 real tests, 114 source files at or above 95 percent in all four dimensions (99 at 100 percent; `governance.ts` branches 99.71 percent, `kafka.ts` branches 99.55 percent, `server.ts` branches 99.48 percent), lint clean across 227 modules, the layout gate (11 documented packages, 0 known deviations) and the documentation gate |

| MQS queue resource policy upload and cross-account IAM evaluation | `packages/extensions/mqs/src/{policy.ts,sqs.ts,store.ts,governance.ts}` and `packages/node/src/http/server.ts` (D-N8y) add strict AWS-shaped queue resource policies: the eleventh source file `policy.ts` parses and validates a JSON document (`Version` `2008-10-17`/`2012-10-17`, optional `Id`, required `Statement` object or non-empty array) and rejects unknown fields (including `Condition`), non-`Allow`/`Deny` effects, malformed `Sid`, unsupported principals (only `*`, twelve-digit account ids and `arn:aws:iam::<account>:(root|user/<name>|role/<path>)`), unknown `SQS:` action names or non-ARN resources instead of ignoring them; `SetQueueAttributes` accepts `Policy` (up to 8192 bytes before parsing, malformed documents answer `InvalidAttributeValue`), stores it on the queue and persists the raw document beside `acl` in `mqs-state.json` (legacy files without `policy` load without one and a corrupt persisted document is ignored fail-closed), while `CreateQueue` still refuses `Policy` with `InvalidAttributeName`; `GetQueueAttributes` returns the uploaded raw policy when present, falling back to the ACL projection when only `AddPermission` statements exist and omitting `Policy` when neither does. Authorization evaluates the effective statement list (uploaded statements plus `AddPermission` grants) against the caller principal, the SQS action name and the queue ARN with a trailing-`*` wildcard, where an explicit `Deny` wins over every `Allow`: `governance.decide` now returns `E_RESOURCE_POLICY_DENY` for a matching deny (overriding permitted bindings and failing closed), delegates to `checkAccess` otherwise and lets a matching resource-policy `Allow` rescue a principal without bindings with code `RESOURCE_POLICY_ALLOW`; every SQS action passes its action name into that decision (the audit `plan` records `resourcePolicy: {effect, sid}`), while governance XACML deny/indeterminate and super-admin short-circuits keep precedence and `ListQueues` remains binding-filtered. Request principals may now be IAM ARNs accepted by `resolvePrincipal` alongside the existing pattern, enabling cross-account callers such as `arn:aws:iam::123456789012:user/partner` to be granted by queue policies (an account id or `:root` entry matches every principal of that account, exact ARNs match exactly). Verified by `policy.test.ts` parser/evaluator matrices, two new `sqs.test.ts` tests (upload validation, persistence and corrupt-policy fail-closed, cross-account allow/deny, ACL and uploaded statement combination) and a real HTTP `mqs-governance-http.test.ts` lifecycle where an IAM ARN principal calls SQS with bindings, explicit deny overrides a permitted binding, policy upload authorizes cross-account send/receive and decisions record both codes. 548 real tests, 115 source files at or above 95 percent in all four dimensions (99 at 100 percent; `policy.ts` 100 percent, `governance.ts` branches 99.72 percent, `sqs.ts` branches 99.78 percent, `server.ts` branches 99.49 percent), lint clean across 229 modules, the layout gate (11 documented packages, 0 known deviations) and the documentation gate |
| MQS queue resource policy conditions, NotPrincipal and NotAction | `packages/extensions/mqs/src/{policy.ts,sqs.ts}` (D-N8z) extend queue resource policies with `NotPrincipal`/`NotAction` and a strict `Condition` block: each statement carries `notPrincipal`, `notAction` and parsed `conditions`, requires exactly one of `Principal`/`NotPrincipal` and exactly one of `Action`/`NotAction`, and negation matches when the request principal or action matches none of the listed values. `Condition` maps supported operators (`StringEquals`, `StringNotEquals`, `StringEqualsIgnoreCase`, `StringNotEqualsIgnoreCase`, `StringLike`, `StringNotLike`, `Bool`, `NumericEquals`, `NumericNotEquals`, `NumericLessThan`, `NumericLessThanEquals`, `NumericGreaterThan`, `NumericGreaterThanEquals`, `ArnEquals`, `ArnNotEquals`, `ArnLike`, `ArnNotLike`, `DateEquals`, `DateNotEquals`, `DateLessThan`, `DateLessThanEquals`, `DateGreaterThan`, `DateGreaterThanEquals`, `Null`) to condition keys and scalar or array values; unknown operators (including `ForAnyValue:`/`IfExists` modifiers), empty blocks, invalid keys, non-finite numerics, malformed dates or ARNs and non-boolean `Bool`/`Null` values answer `InvalidAttributeValue`. Conditions combine with AND across operators and keys, OR across values for positive operators, require no value match for negated operators, treat a missing context key as failure for positive operators and success for negated operators, and fail closed on type mismatches; `StringLike` and `ArnLike` use a linear `*`/`?` wildcard matcher rather than a backtracking regular expression. Each SQS request builds context from the request timestamp (`aws:CurrentTime`, `aws:EpochTime`), the caller account and ARN (`aws:PrincipalAccount`, `aws:PrincipalArn`; a bare twelve-digit account synthesizes its `:root` ARN) and the queue tags (`aws:ResourceTag/<key>`), so `TagQueue` changes apply to later requests; raw policy documents and conditions persist unchanged in `mqs-state.json` and `GetQueueAttributes` returns them verbatim. Verified by expanded `policy.test.ts` (10 tests covering every operator, negation, multi-key/operator AND, context type failures and malformed condition matrices), a new SQS integration test (invalid operator rejection, live account/ARN/time/tag conditions, time expiry, `NotPrincipal`/`NotAction`, audit plan) and a real HTTP condition lifecycle in `mqs-governance-http.test.ts`; 556 real tests, 115 source files at or above 95 percent in all four dimensions (99 at 100 percent; `policy.ts` 100 percent, `governance.ts` branches 99.72 percent, `sqs.ts` branches 99.78 percent, `server.ts` branches 99.49 percent), lint clean across 229 modules, the layout gate (11 documented packages, 0 known deviations) and the documentation gate |
| MQS queue URL URN contract, condition set modifiers and request context keys | `packages/extensions/mqs/src/{sqs.ts,policy.ts,gateway.ts}` and `packages/node/src/http/server.ts` (D-N9a) align SQS queue addresses with the design-document URN contract: `CreateQueue`, `GetQueueUrl` and `ListQueues` return `urn:novadb:mqs:<queueName>:<subscriptionId>` (currently `urn:novadb:mqs:<queue>:default`), the parser validates that URN form, accepts bare queue names and keeps the legacy `http(s)://<host>/mqs/<tenant>/<queueName>` path working. `Condition` supports the IAM `ForAnyValue:` and `ForAllValues:` set prefixes and the `IfExists` suffix (combinable as `ForAnyValue:StringLikeIfExists`): `ForAnyValue:` passes when any context value satisfies the operator, `ForAllValues:` when every context value does (and passes for an absent key), `IfExists` passes an absent key, invalid context values never satisfy a comparison, and any set modifier or `IfExists` on `Null` is rejected as unsupported. Each SQS request now also derives `aws:SourceIp` (normalized from IPv4-mapped IPv6 addresses), `aws:SecureTransport` (`false` on the plain HTTP listener) and `aws:UserAgent` from the HTTP request. Verified by expanded `policy.test.ts` (14 tests), new SQS address-contract and request-context integration tests, an extended real HTTP condition lifecycle, and a stabilized federation CDC watermark wait; 562 real tests, 115 source files at or above 95 percent in all four dimensions (99 at 100 percent; `policy.ts` and `gateway.ts` 100 percent, `sqs.ts` branches 99.79 percent), lint clean across 229 modules, the layout gate (11 documented packages, 0 known deviations) and the documentation gate |
| MQS Kafka record batches, compression and multi-version wire | `packages/extensions/mqs/src/{kafka.ts,kafka-records.ts}` (D-N9b) add the twelfth MQS source file `kafka-records.ts`: legacy message sets (magic 0/1, CRC32) and magic-2 record batches (CRC32C, varint framing, control-batch skip, gzip and zstd compression up to 16 MiB) encode and decode, with error code 2 for corrupt payloads and 76 for unsupported codecs; the listener now advertises ApiVersions 0-2, Metadata 0-4, Produce 0-7, Fetch 0-5, ListOffsets 0-3, CreateTopics 0, SaslHandshake 0 and SaslAuthenticate 0. Produce honors `acks=0` silence and transactional id framing; Fetch supports per-partition `maxBytes` with a first-record guarantee, a 100-record cap, magic-2 responses from v4, `lastStableOffset`, `abortedTransactions`, `logStartOffset` and bounded long polling (up to 5 s, 25 ms polls); ListOffsets resolves `-1`, `-2` and the first record at or after a timestamp; frames pipelined behind a long poll run serially without blocking `ApiVersions`. Verified with a real `kafkajs` admin/producer client creating topics, producing gzip batches with key/headers and reading them back through SQS; 575 real tests, 116 source files at or above 95 percent in all four dimensions (100 at 100 percent; `kafka-records.ts` 100 percent, `kafka.ts` branches 99.29 percent), lint clean across 232 modules, the layout gate (11 documented packages, 0 known deviations) and the documentation gate |
| Workbench view and result-set persistence | `packages/extensions/workbench/src/{state.ts,service.ts}` (D-N9c) promote `workbench-state.json` to schema version 2 (version 1 files still load and normalise) and persist each tenant's stored views (`views`, validated through `validateViewDescriptor` with duplicate and `maxViewsPerTenant` checks) and cached result sets (`data`, closed `{queryRef, columns, rows}` entries with non-empty unique columns, JSON row validation, finite-number enforcement, `maxCachedResultsPerTenant` and `maxCachedRowsPerTenant` caps) alongside link buses and audit chains; `POST /workbench/views`, `POST /workbench/layouts`, `POST /workbench/charts/compile` persist atomically, restored views and rows serve `GET /workbench/views`, `GET /workbench/views/{id}`, `GET /workbench/data/{queryRef}` and `POST /workbench/replay` after a real server restart without re-storing descriptors; corrupt state fails startup with `E_WORKBENCH_STATE_CORRUPT` and persistence remains switchable with `workbench.persistence.enabled`. Verified by the extended `workbench-persistence.test.ts` (7 tests: schema validation, v1 migration, strict tenant/view/data corruption matrix, restart round trip and write-failure retention); 576 real tests, 116 source files at or above 95 percent in all four dimensions (100 at 100 percent; `workbench/state.ts` and `workbench/service.ts` 100 percent), lint clean across 232 modules, the layout gate (11 documented packages, 0 known deviations) and the documentation gate |
| Workbench reference page embedded AG-UI stream client | `packages/extensions/workbench/ui/{index.html,app.mjs,style.css}` (D-N9d) add an Event stream panel to the reference page: `#stream-form` opens `GET /workbench/stream?viewId=...` with the tenant header and an `AbortController` cancelling any in-flight request, frames are parsed from `id:`/`event:`/`data:` blocks, each event is listed (`#stream-events`, `data-event-type`) with a human-readable summary, `TEXT_MESSAGE_CONTENT.delta` fragments concatenate into `#stream-text`, the last event id is retained so `#stream-resume` sends `Last-Event-ID` and reports "Stream resumed: N events." or "Stream resumed: up to date.", and empty/unknown views answer `E_VIEW_BAD_INPUT`/`E_VIEW_NOT_FOUND` in `#stream-error` while clearing the panel and hiding resume. Verified by a new headless Chromium + axe-core test in `workbench-browser.test.ts` covering empty input, the eight-event stream order and transcript, resume headers, desktop and 420×900 mobile accessibility and missing views; 577 real tests, 116 source files at or above 95 percent in all four dimensions, lint clean across 232 modules, the layout gate (11 documented packages, 0 known deviations) and the documentation gate |
| Workbench view deletion, result-cache eviction and cross-process state lock | `packages/extensions/workbench/src/{gateway.ts,service.ts,state.ts}` (D-N9e) add `DELETE /workbench/views/{viewId}` (404 `E_VIEW_NOT_FOUND` when absent, query keys rejected with 400) and `DELETE /workbench/data/{queryRef}` (404 `E_NOT_FOUND` when not cached): deleting a view removes its descriptor, deletes the tenant table when empty, scans the remaining views recursively (objects and arrays, nested layout panels included) for `queryRef` strings, evicts only now-unreferenced cached result sets and reports them sorted as `evictedQueryRefs`; explicit data eviction returns `{evicted, rows}`. `WorkbenchStateStore` serializes whole-file writes across processes through an exclusive `workbench-state.json.lock` file recording holder pid and acquisition time, retries until a bounded timeout and answers 409 `E_WORKBENCH_STATE_LOCKED` (retryable) when the lock stays held, reclaims stale locks older than the stale window (30 s by default) and malformed/non-finite lock payloads, and releases the lock in all paths so persistence failures still answer `E_WORKBENCH_STATE_PERSIST_FAILED`. Verified by three new tests (service deletion/eviction branch matrix, HTTP delete routes with a layout keeping a shared cache entry alive until the layout is deleted, and a real child process holding the lock until killed) across 580 real tests, 116 source files at or above 95 percent in all four dimensions, lint clean across 232 modules, the layout gate (11 documented packages, 0 known deviations) and the documentation gate. Cost is CNY 0. |
| Workbench transcript export and automatic stream reconnection | `packages/extensions/workbench/src/{agui.ts,service.ts,gateway.ts}` and `packages/extensions/workbench/ui/{index.html,app.mjs}` (D-N9f) add `GET /workbench/transcript?viewId=...` returning a deterministic Markdown transcript (`text/markdown; charset=utf-8`, `cache-control: no-store`, `content-disposition: attachment` with a filename sanitized to `[A-Za-z0-9._-]`), composed of an event table whose pipe characters in summaries are escaped and the concatenated `TEXT_MESSAGE_CONTENT.delta` text; the export is audited as `view.transcript` and replay recomputes the same bytes so audit drift is still detected. The reference page adds `#stream-export`, which fetches the endpoint with the tenant header and saves the server transcript as a downloaded file, and retries interrupted stream requests up to three attempts (25 ms then 50 ms backoff) while sending `Last-Event-ID` once an event id has been seen, showing `Reconnecting stream (attempt 2 of 3)...` during retries and reporting retry counts in `data-reconnects`. Verified by three new tests (all-event-type summary and transcript branch matrix, audited service transcript with replay, and a headless Chromium test that aborts the first stream request then downloads the exported transcript) plus transcript assertions in the existing HTTP gateway test across 583 real tests, 116 source files at or above 95 percent in all four dimensions (99 at 100 percent), lint clean across 232 modules, the layout gate (11 documented packages, 0 known deviations) and the documentation gate. Cost is CNY 0. |
| Workbench table column widths and server-side sorting | `packages/specs/src/core/workbench.ts` (`DataSortRequest`, `DataSort`) and `packages/extensions/workbench/src/{sort.ts,service.ts,gateway.ts,errors.ts,index.ts}` plus `packages/extensions/workbench/ui/{renderers.mjs,app.mjs,style.css}` (D-N9g) let `GET /workbench/data/{queryRef}` take optional `sort` and `order` (`asc`/`desc`, default `asc`) and answer a deterministically ordered copy of the cached rows (numbers numerically, other values by textual form, missing values last in both directions, ties in original order) with the resolved `sort: {column, order}` echoed; malformed requests answer 409 `E_DATA_SORT_MALFORMED`, unknown columns answer 409 `E_DATA_SORT_UNKNOWN_COLUMN`, and the cached snapshot is never reordered. The browser `table-board` renderer validates `payload.columnWidths` (integer widths of 32-1200 px for listed columns, else `E_UI_BAD_COLUMN_WIDTHS`), renders a fixed-layout `colgroup`, and exposes an accessible vertical separator (`role="separator"`, `aria-valuenow`) that resizes columns by pointer drag or `ArrowLeft`/`ArrowRight` (16 px steps, session-only state). With `payload.serverSort: true` (boolean, else `E_UI_BAD_SERVER_SORT`) header clicks request `GET /workbench/data/{queryRef}?sort=<column>&order=<asc|desc>` through the runtime row loader, echo the ordering in `data-sort-column`/`data-sort-order`, reset to the first page, restore the original rows on the third click and report failures in a `role="alert"` message. Verified by two new tests (service-level sort matrix and a headless Chromium resize and server-sort interaction test) plus HTTP sort assertions across 585 real tests, 117 source files at or above 95 percent in all four dimensions (99 at 100 percent), lint clean across 233 modules, the layout gate (11 documented packages, 0 known deviations) and the documentation gate. Cost is CNY 0. |
| Benchmark provider 429 retry hardening and pacing | `.github/scripts/{retry_policy.py,test_retry_policy.py,check_embedding.py,run_benchmark.py}`, `.github/workflows/{ci.yml,sota-benchmarks.yml}` and `packages/node/test/benchmark-scripts.test.ts` (D-N9h) introduce a shared `RetryPolicy`/`RequestPacer`/`request_with_retry` policy: HTTP 429/500/502/503/504 and transport errors retry within an attempt limit and wall-clock budget using `Retry-After` (delta-seconds or HTTP-date) or capped exponential backoff with decorrelated full jitter, consecutive requests are paced by a configurable minimum interval, and persistent 429 responses surface as a named `rate_limited` failure with `http_status`, `attempts` and optional `retry_after_seconds` rather than a quota or balance diagnosis. Embedding and benchmark reports record attempts and the effective retry policy, benchmark exit code 4 identifies rate limiting/provider errors and code 3 a budget stop, secrets never reach reports or stderr, and the CI workflow compiles and tests the Python scripts. Verified by 11 deterministic Python unit tests and 4 real local-HTTP Node tests across 591 real tests, 117 source files at or above 95 percent in all four dimensions (99 at 100 percent), lint clean across 235 modules, the layout gate (11 documented packages, 0 known deviations) and the documentation gate. Cost is CNY 0. |
| Workbench long-lived incremental subscription | `packages/extensions/workbench/src/{service.ts,gateway.ts}` and `packages/node/test/workbench-follow.test.ts` (D-N9i) add `GET /workbench/stream?viewId=...&follow=true`: the response is an SSE stream that first writes the open view snapshot (7 events, optionally resumed after `Last-Event-ID`), then emits one `CUSTOM workbench.link` event for every tenant link publish (`{kind:"publish", channel, value, linkSeq, delivered, skipped, errors}`) and epoch rebase (`{kind:"rebase", from, epoch, cleared, linkSeq}`). `maxEvents` (1-100, default 10) and `timeoutMs` (1-120000, default 30000) bound the subscription; reaching the limit, timing out, deleting the view or calling the returned close handle writes `RUN_FINISHED` and ends the stream, a client disconnect cleans up silently, and closing is idempotent. Malformed `follow`/limit parameters answer 422 `E_VIEW_BAD_INPUT`, while missing views, non-SSE negotiation and invalid resume markers fail before response headers are written as 404/409 problem+json. Subscriptions are audited as `view.subscribe` (initial open stream digest) and replay recomputes the digest. Verified by 2 new tests (service lifecycle/tenant isolation/deletion/audit replay and a real HTTP streaming fetch test covering publish/rebase delivery, limits, timeout, resume, client abort and the error matrix) across 591 real tests, 117 source files at or above 95 percent in all four dimensions (99 at 100 percent; workbench `service.ts` and `gateway.ts` 100 percent), lint clean across 235 modules, the layout gate (11 documented packages, 0 known deviations) and the documentation gate. Cost is CNY 0. |
| Workbench control-plane action execution | `packages/specs/src/core/workbench.ts` (`ActionExecutionResult`, `ActionDispatchResult.execution`), `packages/extensions/workbench/src/{actions.ts,service.ts,gateway.ts,errors.ts}`, `packages/node/src/{errors.ts,http/control-plane.ts,http/server.ts}` and `packages/node/test/{workbench-action-execute.test.ts,control-plane.test.ts,workbench-control-http.test.ts}` (D-N9j) turn view action dispatch into a real control-plane call: `forwardRequest` derives the target plus its request body with the path-addressing field (`candidateId`/`model`) removed, `WorkbenchService.executeAction` executes the target through an injected `WorkbenchControlPlane` port and records one `action.dispatch` audit entry (whose digest stays replayable) after the call succeeds, `POST /workbench/actions` returns `forwarded` plus `execution: {status, results}`, and the node gateway registers an in-process `invoke` that resolves the host router through `resolveControlPlaneRoute`/`executeControlPlaneRoute` (reusing the same tenant, principal, roles headers and tenant-scoped tables) and answers `404 E_ACTION_TARGET_UNAVAILABLE` for unregistered or method-mismatched targets, so a failing action writes no accepted audit entry. `rebind` now really runs `/ontology/grounding/{model}/rebind` and persists the new dataset locations; `approve`/`reject`/`edit` remain refused with `E_ACTION_TARGET_UNAVAILABLE` because the candidate review route is not implemented. Verified by 595 real tests, 118 source files at or above 95 percent in all four dimensions (99 at 100 percent; workbench `service.ts`/`gateway.ts` and `node/http/control-plane.ts` 100 percent), lint clean across 238 modules, the layout gate (11 documented packages, 0 known deviations) and the documentation gate. Cost is CNY 0. |
| Public release | **Not yet published** — no npm packages, Docker images, or Helm charts are released, and none are supported |
| SOTA claims | **None.** No public benchmark claim is made until the protocol in [docs/benchmarks/evaluation-protocol.md](docs/benchmarks/evaluation-protocol.md) has been executed in CI with published evidence |
| Documentation and code language | English only |

> Honesty rule: this repository states only what is implemented and measured. Anything not
> yet measured is labeled as pending rather than implied.

## Quick start

Requires Node.js 22.18 or newer, git, and pnpm.

```bash
pnpm install --registry=https://registry.npmjs.org
pnpm run verify
pnpm run start -- --data-dir ./nova-data --port 8080
```

`@agentix-e/db-node@3.0.0` and the `@agentix-e/nl2charts-{core,openui,spec}@1.0.0` packages
(plus their transitive `@agentix-e/nl2charts-chart@1.0.0` dependency) are installed directly
from the npm registry as normal dependencies of the Workbench extension package, not of the
node kernel; the official
`@ag-ui/core@1.0.6`, `@ag-ui/encoder@1.0.6` and `@ag-ui/client@1.0.6` packages (plus the
`zod@4.6.7` schema peer they require) are installed as test-only devDependencies for
protocol and client interop verification;
`upstream.lock.json` pins the `db-node` version and the lockfile integrity slot, and
`pnpm-lock.yaml` records the integrity of every npm package. NovaDB uses the upstream
canonical JSON, SHA-256 chain digest, audit genesis, monotonic clock, tenancy vocabulary and
durable file-sync primitives directly, and compiles charts through the published
`@agentix-e/nl2charts-openui` kernel instead of a vendored copy. No upstream source is
vendored or linked from a local checkout.

Create a table, write an item and read it back:

```bash
curl -s -X POST http://127.0.0.1:8080/tables \
  -H 'content-type: application/json' \
  -d '{"tableName":"orders","key":{"partitionKey":"pk","sortKey":"sk"}}'
# -> 202 Accepted with Location: /jobs/job-1; inspect with GET /jobs/job-1

curl -s -X PUT 'http://127.0.0.1:8080/tables/orders/items/customer-1?sortKey=order-1' \
  -H 'content-type: application/json' \
  -d '{"amount":42}'

curl -s 'http://127.0.0.1:8080/tables/orders/items/customer-1?sortKey=order-1'
```

See [docs/guides/quickstart.md](docs/guides/quickstart.md) for the full walkthrough, and
[docs/guides/user-manual.md](docs/guides/user-manual.md) for the complete external contract.

## Implementation layout

```text
packages/
  specs/        @agentix-e/novadb-specs   type-only contracts, zero runtime code
  node/         @agentix-e/novadb-node    config, envelope, WAL, engine, HTTP gateway, CLI
                src/ontology/             kernel ontology projection
                  semantics/              Turtle/N-Triples parsing, canonical ontology terms
                  algebra/                SPARQL parser and evaluation engine
                  reasoning/              RDFS/OWL-RL/OWL-EL closure and assessment
                  shacl/                  closed SHACL-style node shapes
                  grounding/              vocabulary, mention grounding, compile/resolve/bridges, drift
                  projection/             third-projection faces: snapshot, closure, query, reasoning, document, traversal
                  federation/             SERVICE federation client, endpoint normalisation
                  support/                shared RDF index
                  register.ts             closed capability set and spawn plan
                src/pg/                   PostgreSQL wire v3.0 read-only listener
                bin/novadb.ts             single-node process CLI
                bin/ontology-worker.mjs   deterministic evaluation worker (capability ontology)
                bin/federated-worker.mjs  federation I/O worker (capability federatedService)
  cluster/      @agentix-e/novadb-cluster Multi-Raft cluster runtime over @agentix-e/db-cluster
                src/extension.ts          federation extension port (no upward import)
                bin/novadb-cluster.ts     single-cluster process CLI
  federation/   @agentix-e/novadb-federation multi-cluster runtime over @agentix-e/db-federation
                bin/novadb-federation.ts  cluster process CLI with the federation extension attached
  extensions/
    workbench/  @agentix-e/novadb-extension-workbench
                src/                      view/session backend, gateway, registry, AG-UI and errors
                ui/                       reference browser assets (app.mjs, renderers.mjs, style.css)
                bin/workbench-gateway.mjs single JSON-Lines stdio gateway (capability workbench)
    ai/         @agentix-e/novadb-extension-ai
                src/                      LLM/embedding/ontology faces, gateway and errors
    monitor/    @agentix-e/novadb-extension-monitor   ingest adapters, register, gateway
    aws/        @agentix-e/novadb-extension-aws       credential chain, connectors, gateway
    gcp/        @agentix-e/novadb-extension-gcp       credential chain, connectors, gateway
    mqs/        @agentix-e/novadb-extension-mqs       shared queue store, filters, subscription plane, SQS wire and queue plane, Kafka binary wire, policies, gateway
    dvs/        @agentix-e/novadb-extension-dvs       connector registry and gateway
scripts/        lint, layout and per-file coverage gates
upstream.lock.json  @agentix-e/db-node npm version and lockfile integrity pin
docs/           English external design documentation (including design-conformance.md)
.github/        documentation gate, product verify job, SOTA benchmark workflow
```

`@agentix-e/db-node`, `@agentix-e/db-cluster` and `@agentix-e/db-federation` are installed from
the npm registry at `3.0.0` (`@agentix-e/db-node` is pinned with its lockfile integrity in
`upstream.lock.json`), so hashing, canonical JSON, the monotonic clock, CRC32 framing, dedup
rings, the tenancy operation vocabulary and durable file sync are shared with the upstream stack
rather than
reimplemented. `upstream.test.ts` asserts the installed package version, its `./audit`,
`./auth` and `./core` exports and the matching lockfile integrity digest.

`scripts/layout-gate.mjs` checks the eleven documented delivery packages, the node-local
kernel ontology projection (`src/ontology/{algebra,semantics,reasoning,shacl,federation,grounding,projection}`
and the `novadb` plus two worker bins), the disjoint worker import graphs, the ontology
module boundary, all seven extension manifests, single-entry/export and zero-dependency
rules for the new extension packages, import isolation and the absence of the removed
`packages/core` package and of inline extension routes in the node gateway; it fails when a
recorded deviation is fixed but its ledger entry is not removed. Its ledger is now empty:
all eleven documented packages exist and every documented kernel ontology module directory
is present (D-N8o closed the last entry, `ontology-grounding-missing`).

The single-node slice implements the frozen five-key envelope, `application/problem+json`
errors, closed startup configuration, an append-only CRC32-framed WAL with strict replay,
versioned items with conditional writes, atomic batch writes with conditions, range scans with
epoch-bound cursors, per-tenant idempotency keys, bearer authentication with principal
binding, durable jobs (`CREATE_TABLE`, `CREATE_INDEX`, `DROP_INDEX`, `ANALYTICS_BACKFILL`),
immutable views with usage reverse lookup, declarative table policies with backfill,
single-group cross-table transactions, read barriers, cluster snapshot and graceful runtime
shutdown. On top of the same log it implements the analysis surface (`POST /queries` for the
documented SQL and Cypher subsets, `/manifests` frozen snapshots) and the full self-service
tenancy surface: tenant lifecycle, two-level administrators, roles, bindings, quota subtrees,
hash-chained audit and time-limited support grants over 17 control-plane methods. Tenant
data is isolated per key space behind `X-Nova-Tenant`; data-plane requests are checked
against membership and the route's RBAC operation, the root quota (`rows`, `bytes`,
`concurrency`) is enforced atomically before each WAL append, and the gateway applies a
per-caller request rate limit. Quota and rate refusals answer `429` with `Retry-After`. Features
outside the single-node profile report `422 E_SEMANTIC_UNSUPPORTED` or the named tenancy
error instead of pretending to run.

The single-cluster Multi-Raft runtime runs several consensus groups in one process or across
three or more processes. Each group runs on the base `db-cluster` Raft runtime with durable
per-group SQLite storage (`<dataDir>/cluster-raft/group-<groupId>.sqlite`, SQLite WAL with
`synchronous = FULL`) and a NovaDB deterministic KV state machine with an idempotent request
ledger (`KvReplica`). Base Raft wire messages travel through the shared TCP transport inside
the frozen 4-byte big-endian length prefix followed by the 30-byte `SCDB` header (`magic`,
`layout`, `shardId`, `u64 index`, `u64 term`, CRC32) with a 16 MiB payload cap. Leaders reject
stale fencing tokens with `E_STORAGE_EPOCH_FENCED`, commit only current-term entries
acknowledged by a quorum, prove reads through a quorum read-index round or a bounded lease,
and compact applied logs into snapshots transferred in chunks by the base runtime; NovaDB
snapshot payloads carry a format version, boundary index, KV state and state digest that is
recomputed and checked on restore. Followers forward writes and reads to the
known leader; partitions are injected in both directions through the control plane and
refuse progress with `E_NO_QUORUM` or `E_QUORUM_UNCONFIRMED`.

The PostgreSQL wire listener is a thin read-only encoding layer over the same query kernel:
simple and extended query messages are translated into the same `engine.query` request body
that `POST /queries` uses, write statements are refused before execution with SQLSTATE
`25006`, and each successful result carries the unchanged five-key envelope in a
`NoticeResponse` with `M=novadb.envelope` and the envelope JSON in `D`. It binds a separate
TCP port in the same process and event loop but has no write path of its own. Connections
can be upgraded in place from `SSLRequest` to TLS 1.3 (ALPN `postgresql`) and authenticated
with `trust`, `SCRAM-SHA-256`, `SCRAM-SHA-256-PLUS` channel binding (`tls-server-end-point`
or `tls-exporter`) or `cert` client certificates; `pg.requireTls` rejects plaintext sessions
before any user or database check.

The Workbench gateway turns a read-only SQL result into a server-decided view descriptor.
`POST /workbench/charts/compile` accepts exactly one of `query` or `rowsRef`, refuses
statement-shaped input keys such as `sql` or `statement` before execution, compiles the rows
through the installed `@agentix-e/nl2charts-openui` chart kernel, and returns a
`chart.board` descriptor whose payload carries only `{queryRef, alt, mark, decidedBy,
preferredMarkAdopted}` — never rows or values. Rows are served separately by reference from
a bounded per-tenant LRU cache through `GET /workbench/data/{queryRef}`; `GET
/workbench/views/{viewId}` negotiates the renderer (`require`, `prefer`, `mode=strict|degrade`)
and applies ACL redaction, `POST /workbench/compile` adapts a view to `json` or `openui`,
and `GET /workbench/stream?viewId=` emits dense-sequence AG-UI protocol-1.0 events
(`TEXT_MESSAGE_CONTENT.delta`, `RUN_FINISHED.usage` as a `TokenUsage[]` array) as
Server-Sent Events with `id:` frames, transport negotiation (`transport`, `accept`,
`require`, `prefer`, `mode`) and `Last-Event-ID` resume that returns the suffix or
`409 E_RESUME_UNAVAILABLE`.
`GET /workbench/transports` negotiates session transports against the deployment's
offered set and capability floor. `GET`/`POST /workbench/link` and
`POST /workbench/link/rebase` expose typed, epoch-fenced cross-view channels declared in
`workbench.link.channels`. `POST /workbench/views` stores a validated descriptor, and
`POST /workbench/layouts` composes existing views into a `workbench.layout` descriptor
(panels ordered `main`, `side`, then other regions by name; nesting refused with
`E_LAYOUT_NESTED`; ACL redaction recurses into panels on `GET /workbench/layouts/{layoutId}`
and on view reads). `GET /workbench/views/{viewId}` accepts `field`, `cursor` and `limit` to
slice one payload array without reordering (reporting `window: {cursor, limit, total,
nextCursor}`) and `locale` to apply the deployment's copy catalogues (exact, language or
fallback match; missing entries are reported as `untranslated` rather than hidden).
`POST /workbench/actions` validates `{viewId, actionId, payload}` and returns a `CUSTOM`
`workbench.action` event. For `approve`, `reject`, `edit` (with a `candidateId`) or `rebind`
(with a `model`) the response reports the `forwarded` control-plane target and executes it
in-process through the node router with the addressing field removed from the body: the
target's reply is returned as `execution: {status, results}`, an unknown or method-mismatched
target fails closed with `404 E_ACTION_TARGET_UNAVAILABLE` without writing an accepted audit
entry, and failures raised by the target (for example `404 E_NOT_FOUND` for an unknown
grounding model or `422 E_ONTOLOGY_BAD_QUERY` for an empty `prefixMap`) propagate as
problem+json. The ontology candidate review target is not registered yet, so
`approve`/`reject`/`edit` refuse with `E_ACTION_TARGET_UNAVAILABLE`. Dispatch is refused with
`403 E_ACTION_FORWARDING_DISABLED` when `workbench.actionForwarding` is false. When `workbench.allowThirdPartyRenderers` is enabled,
`POST /workbench/renderers` registers a renderer at `workbench.rendererDefaultPriority` and
`DELETE /workbench/renderers/{name}?force=true` removes one (built-ins require `force`).
When `workbench.audit.enabled` is turned on, every stream and every action dispatch appends
a hash-chained digest entry readable at `GET /workbench/audit`, and
`POST /workbench/replay` recomputes each recorded entry and reports
`E_REPLAY_DIVERGED` at the first differing sequence. With `workbench.persistence.enabled`
(the default) the link buses and audit logs are persisted to `workbench-state.json` in the
data directory (atomic replace, mode `0600`) after every publish, rebase or audit append and
validated and restored at startup; corrupted state refuses startup with
`E_WORKBENCH_STATE_CORRUPT` and failed writes answer `E_WORKBENCH_STATE_PERSIST_FAILED`
while keeping the in-memory state. `GET /workbench/capabilities` reports
the supported contract major and combined renderer capabilities, and
`GET /workbench/charts/contract` reports the installed chart contract digests (`aeedf9e7`,
`8184e0b1`, `f9ef6df8`, `c7cc4cb4`) so drift fails closed with `E_VIEW_CONTRACT_DRIFT`
when a pinned digest is configured. The browser page at
`/workbench/ui/` is served with a strict CSP and `nosniff`/`no-referrer` headers, loads its
renderer module through the no-kind-branch manifest at `/workbench/ui/manifest`, and renders
an accessible SVG figure plus a captioned data table, stored views by id through
`GET /workbench/views/{viewId}` (honoring the negotiated renderer), and sortable, optionally
paged `workbench.table` views.

Two or more clusters replicate through `FederationRuntime`, which implements the symmetric
federation contract over `@agentix-e/db-federation@3.0.0` HLC primitives, read-only standby
watermark subscriptions and `FANOUT_SUM_REJECTED` refusal of cross-DC fan-out `SUM`
aggregates, mTLS peer transport (D-N8f), optional inline TLS material, a persisted
`(dc, uri, watermark)` CDC watermark ledger with `cdcChangeDigest`/`cdcObjectUri` and
`GET /federation/cdc` (D-N8g), and gateway federation for independent per-DC three-replica
Raft group sets with leader-loss survival and dead-letter/retry recovery evidence (D-N8g).
A cluster declares a `federation`
block with `clusterId`, a dedicated bearer `authToken`, a `topology` (`active-active` or
`primary-standby`, default `primary-standby`), `acceptLocalWrites` (default `true`; a
`primary-standby` standby sets it to `false` and refuses local data-plane writes with
`E_FEDERATION_READ_ONLY`; `active-active` requires it to be `true`), optional outbound
`peers`, an `allow` list of admitted origins (defaulting to the configured peer cluster ids),
a request `timeoutMs`, a per-origin sliding-window `quotaPerMinute`, `maxAttempts`, dispatch
and anti-entropy intervals, a Merkle `buckets` count, a dispatch `batchSize`, an optional
numeric `transportNodeId` and an optional `tls` block (`cert`, `key`, `ca`, `port`, optional
`host` defaulting to `127.0.0.1`; peers may carry `transportNodeId`); a writable
node needs at least one outbound peer; a read-only node needs a non-empty `allow` list, and
any `peers` it declares are subscription targets for its watermark poller rather than
outbound replication links. The `novadb-federation` CLI wires it via
`createFederationExtension` while `novadb-cluster` hosts a plain single cluster; when
`--federation-allow` is omitted, `allow` defaults to the configured peer cluster ids.

- **HLC-stamped immutable reference envelopes.** Each node persists an HLC clock restored
  from the inbox ledger and advances it with `observe` on every ingested batch. Every
  committed log entry becomes a content-addressed envelope `{protocol: 1, kind, origin,
  groupId, version, term, stamp, fencingToken, op, key, value?, digest}` where `stamp` is
  the canonical `hlcToKey` form of the issuing node's HLC timestamp (`wallTime:logical:nodeId`),
  `digest` is the SHA-256 of the canonical body including `stamp`, and `fencingToken` is
  `<term>:<version>`. Entry envelopes are stamped by the origin node; repair envelopes may
  be stamped by the repairing node. Envelope identity is stable across retries:
  `entry:<origin>:<group>:<version>` or a digest-qualified repair id. `SET`, `DELETE`,
  successful `CAS` (as `SET`) and `NOOP` entries are mirrored; failed `CAS` becomes `NOOP`.
- **Durable outbox and idempotent inbox v2.** Every writable node appends local envelopes
  per peer in a cursor-tracked outbox persisted atomically; dispatch sends bounded batches,
  totals applied/duplicate outcomes, and retries only classified retryable failures until
  `maxAttempts`, after which batches become dead letters that an explicit retry route can
  requeue. Nodes with `acceptLocalWrites: false` neither dispatch nor record local writes,
  and entries ingested from a peer (`fed:`/`fed-ae:` request ids) are never re-broadcast,
  which suppresses relay loops in active-active topologies. The durable inbox ledger
  (version 2) records applied envelope ids and digests, log-entry positions keyed by
  `(origin, groupId, version)`, per-key watermarks `{stamp, origin, version, valueDigest}`
  keyed by `[groupId, key]` and the node HLC clock. Replays of an applied envelope are
  duplicates; a conflicting digest for an existing identity fails with
  `E_FEDERATION_ENVELOPE_CONFLICT`.
- **LWW convergence with digest tie-break.** Each envelope is compared against the key
  watermark in a total order: HLC stamp comparison first, then on equal stamps the content
  digest (tombstones first, then lexicographic digest order). An older order is `stale`; a
  newer order wins and replaces the watermark; an equal order is an idempotent duplicate.
  Both active-active sides therefore converge on the same winner for concurrent writes
  without last-arrival dependence.
- **Merkle bucket anti-entropy.** Each group digest partitions keys into deterministic
  FNV-1a buckets and hashes canonical `[key, value]` pairs per bucket and the bucket list.
  Reconciliation snapshots local state and per-key stamps for each group, compares bucket
  digests with the peer, fetches key digests only for differing buckets and pushes the
  minimal SET/DELETE repair envelopes stamped with the key's stamp (or a deterministic
  genesis stamp when no local stamp exists, deliberately not advancing the local clock, so
  active-active peers cannot mint ever-newer repair stamps that overwrite each other). A
  repair is re-applied when the peer value has drifted again and is a duplicate otherwise.
- **Read-only standby watermark subscriptions.** A read-only node (`acceptLocalWrites:
  false`) may declare `peers`; they are subscription targets, and its `allow` list must stay
  non-empty (defaulting to those peer ids). Writable nodes never subscribe and return
  `subscriptions: []`; read-only nodes never dispatch, never run anti-entropy and report
  `peers: []`. `POST /federation/watermark` accepts `{origin}`, enforces the federation
  bearer, `x-novadb-federation: 1`, origin allowlist and quota, and replies
  `{origin, clock, groups}` where `groups[]` carries `{groupId, appliedIndex, commitIndex,
  term, role, exportedIndex}` and `clock` is the persisted inbox HLC clock
  (`hlcToKey(makeHLC(0, 0, clusterId))` before any observation). `exportedIndex` is the
  highest applied index of an entry minted by that node and published to its outbox peers
  (tracked by durable outbox cursors); entries applied on behalf of another origin are not
  re-broadcast and therefore never advance it—standby lag measures the peer-originated
  export stream while foreign-origin state arrives through anti-entropy repair. Each
  read-only node polls every configured subscription target every `dispatchIntervalMs` (and
  once during `POST /federation/sync`), validating reply shape, `origin ===
  peer.clusterId` and known group ids; it reports `subscriptions[]` entries `{clusterId,
  url, rounds, remoteApplied, localApplied, lag, lastError}` where `remoteApplied` is the
  maximum peer `exportedIndex`, `localApplied` is the highest ingested `(origin, group,
  lsn)` position from that origin, `lag = max(0, remoteApplied - localApplied)`, and
  failures keep the last good readings while recording the named error.
- **mTLS transport.** Configuring `federation.tls` switches peer traffic from HTTP to the
  base `TcpSecureTransport` (TLS 1.3, certificates signed by the configured CA and verified
  against CN `raft-node-<transportNodeId>`). A node's wire id is the explicit
  `transportNodeId`, or the first decimal run of its `clusterId` (1..2147483647); every
  configured peer must carry a distinct numeric id and an `https` URL without a path. The
  runtime starts the mTLS listener when the cluster node starts (the cluster extension
  `start()` may return a promise and `ClusterNode.start()` awaits it), exchanges
  `{protocol: 1, kind: "request" | "reply", id, path, authorization, header, body}` frames
  for `/federation/envelopes`, `/federation/digest`, `/federation/bucket-keys` and
  `/federation/watermark` with per-call timeouts, and maps remote handler failures back to
  the same named federation errors. `GET /federation/status` reports `transport: "http" |
  "mtls"`. When TLS is configured the HTTP peer routes answer `403
  E_FEDERATION_FORBIDDEN`; only `/federation/status`, `/federation/sync` and
  `/federation/retry` remain HTTP control endpoints. The `novadb-federation` CLI accepts
  `--federation-transport-node-id` and the group `--federation-tls-cert`, `--federation-tls-key`,
  `--federation-tls-ca`, `--federation-tls-port` and optional `--federation-tls-host`.
- **Cross-DC fan-out SUM refusal.** The deterministic SPARQL evaluator tracks variables
  bound by fetched `SERVICE` slices and refuses a `SUM` aggregate whose group members
  include any of them with `422 FANOUT_SUM_REJECTED` (`context: {function: "SUM",
  federatedVariables, boundary}`). Local `SUM`, `COUNT` and other aggregates are unaffected.
- **Control bridge and admission.** `/federation/*` routes authenticate with the federation
  bearer token and require `x-novadb-federation: 1`, independent of the node bearer token.
  Unknown origins fail with `E_FEDERATION_FORBIDDEN`, malformed bodies with
  `E_FEDERATION_PROTOCOL`, invalid envelope digests or stamps with
  `E_FEDERATION_ENVELOPE_INVALID`, quota exhaustion with `429
  E_FEDERATION_QUOTA_EXCEEDED` and `Retry-After`, and peer or gateway faults with named
  `E_FEDERATION_UNAVAILABLE` or `E_FEDERATION_BAD_RESPONSE` codes. Nodes with
  `acceptLocalWrites: false` refuse local writes on `POST /kv/{groupId}` with
  `E_FEDERATION_READ_ONLY`. `GET /federation/status` reports `topology`,
  `acceptLocalWrites`, `subscriptions` and outbox `peers` (empty on read-only nodes); the
  configured federation capability is advertised as `federation`, and
  `GET /cluster?include=federation` reports allow list, timeout and quota.
- **Still open.** Cluster consensus transport mTLS remains P1, and the cluster groups do
  not yet share the single-node table/item/view/tenancy commit chain. The delivery
  packages `@agentix-e/novadb-cluster` and `@agentix-e/novadb-federation` and their base
  dependency declarations are restored (D-N8b), the cluster consensus runtime delegates to
  `@agentix-e/db-cluster@3.0.0` (D-N8c), the symmetric federation contract is delivered on
  `@agentix-e/db-federation@3.0.0` (D-N8d), and its peer transport supports mTLS over the
  base `TcpSecureTransport` (D-N8f). `GET /federation/status` reports `transport: "http" |
  "mtls"`, watermark groups carry `exportedIndex` so standby subscription lag measures the
  peer-originated export stream rather than foreign-origin entries, and the inbox ledger
  carries `cdcWatermarks` keyed by `(dc, uri)` with canonical HLC-stamp watermarks exposed
  through `cdc.tracked` and `GET /federation/cdc` (D-N8g), where equal-stamp entry conflicts
  return `409 E_FEDERATION_CDC_CONFLICT` while equal-stamp repairs still resolve by value
  digest and tombstones. Unifying cluster groups with the single-node commit chain,
  cross-group atomic coordination, OWL 2 DL classification and frozen entailment sets, the
  remaining PostgreSQL wire features (`OAUTHBEARER`, delegated `pg_hba` methods,
  `clientcert`/`map`/`include` options, direct TLS negotiation, `COPY ... FROM` and binary
  `COPY`) and the remaining extensions follow.

## Documentation map

| Document | Question it answers |
|---|---|
| [docs/architecture/overview.md](docs/architecture/overview.md) | What are the invariants, layers, and deployment topology? How does the AI extension fit on top of the kernel? |
| [docs/guides/quickstart.md](docs/guides/quickstart.md) | How do I install, run, and exercise NovaDB locally? |
| [docs/guides/user-manual.md](docs/guides/user-manual.md) | How do I model data, write, query, manage tenants, and read errors? |
| [docs/guides/ai-extension.md](docs/guides/ai-extension.md) | How do I configure and call the unified AI extension (LLM, embeddings, ontology learning, agents and skills)? |
| [docs/benchmarks/evaluation-protocol.md](docs/benchmarks/evaluation-protocol.md) | What is measured, against which datasets and competitors, with which statistics and acceptance gates? |

## Core invariants at a glance

1. **One log, many readings, one write authority.** Online writes enter the embedded
   key-value environment and the Multi-Raft consensus log; every analytical surface is a
   read-only projection of the committed log.
2. **One commit chain.** Every request — canonical resource API or semantic endpoint —
   converges on a single leader `append`. Extension handles and sidecars hold no
   cross-node state.
3. **Thin envelope.** Successful control-plane responses use exactly five keys:
   `results / applied / degraded / checks / explain`. Errors use `application/problem+json`.
   External protocols (SQL wire, S3-style, Kafka wire, OTLP) are mapped at the protocol
   boundary; the envelope never crosses it.
4. **Tenancy is one unit.** A tenant is the same ownership unit for authorization, quota,
   audit, and key space. Access contexts are leases bound to `(principal, tenant, epoch)`.
5. **Explicit refusal.** Every rejection carries a named machine-readable code. There are no
   silent degradations and no empty-set fallbacks for unmet watermarks.
6. **Provider-agnostic AI.** LLM and embedding providers are injected through a
   provider-neutral abstraction; DeepSeek and Zhipu GLM are configured reference providers,
   not hard-coded dependencies.

## License and contributions

All changes are authored under the organizational identity `Lambertyan` and must pass the
documentation gate and the product verification job in
[.github/workflows/ci.yml](.github/workflows/ci.yml) before merge.

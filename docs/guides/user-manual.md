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
| SQL | PostgreSQL wire protocol v3.0 on a dedicated port parallel to HTTPS (implemented subset: TLS 1.3 upgrade, `trust`, `SCRAM-SHA-256`, `SCRAM-SHA-256-PLUS` with `tls-server-end-point`/`tls-exporter` channel binding, `cert`; `OAUTHBEARER` and delegated `pg_hba` methods are not yet implemented) |
| Workbench | `/workbench/*` JSON routes plus the browser assets under `/workbench/ui/` (`/workbench/ui/manifest` is a normal envelope route; the static page, module and stylesheet are public, CSP-protected GET assets) |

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
| Tenant | `/tenants` and nested role, binding, quota, audit, support-grant paths | Multi-tenant administration (17 methods) and the owner of a tenant-scoped data key space |
| Manifest | `/manifests`, `/manifests/{id}` | Frozen, directly addressable snapshot descriptors |
| Workbench | `/workbench/*` | Server-compiled and stored view descriptors, data-by-reference access, layouts, action dispatch, renderer negotiation and registration, adapters, locale copy catalogues, window pagination, AG-UI SSE streams and the browser manifest |
| AI extension | `/llm/chat`, `/embedding/embed`, `/ai/usage`, `/admin/llm/*`, `/admin/embedding/*` | Provider-agnostic LLM chat and embedding calls, per-tenant usage/budget ledger, embedding cache status, and runtime provider capabilities, resolution and registration |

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
| 403 | Authorization refusal or federation origin not in the allow list |
| 404 | Resource or view not found |
| 409 | Conflict: watermark, epoch fence, conditional check, view conflict, stale closure epoch |
| 412 | `If-Match` precondition failed |
| 422 | Semantic refusal: wall-clock predicate, cross-group operator, backfill required, query budget, boundary hit |
| 429 | Tenant quota, request rate limit or capacity exhausted; `Retry-After` is present |
| 503 | Analytical execution domain or remote side unavailable; carries `jobId` or `cause` |

### 5.2 Selected named errors

| Error | Status | When |
|---|---|---|
| `WATERMARK_NOT_REACHED` | 409 | A read requirement exceeds the projection watermark |
| `E_STORAGE_EPOCH_FENCED` | 409 | Write epoch is behind the fence, or a promote did not advance the epoch |
| `E_STORAGE_IDEMPOTENCY_CONFLICT` | 409 | Same idempotency key reused for different content; same-key duplicate checkpoints fold with `duplicate: true` |
| `E_STORAGE_POSITION_CONFLICT` | 409 | Expected log position differs from current position |
| `E_STORAGE_READ_ONLY` | 409 | Local write attempted on a read-only federation node |
| `E_STORAGE_SCHEMA` | 400 | Malformed storage request or batch |
| `E_STORAGE_UNSUPPORTED` | 400 | Unknown storage operation |
| `E_NOT_LEADER` | 409 | Non-leader received a direct write or no group leader is known yet |
| `E_NO_QUORUM` | 503 | A proposal or forwarded request cannot reach a majority; retryable |
| `E_QUORUM_UNCONFIRMED` | 503 | A read-index round or leader lease could not be confirmed by a majority; retryable |
| `E_FOLLOWER_BEHIND` | 409 | Reserved catalog refusal for a replica behind the requested confirmed index |
| `E_FEDERATION_FORBIDDEN` | 403 | Federation request names an origin that is not in the local allow list |
| `E_FEDERATION_PROTOCOL` | 400 | Federation control body or protocol header is malformed |
| `E_FEDERATION_ENVELOPE_INVALID` | 422 | Reference envelope fails shape or digest validation |
| `E_FEDERATION_ENVELOPE_CONFLICT` | 409 | Envelope identity or recorded log-entry position is reused with a different digest |
| `E_FEDERATION_CDC_CONFLICT` | 409 | Equal-stamp entry envelope contradicts the recorded `(dc, uri, watermark)` CDC digest |
| `E_FEDERATION_READ_ONLY` | 409 | Local data-plane write attempted on a node configured with `federation.acceptLocalWrites: false` |
| `E_FEDERATION_QUOTA_EXCEEDED` | 429 | Per-origin sliding-window federation quota is exhausted; `Retry-After` is present |
| `E_FEDERATION_BUCKET_MISMATCH` | 409 | Peer digest bucket count does not match the local Merkle bucket count |
| `E_FEDERATION_UNAVAILABLE` | 503 | Federation peer is unreachable or answered with a server failure; retryable |
| `E_FEDERATION_BAD_RESPONSE` | 422 | Federation peer answered with malformed JSON or an unexpected reply shape |
| `E_UPGRADE_UNAVAILABLE` | 503 | Upgrade control (cluster rolling upgrade or extension upgrade) called on a node without its ports; not retryable |
| `E_UPGRADE_IN_PROGRESS` | 409 | Another upgrade (cluster rollout or extension slot mutation) is still running on this node; retryable |
| `E_EXTENSION_LOAD_FAILED` | 500 | The host `load` port failed for an extension slot version; the previous active version is restored; retryable |
| `E_EXTENSION_MANIFEST_INVALID` | 400 | The extension release manifest could not be read or did not have the declared `{slots: {slotId: {version, entry}}}` shape; non-retryable |
| `E_EXTENSION_LIFECYCLE_UNAVAILABLE` | 503 | Extension lifecycle control is called on a server without `extensionLifecycle` settings; not retryable |
| `E_EXTENSION_LIFECYCLE_UNKNOWN_SLOT` | 404 | A known extension slot has no lifecycle record yet (no action touched it); `context.slotId` and `context.lifecycleError` are set |
| `E_EXTENSION_LIFECYCLE_UNKNOWN_VERSION` | 404 | The named version is not installed on the slot; `context.version` and `context.lifecycleError` are set |
| `E_EXTENSION_LIFECYCLE_STATE` | 409 | The requested lifecycle action is not allowed in the current state; non-retryable |
| `E_EXTENSION_LIFECYCLE_IN_PROGRESS` | 409 | Another lifecycle action on the same slot is still running; retryable |
| `E_EXTENSION_LIFECYCLE_HOOK_FAILED` | 500 | An extension lifecycle hook threw during load, start, stop or unload; `context.phase` and `context.hook` name it |
| `E_EXTENSION_LIFECYCLE_ROLLOUT_FAILED` | 409 | A rolling update failed to load or promote the target version; retryable |
| `E_EXTENSION_DOWNLOAD_FAILED` | 502 | The extension package or tarball could not be fetched, verified or unpacked; `context.downloadError` carries the upstream code |
| `E_EXTENSION_APPROVAL_DENIED` | 403 | The lifecycle approval gate refused the action; `context.action`, `context.slotId`, `context.version` and optional `context.reason` are set; non-retryable |
| `E_EXTENSION_APPROVAL_STATE` | 409 | The approval is not in the `pending` state; `context.approvalId` and `context.state` are set; non-retryable |
| `E_EXTENSION_APPROVAL_GATE_FAILED` | 502 | The approval gate threw, returned a malformed decision, or its webhook failed or timed out; `context.gateError` explains it; retryable |
| `E_EXTENSION_APPROVAL_LIMIT` | 429 | The approval ledger is full of pending requests (500 records); retryable |
| `E_EXTENSION_APPROVAL_FORBIDDEN` | 403 | The deciding actor is outside the configured allowlist (`context.reason` `actor_not_allowed`), is the requester under `forbidSelfApproval` (`self_approval`), or a pending request under `forbidSelfApproval` has no identified requester (`requester_unknown`); non-retryable |
| `E_EXTENSION_APPROVAL_DUPLICATE` | 409 | The actor already signed this multi-approval record; `context.approvalId` and `context.approver` are set; non-retryable |
| `E_EXTENSION_APPROVAL_STORE_CORRUPT` | 500 | The persisted approval ledger is unreadable as JSON, does not match schema 1 or 2, repeats an id, or holds a record that breaks its closed shape; non-retryable |
| `E_EXTENSION_APPROVAL_STORE_FAILED` | 500 | The approval ledger file could not be read or atomically written (for example the temporary path is blocked); a failed write leaves the ledger unchanged; retryable |
| `FANOUT_SUM_REJECTED` | 422 | SPARQL `SUM` aggregate over rows joined from a cross-DC `SERVICE` fan-out slice; `context.function` is `SUM`, `context.federatedVariables` lists the remote variables and `context.boundary` carries the instant-federation note |
| `E_ANALYTICS_UNAVAILABLE` | 503 | Externalized consistency detail; inspect `/jobs/{jobId}` |
| `E_SUPERADMIN_REQUIRED` | 403 | Platform-only operation called by a non-Super-Admin principal |
| `E_ACCESS_DENIED` | 403 | MQS data-plane request denied by the governance document (`context.code` carries the decision code) |
| `E_ALREADY_REGISTERED` | 409 | MQS governed resource id is already registered |
| `E_INVALID_EFFECT` | 422 | MQS policy rule effect is not `permit`, `deny` or `indeterminate` |
| `E_UNKNOWN_UNIT` | 422 | MQS operation set names an operation outside the resource vocabulary |
| `E_MISSING_UNITS` | 422 | MQS operation set is empty |
| `E_DUPLICATE_UNITS` | 422 | MQS operation set repeats a unit |
| `E_RANGE_HOLE` | 422 | MQS operation set skips a contiguous range (only with `contiguous: true` validation) |
| `E_PARTIAL_FAILURE` | 422 | MQS binding batch could not be materialized (all-or-nothing, `materialized: 0`) |
| `E_ESCALATION_REFUSED` | 422 | MQS binding escalates beyond the supplied `grantorOperations` |
| `E_RESOURCE_TYPE_UNKNOWN` | 422 | MQS resource type is outside the closed vocabulary |
| `E_ATTRIBUTE_UNKNOWN` | 422 | MQS resource attribute is outside its declared type |
| `E_ATTRIBUTE_ENUM` | 422 | MQS resource attribute is outside its declared enum domain |
| `E_INVALID_RESOURCE_ID` | 422 | MQS resource identifier is not lowercase-safe (`[a-z0-9._:-]+`) |
| `E_UNKNOWN_SOURCE` | 422 | MQS resource source is neither `host` nor `extension` |
| `E_MISSING_INTEGRITY` | 422 | MQS resource integrity digest is missing or empty |
| `E_CONDITION_INVALID` | 422 | MQS binding condition or mask fails vocabulary validation |
| `E_TENANT_ADMIN_ONLY` | 403 | Tenant-admin mutation called by a member or outsider |
| `E_AUTHZ_FORBIDDEN` | 403 | Member lacks the required operation in the tenant, or a DENY binding applies |
| `E_TENANT_MISMATCH` | 403 | Data-plane caller is not bound to the addressed tenant, or the tenant is unknown to a non-platform caller |
| `E_THIRD_PARTY_RENDERER_DISABLED` | 403 | Third-party renderer registration is disabled in this deployment |
| `E_VIEW_BAD_INPUT` | 422 | Workbench compile body is malformed, names both `query` and `rowsRef`, or supplies an invalid option |
| `E_VIEW_GUARD_REJECTED` | 422 | A question or compile input is shaped like a statement/executable text and was refused before execution |
| `E_VIEW_EMPTY_RESULT` | 422 | The result set has no rows, so a chart cannot be compiled |
| `E_VIEW_LIMIT_EXCEEDED` | 413 | The result set exceeds the 50,000-row chart compilation limit |
| `E_VIEW_NOT_FOUND` | 404 | The addressed view id does not exist in the caller's tenant |
| `E_VIEW_CONTRACT_DRIFT` | 409 | The installed presentation contract digest does not match the pinned digest |
| `E_LINK_BAD_INPUT` | 409 | Link declaration, publish or rebase input is malformed or names an undeclared field |
| `E_LINK_CHANNEL_CONFLICT` | 409 | A declared link channel is redeclared with a different type |
| `E_LINK_UNKNOWN_CHANNEL` | 409 | A link publish or reply names a channel that is not declared |
| `E_LINK_TYPE_MISMATCH` | 409 | A link value does not match the declared channel type |
| `E_LINK_CYCLE` | 409 | A cascaded link reply forms a cycle in its lineage |
| `E_LINK_CASCADE_LIMIT` | 409 | A link cascade exceeded `workbench.link.maxHops` |
| `E_LINK_STALE_EPOCH` | 409 | A link publish or rebase carries an epoch behind the session |
| `E_LINK_EPOCH_AHEAD` | 409 | A link publish carries an epoch ahead of the session |
| `E_LINK_HANDLER_FAILED` | 409 | A link subscriber threw a non-NovaError failure; reported per view |
| `E_TRANSPORT_UNKNOWN` | 409 | A transport is not offered by this deployment |
| `E_TRANSPORT_NOT_ACCEPTABLE` | 409 | No acceptable transport intersects client, deployment or endpoint |
| `E_TRANSPORT_CAPABILITY_UNSATISFIED` | 409 | No candidate transport declares the required capabilities in strict mode |
| `E_TRANSPORT_MALFORMED` | 409 | Transport requirements, capability names or mode are malformed |
| `E_RESUME_UNAVAILABLE` | 409 | The `Last-Event-ID` marker is absent from the stream; resend a snapshot |
| `E_EVENT_TYPE_UNKNOWN` | 409 | An event name has a core shape but is outside the closed core set |
| `E_EVENT_TYPE_MALFORMED` | 409 | An event name or extension namespace is malformed |
| `E_AUDIT_CHAIN_BROKEN` | 409 | The session audit hash chain is broken at `brokenAt` |
| `E_REPLAY_DIVERGED` | 409 | A replayed digest differs from the audit log at `seq` |
| `E_AUDIT_BAD_ENTRY` | 409 | An audit entry lacks an operation or target |
| `E_AUDIT_SEQ_GAP` | 409 | Audit sequence numbers are not dense |
| `E_AUDIT_UNKNOWN_OP` | 409 | Replay has no handler for an audit operation |
| `E_WORKBENCH_STATE_CORRUPT` | 500 | Persisted workbench session state failed envelope, version, link, audit or hash-chain validation at startup |
| `E_WORKBENCH_STATE_PERSIST_FAILED` | 500 | Persisted workbench session state could not be written atomically; in-memory state is retained and the error is retryable |
| `E_UI_UNKNOWN_ACTION` | 409 | The addressed view has no action with that id |
| `E_ACTION_FORWARDING_DISABLED` | 403 | View action dispatch is disabled by `workbench.actionForwarding` |
| `E_ACTION_TARGET_UNAVAILABLE` | 404 | A whitelisted view action's control-plane target route is not registered (or rejects the method); no accepted audit entry is written |
| `E_LAYOUT_EMPTY` | 409 | A layout body declares no panels |
| `E_LAYOUT_NESTED` | 409 | A layout panel names another layout view |
| `E_LAYOUT_BAD_PANEL` | 409 | A layout panel is malformed (unknown key, bad viewId, region or weight) |
| `E_NOT_A_LAYOUT` | 409 | A layout read addressed a view whose kind is not `workbench.layout` |
| `E_WINDOW_OUT_OF_RANGE` | 409 | A window cursor is malformed, negative or beyond the collection |
| `E_WINDOW_LIMIT_INVALID` | 409 | A window limit is malformed or not a positive integer |
| `E_WINDOW_FIELD_MISSING` | 409 | Window pagination omitted `field` or named a field absent from the payload |
| `E_WINDOW_NOT_ARRAY` | 409 | The windowed payload field is not an array |
| `E_LOCALE_UNAVAILABLE` | 409 | The requested locale is not served and no fallback is configured |
| `E_COPY_BAD_LOCALE` | 409 | A locale tag or formatting option is malformed |
| `E_COPY_LOCALE_REQUIRED` | 409 | Value formatting was requested without an explicit locale |
| `E_COPY_BAD_CATALOG` | 409 | A copy catalogue entry, key shape or translation is malformed |
| `E_RENDER_CAPABILITY_UNSATISFIED` | 409 | No candidate renderer declares a required capability in strict mode |
| `E_RENDER_CAPABILITY_MALFORMED` | 409 | A capability name, render mode or renderer capability list is malformed |
| `E_ACL_UNKNOWN_FIELD` | 409 | An ACL references a field that does not occur anywhere in the view payload |
| `E_CONTRACT_MISMATCH` | 409 | The descriptor contract major is not hosted by the server |
| `E_TENANT_NOT_FOUND` | 404 | Super Admin addressed a tenant that does not exist |
| `E_LAST_ADMIN` | 409 | Attempt to revoke the only remaining Tenant Admin of a tenant |
| `E_QUOTA_EXCEEDED` | 429 | Write or request exceeds the tenant root quota (`rows`, `bytes` or `concurrency`); `Retry-After` is present |
| `E_RATE_LIMITED` | 429 | Caller exceeded `limits.requestsPerMinute`; `Retry-After` is present |
| `E_PLATFORM_ONLY` | 403 | A tenant attempted to hold a platform-only operation |
| `E_CEILING_EXCEEDED` | 422 | Operation or quota outside the tenant ceiling |
| `E_QUOTA_CEILING` | 422 | A quota subtree exceeds its parent scope |
| `E_TENANT_SUSPENDED` / `E_TENANT_TOMBSTONED` | 403 / 409 | Data plane refused for a non-active or deleted tenant |
| `E_OPERATION_UNKNOWN` | 400 | Operation token is not in the closed catalog |
| `E_ROLE_RESERVED` | 409 | Attempt to overwrite or delete a reserved role |
| `E_AUDIT_WRITER_ESCAPE` | 403 | Tenant caller requested the platform audit chain |
| `E_MANIFEST_NOT_FOUND` | 404 | Frozen manifest id does not exist |
| `E_ONTOLOGY_BAD_QUERY` | 422 | Malformed ontology query, projection, grounding or learning request body or field; SPARQL parse, path-budget, poison-graph, write-statement or service refusals on `POST /v1/ontology/query` carry the original code in `context.cause` |
| `E_ONTOLOGY_LEARNING_DISABLED` | 404 | A learning or candidate route was called while `ontology.learning.enabled` is false (the default) |
| `E_CANDIDATE_NOT_FOUND` | 404 | Learning candidate id does not exist in the caller's tenant |
| `E_GROUNDING_MODEL_EXISTS` | 409 | A grounding job targets a model name that already exists in the tenant |
| `E_INTERRUPT_UNKNOWN` | 404 | Resume names an unknown learning run, candidate or pending interrupt |
| `E_LEARNING_DUPLICATE_ENTITY` | 409 | An edited axiom set repeats an IRI |
| `E_HITL_ILLEGAL_TRANSITION` | 409 | Review decision on a candidate that is not `IN_REVIEW`, or a review write lost a concurrent version race |
| `E_ONTOLOGY_UNKNOWN_IRI` | 404 | A grounding term or a traversal start class is not declared in the selected model or ontology document |
| `E_ONTOLOGY_EPOCH_FENCED` | 409 | A projection request pinned an `epoch` that differs from the published closure epoch; retryable, `context.publishedClosureEpoch` is current |
| `E_MAPPING_UNKNOWN_TERM` | 422 | A grounded term's bound table or column is absent from the current catalog |
| `E_SEMANTIC_UNSUPPORTED` | 422 | Language, operator or vector intent outside the core profile (unsupported SQL/Cypher statements and predicates, non-cast extension function calls, `rdf:parseType="Literal"`, vector ordering combined with aggregate projection, a job kind unavailable in the single-node core profile, or SPARQL-DL/OWL entailment query constructs outside the flat `owl-direct` slice; `context.feature` names the refused feature, including `entailment-service` and `entailment-dataset` for entailment-regime queries) |
| `SPARQL_PARSE_ERROR` | 422 | Malformed SPARQL text, term, escape, prefix or projection; `context` carries `expected` and `got` |
| `SPARQL_PATH_BUDGET_EXCEEDED` | 422 | Property path exceeded `maxPathSteps`; `context` carries `budget` and `steps` |
| `SERVICE_IRI_NOT_ALLOWED` | 422 | SPARQL `SERVICE` endpoint or remote `FROM`/`FROM NAMED` graph source (including a redirect target) is malformed or not in `federation.allow`, or a variable endpoint (query or update) is left unresolved after the discovery bound; `context.allowKey` is the IRI and `context.iri` is set for per-solution variable endpoints |
| `SERVICE_UNAUTHORIZED` | 400 | Remote `SERVICE` endpoint or remote graph source answered 401; `context.reason` explains the refusal |
| `FEDERATED_SNAPSHOT_UNANCHORED` | 422 | Remote SPARQL response carried no `ETag` snapshot anchor |
| `BAD_FEDERATED_RESPONSE` | 422 | Remote SPARQL response was not valid JSON or not a valid SPARQL JSON result set, remote graph RDF was malformed, or a `304` revalidation returned an `ETag` that differs from the cached anchor (`context.reason: "etag-mismatch"`); `context.reason` names the defect |
| `SERVICE_TIMEOUT` | 503 | Remote `SERVICE` or remote graph fetch exceeded `federation.timeoutMs`; retryable |
| `FEDERATED_REMOTE_FAILED` | 503 | Remote `SERVICE` endpoint or remote graph source was unreachable, returned a non-2xx status (including an uncached `304`, `context.status: 304`), or answered an unsafe redirect (`context.reason` is `redirect-loop`, `redirect-limit`, `redirect-without-location` or `redirect-invalid-location`); retryable, `context.status` is the status or `null` |
| `SERVICE_QUOTA_EXCEEDED` | 429 | Sliding one-minute `federation.quotaPerMinute` window is exhausted, or the optional per-endpoint `federation.endpointQuotas` window for the called endpoint is exhausted; `Retry-After` and `context.retryAfterSeconds` are present, and an endpoint-window denial adds `context.endpoint` and `context.endpointQuotaPerMinute` |
| `SPARQL_POISON_GRAPH` | 422 | Property path visited more than 1024 distinct nodes, a remote `SERVICE` slice exceeded `federation.maxPathNodes` bindings, or a remote graph document exceeded `federation.maxPathNodes` triples (`context.seen`/`maxNodes`) |
| `WRITE_STATEMENT_REJECTED` | 422 | SPARQL update statement (`INSERT`, `DELETE`, `LOAD`, `CLEAR`, `CREATE`, `DROP`, `COPY`, `MOVE`, `ADD`, `WITH`) sent to a read-only query channel (`application/sparql-query` body, form `query=` text or `POST /queries`), or form `update=`/`query=` fields and `?update=` on GET; SPARQL 1.1 Update runs on `POST /sparql` with `application/sparql-update` or form `update=` |
| `SPARQL_UPDATE_UNSUPPORTED` | 422 | Graph Store `PATCH` payload is not a single `INSERT DATA`/`DELETE DATA` block with optional `PREFIX`/`BASE` directives |
| `SPARQL_UPDATE_FAILED` | 409 | SPARQL Update operation failed or `LOAD` document could not be read: `context.operation` names the operation (`clear`, `drop`, `create`, `transfer`, `load`), `context.graph`/`context.iri` the target and `context.reason` is `missing`, `exists`, `loader-unavailable`, `load-failed`, `timeout`, `network` or `status` (with `context.status`) |
| `SPARQL_NOT_ACCEPTABLE` | 406 | The `Accept` header matches no representation offered for the result kind (SELECT: JSON, XML, TSV or CSV; ASK: JSON or XML; CONSTRUCT/DESCRIBE, Graph Store and Service Description: N-Triples, Turtle or RDF/XML; dataset export: N-Quads or TriG) |
| `SPARQL_UNSUPPORTED_MEDIA_TYPE` | 415 | `POST /sparql` content type is not `application/sparql-query`, `application/x-www-form-urlencoded` or `application/sparql-update`, a `LOAD` document, remote graph source or multipart Graph Store part was answered with a media type other than N-Triples, Turtle, RDF/XML, N-Quads or TriG, a multipart part declares an unsupported `Content-Transfer-Encoding`, `charset` or nested multipart subtype, a `multipart/related` container omits `type`, or a Graph Store body has another unsupported media type |
| `BAD_CODEC` | 400 | `ONTOLOGY_LOAD` requested an unsupported `encodingTag`; accepted tags are `nt`, `ttl`, `trig` and `rdfxml` |
| `E_STALE_RULESET` | 409 | `assess` pinned a `closureEpoch` older than the stored rule set; `context.publishedClosureEpoch` is current |
| `ONTOLOGY_INCONSISTENT` | 422 | Closure derived a node typed as two disjoint classes; `context.disjointPair` names the pair |
| `ONTOLOGY_CLOSURE_BUDGET_EXCEEDED` | 422 | Saturation exceeded `maxIterations` or `maxFacts`; `context` carries `iterations`, `facts` and `budget` |
| `ONTOLOGY_POISON_GRAPH` | 422 | Closure exceeded the distinct-node guard; `context` carries `seen` and `maxNodes` |
| `OWL_DL_FULL_REASONING_UNSUPPORTED` | 422 | assessment `profile: "owl2dl"` requested online DL reasoning (SPARQL query-time OWL entailment uses the `owl-direct`/`owl-rdf-based` regimes instead) |
| `DL_CLASSIFICATION_PENDING` | 503 | `profile: "owl2dl-frozen"` has no completed classification job |
| `E_AI_BAD_REQUEST` | 422 | Chat, embedding or provider registration body is malformed |
| `E_AI_LLM_NOT_CONFIGURED` / `E_AI_EMBEDDING_NOT_CONFIGURED` | 503 | No provider is configured for the token or its credential reference resolved to nothing |
| `E_AI_LLM_BAD_RESPONSE` / `E_AI_EMBEDDING_BAD_RESPONSE` | 502 | Provider response fails JSON or completion shape/usage validation |
| `E_AI_LLM_TIMEOUT` / `E_AI_EMBEDDING_TIMEOUT` | 504 | Provider request exceeded its timeout; retryable |
| `E_AI_LLM_HTTP_STATUS` / `E_AI_EMBEDDING_HTTP_STATUS` | 502 | Provider answered a non-retryable error status; upstream body is truncated to 200 characters |
| `E_AI_LLM_TRANSPORT` / `E_AI_EMBEDDING_TRANSPORT` | 502 | Provider connection failed or threw an untyped failure; retryable |
| `E_AI_LLM_QUOTA_EXHAUSTED` / `E_AI_EMBEDDING_QUOTA_EXHAUSTED` | 429 | Provider HTTP 429 survived the retry budget; carries attempts and optional `retryAfterSeconds` |
| `E_AI_PROVIDER_NOT_FOUND` | 404 | No provider is registered for the token |
| `E_AI_PROVIDER_TIE` | 409 | Two providers share the highest priority on a token |
| `E_AI_PROVIDER_DUPLICATE` | 409 | Provider id is already registered for the token |
| `E_AI_BUDGET_EXCEEDED` | 429 | Tenant or run token budget is exhausted; `context.scope` is `tenant` or `run` |
| `E_AI_DIMENSION_MISMATCH` | 422 | Embedding vector width differs from the configured or provider-declared width |
| `E_AI_BATCH_LIMIT` | 422 | Embedding input length exceeds `embedding.maxPending` |
| `E_AI_STATE_CORRUPT` | 500 | Persisted AI state failed schema, version, range or provider validation at startup or merge |
| `E_AI_STATE_LOCKED` | 409 | Another process holds a fresh `ai-state.json.lock` past the lock wait timeout; retryable |
| `E_AI_STATE_PERSIST_FAILED` | 500 | Persisted AI state could not be written atomically; in-memory state is retained and the error is retryable |

The node error catalog also reserves codes for mapping, learning and HITL routes:
`E_LEARNING_DUPLICATE_ENTITY` 409, `E_HITL_ILLEGAL_TRANSITION` 409, `E_GROUNDING_MODEL_EXISTS`
409 and `E_INTERRUPT_UNKNOWN` 404 are emitted by the learning, grounding and resume routes
(sections 7.10 and 7.11), while `E_ONTOLOGY_UNKNOWN_PROJECTION` 404, `E_MAPPING_BASE_MISMATCH`
412, `E_MAPPING_TYPE_INCOMPATIBLE` 422 and `E_LEARNING_DANGLING_REFERENCE` 422 are not
emitted by any current handler.

## 6. Idempotency, pagination, and limits

- **Idempotency.** Send `Idempotency-Key` on writes, jobs, and queries. The first result is
  stored and returned for every replay; an identical key with different content is refused
  with `E_STORAGE_IDEMPOTENCY_CONFLICT`.
- **Pagination.** Collection reads and `/queries` use cursor pagination returning
  `nextCursor` and a `Link: <...>; rel="next"` header. Cursors are bound to an epoch; after
  an epoch change a stale cursor fails with `409 EPOCH_FENCED` rather than silently
  re-routing.
- **Rate limiting.** Per-table ledgers account for `rcu`, `wcu`, `evaluatedItems`,
  `returnedItems`, `evaluatedBytes`, and `tier`. The single-node gateway also enforces a
  per-(tenant, principal) fixed-window request limit configured by
  `limits.requestsPerMinute` (default `600`, accepted range `1..1000000`); exceeding it
  returns `429 E_RATE_LIMITED` with a numeric `Retry-After` header and
  `context.retryAfterSeconds`. Analytical work is bounded by a separate background budget
  attached to an isolated process pool and never consumes the online budget.
- **Tenant quota execution.** The tenant root quota is enforced on the data plane.
  `rows` bounds live items across all tables of the tenant, `bytes` bounds the UTF-8 byte
  length of canonical JSON item values, and `concurrency` bounds overlapping in-flight
  requests for the tenant. A write that would exceed `rows` or `bytes` is refused atomically
  with `429 E_QUOTA_EXCEEDED` before any WAL frame is appended; conditional and batch writes
  leave no partial row behind. Lowering a quota below current usage is accepted and blocks
  further growth until usage drops. Sub-scope quotas declared under
  `/tenants/{tenant}/quotas/{scope}` remain governance ceilings bounded by their parent.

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
  -d '{"name": "orders_sql", "lang": "sql",
       "columns": {"customerId": "STRING", "orderId": "INT64", "total": "FLOAT", "status": "STRING"}}'

curl -sS -X POST https://novadb.example/queries \
  -H 'Content-Type: application/json' \
  -d '{"lang": "sql", "text": "SELECT customerId, total FROM orders WHERE status = $s AND total >= 10 LIMIT 20",
       "params": {"s": "open"}, "tables": ["orders"], "freshness": "READ_YOUR_WRITES"}'
```

The single-node core evaluates a strict SQL subset — `SELECT *`, column lists, `COUNT(*)`,
a conjunction of `field op literal` predicates (`=`, `!=`, `<`, `<=`, `>`, `>=`, literals or
`$name` parameters), and `LIMIT`. Cypher accepts `MATCH (n) [WHERE ...] RETURN n|* [LIMIT k]`.
`lang: "sparql"` evaluates a read-only SPARQL 1.1 query profile over the ontology graphs of
the tenant (all loaded rule sets, or one via `ruleSetId`): basic graph patterns with `PREFIX`,
`a`, typed literals `"..."^^<iri>`, language tags and signed numeric literals; `OPTIONAL`;
`{ ... } UNION { ... }`; `FILTER` evaluated once at the end of its group over the complete group solutions; `BIND (<value expression> AS ?var)` where the variable is
fresh in the group (bindings that already name it are parse errors) and the expression covers
arithmetic (`+`, `-`, `*`, `/`, unary `-`/`+`, integer/decimal promotion, division by zero as
an unbound result), comparison (`=`, `!=`, `<`, `<=`, `>`, `>=`), logical `&&`/`||`/`!`,
`BOUND`, `REGEX` (with optional flags), `STR`, `LANG`, `DATATYPE`, `STRLEN`, `UCASE`, `LCASE`,
`CONCAT`, `IF`, `COALESCE`, `ISIRI`, `ISLITERAL`, `STRDT`, `STRLANG`, `STRSTARTS`, `STRENDS`,
`CONTAINS`, `STRBEFORE`, `STRAFTER`, `SUBSTR`, `REPLACE`, `ENCODE_FOR_URI`, `LANGMATCHES`,
`SAMETERM`, `ISNUMERIC`, `ABS`, `CEIL`, `FLOOR`, `ROUND`, `MD5`, `SHA1`, `SHA256`, `SHA384`, `SHA512`, `YEAR`, `MONTH`, `DAY`, `HOURS`, `MINUTES`, `SECONDS`, `TIMEZONE`, `TZ`, `NOW`, `RAND`, `UUID`, `STRUUID`, `IRI`, `URI` and `BNODE`, plus the XSD cast functions `xsd:boolean`, `xsd:integer`, `xsd:decimal`, `xsd:double`, `xsd:float` and `xsd:string`, with zero-argument `CONCAT()`/`COALESCE()` accepted; inline data `VALUES ?v { ... }`
and `VALUES (?a ?b) { (...) ... }` with `UNDEF`, arity checks and empty tables; trailing
`VALUES` clauses after the solution modifiers; `MINUS` with the SPARQL disjoint-domain rule
(a solution is removed only when it is compatible with a right solution and shares at least
one variable); `OPTIONAL`, `UNION` branches, braced groups, subqueries and `SERVICE` slices
are evaluated independently from the empty binding and joined by compatible shared variables;
`BASE` and `PREFIX` declarations with RFC 3986 relative IRI resolution; expression
projections `(expression AS ?alias)` alongside variable projections; aggregate projection
(`COUNT`, `SUM`, `AVG`, `MIN`, `MAX`, `GROUP_CONCAT` with optional `SEPARATOR`, `SAMPLE`,
each accepting `DISTINCT`, typed value-expression arguments such as `SUM(?age + 1)`, and `COUNT(*)`/`COUNT(DISTINCT *)`), `GROUP BY` over variables or
expressions (`GROUP BY (expression AS ?alias)`, including trailing `VALUES` variables), and one or more `HAVING` constraints
evaluated over the group binding and aggregate values; single-, double- and triple-quoted strings with `\\b`/`\\t`/`\\n`/`\\r`/`\\f`/`\\"`/`\\'`/`\\\\` and `\\uXXXX`/`\\UXXXXXXXX` escapes; blank-node labels, `[...]` property lists and `(...)` RDF collections in query patterns, `CONSTRUCT` templates and N-Triples/Turtle/TriG/RDF-XML data (blank nodes compare by label and serialize as `{"bnode":"label"}` rows); `GRAPH <iri>` and `GRAPH ?g` evaluate over named graphs persisted by TriG `ONTOLOGY_LOAD`, and `FROM`/`FROM NAMED` select default and named graph data from the same dataset (a missing fixed graph yields an empty solution set); non-cast extension-function calls parse and are refused with `EXTENSION_FUNCTION`; aggregate expressions in projections, `HAVING` and
`ORDER BY`, where integer and decimal `SUM`/`AVG` use scaled BigInt arithmetic and only fall
back to binary floating point when a `double` or `float` term is present; forward, inverse
and negated property paths (`/`, `|`, `+`, `*`, `?`,
`^`, `!` with forward/reverse property sets, parentheses, where `^` inverts sequences,
alternatives, modifiers and negated sets and all forms share one step and poison-node
budget), preserving SPARQL multiset duplicates for sequence and alternative paths while
`*` and `?` deduplicate cyclic zero-length expansions and include every graph node plus a
nullable path's constant object as a start point; prefixed names accept the full
`PN_LOCAL` grammar including `\` local escapes, `%XX` percent escapes, internal dots and
Unicode; braced subqueries (`{ SELECT ... }`); `DISTINCT`/`REDUCED` deduplicated on the
projection key; `ORDER BY` with multiple ascending/descending keys and SPARQL term order
(unbound < IRI < literal, numeric literals by value, then lexical and serialized tie-breaks);
`LIMIT`/`OFFSET` slices in either order at most once each; `IN`/`NOT IN` with SPARQL
three-valued error propagation; correlated `EXISTS`/`NOT EXISTS` (with or without
parentheses in `FILTER`); predicate/object lists (`;` and `,`, including repeated `;` and a
trailing `;`); language-tagged literals matched by `@lang`; `ASK [WHERE] { ... }` with optional trailing `VALUES`
returning a single boolean row; `CONSTRUCT { template } [WHERE] { ... }` and
`CONSTRUCT WHERE { ... }` returning a deduplicated RDF graph whose rows are
`{subject, predicate, object}` term values with template predicate/object lists, blank-node
templates (`_:label`, `[...]`, `(...)` with fresh per-solution labels) and
`GROUP BY`/`HAVING`/`ORDER BY`/`LIMIT`/`OFFSET`/trailing `VALUES`; and `DESCRIBE <iri> ... | ?var ... | * [WHERE] { ... }`
returning the concatenated outgoing triples of every described IRI. A `.` may separate any two group elements. Update statements sent to the query channel
are refused with `422 WRITE_STATEMENT_REJECTED`; SPARQL 1.1 Update runs on the protocol update
channel (`POST /sparql` with `application/sparql-update` or form `update=`, section 7.2.1). A `SERVICE [SILENT] ?var { ... }` clause
takes its endpoint IRI from the `?var` binding of each solution: solutions whose `?var` is
unbound or bound to a non-IRI match nothing (or survive with remote variables unbound under
`SILENT`), and each IRI binding is checked against `federation.allow`, fetched through the
same quota, timeout, ETag and `maxPathNodes` admission as a constant endpoint, and frozen as
a slice keyed by request and bound IRI. Bound endpoints are discovered deterministically by
a probe pass that reports each binding while treating unresolved endpoints as the identity
join; fresh endpoints are fetched and the probe repeats until a round reports no new endpoint,
bounded to eight rounds (an endpoint still unresolved at the cap fails with
`422 SERVICE_IRI_NOT_ALLOWED` carrying `context.iri`). Path evaluation is bounded by `maxPathSteps` (default 256) and
a 1024-node poison-graph guard, and every response echoes the operators exercised in
`operators` plus the fixed twenty-eight-entry `algebraCoverage` list (`BGP`, `OPTIONAL`,
`UNION`, `FILTER`, `BIND`, `VALUES`, `MINUS`, `AGGREGATE`, `PROPERTY_PATH`, `INVERSE_PATH`,
`NEGATED_PROPERTY_SET`, `SUBQUERY`, `SERVICE`, `DISTINCT`, `ORDER_BY`, `SLICE`, `ASK`,
`EXPRESSION_PROJECTION`, `HAVING`, `AGGREGATE_DISTINCT`, `GROUP_CONCAT`, `SAMPLE`,
`GROUP_EXPRESSION`, `BASE`, `DATASET`, `GRAPH`, `CONSTRUCT`, `DESCRIBE`).

`SERVICE [SILENT] <IRI> { ... }` consults the `federation` configuration block. The endpoint
IRI must match an entry of `federation.allow` exactly by `${origin}${pathname}`; fetches are
POSTed as `application/sparql-query` with `accept: application/sparql-results+json` and
`x-novadb-federation: 1` (plus `authorization: Bearer <federation.authToken>` when configured)
and never carry local watermark, manifest, group or epoch fields. Each fetch has a hard
`federation.timeoutMs` deadline (default 600 ms), consumes one slot of the sliding 60-second
`federation.quotaPerMinute` window (default 1000, `429 SERVICE_QUOTA_EXCEEDED` with
`Retry-After` on exhaustion); the optional `federation.endpointQuotas` block adds an independent
per-minute window for each allowlisted endpoint keyed by normalized `${origin}${pathname}`
(positive integer limits, default `{}`), every request must fit both windows, and a denial
consumes no slot in either. Each fetch must provide an `ETag`; otherwise the query fails with
`422 FEDERATED_SNAPSHOT_UNANCHORED`. Remote bindings are parsed as SPARQL JSON results into
IRI and literal terms (blank nodes and unknown term types are rejected with
`422 BAD_FEDERATED_RESPONSE`); more than `federation.maxPathNodes` bindings (default 64) are
refused with `422 SPARQL_POISON_GRAPH`. Each endpoint/query slice is cached according to `federation.cache` (`enabled` default `true`, `maxEntries` default 128 in
`[1, 4096]`, `ttlMs` default 0 in `[0, 600000]`): a hit inside `ttlMs` replays the frozen
slice without a network request or quota slot, an expired entry is revalidated with an
`if-none-match` conditional request, and a `304 Not Modified` keeps the cached bindings and
`bodyDigest` while advancing `fetchLsn` and `fetchSnapshotDigest`; an `ETag` mismatch fails
with `422 BAD_FEDERATED_RESPONSE` (`context.reason: "etag-mismatch"`) and an uncached `304`
fails with `503 FEDERATED_REMOTE_FAILED` (`context.status: 304`), both keeping any cached
entry intact. Entries beyond `maxEntries` are evicted least-recently-used, failed fetches are
never cached, and `ServiceFederationClient.cacheStats()` reports
`{ttlHits, revalidations, fetches, evictions, entries}`. Setting `federation.cache.directory`
persists each entry as an atomically renamed JSON file (mode `0600` in a `0700` directory, keyed
by `sha256(endpoint + query)`) so independent processes or nodes mounting the same directory
share TTL hits and `If-None-Match` validators; `maxEntries` prunes the oldest files by mtime,
malformed or mismatched entries are ignored and overwritten on the next fetch, filesystem
errors fall back to process-local caching without failing the query, and a disabled cache never
creates or reads the directory. `ServiceFederationClient.invalidateCache()` clears the local cache
and, with a shared directory, atomically writes a new `.generation` token so every client sharing
the directory drops its in-memory entries on its next lookup and ignores slices persisted under an
older generation; shared-cache pruning takes a non-blocking `.lock` directory, skips maintenance
while another process holds a fresh lock, and steals a lock older than 30 seconds. Nodes that do
not share a filesystem can use the cross-volume invalidation bus (D-N6az): set
`federation.invalidation.endpoint` to an HTTP(S) URL where `GET` returns `{ "generation": "..." }`
and `POST` with `{ "generation": "..." }` publishes a new generation (optional `authToken`,
`pollIntervalMs` default 1000, `timeoutMs` default 1000). Clients pull the generation before a
cached fetch at most once per poll interval, clear memory and ignore persisted slices from older
generations when it changes, and expose `syncInvalidation()` (forced pull) and
`invalidateCacheEverywhere()` (local clear plus broadcast). Unreachable or malformed bus replies
fail open without failing queries. The bus payload may also include `"endpoints": [<iri>, ...]` to scope
the invalidation to those normalized endpoints: a scoped generation clears only the matching slices and
marks only their persisted entries stale, while entries of unaffected endpoints stay usable, and
`invalidateCacheEverywhere([<iri>, ...])` publishes such a scoped payload. Locally minted generations
are timestamp-ordered tokens; a bus generation older than the highest applied one (or the shared
directory `.high-water` mark after a restart) is ignored without clearing caches, while opaque external
tokens keep equality semantics. `RemoteGraphClient` (remote `FROM`/`USING`/`LOAD` graph cache) follows
the same bus: cached fetches pull at most once per poll interval, global generations clear every cached
graph and scoped generations clear only the matching endpoints, and it exposes `syncInvalidation()`,
`invalidateCacheEverywhere()` and local `invalidateCache()`. The frozen
slice is joined
deterministically with the local solutions by shared-variable compatibility, so repeated
identical service patterns share one fetch. A federated response sets `federated: true`, `verdict: "UNVERIFIED"` and
`anchors[]` entries `{etag, bodyDigest, fetchSnapshotDigest, fetchLsn, localWatermark,
federated: true, remoteKnowsLocalWatermark: false}`, and appends the rewritten-`SERVICE
SILENT` and non-instant-federation notes to `boundary.uncovered`; `watermark` remains the
local watermark at fetch time. Remote failures are named errors (`SERVICE_UNAUTHORIZED`,
`SERVICE_TIMEOUT`, `FEDERATED_REMOTE_FAILED`, `BAD_FEDERATED_RESPONSE`,
`FEDERATED_SNAPSHOT_UNANCHORED`, `SERVICE_QUOTA_EXCEEDED`, `SERVICE_IRI_NOT_ALLOWED`);
A `SERVICE SILENT` clause follows the SPARQL 1.1 semantics for a failed silent service:
the failed call is treated as a single empty solution joined with the left-hand side, so the
local solutions are returned with every remote variable unbound; when no slice was ever
fetched the response keeps `federated: false`, an empty `anchors[]` and `verdict:
"UNVERIFIED"`, and the query answers `200`. A non-`SILENT` clause still surfaces the
underlying named error with its details. Fan-out slices cannot be summed directly: if a `SUM`
aggregate's group members carry any variable bound by a joined `SERVICE` slice, evaluation
fails closed with `422 FANOUT_SUM_REJECTED` (`context: {function: "SUM",
federatedVariables, boundary}`); local `SUM` and other aggregates such as `COUNT` are
unaffected.

`FROM <iri>` and `FROM NAMED <iri>` (D-N6ac) resolve a local named graph first; when the
graph is absent and the IRI is `http(s)`, the node dereferences it through `RemoteGraphClient`
under the same `federation` block. The IRI must match `federation.allow` by
`${origin}${pathname}` and every redirect hop is re-checked, with a refusal as `422
SERVICE_IRI_NOT_ALLOWED` (`context.allowKey`) before any network I/O. Dereferencing issues a
`GET` with `Accept: application/n-triples, text/turtle;q=0.9, application/rdf+xml;q=0.8, application/n-quads;q=0.7, application/trig;q=0.7` (plus
`authorization: Bearer <federation.authToken>` when configured), follows at most five
`301`/`302`/`303`/`307`/`308` redirects (loops, missing or invalid `Location` and the hop limit
are `503 FEDERATED_REMOTE_FAILED` with a `redirect-*` `context.reason`), parses N-Triples,
Turtle, RDF/XML, N-Quads or TriG (an absent or empty content type defaults to Turtle) relative to the final URL
or a valid `Content-Location`; dataset media (D-N6al) are accepted with or without named graphs: a
single-graph slot (`FROM`/`FROM NAMED`, update `USING`/`USING NAMED`) receives the union graph of the
document (default graph merged with every named graph, blank nodes shared across the document's
graphs, D-N6ar), and a dataset clause never registers the document's named graphs under their own
names (a bare `LOAD` imports them, see the update section). It refuses an unsupported media type with `415
SPARQL_UNSUPPORTED_MEDIA_TYPE`, refuses a document above `federation.maxPathNodes` triples with
`422 SPARQL_POISON_GRAPH` and malformed RDF with `422 SPARQL_PARSE_ERROR`, and maps `401` to
`400 SERVICE_UNAUTHORIZED`, timeouts to `503 SERVICE_TIMEOUT` and other non-2xx statuses to
`503 FEDERATED_REMOTE_FAILED`. Documents are cached in-process under `federation.cache`
(`enabled`/`maxEntries`/`ttlMs`): a TTL hit skips network and quota, an expired entry is
revalidated with `If-None-Match` (`ETag`) or `If-Modified-Since` (`Last-Modified`), a `304`
keeps `bodyDigest` while advancing `fetchLsn` and recomputing `fetchSnapshotDigest`, an ETag
mismatch on `304` is `422 BAD_FEDERATED_RESPONSE` (`etag-mismatch`), an uncached `304` is `503
FEDERATED_REMOTE_FAILED`, responses without validators are cached only when `ttlMs > 0` (using
the weak tag `W/"<bodyDigest first 16>"`), entries beyond `maxEntries` are evicted
least-recently-used and failures are never cached. A local graph always wins without network,
a missing non-HTTP IRI contributes an empty graph without federation marking, and protocol
`default-graph-uri`/`named-graph-uri` selections override `FROM`/`FROM NAMED` without any
dereferencing. Each remote graph relabels its blank nodes with `rg<index>_`; the client shares
`FederationOutboundState` with `ServiceFederationClient`, so remote graph fetches and `SERVICE`
clauses draw from the same `federation.quotaPerMinute` and per-endpoint `federation.endpointQuotas`
windows and `fetchLsn` sequence. Any
query whose dataset includes a remote graph is marked `federated: true`, `verdict:
"UNVERIFIED"` with one anchor per remote graph in `anchors[]` (before any `SERVICE` anchors)
and `FEDERATED_INSTANT_BOUNDARY` in `boundary.uncovered`, even without a `SERVICE` clause.

OWL 2 Direct entailment queries (D-N6ad) are evaluated by the exported
`evaluateOwlDirectQuery` (by the W3C conformance harness, and by the HTTP `/queries` and
`/sparql` surfaces through the `entailment` selector added by D-N6ae below) when called with
regime `owl-direct` or `owl-rdf-based`. The
accepted query slice is a flat SPARQL-DL `SELECT`/`ASK` pattern: `rdf:type`,
`rdfs:subClassOf`, `rdfs:domain`, `rdfs:range`, `owl:sameAs` and role-assertion triple
patterns, with `FILTER` limited to `=`, `!=`, `and`, `or`, `not` and `bound`; anonymous
`[...]`/`(...)`/`_:` class expressions may appear in class positions and are compiled into
concept expressions. The tableau handles intersection, union, complement (including
negation of `owl:oneOf`/`owl:hasValue`), `owl:someValuesFrom`, `owl:allValuesFrom`,
`owl:hasValue`, `owl:minCardinality`/`maxCardinality`/`qualifiedCardinality` with
`owl:onClass`, `owl:oneOf`, `rdfs:subClassOf`/`owl:equivalentClass`/`owl:disjointWith`/
`owl:complementOf`, `rdfs:domain`/`rdfs:range` as general concept inclusions,
`owl:inverseOf`/`rdfs:subPropertyOf` role closures, `owl:sameAs` with the unique-name
assumption (`owl:differentFrom` assertions do not merge nodes), functional and
inverse-functional roles, and subset blocking. Nodes and steps are bounded by
`OWL_DIRECT_MAX_NODES` (64) and `OWL_DIRECT_MAX_STEPS` (20000), and exhaustion answers `422
ONTOLOGY_CLOSURE_BUDGET_EXCEEDED`. Constructs outside the slice (datasets, `DISTINCT`/
`ORDER BY`/`LIMIT`, aggregates, expression projections, property paths, `OPTIONAL`/`UNION`/
`MINUS`/`GRAPH`/`SERVICE`/subqueries, variable predicates and `VALUES`) answer `422
E_SEMANTIC_UNSUPPORTED` with `context.feature` naming the refusal (`owl-direct-query`,
`owl-direct-projection`, `owl-direct-path`, `owl-direct-filter`, `owl-direct-predicate`,
`owl-direct-concept`, `owl-direct-list`). RIF entailment regimes remain unsupported and are
reported by name in the conformance harness; the assessment `owl2dl`/`owl2dl-frozen`
profiles remain refused separately. Live counts of the W3C entailment-regime manifests are in
the evaluation protocol.

OWL 2 RDF-Based evaluation (D-N6ay). Under regime `owl-rdf-based` the evaluator first runs
`closeOwlRdfBased(triples, { maxDerivedFacts: limits.maxSteps })` from
`packages/node/src/ontology/reasoning/owl-rdf-based.ts`, the 35-rule forward-chaining set
(`rdf1`, `rdfs2/3/5/7/9/11`, `scm-cls/eqc1/eqc2/eqp1/eqp2`, `prp-inv1/inv2/symp/trp/spo2/fp/ifp`,
`cax-dw`, `cls-com/int1/int2/uni/svf1/svf2/avf/hv1/hv2/oo`, `eq-sym/trans/rep-s/rep-p/rep-o`)
bounded by `OWL_RDF_BASED_MAX_DERIVATIONS = 20_000` (derivation overrun answers `422
ONTOLOGY_CLOSURE_BUDGET_EXCEEDED`), and then classifies the closure with the tableau. The
closure derives only over terms already present in the input graph, gives `owl:Nothing`
instances every class type via `scm-cls`, and preserves blank-node individuals in query
results (`owlds02` returns both rows). Classified knowledge bases are reused through
`OwlClassificationCache` (a bounded LRU, default 8 entries, keyed by regime, graph digest
and limits); pass `classificationCache` to `evaluateOwlDirectQuery`/`evaluateOwlDirectResult`
to isolate accounting, or `null` to disable caching. The default process-wide cache is
`DEFAULT_OWL_CLASSIFICATION_CACHE`.

HTTP entailment regime selection (D-N6ae). `POST /queries` with `lang: "sparql"` accepts an
optional `entailment` field, and the SPARQL Protocol surface accepts the same name as an
extension parameter (URL query parameter for `GET` and direct `POST` with
`application/sparql-query`, form field for `application/x-www-form-urlencoded`). Accepted
values are `none` (the default plain graph matching), `rdfs` (RDFS closure), `rl` (OWL 2 RL
closure), `owl-direct` (the flat SPARQL-DL tableau fragment) and `owl-rdf-based` (the
independent forward-chaining RDF-Based closure followed by tableau classification, D-N6ay). W3C SPARQL
1.1 Entailment Regimes declares regimes through Service Description predicates
(`sd:defaultEntailmentRegime`), not a protocol parameter, so `entailment` is a documented
NovaDB extension; D-N6af below advertises the selectable regimes and OWL 2 RL profile through
`sd:feature` while leaving default entailment properties unset. `rdfs` and `rl` materialize the
bounded closure for the default ontology graph, every named graph and any resolved dataset
graph independently, then evaluate the query over the closed graphs (so `GRAPH`, `FROM`,
`FROM NAMED` and protocol dataset selections observe entailed triples per graph).
`owl-direct` and `owl-rdf-based` evaluate the flat SPARQL-DL fragment over the selected
ontology graph (or all ontology graphs when `ruleSetId` is omitted) and refuse `SERVICE`,
query datasets and protocol datasets. Every non-`none` regime refuses `SERVICE` clauses with
`422 E_SEMANTIC_UNSUPPORTED` and `context.feature: "entailment-service"`; the OWL regimes
refuse query or protocol datasets with `context.feature: "entailment-dataset"`. An invalid
regime or a duplicated protocol parameter answers `400 E_VALIDATION_FAILED`
(`context.parameter: "entailment"`; form requests must carry the field in the form body). An
inconsistent `rdfs`/`rl` closure answers `422 ONTOLOGY_INCONSISTENT`, closure or tableau
budget exhaustion answers `422 ONTOLOGY_CLOSURE_BUDGET_EXCEEDED`, and a tableau construct
outside the slice keeps its named `E_SEMANTIC_UNSUPPORTED` feature. `/queries` responses add
`entailmentRegime` to `results` (omitted for `none`) and report the operators
`OWL_ENTAILMENT` plus `OWL_DIRECT_SEMANTICS` or `OWL_RDF_BASED_SEMANTICS` for the OWL regimes;
`/sparql` responses add the `x-nova-entailment` header when a regime is explicitly selected.
`POST /v1/ontology/query` keeps its materialized-closure `entailment` vocabulary
`none`/`rdfs`/`rl`.

```bash
curl -sS -X POST https://novadb.example/queries \
  -H 'Content-Type: application/json' \
  -d '{"lang": "sparql", "ruleSetId": "retail", "entailment": "owl-direct",
       "text": "SELECT ?x WHERE { ?x a <urn:Order> }"}'

curl -sS 'https://novadb.example/sparql?entailment=rdfs&query=SELECT%20%3Fx%20WHERE%20%7B%20%3Fx%20a%20%3Curn%3AOrder%3E%20%7D' \
  -H 'Accept: application/sparql-results+json'

curl -sS -X POST https://novadb.example/sparql \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  --data-urlencode 'query=ASK { <urn:o1> a <urn:Order> }' \
  --data-urlencode 'entailment=owl-rdf-based'
```

SPARQL Update USING dereferencing and Service Description completeness (D-N6af). `USING <iri>`
and `USING NAMED <iri>` in a `modify` operation resolve a local named graph first; a missing
`http(s)` IRI is fetched with the same allowlist, conditional cache, quota, redirect and
media-type rules as `FROM`/`FROM NAMED` (D-N6ac) and is never committed to the store. A protocol
`using-graph-uri`/`using-named-graph-uri` selection overrides the text clauses and prevents any
fetch; local graphs win without network. Errors stay named: `422 SERVICE_IRI_NOT_ALLOWED`,
`503 FEDERATED_REMOTE_FAILED`, `400 SERVICE_UNAUTHORIZED`, `503 SERVICE_TIMEOUT`, `415
SPARQL_UNSUPPORTED_MEDIA_TYPE` and `422 SPARQL_PARSE_ERROR`. Constant `SERVICE` clauses in update
`WHERE` groups are prefetched under the same federation allowlist, quota and anchored-slice rules;
`SERVICE ?var` in an update is discovered by fixed-point probing and fetched through the same rules
(D-N6an). The `GET /sparql` Service
Description advertises `SPARQL11Query` and `SPARQL11Update`, `BasicFederatedQuery`,
`DereferencesURIs` (only when the federation allowlist is non-empty), and the selectable
entailment features `RDFS`, `OWL-Direct`, `OWL-RDF-Based` and OWL 2 `RL`; the default remains
simple entailment, so no `defaultEntailmentRegime` or `defaultSupportedEntailmentProfile` is
declared.

```bash
curl -sS -X POST https://novadb.example/sparql \
  -H 'Content-Type: application/sparql-update' \
  --data-binary 'INSERT { GRAPH <urn:report> { ?s <urn:copied> ?o } }
                 USING <https://data.example/orders.ttl>
                 WHERE { ?s <urn:amount> ?o }'
```

`SERVICE` clauses push their left-hand join bindings to the remote endpoint (D-N6r,
D-N6s, D-N6w). Before fetching, a deterministic seed pass evaluates the query with every `SERVICE`
clause as the identity join and collects, per clause, the distinct tuples of variables that
are guaranteed to be bound by the inner group and are bound to an IRI or literal in every
left-hand solution (at most `federation.pushdown.maxRows * federation.pushdown.maxChunks`
distinct tuples, default 64 × 8 = 512); blank-node bindings, variables that only
appear under `OPTIONAL`/`BIND`/`MINUS`/nested `SERVICE` or only in some left solutions are
never pushed, and a clause whose observed variable sets disagree across evaluations (for
example inside a `GRAPH ?g` loop) skips pushdown. Seed sets above `federation.pushdown.maxRows`
tuples (default 64, in `[1, 4096]`) are split into disjoint chunks of at most `maxRows` tuples
for at most `maxChunks` requests (default 8, in `[1, 64]`), each sent as its own
quota-checked request; with `federation.pushdown.adaptive: true` the client tracks an EWMA per
endpoint of latency, returned rows and error rate plus a 64-sample sliding latency window
(`SERVICE_COST_LATENCY_WINDOW`); `client.costStats()` reports nearest-rank
`latencyP50Ms`/`latencyP95Ms`/`latencyP99Ms` pooled over the retained samples (D-N6ax).
It computes `risk = min(1, max(latencyP95Ms / timeoutMs, avgRows / maxPathNodes, errorRate))` and shrinks chunk rows to
`max(1, ceil(maxRows * max(0.25, 1 - risk)))` while `maxChunks` stays the configured cap (the
configured values are upper bounds and apply before the first sample); the chunk
responses merge into one frozen slice, all per-chunk snapshot anchors appear in `anchors[]`
and the merged anchor composes their digests (a different `ETag` per chunk yields a weak
`W/"chunked-<hex>"` anchor). A set above the `maxRows * maxChunks` cap skips pushdown
instead of truncating, and
a chunk that cannot be admitted by the quota fails closed with `429 SERVICE_QUOTA_EXCEEDED`.
Constant clauses receive one seed; variable
`SERVICE ?var` clauses receive one seed per bound endpoint IRI, computed only from the left
solutions that bind that IRI, while endpoint IRIs discovered only from an earlier remote slice
fall back to the unscoped pattern. Within each contiguous commutative join segment (triples,
`VALUES` and `SERVICE`), local triples and `VALUES` run before adjacent `SERVICE` clauses;
constant-endpoint clauses with prefetched slices are then ordered by ascending join cost
(cardinality multiplied by `1 + risk`, where `risk = client.endpointRisk(iri)` is the
endpoint p95 latency pressure in `[0, 1]`, 0 without samples; ties keep source order) so the
smaller and less latent remote result joins first (D-N6ax, D-N6az),
while other cases preserve relative order; `FILTER`, `BIND`, `OPTIONAL`, `MINUS`,
`UNION`, `GRAPH`, groups and subqueries terminate a segment and are never crossed, so
multi-set join results are unchanged while `SERVICE` clauses placed first in the query text
still push and probe with local bindings. The columns are appended to the outbound request as a
trailing `VALUES (?v ...) { (...) }` clause, and only rows the local join would discard are
filtered remotely, so result multisets are unchanged; because remote admission runs on the
filtered result set, a federated query can now pass `maxPathNodes` where the unscoped request
would trip `SPARQL_POISON_GRAPH`. In a local ablation with 100 remote rows and three local
matches, the outbound request grew from 44 to 100 bytes while remote rows served fell from
100 to 3, the response shrank from 9,431 to 313 bytes and the local join stayed at four
rows; a variable-endpoint ablation with 100 remote rows and one bound subject grows the
request from 44 to 74 bytes while remote rows served fall from 100 to 1 and the remote JSON
payload from 9,431 to 141 bytes, keeping the same two-row join. With 70 local seed tuples and
100 remote rows (two matches) the seeds split into two requests carrying 64 and 6 tuples; the
remote served 1 + 1 rows across the two fetches, both chunk anchors were returned, and the
`FILTER`-barrier baseline sent one unscoped request, served all 100 rows and returned the
identical two-row join. A `SERVICE` clause ahead of local triples now pushes the same seeds as
the explicit service-last query and returns identical rows, while a `BIND` barrier leaves the
request unscoped.

`SERVICE [SILENT] <IRI> { ... }` and `SERVICE [SILENT] ?var { ... }` clauses also run inside the
`WHERE` groups of update modify operations (`DELETE`/`INSERT ... WHERE`, `DELETE WHERE`) on the update
channel (D-N6aj, D-N6an). Constant endpoints are checked and fetched through the shared federation
client before the update is applied, without pushdown seeds (earlier operations of the same program may
change the local join dataset); identical endpoint and query text share one outbound request. Variable
endpoints are discovered from the working dataset in fixed-point rounds (at most
`MAX_UPDATE_SERVICE_DISCOVERY_ROUNDS = 8`), each round re-running the program on a working copy so
earlier `INSERT DATA`/modify operations contribute bindings; each newly bound endpoint is fetched as a
concrete slice keyed by `serviceSliceKey(key, boundIri)` through the same allowlist, quota, timeout,
ETag anchor, slice cache and `maxPathNodes` rules, and the final evaluation commits atomically.
`SERVICE SILENT` keeps the identity-join behavior, while a hard failure (including a bound dynamic
endpoint outside `federation.allow`, or an endpoint still missing after the discovery bound) aborts the
update and leaves the dataset and LSN unchanged; an unbound or non-IRI endpoint variable yields no
solutions and no network request.

Update modify `WHERE` groups also accept an `entailment` selector (D-N6ak, OWL regimes D-N6ap) on the
update channel: `none` (default), `rdfs` or `rl` materialize the RDFS / OWL 2 RL closure of the default
graph, each named graph, `WITH`, protocol `USING` and prefetched remote `USING` graphs before matching,
while `owl-direct` and `owl-rdf-based` evaluate each `WHERE` group in the flat SPARQL-DL query fragment
over the current default graph through the completion-graph tableau (the same fragment and `owl-direct-*`
refusals as the query faces), and then apply the `DELETE`/`INSERT` templates to the returned bindings.
`WITH`, `USING`/`USING NAMED`, protocol `USING` and `SERVICE` clauses are refused under the OWL regimes
with `422 E_SEMANTIC_UNSUPPORTED` (`context.feature: "entailment-dataset"` / `"entailment-service"`)
before any remote fetch; without an injected evaluator `applySparqlUpdate` stays fail-closed with
`context.feature: "update-entailment-owl"`. `entailment` is a URL parameter on
`application/sparql-update` bodies or a form field on form `update=` requests; duplicates, unknown values
and URL entailment on form requests are `400 E_VALIDATION_FAILED`. Successful updates echo the regime in
`x-nova-entailment`, and any failure aborts before the commit.

Vector search uses `lang: "sql"` either with `nearest: {field, vector, k?, scoring?}` or with
the equivalent text form `SELECT ... ORDER BY cosine(field, $param) DESC [LIMIT n]`
(`$param` bound in `params`). `scoring` is one of `cosine` (default), `l2`, `l2sq` or
`dotproduct`; `k` defaults to 10; each returned row carries `score`, `match: "EXACT"` and
`strategy: "SCAN"`, and `operators` is `["SCAN", "VECTOR_SEARCH"]`. `text` and `nearest`
cannot be combined, vector search cannot be combined with aggregate projection, and
predicates in the text form filter candidates before scoring.

The response carries `rows`, `total`, `nextCursor`/`hasMore`, `operators`, the fixed twenty-six
`algebraCoverage` entries, `snapshot`, `verdict`, `boundary.uncovered` and the watermark.
`lang: "assess"` requires `ruleSetId`, accepts optional `shapeId`, `closureEpoch`, `profile`
(`rdfs`, `owl2rl`, `owl2el`; default `owl2el`; `owl2dl` and `owl2dl-frozen` are refused by
name) and optional N-Triples `text` assertions. It saturates the stored rule set plus the
assertions with deterministic rules: subclass and subproperty transitivity, class and
property equivalence, `rdfs:domain`/`rdfs:range`, transitive properties,
`owl:propertyChainAxiom` RDF lists, `owl:someValuesFrom`, `owl:hasValue` (all runtime
profiles), `owl:intersectionOf` and, in `owl2rl`, `owl:allValuesFrom`. Disjointness across
derived types answers `422 ONTOLOGY_INCONSISTENT`; stale `closureEpoch` answers
`409 E_STALE_RULESET`; iteration and fact budgets answer `422
ONTOLOGY_CLOSURE_BUDGET_EXCEEDED` and an oversized node set answers `422
ONTOLOGY_POISON_GRAPH`. When an effective shape id is present (request `shapeId` or the
recorded `ONTOLOGY_LOAD` `shapeId`), the node shape at `<urn:novadb:shape:{shapeId}>` is
validated: it must be an `sh:NodeShape` with `sh:targetClass`, linked `sh:property` shapes
each declaring one `sh:path` IRI, and optional `sh:minCount`, `sh:maxCount`, `sh:datatype`
and `sh:class` constraints. Violations are returned as deterministic rows
`{shapeId, focusNode, path, constraint, expected, actual}`; the response also carries
`conforms`, `ruleSetId`, `shapeId`, `closureEpoch`, `closureDigest` and `reasoningProfile`.
Malformed shapes answer `400 E_VALIDATION_FAILED`, unknown rule sets or shapes answer
`404 E_NOT_FOUND`. A query may pin a frozen snapshot with
`manifestId` (unknown ids return `404 E_MANIFEST_NOT_FOUND`) and may set
`scope: "ALL_GROUPS"` to receive the `NON_GLOBAL_SNAPSHOT` disclaimer; otherwise the response
carries the watermark that produced it.

Every committed table definition also emits a content-addressed table manifest
(`tm-<hash16>`) under `GET /manifests` and `GET /manifests/{id}`; the same record is echoed by
`GET /cluster?include=manifests`.

#### 7.2.1 SPARQL 1.1 Protocol surface (D-N6v + D-N6x + D-N6y + D-N6z)

Beyond `POST /queries`, NovaDB exposes a SPARQL 1.1 Protocol surface on `/sparql`,
`/sparql/dataset` and `/sparql/graph` under the same tenant, authorization and `SERVICE` federation pipeline, including full SPARQL 1.1 Update on `POST /sparql` (D-N6y). Every
response (including protocol errors) carries `x-novadb-route: novadb/sparql`; successful
protocol responses are not wrapped in the NovaDB envelope and include `x-nova-applied` with the
applied LSN; query responses that selected an entailment regime also include
`x-nova-entailment`.

```bash
# POST query body (application/sparql-query); default is SPARQL Results JSON
curl -sS -X POST https://novadb.example/sparql \
  -H 'Content-Type: application/sparql-query' \
  -H 'Accept: application/sparql-results+json' \
  --data 'SELECT ?s ?name WHERE { ?s <urn:name> ?name } ORDER BY ?s'

# GET query with XML results and a protocol dataset
curl -sS 'https://novadb.example/sparql?query=SELECT%20%3Fs%20WHERE%20%7B%20%3Fs%20%3Curn%3Aname%3E%20%3Fname%20%7D&default-graph-uri=urn:g1' \
  -H 'Accept: application/sparql-results+xml'

# ASK returns JSON or XML; CONSTRUCT/DESCRIBE return N-Triples, Turtle or RDF/XML
curl -sS -X POST https://novadb.example/sparql \
  -H 'Content-Type: application/sparql-query' -H 'Accept: application/rdf+xml' \
  --data 'CONSTRUCT { ?s <urn:label> ?name } WHERE { ?s <urn:name> ?name }'

# Service Description (bare GET), HEAD, dataset export and Graph Store reads
curl -sS https://novadb.example/sparql -H 'Accept: text/turtle'
curl -sS -I https://novadb.example/sparql
curl -sS https://novadb.example/sparql/dataset -H 'Accept: application/n-quads'
curl -sS -I 'https://novadb.example/sparql/graph?graph=urn:g1'
curl -sS -X OPTIONS 'https://novadb.example/sparql/graph?graph=urn:g1'

# Writable Graph Store: replace, merge, patch and delete
curl -sS -X PUT 'https://novadb.example/sparql/graph?graph=urn:g1' \
  -H 'Content-Type: text/turtle' --data '<urn:a> <urn:label> "one" .'
curl -sS -X POST 'https://novadb.example/sparql/graph?default' \
  -H 'Content-Type: application/n-triples' --data '<urn:b> <urn:label> "two" .'
curl -sS -X PATCH 'https://novadb.example/sparql/graph?graph=urn:g1' \
  -H 'Content-Type: application/sparql-update' \
  --data 'INSERT DATA { <urn:c> <urn:label> "three" . }'
curl -sS -X DELETE 'https://novadb.example/sparql/graph?graph=urn:g1'

# Multipart Graph Store POST: several RDF documents merged in one atomic revision
curl -sS -X POST https://novadb.example/sparql/graph \
  -F 'default=<urn:d> <urn:label> "default" .;type=text/turtle' \
  -F 'g1=<urn:a> <urn:label> "one" .;type=application/n-triples' \
  -F 'g2=@data.ttl;type=text/turtle'

# SPARQL 1.1 Update: POST application/sparql-update body, form update= or USING parameters
curl -sS -X POST https://novadb.example/sparql \
  -H 'Content-Type: application/sparql-update' \
  -H 'Idempotency-Key: update-1' \
  --data 'PREFIX ex: <urn:ex#> WITH <urn:g1> DELETE { ?s ex:label ?old } INSERT { ?s ex:label ?name } WHERE { ?s ex:name ?name }'
curl -sS -X POST https://novadb.example/sparql \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  --data-urlencode 'update=INSERT DATA { GRAPH <urn:g2> { <urn:a> <urn:label> "one" } }' \
  --data-urlencode 'using-graph-uri=urn:g1'
curl -sS -X POST https://novadb.example/sparql \
  -H 'Content-Type: application/sparql-update' \
  --data 'LOAD SILENT <https://docs.example/data.ttl> INTO GRAPH <urn:loaded>; CLEAR GRAPH <urn:stale>'
```

| Request | Result |
|---|---|
| `GET /sparql?query=...` | Query text comes from the URL; `?update=` is refused |
| `GET /sparql` (no query parameters) | `200` `sd:Service` Service Description in Turtle, N-Triples or RDF/XML |
| `HEAD /sparql` | `200` headers and exact `Content-Length` of the corresponding Service Description or query response, with no body |
| `POST /sparql` with `application/sparql-query` | Query text is the raw UTF-8 body; dataset parameters may appear in the URL |
| `POST /sparql` with `application/x-www-form-urlencoded` | Form field `query=` carries the text; dataset parameters must be form fields |
| `default-graph-uri` / `named-graph-uri` (repeatable) | Select the query dataset, overriding `FROM`/`FROM NAMED`; an absent graph is `404 E_NOT_FOUND`; only named graphs leaves the default graph empty |
| `entailment` (NovaDB extension, optional) | Selects an entailment regime: `none` (default), `rdfs`, `rl`, `owl-direct` or `owl-rdf-based`. On the query channel it is a URL parameter on `GET` and direct `POST` (`application/sparql-query`) and a form field on form `POST`; on the update channel (D-N6ak) it is a URL parameter on `application/sparql-update` bodies and a form field on form `update=` requests (URL entailment mixed with a form body is `400`). An invalid or duplicated value is `400 E_VALIDATION_FAILED` (`context.parameter: "entailment"`). Query-side `rdfs`/`rl` close the default graph, each named graph and protocol-selected graphs; update-side `rdfs`/`rl` close the same graphs before every modify `WHERE` and `owl-direct`/`owl-rdf-based` evaluate the flat SPARQL-DL fragment over the current default graph (D-N6ap) while refusing `WITH`/`USING`/protocol datasets/`SERVICE` with `422 E_SEMANTIC_UNSUPPORTED`. Query-side OWL regimes refuse protocol datasets (`context.feature: "entailment-dataset"`) and every non-`none` regime refuses `SERVICE` (`context.feature: "entailment-service"`); responses carry `x-nova-entailment` when a regime is selected |
| `POST /sparql` with `application/sparql-update` or form `update=` | `204` with `x-nova-applied` LSN: full SPARQL 1.1 Update (`INSERT DATA`, `DELETE DATA`, `DELETE`/`INSERT ... WHERE`, `DELETE WHERE`, `WITH`, `USING`/`USING NAMED`, `LOAD`, `CLEAR`, `CREATE`, `DROP`, `COPY`, `MOVE`, `ADD`, `[SILENT]` and `;`-separated atomic programs) plus constant `SERVICE [SILENT] <IRI>` clauses in modify `WHERE` groups (D-N6aj) and `entailment` regime selection for modify `WHERE` (D-N6ak); requires `novadb.table:write` (readers `403`), honours `Idempotency-Key` (`409 E_IDEMPOTENCY_CONFLICT` on a conflicting body) and rolls back on any failure |
| Update entailment (D-N6ak, OWL regimes D-N6ap) | `rdfs`/`rl` close the default graph, every named graph, `WITH`, protocol `USING`/`USING NAMED` and prefetched remote `USING` graphs before each modify `WHERE`; `none` matches explicit triples only; `owl-direct`/`owl-rdf-based` evaluate each modify `WHERE` group in the flat SPARQL-DL fragment over the current default graph (including anonymous class expressions, `FILTER` subset and `DELETE WHERE`) and refuse `WITH`/`USING`/protocol datasets/`SERVICE` with `422 E_SEMANTIC_UNSUPPORTED` (`context.feature: "entailment-dataset"` / `"entailment-service"`); fragment violations answer `422` with the `owl-direct-*` feature names, unknown/duplicated `entailment` answers `400 E_VALIDATION_FAILED`; success echoes `x-nova-entailment` and failures leave data and LSN unchanged |
| Update-time variable SERVICE discovery (D-N6an) | `SERVICE [SILENT] ?var { ... }` in an update `WHERE` group is discovered by fixed-point probing of the program on a working copy of the current dataset (including earlier operations of the same program, at most `MAX_UPDATE_SERVICE_DISCOVERY_ROUNDS = 8` rounds); each bound endpoint is fetched through `ServiceFederationClient` under the shared allowlist, quota, timeout, ETag anchor, slice cache and `maxPathNodes` rules with no pushdown seeds, concrete slice keys are `serviceSliceKey(key, boundIri)`, identical endpoint and query pairs share one request per round, `SILENT` failures keep the identity join, unbound or non-IRI endpoints produce no request, and hard failures or a bound endpoint outside `federation.allow` leave the dataset and LSN unchanged |
| Streaming multipart Graph Store parsing (D-N6ao) | `POST /sparql/graph` multipart bodies are parsed incrementally as chunks arrive: the container type, query parameters and each part header (disposition, target, `Content-Location`, transfer encoding, charset, media type, nested container) are validated at the header terminator, so a malformed or unsupported part header answers `400`/`415` before the part body or the request completes; boundary scanning and body buffering are per part, the same parts commit atomically as before, and `limits.maxBodyBytes` is enforced on both the declared `Content-Length` and streamed bytes (`413 E_PAYLOAD_TOO_LARGE`); the raw body is hashed while streaming for `Idempotency-Key` conflict detection |
| Streaming multipart part bodies (D-N6as, D-N6at, D-N6au) | Every leaf part body at every nesting level is decoded incrementally through its transfer encoding (`base64`/`quoted-printable`/identity), charset and RDF parser, so malformed base64/quoted-printable, invalid charset bytes or RDF syntax answer `400`/`415`/`422` as soon as the offending bytes arrive, before the part boundary or request ends; Turtle/TriG/N-Triples/N-Quads and RDF/XML stream incrementally (RDF/XML tokenizes comments, PIs, CDATA, tags and entities as chunks arrive and holds one text node's character data until the next markup token), nested `multipart/mixed`/`multipart/form-data`/`multipart/related` containers stream through recursive frames with inherited target/base, per-container `related` ordering and depth cap eight; `multipart/related` `start-info` must be a media type with valid nested parameters and is rejected on other container types |
| Multipart MIME extensions (D-N6am, D-N6av) | Graph Store `POST /sparql/graph` accepts `multipart/form-data`, `multipart/related` (requires `type`, `start` Content-ID order) and `multipart/mixed` bodies with nested containers, folded part headers, RFC 2231 extended/continuation parameters, RFC 2047 `B`/`Q` encoded words in `name`/`filename`, raw non-ASCII part header octets decoded per line as strict UTF-8 with ISO-8859-1 fallback (D-N6av), raw NUL, other C0 control octets except HTAB and DEL rejected with 400 (D-N6aw), US-ASCII charset, validated `Content-ID` and `Content-Location` bases (absolute or request-relative, inherited by children); malformed parameters, headers or locations answer `400 E_VALIDATION_FAILED`, unknown charsets `415 SPARQL_UNSUPPORTED_MEDIA_TYPE`, and failures leave the dataset and LSN unchanged |
| Remote graph dataset media (D-N6al, named graphs D-N6ar) | `FROM`/`FROM NAMED`, update `USING`/`USING NAMED` and `LOAD` accept `application/n-quads` and `application/trig` documents (TriG/loader relative IRIs resolve against the document URL); a single-graph slot (`FROM`/`FROM NAMED`, `USING`/`USING NAMED`, `LOAD ... INTO GRAPH`) receives the union graph (default graph merged with every named graph, blank nodes shared across the document), a bare `LOAD` imports the whole dataset (default graph plus each named graph into the store graph of the same name, merged without removal, one fresh blank-node scope per document), fetched dataset graphs are never committed by query/`USING` evaluation, and updates roll back with LSN unchanged on failure; multipart Graph Store parts accept both media types with the same target-matching rule |
| `SERVICE` in update `WHERE` (D-N6aj) | Constant endpoints are checked against `federation.allow` and fetched before evaluation through `ServiceFederationClient` with the shared quota, timeout, ETag anchor, slice cache and `maxPathNodes` admission; update requests carry no pushdown `VALUES` seeds, identical clauses in one program share one outbound request, `SILENT` failures evaluate as the identity join, hard failures abort the update with the named remote error (variable `SERVICE ?var` endpoints are discovered and fetched by the D-N6an path above) |
| Update request with `using-graph-uri`/`using-named-graph-uri` | Form fields (with a form `update=`) or URL query parameters (with an `application/sparql-update` body) define the `WHERE` dataset, overriding `USING`/`USING NAMED` and `WITH`; an absent selected graph is `404 E_NOT_FOUND`; mixing URL and form parameters or adding `query=` fields is `400 E_VALIDATION_FAILED`; the protocol dataset suppresses remote dereferencing of text USING clauses |
| `USING` / `USING NAMED` (update text, D-N6af) | Local named graphs win; a missing `http(s)` graph IRI is dereferenced under `federation.allow` through `RemoteGraphClient` (conditional cache, redirects, quota, `maxPathNodes`, blank nodes relabeled `ru<index>_`) with the same named errors as `FROM`/`FROM NAMED`; fetched graphs bind `WHERE` only and are never committed to the store; a missing non-HTTP IRI contributes an empty graph |
| Query-channel update text (`POST /queries`, `application/sparql-query` body starting with `INSERT`, `DELETE`, `LOAD`, `CLEAR`, `CREATE`, `DROP`, `COPY`, `MOVE`, `ADD` or `WITH`, form `query=`, `?update=` on GET) | `422 WRITE_STATEMENT_REJECTED` (`context.hint: "mutate items through the item API"`; `?update=` carries `context.channel: "update-parameter"`) |
| Non-`POST` update request, empty update text or unsupported update media type | `405 E_METHOD_NOT_ALLOWED` (`Allow: POST`), `400 E_VALIDATION_FAILED` (`must not be empty`) or `415 SPARQL_UNSUPPORTED_MEDIA_TYPE` (supported list `[application/sparql-update, application/x-www-form-urlencoded]`); a non-empty program with zero operations (only comments, `BASE` or `PREFIX`) is legal and commits the unchanged dataset |
| Failed update operation (`CLEAR`/`DROP`/`CREATE`/`COPY`/`MOVE`/`ADD`/`LOAD`) | `409 SPARQL_UPDATE_FAILED` (`context.operation`, `context.graph`/`context.iri`, `context.reason`: `missing`, `exists`, `loader-unavailable`, `load-failed`, `timeout`, `network` or `status`); `SILENT` suppresses it; a `LOAD` source outside `federation.allow` is `422 SERVICE_IRI_NOT_ALLOWED` before any network I/O |
| Unsupported request media type | `415 SPARQL_UNSUPPORTED_MEDIA_TYPE` with the supported list |
| `Accept` with no matching representation | `406 SPARQL_NOT_ACCEPTABLE` with the supported list (an RDF/XML graph containing a predicate that cannot be split into an XML QName is refused the same way with `context.predicate`) |
| `GET`/`HEAD /sparql/dataset` | `200` `application/n-quads` (default) or `application/trig` of the tenant dataset: default graph plus all named graphs |
| `OPTIONS /sparql/dataset` | `204` with `Allow: GET, HEAD, OPTIONS` |
| `GET`/`HEAD /sparql/graph?default` or `?graph=<iri>` | `200` N-Triples (default), Turtle or RDF/XML; `HEAD` returns the same headers and `Content-Length` with no body; `404 E_NOT_FOUND` for an absent named graph |
| `OPTIONS /sparql/graph` | `204` with `Allow: GET, HEAD, POST, PUT, DELETE, PATCH, OPTIONS` after target validation (`OPTIONS /sparql`: `Allow: GET, HEAD, POST, OPTIONS`) |
| `PUT`/`POST`/`DELETE`/`PATCH /sparql/graph?default` or `?graph=<iri>` | `204` with `x-nova-applied` LSN; `PUT` replaces the target graph (creating it, including an empty graph for an empty body), `POST` merges into it (snapshotting a loaded named graph first), `DELETE` empties the default graph or tombstones a named graph (`404 E_NOT_FOUND` if absent), `PATCH` with `application/sparql-update` applies one `INSERT DATA` or `DELETE DATA` block (`404 E_NOT_FOUND` for an absent named graph) |
| Graph Store write payload | N-Triples, Turtle, RDF/XML or N-Quads/TriG restricted to the target graph; another graph label is `400 E_VALIDATION_FAILED`, an unsupported media type is `415 SPARQL_UNSUPPORTED_MEDIA_TYPE`, any other update statement or graph block on `PATCH` is `422 SPARQL_UPDATE_UNSUPPORTED` or `422 SPARQL_PARSE_ERROR`, and writes require `novadb.table:write` with `Idempotency-Key` replay support |
| `POST /sparql/graph` with `multipart/form-data`, `multipart/related` or `multipart/mixed` | `204` with `x-nova-applied` LSN: each leaf part is an RDF document merged into the graph named by its `Content-Disposition` `name` (`form-data`, `attachment` or `inline`; `<absolute graph IRI | default>`; `default`, an empty name or a missing name means the default graph), using the part `Content-Type` or, when absent, a `filename` suffix (`.ttl` Turtle, `.nt` N-Triples, `.nq`/`.nquads` N-Quads, `.trig` TriG, otherwise RDF/XML); charsets UTF-8 (default), UTF-16LE/BE, ISO-8859-1, Windows-1252 and US-ASCII and transfer encodings `7bit`/`8bit`/`binary`/`base64`/`quoted-printable` are decoded; folded part headers, RFC 2231 extended/continuation parameters and RFC 2047 `B`/`Q` encoded words in `name`/`filename` are decoded; a `multipart/related` container requires `type` (the root part media fallback) and orders the `start` Content-ID part first; part `Content-Location` (absolute or relative to the request URL, inherited by children) is the base IRI for relative references; nested `multipart/mixed`/`multipart/form-data`/`multipart/related` containers are flattened in order with target-graph inheritance (nesting cap eight), and blank nodes are standardized apart per leaf part; all parts are parsed before the single `graphstore` revision is committed, so a malformed part is `422 SPARQL_PARSE_ERROR` with the dataset and LSN unchanged; an unsupported part media type, transfer encoding, charset or nested multipart subtype is `415 SPARQL_UNSUPPORTED_MEDIA_TYPE`, and a relative graph name, missing boundary, missing `multipart/related` `type`, malformed RFC 2231/2047 value, malformed or non-HTTP `Content-Location`, malformed `Content-ID`/`start`, malformed encoding/framing, invalid charset bytes, over-deep nesting or query parameter is `400 E_VALIDATION_FAILED`, while a multipart body with no parts answers `204` without a write |

Result serialization follows the W3C formats: JSON bindings carry typed terms (`uri`,
`bnode`, `literal` with `xml:lang` or `datatype`; unbound cells are omitted), XML uses the
`http://www.w3.org/2005/sparql-results#` namespace with escaped text and attribute values,
CSV writes a header without `?`, term text (`IRI`, lexical literal value or `_:label`), RFC
4180 quoting and CRLF rows, TSV uses a `?var` header line with N-Triples term syntax and empty
unbound cells, and graph results are deterministically sorted and deduplicated N-Triples (also
valid Turtle) or RDF/XML (grouped `rdf:Description` elements, QName property elements with
namespace declarations, `rdf:resource`/`rdf:nodeID`, `xml:lang`/`rdf:datatype` and escaped text and
attributes; blank-node labels that are not valid XML NCNames are relabeled consistently).
Dataset export answers N-Quads (default graph statements without a graph label, named graph
statements ending in the graph IRI) or TriG (default statements followed by one `{ ... }` block per
sorted graph IRI). Protocol results are the complete term-level multiset captured before NovaDB
envelope pagination, so they are not truncated by `limits.defaultPageSize`; a query's own
`LIMIT`/`OFFSET` still applies. `SELECT *` reports the sorted union of bound variables; an
explicit projection keeps its declared order and duplicate projection names collapse to their
first occurrence. `Accept` negotiation honours q-values, range specificity
(`type/subtype` over `type/*` over `*/*`) and the earliest client range, falling back to JSON
for SELECT/ASK, N-Triples for graphs and Turtle for the Service Description when `Accept` is
absent. The Service Description reports `sd:SPARQL11Query` and `sd:SPARQL11Update`,
`sd:BasicFederatedQuery`, conditional `sd:DereferencesURIs` (when `federation.allow` is
non-empty), the request-selectable entailment features `ent:RDFS`, `ent:OWL-Direct`,
`ent:OWL-RDF-Based` and `prof:RL` (never `sd:defaultEntailmentRegime` or
`sd:defaultSupportedEntailmentProfile`, because simple entailment is the default), JSON, XML,
TSV, CSV, RDF/XML, Turtle and N-Triples result formats,
Turtle/TriG/RDF-XML/N-Triples/N-Quads input formats and `void:triples` counts for the default
graph and each named graph. Graph Store writes (`PUT`/`POST`/`DELETE`/`PATCH /sparql/graph`) commit revisions of the reserved
`graphstore` rule set (D-N6x, D-N6z). `PUT` replaces the target graph, `POST` merges triples into
it (snapshotting a merged loaded graph before the first write), `DELETE` empties the default graph
or removes a named graph, and `PATCH` accepts one `INSERT DATA` or `DELETE DATA` block with
optional `PREFIX`/`BASE` directives (delete data rejects blank nodes). `POST /sparql/graph` with
`multipart/form-data`, `multipart/related` or `multipart/mixed` merges every leaf part into its
own target graph (per the part `name`, which is an absolute graph IRI or `default`) and commits
all parts as one `graphstore` revision through `Engine.editOntologyGraphs`;
the HTTP server parses the boundary, part headers, graph names and per-part media
types incrementally as request chunks arrive (`createGraphStoreMultipartStream`), so a malformed
part header fails before the request body completes while all parts still validate before any
write; `resolveGraphStoreMultipart` exposes the same rules over a buffered body. Leaf part
bodies at every nesting level are decoded incrementally through their transfer encoding, charset
and RDF parser (D-N6as, D-N6at, D-N6au): Turtle/TriG/N-Triples/N-Quads parse complete items as
bytes arrive and roll back an incomplete trailing item until the next chunk, RDF/XML streams
complete markup tokens and element semantics incrementally (character data inside one text node
is held until the next markup token so entities and literals stay exact), nested multipart
containers stream through recursive frames whose leaves also report errors as bytes arrive;
malformed body content therefore fails before the request completes. Part payloads may use N-Triples, Turtle, RDF/XML, N-Quads or TriG; a
dataset part follows the single-document four-tuple rule (a default target needs no named
graphs, a named target needs exactly that named graph and an empty default graph, otherwise
`400 E_VALIDATION_FAILED`). They may use UTF-8, UTF-16LE/BE, ISO-8859-1, Windows-1252 or
US-ASCII via the `Content-Type` `charset` parameter and `7bit`/`8bit`/`binary`, strict padded
`base64` or `quoted-printable` via `Content-Transfer-Encoding`; a part declared as
`multipart/mixed`, `multipart/form-data` or `multipart/related` is recursively split into child
parts that inherit its target graph and base IRI unless they name their own, and blank nodes
are separated across all leaf parts (D-N6ab). Part headers may be folded across lines; parameter
values accept RFC 2231 extended values and continuation sections, `name`/`filename` decode RFC
2047 `B`/`Q` encoded words, raw non-ASCII part header lines decode as strict UTF-8 with an
ISO-8859-1 fallback (D-N6av), raw NUL, other C0 control octets except HTAB and DEL in a header line are rejected (D-N6aw), a `multipart/related` container requires `type` (root-part media
fallback) and moves its `start` Content-ID part first, and a part `Content-Location` (absolute
or relative to the request URL, inherited by children) is the base IRI for relative references
(D-N6am). Owned graphs shadow other
rule sets in `GET`, dataset export and SPARQL queries, and deleted named graphs stay tombstoned
until re-created. Writes require `novadb.table:write`, honour `Idempotency-Key`, return the
applied LSN in `x-nova-applied` and commit through the audit/commit chain; `ONTOLOGY_LOAD`
refuses the reserved rule set id `graphstore`. Loading ontology data otherwise stays on
`POST /jobs` with `kind: "ONTOLOGY_LOAD"`.

SPARQL 1.1 Update (D-N6y, D-N6z). `sparqlProtocolOperation` classifies a `/sparql` request as `query`
or `update`; update requests are `POST` only with an `application/sparql-update` body or a form
`update=` field, resolved by `resolveSparqlUpdateRequest` together with the optional
`using-graph-uri`/`using-named-graph-uri` selections. `Engine.applyOntologyUpdate` evaluates the
program over the merged dataset in one snapshot and commits a single `graphstore` revision, so a
failing operation aborts earlier ones without advancing the applied LSN. `INSERT DATA` and
`DELETE DATA` ground triples (DELETE DATA rejects variables and blank nodes; `GRAPH <g> {}` does
not create an empty graph); `DELETE`/`INSERT ... WHERE` and `DELETE WHERE` delete before they
insert, instantiate fresh blank nodes for every solution and use `WITH` as the default graph for
templates and `WHERE`; `USING`/`USING NAMED` define the `WHERE` dataset, resolving local named graphs first and
dereferencing missing `http(s)` graph IRIs under the federation allowlist with the same
`RemoteGraphClient` rules as `FROM`/`FROM NAMED` (fetched graphs are evaluation-only and never
committed); `CLEAR`, `CREATE`,
`DROP`, `COPY`, `MOVE` and `ADD` accept `[SILENT]` and `DEFAULT`/`NAMED`/`ALL`/`GRAPH` targets
(CREATE fails when the graph exists, DROP/COPY/MOVE/ADD fail when the source is missing, COPY and
MOVE replace the target and MOVE removes the source, ADD merges and same-graph transfers are
no-ops). `LOAD [SILENT] <iri> [INTO GRAPH <iri>]` appends the fetched RDF graph, with blank nodes
freshened per document; `collectSparqlUpdateLoads` lists sources before evaluation and
`createSparqlGraphLoader` fetches them under the `federation` allowlist with RDF accept headers,
the optional bearer token (`federation.authToken`) and `federation.timeoutMs` timeout, accepting
N-Triples, Turtle, RDF/XML, N-Quads and TriG (missing content type defaults to Turtle; relative IRIs
resolve against the fetched document URL). A dataset document (N-Quads, TriG) with named graphs is
imported as a dataset by a bare `LOAD`: the default graph merges into the default graph and every
named graph merges into the store graph of the same name (created when absent, existing triples kept,
one fresh blank-node scope shared across the imported graphs, D-N6ar); `LOAD ... INTO GRAPH <g>`
receives the union graph of the document instead. Update requests require
`novadb.table:write` for both body forms, honour `Idempotency-Key` and keep tenant isolation.
Blank nodes follow the W3C scoping rules: one `INSERT DATA` operation shares one fresh blank node
per label across all of its `GRAPH` blocks, reusing a label across two `INSERT DATA` operations in
one request is `422 SPARQL_PARSE_ERROR`, and every solution or `LOAD` document gets fresh blank
nodes; a program with zero operations commits the unchanged dataset. The full operation matrix is
covered by `packages/node/test/sparql-update.test.ts` (11 tests) and the HTTP integration matrix
by `packages/node/test/sparql-protocol.test.ts` (26 tests), and `pnpm run verify:sparql` executes
the W3C SPARQL 1.1 Update manifests (42/42 positive update syntax, 21/21 negative update syntax,
94/94 update-evaluation).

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

A Super Admin (`root@platform`) creates tenants, binds Tenant Admins, and approves support
access. A Tenant Admin manages roles, bindings, and quotas inside its own tenant. Every
governance mutation advances the global governance epoch, which is returned in `applied`
and in `checks.epoch` together with `checks.tenant`, `checks.authorizedBy` and the audit
chain head.

```bash
# Super Admin: tenant creation (opId is the idempotency key for creation)
curl -sS -X POST https://novadb.example/tenants \
  -H 'Content-Type: application/json' \
  -d '{"tenantId":"acme","displayName":"Acme Analytics",
       "quota":{"concurrency":32,"rows":100000,"bytes":268435456},"opId":"create-acme-1"}'

curl -sS -X PUT https://novadb.example/tenants/acme/admins/u-alice

# Tenant Admin: define a role and bind a member
curl -sS -X PUT https://novadb.example/tenants/acme/roles/analyst \
  -H 'Content-Type: application/json' \
  -d '{"operations": ["novadb.table:read", "novadb.query:execute"]}'

curl -sS -X PUT https://novadb.example/tenants/acme/bindings/u-anna/analyst \
  -H 'Content-Type: application/json' -d '{}'

# Tenant Admin: declare a quota subtree bounded by the tenant root
curl -sS -X PUT https://novadb.example/tenants/acme/quotas/reporting.daily \
  -H 'Content-Type: application/json' \
  -d '{"limits":{"concurrency":4,"rows":5000,"bytes":10485760}}'

# Read the hash-linked tenant audit chain
curl -sS https://novadb.example/tenants/acme/audit
```

The tenant family exposes 17 methods: lifecycle (`POST /tenants`, `GET /tenants`,
`GET /tenants/{tenant}`, `PATCH /tenants/{tenant}` for `ACTIVE`, `SUSPENDED`, `ARCHIVING`
and `DELETED` transitions — deletion requires an erasure `receipt`), administrators
(`PUT`/`DELETE /tenants/{tenant}/admins/{principal}`), roles (`GET` list, `PUT`, `GET`,
`DELETE /tenants/{tenant}/roles/{roleId}`), bindings (`PUT`/`DELETE
/tenants/{tenant}/bindings/{principal}/{roleId}`, optionally with `?bindingId=`), quotas
(`GET /tenants/{tenant}/quotas`, `PUT /tenants/{tenant}/quotas/{scope}`) and audit
(`GET /tenants/{tenant}/audit?writer=tenant|platform`).

Operation tokens are a closed vocabulary: `novadb.table:read`, `novadb.table:write`,
`novadb.view:read`, `novadb.query:execute`, `novadb.role:read`, `novadb.role:write`,
`novadb.quota:read`, `novadb.quota:write`, `novadb.audit:read`, `novadb.resource:read`,
`novadb.resource:manage`, `novadb.extension.embedding:query` and
`novadb.extension.llm:invoke`. Platform-only operations (`novadb.tenant:create`,
`novadb.tenant:admin.assign`, `novadb.tenant:support`) can never be granted to a tenant
role. Every tenant is seeded with the immutable reserved roles `tenant-admin` and `member`.

Cross-tenant support access requires a tenant-approved, time-limited grant created through
`POST /tenants/{tenant}/support-grants` with `operations`, `ttlSeconds` (1..3600), `reason`
and an `approverId` that is already an admin of the tenant; `DELETE
/tenants/{tenant}/support-grants/{grantId}` revokes it and repeated revocation is
idempotent. Suspending, archiving or deleting a tenant blocks data-plane routes carrying
`X-Nova-Tenant` with `403 E_TENANT_SUSPENDED` or `409 E_TENANT_TOMBSTONED` while the
governance surface stays readable for the platform.

A tenant owns its data key space: tables, items, views, manifests, jobs and transactions
addressed with `X-Nova-Tenant: {tenant}` are visible only inside that tenant. Requests
without the header operate on the bootstrap `default` namespace. For a named tenant the
gateway resolves the tenant first (`404 E_TENANT_NOT_FOUND` for a Super Admin,
`403 E_TENANT_MISMATCH` for any other caller when the tenant is unknown), then applies the
lifecycle gate, then authorizes the caller: the platform principal and tenant admins pass;
other callers need at least one binding, any `DENY` binding refuses with
`403 E_AUTHZ_FORBIDDEN`, and an `ALLOW` binding must carry the route operation (`GET`
tables, items, manifests and jobs require `novadb.table:read`; mutations of tables, items,
views, jobs and transactions require `novadb.table:write`; `GET /views*` requires
`novadb.view:read`; `POST /queries` requires `novadb.query:execute`). A principal with no
binding receives `403 E_TENANT_MISMATCH`. Revoking the last remaining administrator is
refused with `409 E_LAST_ADMIN`, and rejected governance mutations advance neither the
governance epoch nor either audit chain. Manifest ids and state hashes include the tenant,
so identical definitions in two tenants never collide.

### 7.5 Workbench browser surface

The Workbench gateway compiles a read-only result set into a server-decided view
descriptor and renders it in the browser from a registry-derived module manifest. A view
descriptor has the closed top-level keys `viewId`, `kind`, `title`, `payload`, `actions`,
`contract` and `acl`; `kind` is a lowercase `namespace.name` identifier; payloads are JSON
data whose keys may not contain the backend field names `closureEpoch`, `axiom`, `digest`
or `logWrites` at any depth. The view id is derived from a SHA-256 digest of the view facts
when it is not supplied explicitly.

| Method and path | Purpose |
|---|---|
| `GET /workbench/capabilities` | Advertised contract (`novadb.workbench.view` major 1), supported majors, core capability list, offered capabilities and registered renderers |
| `GET /workbench/overview` | Local-node overview projection (`{ results, applied }`; frozen summary or `null` without a source) |
| `GET /workbench/overview/cluster` | Cluster overview across this node and configured replication sync peers (aggregate counters, per-peer status/latency/error; `null` without a cluster source) |
| `GET /workbench/overview/history` | Bounded history of local overview samples (`limit` 1..500 default 60, epoch-ms `since`/`until`, optional `step` 1..86,400,000 ms to fold samples into fixed buckets; points carry cumulative counters, clamped deltas and `samples`; `null` without a history source) |
| `GET /workbench/overview/alerts` | Evaluate persisted threshold alert rules against the live overview (`{ evaluatedAt, rules, firing, alerts }`; `null` without an overview or rule source) |
| `PUT /workbench/overview/alerts` | Validate and replace the persisted alert rule set (`{ rules: [{ id, metric, comparator, threshold, severity? }] }`, at most 32 rules; returns `{ rules, count }`; 422 `E_VIEW_BAD_INPUT` for malformed rules or a read-only node) |
| `GET /workbench/renderers` | Registered renderer descriptors in deterministic priority order |
| `POST /workbench/renderers` | Register a third-party renderer at `workbench.rendererDefaultPriority` when `workbench.allowThirdPartyRenderers` is true; otherwise `403 E_THIRD_PARTY_RENDERER_DISABLED` |
| `DELETE /workbench/renderers/{name}?force=true` | Remove a renderer (built-ins require `force=true`; missing names answer `409 E_NO_RENDERER`) |
| `GET /workbench/charts/contract` | Installed nl2charts contract digests, mark count, component signatures and `presentedFrom: "server"` |
| `POST /workbench/charts/compile` | Compile a chart from exactly one of `query` or `rowsRef`, with optional `preferredMark`, `title` and `queryRefOrder` |
| `GET /workbench/data/{queryRef}` | Cached rows and column names for one result reference in the caller's tenant; optional `sort` column and `order` (`asc`/`desc`, default `asc`) return a deterministically ordered copy with the resolved `sort` echoed |
| `GET /workbench/views` | List stored views (`viewId`, `kind`, optional `title`) for the caller's tenant |
| `POST /workbench/views` | Validate and store a descriptor (`201`, `{view}`) |
| `GET /workbench/views/{viewId}` | Read one view after ACL redaction, optional window pagination, optional locale copy and renderer negotiation |
| `POST /workbench/layouts` | Compose existing views into a `workbench.layout` descriptor (`201`, `{viewId, kind, payload, contract}`) |
| `GET /workbench/layouts/{layoutId}` | Read a layout with recursive panel ACL redaction and the ACL removed (`409 E_NOT_A_LAYOUT` for non-layouts) |
| `POST /workbench/actions` | Dispatch a view action (`viewId`, `actionId`, optional object `payload`); returns the `CUSTOM` event, an optional `forwarded` target, its in-process `execution: {status, results}` when the target route is registered, and, when audit is enabled, the audit receipt |
| `GET /workbench/adapters` | Report the `json` and `openui` presentation adapters |
| `POST /workbench/compile` | Adapt a stored view (`viewId`, `adapter`) into a `root = Nl2Chart(...)` OpenUI Lang program or JSON descriptor |
| `GET /workbench/compile/stream?viewId=&adapter=` | Stream a text adapter program (OpenUI Lang) as AG-UI SSE frames: `RUN_STARTED`, `STEP_STARTED compile`, `TEXT_MESSAGE_START`, one `TEXT_MESSAGE_CONTENT` delta per chunk (at most 24 characters, cut at token edges outside string literals, reassembling the exact program), `TEXT_MESSAGE_END`, `STEP_FINISHED`, `RUN_FINISHED`; the `Last-Event-ID` header resumes after that event (`409 E_RESUME_UNAVAILABLE` for malformed or unknown markers) |
| `GET /workbench/ui/manifest` | Browser launch manifest derived from the renderer registry (no kind branching; entries include `requiredPayload` and `acceptsMajors` for payload/major-aware selection) |
| `GET /workbench/stream?viewId=` | Server-Sent Events stream of AG-UI protocol-1.0 events with `seq` starting at 1 (`TEXT_MESSAGE_CONTENT.delta`, `RUN_FINISHED.usage` as a `TokenUsage[]` array); with `follow=true`, `maxEvents` (1-100, default 10) and `timeoutMs` (1-120000, default 30000) it stays open as a tenant-scoped incremental subscription |
| `GET /workbench/transports` | Negotiate a session transport (`accept`, `require`, `prefer`, `mode`) against the deployment catalog |
| `GET /workbench/link` | Read the deterministic link snapshot (epoch, `seq`, channels ordered by name) |
| `POST /workbench/link` | Publish a typed value on a declared channel (`channel`, `value`, `viewId`, optional `epoch`) |
| `POST /workbench/link/rebase` | Advance the session epoch, clearing published values while keeping `seq` dense |
| `GET /workbench/audit` | Read the per-tenant hash-chained stream audit log (requires `workbench.audit.enabled`) |
| `POST /workbench/replay` | Recompute every audited stream and action dispatch against live state and compare digests |

`POST /workbench/charts/compile` accepts a question and either a `query` request body (same
shape as `POST /queries`) or a cached `rowsRef`; it refuses statement-shaped keys such as
`sql`, `statement`, `queryText`, `ddl`, `script` and `exec` with `422
E_VIEW_GUARD_REJECTED`, compiles rows through the installed `@agentix-e/nl2charts-openui`
package, and returns `{view, numericProps}` with `numericProps` always `0`. The returned
`chart.board` payload carries only `queryRef`, `alt`, `mark`, `decidedBy` and
`preferredMarkAdopted` — rows are never embedded in a descriptor. A `rowsRef` must name a
result set still held in the caller's bounded LRU cache; expired or missing references
answer `404 E_NOT_FOUND` on `GET /workbench/data/{queryRef}` and `422 E_VIEW_BAD_INPUT` when
reused for compilation.

`GET /workbench/data/{queryRef}?sort=<column>&order=<asc|desc>` returns a sorted copy of
the cached rows and echoes `sort: {column, order}`; omitting `order` defaults to `asc`.
Numbers compare numerically, other values by their textual form, missing values (`null` or
absent) always sort last in both directions and ties keep their original relative order, so
the server ordering matches the browser table comparator. The cached snapshot itself is
never reordered. A malformed request (an `order` without `sort`, an empty `sort`, or an
`order` other than `asc`/`desc`) answers `409 E_DATA_SORT_MALFORMED`, and a column that is
not part of the result set answers `409 E_DATA_SORT_UNKNOWN_COLUMN`. Other query keys are
rejected with `400 E_VALIDATION_FAILED`.

`GET /workbench/views/{viewId}` negotiates a renderer. The built-in registry contains
`chart-board` (priority 10, kind `chart.board`, requires payload keys `queryRef`, `alt`,
`mark`, `decidedBy`, offers `render.a11y` and `render.window`), `table-board` (priority 10,
kind `workbench.table`, requires `queryRef`, offers `render.a11y` and `render.window`),
`layout-board` (priority 10, kind `workbench.layout`, requires `panels`, offers
`render.layout` and `render.a11y`) and `chart-server` (priority 5, requires `queryRef`,
offers no capabilities). `chart-board`, `table-board` and `layout-board` ship browser
modules in `/workbench/ui/renderers.mjs`; `chart-server` is server-only and appears in the
manifest `omitted` list. The
deployment's `workbench.supportedMajors` (default `[1]`) bounds the contract majors the
registry hosts, and a contract outside that set is refused with `E_CONTRACT_MISMATCH`. Query parameters `require` and `prefer` accept
comma-separated capability names from the closed core set `render.actions`, `render.window`,
`render.layout` and `render.a11y`; `mode=strict` (default) refuses unsatisfied requirements
with `409 E_RENDER_CAPABILITY_UNSATISFIED`, while `mode=degrade` returns the best candidate
and reports `degraded.unsatisfied`. Window parameters `field`, `cursor` and `limit` slice
one payload array without reordering and report `window: {cursor, limit, total, nextCursor}`
(`nextCursor` is `null` on the last page); `locale` resolves an exact tag, then a same-
language locale, then `workbench.copy.fallbackLocale`, otherwise answering
`409 E_LOCALE_UNAVAILABLE`. Copy catalogues translate `view.title`, `view.subtitle`,
action labels and descriptions at `viewId`, then `kind`, then `*` scope; missing entries
are counted in `copy.untranslated` and leave the original text in place, while `copy.dir`
reports `ltr` or `rtl` and the payload and ACL stay untouched. The `X-NovaDB-Roles` header carries comma-separated
roles used for ACL field redaction and row scoping: role-restricted fields are removed
recursively from the payload, rows are kept only when the row-scope column matches a value
granted to one of the caller's roles, and `redactions: {fields, rowsRemoved}` reports what
was removed.

`GET /workbench/stream?viewId=` returns `text/event-stream` with `Cache-Control: no-store`
and `X-Workbench-Transport: sse`; each frame carries `id: <seq>`, an `event:` line equal to
`data.type` and the JSON event, sequence numbers are dense and deterministic with no
wall-clock fields, so identical views produce identical bytes.
With `follow=true` (D-N9i) the endpoint becomes a long-lived incremental subscription. It
first writes the seven open-snapshot events (`RUN_STARTED` through `STEP_FINISHED`),
optionally resumed with `Last-Event-ID` using the same marker rules as a finite stream,
and then pushes one `CUSTOM workbench.link` event for every matching-tenant link publish
(`{kind: "publish", channel, value, linkSeq, delivered, skipped, errors}`) or epoch
rebase (`{kind: "rebase", from, epoch, cleared, linkSeq}`). `maxEvents` bounds emitted
link events from 1 to 100 (default 10) and `timeoutMs` bounds the connection from 1 to
120000 ms (default 30000). Reaching either limit, deleting the view or closing the stream
from the server writes `RUN_FINISHED` and ends the response; a client disconnect simply
removes the subscription. Malformed `follow` values, non-integer or out-of-range limits,
and `maxEvents`/`timeoutMs` without `follow=true` answer `422 E_VIEW_BAD_INPUT`; a missing
view (`404 E_VIEW_NOT_FOUND`), non-SSE transport negotiation (`409
E_TRANSPORT_NOT_ACCEPTABLE`/`E_TRANSPORT_CAPABILITY_UNSATISFIED`) and an invalid resume
marker (`409 E_RESUME_UNAVAILABLE`) fail before response headers are sent. Each
subscription appends a `view.subscribe` audit entry storing the digest of the open
snapshot, which `POST /workbench/replay` recomputes. Data-plane authorization
maps `POST /workbench/charts/compile` to `novadb.query:execute` and every other
`/workbench/*` route to `novadb.view:read`; the static browser assets under `/workbench/ui/`
are public GET resources protected by the security headers below.

The session layer keeps interactive state outside the descriptor. Link channels are
declared at startup in `workbench.link.channels` (`id`, `ids`, `filter` or `scalar`); values
are validated and normalised without coercion (`ids` sorted and deduplicated, `filter` keys
sorted), deliveries follow subscription order, publishers do not receive their own publish
unless subscribed with `receiveOwn`, and cascaded replies carry lineage so cycles fail with
`E_LINK_CYCLE`, hop overruns with `E_LINK_CASCADE_LIMIT`, unknown reply channels with
`E_LINK_UNKNOWN_CHANNEL` and subscriber failures are reported per view without changing the
HTTP status. `POST /workbench/link/rebase` advances the epoch and clears published values
while keeping `seq` dense; stale or future epochs are refused with `E_LINK_STALE_EPOCH` or
`E_LINK_EPOCH_AHEAD`. The `Idempotency-Key` header is not consulted for link publishes.

Transport negotiation merges the deployment floor (`workbench.transports.offered`,
`accept`, `require`, `mode`) with the client's `accept`, `require`, `prefer` and `mode`.
`sse` declares `transport.resume` and `transport.text`, `long-poll` adds `transport.proxy`
and resumes by cursor, and `websocket` declares bidirectional, binary and backpressure
capabilities with `resume: "none"`. Unknown transports answer `409 E_TRANSPORT_UNKNOWN`, a
disjoint accept list `409 E_TRANSPORT_NOT_ACCEPTABLE` and a missing capability in strict
mode `409 E_TRANSPORT_CAPABILITY_UNSATISFIED`; `mode=degrade` returns the best candidate and
reports `degraded.unsatisfied`. `GET /workbench/stream?viewId=&transport=&accept=&require=&prefer=&mode=`
negotiates the stream transport (only `sse` can be served by that endpoint) and resumes after
`Last-Event-ID` only when that sequence exists in the stream, otherwise answering `409
E_RESUME_UNAVAILABLE` with `hint: "resend-snapshot"`. Event classification has four
families: core events, `Namespace.VERB` extensions (kept only for accepted namespaces and
otherwise counted), unknown core-shaped names (`E_EVENT_TYPE_UNKNOWN`) and malformed names
(`E_EVENT_TYPE_MALFORMED`).

When `workbench.audit.enabled` is true, each stream appends an entry to a per-tenant
SHA-256 hash chain recording only the result digest (never a payload copy), the logical tick
and the roles used for redaction. With `workbench.persistence.enabled` (default `true`) the
per-tenant link bus state (epoch, dense sequence and published channel values), audit
chain entries, stored view descriptors (including layouts) and cached result sets are
persisted to `workbench-state.json` under the data directory with an atomic temporary-file
replace, mode `0600` and schema version 2, then validated and restored when the server
starts: link snapshots, epochs, sequence numbers, audit heads, stored views and
data-by-reference rows survive a restart, and replay works without re-storing descriptors.
Legacy version 1 state files load and normalise to version 2; stored views are validated
through the descriptor contract (unique ids, at most `maxViewsPerTenant`) and restored
result sets must carry `{queryRef, columns, rows}` with unique non-empty columns, plain
JSON row objects, finite numbers and the configured result/row caps. Corrupt
state refuses startup with `500 E_WORKBENCH_STATE_CORRUPT`; a failed write answers
`500 E_WORKBENCH_STATE_PERSIST_FAILED` while retaining the in-memory update; setting
`workbench.persistence.enabled: false` keeps session state in process memory only. Since
D-N9p a write from one process merges onto the file another process persisted instead of
replacing it: only this process's pending link publishes/rebases, view and result-set
changes and audit appends are replayed onto the re-read on-disk state under the exclusive
lock, audit entries are re-chained onto the persisted head, views and result sets are
re-bounded by the configured caps, and corrupt tenant state fails the write with
`500 E_WORKBENCH_STATE_CORRUPT` without overwriting the file. Reads refresh from the file
when another process replaced it (D-N9t): the file signature is checked before tenant-scoped
calls and changed state is reloaded with pending changes merged, so shared views, cached
rows, link state and audit chains converge without a restart. `POST /workbench/replay` verifies the chain first
(`409 E_AUDIT_CHAIN_BROKEN` with `brokenAt` and no recomputation when it is broken), then
recomputes each audited stream against live views and compares digests, reporting the first
divergence as `409 E_REPLAY_DIVERGED` with `seq`, `expected` and `actual`. Audit routes are
hidden behind `404 E_NOT_FOUND` while the switch is off, which is the default.
`POST /workbench/views` validates a descriptor and stores it in the per-tenant view
store. `POST /workbench/layouts` accepts `{views: [{viewId, region, weight?}]}` and composes
them into a `workbench.layout` descriptor whose `viewId` is derived from the composed
payload; panels are sorted `main`, then `side`, then other regions by name (registry order
as tie-breaker), empty layouts answer `E_LAYOUT_EMPTY`, malformed panels
`E_LAYOUT_BAD_PANEL`, unknown views `E_VIEW_NOT_FOUND` and nested layouts
`E_LAYOUT_NESTED`. ACL redaction on `GET /workbench/layouts/{layoutId}` and on layout view
reads recurses into each panel and reports nested fields and removed rows; row scoping
only filters the outer layout's own `rows` field. `POST /workbench/actions` accepts the
closed body `{viewId, actionId, payload?}` (payload defaults to `{}`), requires the action
to exist on the stored view (`E_UI_UNKNOWN_ACTION`), returns the single
`{type: "CUSTOM", name: "workbench.action", value: {viewId, actionId, payload}}` event.
For `approve`, `reject`, `edit` (with a string `candidateId`) and `rebind` (with a string
`model`) it derives a `forwarded: {endpoint, method}` control-plane target, removes the
path-addressing field from the payload and executes the target in-process through the host
router with the caller's tenant, principal and authorization headers, returning the
target's reply as `execution: {status, results}`. `/ontology/grounding/{model}/rebind`
therefore really persists the rebound model, and `approve`/`reject`/`edit` execute
`POST /ontology/candidates/{candidateId}/review`: the action id is written into the
forwarded body as the authoritative `decision` (overriding any `decision` in the payload),
so the view action always reviews with its own decision. Because learning is disabled by
default those actions answer `404 E_ONTOLOGY_LEARNING_DISABLED` until
`ontology.learning.enabled` is true; other target failures (`404 E_CANDIDATE_NOT_FOUND`,
`409 E_HITL_ILLEGAL_TRANSITION`, `422 E_ONTOLOGY_BAD_QUERY`, ...) propagate as
problem+json. A refused or failed action writes no accepted audit entry. When audit is
enabled the successful dispatch appends an `action.dispatch` entry whose `subject` is the
action id and whose receipt `{seq, head}` accompanies the result; replay recomputes it and
answers `E_VIEW_NOT_FOUND` if the view or action disappeared, while an audit entry with no
replay handler fails with `E_AUDIT_UNKNOWN_OP`. `DELETE /workbench/renderers/{name}` removes a registered renderer
and echoes `{removed, kinds, acceptsMajors, builtin}`; built-ins need `force=true`.

`GET /workbench/ui/` serves the reference browser page with a strict
`Content-Security-Policy` (`default-src 'self'`), `X-Content-Type-Options: nosniff`,
`Referrer-Policy: no-referrer` and `Cache-Control: no-store`. The page loads renderers from
`/workbench/ui/manifest` and dispatches purely by `kind`; a view whose payload carries
`queryRef` has rows fetched from `GET /workbench/data/{queryRef}` in the caller's tenant.
`chart-board` renders an accessible SVG figure (`role="img"` with a `<title>`) plus a
captioned data table, `table-board` renders a captioned table using optional
`payload.columns` (non-empty string array; malformed columns fail closed with
`E_UI_BAD_COLUMNS`) with sortable column headers and optional paging, and `layout-board`
composes its sorted panels by region headings (`main`, `side`, then other regions) through
a generic runtime context that resolves each child view's renderer from the manifest, so
nested panels never branch on kind. The page offers a chart form
(`POST /workbench/charts/compile`), a layout form that loads
`GET /workbench/layouts/{layoutId}`, and a view form that loads any stored view through
`GET /workbench/views/{viewId}`: when the server returns a negotiated `renderer`, the page
uses exactly that manifest entry, answering `E_UI_NO_MODULE` if the negotiated renderer has
no browser module (for example the server-only `chart-server`), and otherwise selects the
first manifest entry covering the kind, contract major (`acceptsMajors`) and payload keys
(`requiredPayload`) in registry priority order. Third-party registered kinds render through
the same path when their module and export resolve to a same-origin served asset. Every
`table-board` header carries a button; clicking cycles `aria-sort` through
`ascending`, `descending` and `none`, comparing numbers numerically and other cells by
their rendered text with missing values last, and sorting returns to the first page. When
`payload.pageSize` is set (integer 1–1000, otherwise `E_UI_BAD_PAGE_SIZE`) and rows exceed
it, `Previous`/`Next` buttons are disabled at the ends and a polite live status reports
`Page P of N (rows A-B of T)`. A table may also declare `payload.columnWidths`, an object
mapping listed columns to integer pixel widths between 32 and 1200 (unknown columns or
out-of-range widths fail closed with `E_UI_BAD_COLUMN_WIDTHS`); the table then renders a
fixed-layout `colgroup`, exposes the starting width as `data-width` on the header and
`aria-valuenow` on an accessible vertical separator (`role="separator"`), and lets a user
resize a column by dragging the separator or focusing it and pressing `ArrowLeft` /
`ArrowRight` (16 px steps; widths clamp to the same bounds and stay in session state, never
in the descriptor). With `payload.serverSort: true` (a boolean, otherwise
`E_UI_BAD_SERVER_SORT`) header clicks no longer sort rows in the browser: the renderer
requests `GET /workbench/data/{queryRef}?sort=<column>&order=<asc|desc>` through the
runtime row loader, renders the returned rows, echoes the active ordering as
`data-sort-column`/`data-sort-order` on the table, resets to the first page and returns to
the original rows on the third click. A failing sort request is reported in a
`role="alert"` message beside the table while the previous ordering stays visible. The page is covered by headless Chromium + axe-core tests
that render stored views of built-in and third-party kinds, assert negotiated renderer
selection, exercise sorting and paging, and assert zero accessibility violations on
desktop and 420×900 mobile viewports. An Event stream form embeds an AG-UI 1.0 SSE client
in the same page: submitting a view id opens `GET /workbench/stream?viewId=...` with the
tenant header, lists each frame (`id:`, `event:`, `data:`) with its event type and a
human-readable summary, appends `TEXT_MESSAGE_CONTENT.delta` fragments to a transcript
line, reveals "Resume from last event" once an event id has been seen, and sends that id
as `Last-Event-ID` on click (reporting "Stream resumed: N events." or "Stream resumed: up
to date."). Interrupted stream requests are retried automatically up to three attempts with
short bounded backoff, showing `Reconnecting stream (attempt N of 3)...` while retrying and
reporting the retry count in `data-reconnects`; after a successful retry the status reads
`Stream complete after reconnect (N): M events.` (or the resumed wording with the same
suffix). Once events are present an Export transcript button fetches
`GET /workbench/transcript?viewId=...` with the tenant header and downloads the returned
Markdown attachment (event table plus concatenated text); empty or unknown view ids show
`E_VIEW_BAD_INPUT`/`E_VIEW_NOT_FOUND` in the alert element after resetting the event list,
transcript and export button.

Implementation limits: this slice ships the `chart.board`, `workbench.table` and
`workbench.layout` browser renderers and the `json` and `openui` adapters. The `openui`
adapter emits a single `root = Nl2Chart(queryRef, alt[, title])` statement so an official
OpenUI Lang parser resolves the chart as the root element; numbers never appear in the
program and rows are read from the cached result set by `queryRef`.
`GET /workbench/compile/stream?viewId=...&adapter=openui` streams the same text program as
AG-UI SSE deltas (deterministic chunks of at most 24 characters that prefer token edges
after whitespace or punctuation outside string literals so identifiers, numbers and string
literals stay whole whenever a boundary fits the window, under one message id,
`x-workbench-adapter` header, `cache-control: no-store`), closing query keys to `viewId`
and `adapter` (missing or empty values answer `422 E_VIEW_BAD_INPUT`, extra keys `400
E_VALIDATION_FAILED`, unknown views `404 E_VIEW_NOT_FOUND` and non-text adapters `409
E_ADAPTER_UNSUPPORTED`). Sending `Last-Event-ID` with the sequence number of a received
event replays the deterministic stream and returns only the events after that marker with
their original sequence numbers (a marker naming the final event returns an empty 200
stream); a malformed or unknown marker answers `409 E_RESUME_UNAVAILABLE` with `hint:
resend-snapshot` before SSE headers are sent. The reference page's Compiled program stream
panel (D-N9w) opens this endpoint for a view id and adapter, appends each text delta to a
program pane, lists the events, resumes from the last event id, retries transient network
and 429/5xx failures at most 3 times and shows `(hint: resend-snapshot)` for a 409
`E_RESUME_UNAVAILABLE` without retrying. A real
headless Chromium host bundles the official `@openuidev/react-lang` `Renderer` with React,
assembles those deltas while `isStreaming` is true and renders `Nl2Chart` from
`GET /workbench/data/{queryRef}` rows. The Compiled program stream panel's Render with
OpenUI runtime toggle (D-N9x) lazily imports the same-origin bundle
`/workbench/ui/openui-runtime.js` (built by `scripts/build-ui-vendor.mjs` from
`ui/openui-runtime.mjs`, bundling React, react-dom, `@openuidev/react-lang` and zod),
mounts the runtime on `#compile-stream-view`, feeds each streamed delta into the official
`Renderer` while `isStreaming` is true, renders the injected `Nl2Chart` component (heading,
accessible SVG chart and data table from `GET /workbench/data/{queryRef}`) and reports
`data-openui-state`, `data-openui-streaming`, `data-openui-updates`, `data-openui-statements`,
`data-openui-errors`, `data-openui-root` and `data-openui-mark` on the container; data
failures render inside the component with `role="alert"`. Since D-N9y the chart draws the
mark chosen by the server (bar, line, pie or scatter; unknown marks fall back to bars) from
the shared `ui/chart-shape.mjs` geometry, so the streaming runtime and the manifest
`Render view` panel draw the same picture; the page reads the mark from the stored view
descriptor and the runtime exposes it through `setMark(mark)` and `data-openui-mark`. Stored views keep the framework-free manifest renderers,
and `@openuidev/react-ui` prebuilt component libraries are not wired in because `Nl2Chart`
is injected by the nl2charts host contract.
Views are
deleted with `DELETE /workbench/views/{viewId}` and cached result sets with
`DELETE /workbench/data/{queryRef}`; deleting a view evicts its cached rows only when no
remaining view (including a layout panel) still references that `queryRef`. Link buses,
audit logs, stored view descriptors and cached result sets persist to
`workbench-state.json` by default (`workbench.persistence.enabled: true`); each publish,
rebase, audit append, view/layout store, deletion or chart compile appends one delta record
to `workbench-state.json.journal` (mode `0600`, compacted into a fresh base snapshot and
removed at `journalCompactBytes`, default 64 KiB) instead of rewriting the whole state file
(D-N9u); writers in different processes sharing one data directory are serialized
by an exclusive `workbench-state.json.lock` file (bounded wait, 409
`E_WORKBENCH_STATE_LOCKED`, stale locks older than 30 s reclaimed); since D-N9p writers
merge their pending link, view, result-set and audit changes onto the re-read on-disk
state under that lock instead of replacing concurrent processes' tenants (audit entries
are re-chained onto the persisted head and views/result sets are re-bounded by the
configured caps). Since D-N9t tenant-scoped reads stat `workbench-state.json` first and
reload it only when another process replaced it, so views, cached rows, link channels and
audit entries written elsewhere are served without a restart (a stale link rebase fails
with `409 E_LINK_STALE_EPOCH`), while read-only calls never rewrite the file. A torn journal
tail is discarded and rewritten cleanly on the next append, a foreign lineage is ignored and
cleaned, an orphan journal is dropped, and malformed delta records fail with
`500 E_WORKBENCH_STATE_CORRUPT` (D-N9u).
Cached
result sets are snapshots of the rows at compile time rather than re-queried on restore,
and a restarted server only serves `queryRef` rows that were cached before shutdown. Layout
panels are composed in the browser but their data is fetched independently by `queryRef`;
row scoping on a layout filters only the outer `rows` field, not panel rows; stored child
views are not re-evaluated against per-panel ACLs beyond the recursive payload redaction
applied on read. Action dispatch returns forwarding targets without calling control-plane
routes itself; copy catalogues are supplied inline through `workbench.copy.catalogs` (no
external catalogue files). Third-party renderers render in the reference page only when
their module/export names a same-origin asset the server actually serves (the bundled page
ships only `/workbench/ui/` assets); the reference browser page keeps its manifest runtime
for view rendering and embeds a same-origin AG-UI SSE client for event streams with
bounded automatic reconnection, Markdown transcript export and a long-lived incremental
subscription (`GET /workbench/stream?follow=true`) whose events are tenant-scoped link
publishes/rebases rather than per-view filtered. The SSE event stream itself is
protocol-1.0 conformant (`TEXT_MESSAGE_CONTENT.delta`, `RUN_FINISHED.usage` as a
`TokenUsage[]` array, JSON Patch ops `add`/`remove`/`replace`/`move`/`copy`/`test` with
required `value`/`from` fields) and is consumed end-to-end in tests by the official
`@ag-ui/client@1.0.6` `HttpAgent`, `transformHttpEventStream` + `verifyEvents` and
`parseSSEStream` (including `Last-Event-ID` resume); audit routes require
`workbench.audit.enabled`.

### 7.6 AI extension provider plane

The gateway exposes a provider-agnostic AI plane over the same envelope and tenancy checks.
The `default` namespace is admitted without tenant bindings; a named tenant needs a custom
role carrying `novadb.extension.llm:invoke` for LLM, usage and LLM admin routes or
`novadb.extension.embedding:query` for embedding and embedding admin routes.

| Route | Behavior |
|---|---|
| `POST /llm/chat` | Validate a closed chat body (`messages` with optional assistant `toolCalls`, optional `model`, `tier`, `temperature`, `topP`, `maxTokens`, `reasoning`, `tools`, `toolChoice`, `responseFormat`, `runId`), apply tier routing when enabled, call the resolved provider, return `toolCalls` when present and record usage |
| `POST /llm/chat/stream` | Same closed chat body; when the semantic cache is enabled a hit replays one synthetic delta carrying `cached: true`, and a miss stores the terminal completion after the stream ends (D-N9o); answers `text/event-stream` (`Cache-Control: no-store`, `X-Accel-Buffering: no`) with `data: {content?, reasoningContent?, finishReason?, toolCalls?}` delta frames and a final `data: [DONE]`; `toolCalls` deltas carry `index` plus optional `id`/`type`/`function` fragments; mid-stream failures emit `data: {"error":{code, detail?, retryable}}` then `[DONE]`; built-in providers stream upstream SSE and aggregate tool-call fragments per index, injected providers without `stream` fall back to one completion frame |
| `POST /embedding/embed` | Validate `{input, model?}`, deduplicate texts, serve per-tenant cached vectors, batch uncached texts by `embedding.batchSize`, record usage and return vectors in input order |
| `GET /ai/usage` | Per-tenant LLM/embedding counters, budget snapshot (`usedTokens`, `costMicros`, `costCny`, `remainingTokens`, `exhausted`, per-run tokens) and embedding cache snapshot (`entries`, `hits`, `misses`, `savedTokens`) ; plus `semanticCache` (`enabled`, `scope`, `threshold`, `maxEntries`, `entries`, `hits`, `misses`, `savedTokens`) since D-N9n |
| `GET /admin/llm/capabilities` | LLM configuration summary, top provider capabilities, candidate list, routing summary and budget summary |
| `POST /admin/llm/resolve` | Resolve the token (`novadb.ai.llm` or alias `novadb.llm.provider`) to the selected provider, priority and candidates |
| `POST /admin/llm/providers` | Register an OpenAI-compatible provider (`id`, `baseUrl`, `model`, optional `apiKeyRef`, `reasoningStyle`, `timeoutMs`, `headers`, `priority`); returns `{provider}` |
| `GET /admin/embedding/capabilities` | Embedding configuration summary, provider capabilities, candidates and cache status |
| `POST /admin/embedding/resolve` | Resolve `novadb.ai.embedding` or alias `novadb.embedding.provider` |
| `POST /admin/embedding/providers` | Register an `http` provider (`baseUrl`, `model`, optional `apiKeyRef`, `dimensions`, `priority`) or `local-hash` provider (optional `model`, `dimensions` default `384`, `priority`; `baseUrl`/`apiKeyRef` refused) |
| `POST /v1/chat/completions` | OpenAI-compatible chat completions facade (`model`, `messages` including assistant `tool_calls`/null content and tool results, optional sampling/tool/response-format/`reasoning_effort`/`stream`/`stream_options`/`n=1`); answers `chat.completion` (with `tool_calls` and null content when calls are present) or `chat.completion.chunk` SSE chunks including `tool_calls` deltas and `[DONE]`, with OpenAI error envelopes on failure |
| `POST /v1/embeddings` | OpenAI-compatible embeddings facade (`model`, string or string-array `input`, optional `encoding_format` `float`/`base64`); answers the OpenAI `list` shape and honors the tenant embedding cache |
| `GET /v1/models` | OpenAI-compatible model list of configured and registered LLM, routing and embedding model ids |

`POST /llm/chat` returns `{content, reasoningContent, finishReason, model, toolCalls?,
usage}` (plus `cached: true` when a semantic cache hit served the stored completion without
calling the LLM, D-N9n); `toolCalls` entries are `{id, type: "function", function: {name, arguments}}` and
reasoning usage includes `reasoningTokens` when the provider reports it. Reasoning-enabled
assistant messages may carry `toolCalls` in requests, and tool results carry `toolCallId`.
`POST /llm/chat/stream` emits delta frames (including `toolCalls` fragments) until
`data: [DONE]`; `/v1/llm/*` and `/v1/embedding/*` are prefix aliases of the same handlers
and RBAC operations (for example `/v1/llm/chat`, `/v1/llm/chat/stream` and
`/v1/embedding/embed`). The OpenAI-compatible client facade on `POST /v1/chat/completions`,
`POST /v1/embeddings` and `GET /v1/models` lets official OpenAI SDK clients connect with a
base URL of `<server>/v1`: chat requests accept a closed subset (`model`, `messages` with
`system`/`developer`/`user`/`assistant`/`tool` roles, string content or null content on
assistant messages carrying `tool_calls`, assistant `tool_calls` and optional `refusal`
metadata, `tool_call_id`, `temperature`, `top_p`, `max_tokens` or
`max_completion_tokens`, `stream`, `stream_options.include_usage`, `reasoning_effort`,
`tools`, `tool_choice`, `response_format` `text`/`json_object`, `n=1`), streaming replies
use `chat.completion.chunk` frames (role, content/`reasoning_content`/`tool_calls` deltas,
finish chunk and an optional usage-only chunk) ending in `[DONE]`, non-streaming replies
carry `tool_calls` and null content for call-only assistant turns, embeddings accept
strings with `float` or `base64` encoding, and failures use
`{"error":{"message","type","param","code"}}` with the NovaDB named code in `code`; the
facade shares the same tenant header, budgets, RBAC operations and error status codes as
the native routes and is verified with the official `openai` npm SDK as a dev-only test
dependency. The built-in OpenAI-compatible provider streams upstream SSE
chunks using `stream: true` and `stream_options: {include_usage: true}`, validates chunk
shapes and the `[DONE]` sentinel, and records usage only after a completed stream. With `ai.routing.enabled`, a
missing explicit `model` is resolved by `tier` (`strong` or `weak`; the default is `strong`
when reasoning is enabled and `weak` otherwise), with optional per-tier reasoning-style
overrides. `POST /embedding/embed` returns `{vectors, model, dimensions, usage: {tokens,
requests, cacheHits}}`.

Provider selection is deterministic: providers are stored per canonical token with
`llm.priority` / `embedding.priority` ordering; duplicate ids fail with
`409 E_AI_PROVIDER_DUPLICATE`, equal top priority fails with `409 E_AI_PROVIDER_TIE`, and an
empty token fails with `404 E_AI_PROVIDER_NOT_FOUND`. API keys are referenced, never stored:
`llm.apiKeyRef` and `embedding.apiKeyRef` name an environment variable or `env://NAME` and
are resolved at call time; credential-bearing custom headers are rejected at configuration
and registration. HTTP calls retry 429 and 5xx within `ai.transport.maxRetries` and
`ai.transport.retryBudgetMs`, honoring `Retry-After`; exhausted 429s surface as retryable
quota errors. When `ai.budget.enabled` is true, tenant and run token caps are checked before
each call and refusals answer `429 E_AI_BUDGET_EXCEEDED`; usage prices are recorded in CNY
micros as `round(tokens * perMillionPrice)` and reported as `costCny = costMicros / 1e6`.

Semantic response cache (D-N9n, streaming D-N9o): set `ai.semanticCache.enabled: true`
(default `false`) to reuse near-duplicate chat requests across `POST /llm/chat` and
`POST /llm/chat/stream` (including the OpenAI facade with `stream: true`). Requests with
`tools` or `toolChoice`, requests without a user message, and a missing or failing embedding
provider bypass the cache; hits answer with `cached: true` (streaming hits replay a single
delta carrying `cached: true`) without an LLM call and record `savedTokens` in the
`semanticCache` snapshot of `GET /ai/usage`; misses store the validated completion (for
streams, only after the stream ends successfully).

Implementation limits: with `ai.persistence.enabled` (default `true`) the provider registry
additions, usage ledger, embedding cache and semantic response cache are restored on restart from `ai-state.json` in
the data directory, written atomically with mode `0600`; each recorded usage or runtime
registration appends one delta record to `ai-state.json.journal` (mode `0600`, compacted into
a fresh base snapshot and removed at `journalCompactBytes`, default 64 KiB) instead of
rewriting the whole state file (D-N9u);
writes are serialized by an exclusive `ai-state.json.lock` file (stale locks older than 30 s
reclaimed, lock timeout 409 `E_AI_STATE_LOCKED`) and merge pending usage deltas, cache
entries/counters and runtime provider registrations onto the persisted state under the lock,
so concurrent servers sharing one data directory no longer clobber each other and adopt the
merged state back into memory (a stale process converges on its next successful write);
each read path stats `ai-state.json` and reloads it only when its signature changed, so
shared usage, budget enforcement and cached completions and embeddings from another process
become visible without a restart (D-N9t). Journal records share a lineage id with the base
snapshot: a torn tail is discarded and rewritten cleanly, a foreign lineage is ignored and
cleaned, an orphan journal is dropped, a legacy base is upgraded on first append, and
malformed delta records fail with `500 E_AI_STATE_CORRUPT` (D-N9u).
Restored providers whose id matches a startup-configured provider are skipped, and state files store
only `apiKeyRef` names, never key material. Streams are not resumable and client
disconnects do not cancel an in-flight upstream generation; the streaming semantic cache
replays a hit as one synthetic delta rather than the original delta sequence; mid-stream failures do not
record partial usage; providers that reject `stream_options` must implement the custom
provider interface; custom providers and credential resolvers are injected through the
server options in embedding applications; no external AI SDK is used at product runtime,
and official OpenAI SDK clients are supported only through the OpenAI-compatible facade,
which refuses unsupported OpenAI fields such as `dimensions`, penalties, `n>1` and
non-string content parts with `E_AI_BAD_REQUEST`.

### 7.7 Monitor, AWS, GCP, MQS and virtualization extensions

These dependency-free packages are enabled by default and can be switched off individually
through `extensions.{monitor,aws,gcp,mqs,virtualization}`; a disabled package answers
`404 E_NOT_FOUND` on its routes and disappears from `/capabilities`.

| Route | Package | Behavior |
|---|---|---|
| `POST /ingestion/logs`, `/ingestion/metrics`, `/ingestion/otlp`, `/ingestion/traces`, `/ingestion/alarms` | Monitor | Adapt OTLP-shaped records or arrays into observation items committed through the node engine (tables created on first use); reject query parameters and malformed payloads with `422 E_MONITOR_BAD_PAYLOAD`; idempotent replays report `duplicate` |
| `POST /ingestion/prometheus/remote-write` | Monitor | Prometheus Remote-Write receiver. Schema is selected by `Content-Type`: `application/x-protobuf` (optionally `;proto=prometheus.WriteRequest`) selects 1.0, which accepts an absent or `0.1.0` `X-Prometheus-Remote-Write-Version` header and answers `204` with the version header; `application/x-protobuf;proto=io.prometheus.write.v2.Request` (optional `;mode=none`, `stateless` or `stateless-st`) selects 2.0, which requires `Content-Encoding: snappy`, accepts an interned `symbols` table with packed or unpacked label references, UTF-8 names, samples (validated `start_timestamp`), series metadata and exemplars, rejects native histograms with `400 E_MONITOR_BAD_PROMETHEUS`, and answers `204` with `X-Prometheus-Remote-Write-Samples-Written`, `...-Histograms-Written: 0`, actual `...-Exemplars-Written` and `Accept-Encoding: snappy`. Both versions use raw Snappy blocks (framed Snappy rejected), parse RFC 9110 `Content-Type` parameters from a closed `proto`/`mode` set, preserve non-finite values as tagged strings restored by PromQL, reject out-of-order samples per series with `400`, canonicalise labels into deterministic `obs_metrics:` ids and return `400 E_MONITOR_BAD_PROMETHEUS` / `415 E_MONITOR_UNSUPPORTED_MEDIA` (with RFC 7694 `Accept` and `Accept-Encoding: snappy`); v2 metadata and exemplars are validated and counted but not persisted |
| `POST /ingestion/prometheus/text` | Monitor | Prometheus text exposition (`text/plain`) and OpenMetrics (`application/openmetrics-text`, trailing `# EOF` required) parser: `metric{label="value"} value [timestamp_ms]` with `\\`, `\n`, `\"` escapes; comments ignored, non-finite samples skipped, labels sorted into the same deterministic ids as remote-write; `400`/`415` errors as above |
| `GET`/`POST /api/v1/query` | Monitor | PromQL instant query over `obs_metrics` with `query`, optional `time` (Unix seconds or RFC3339) and `timeout`; returns Prometheus JSON (`resultType` `vector`, `scalar` or `matrix`), not the NovaDB envelope; malformed queries return `400` `{"status":"error","errorType":"bad_data","error":"..."}` |
| `GET`/`POST /api/v1/query_range` | Monitor | PromQL range query with `query`, `start`, `end`, `step` (seconds or duration) and optional `timeout`; returns a `matrix` with one series per label set and at most 11,000 evaluation steps |
| `GET`/`POST /api/v1/labels`, `/api/v1/label/{name}/values`, `/api/v1/series` | Monitor | Metadata endpoints with optional `start`, `end` and repeatable `match[]` vector selectors; return sorted label names, label values or label sets (`series` requires at least one `match[]`). Query routes authorize as `novadb.table:read` |
| `GET`/`POST /admin/aws/credentials` | AWS | Describe or update the credentials provider (`default`, `env`, `ini`, `instance-metadata`, `token-file`) and expiry (`1000`–`86400000` ms); embedded `accessKeyId`/`secretAccessKey`/`sessionToken` fail with `422 E_AWS_BAD_CREDENTIALS` |
| `GET`/`POST /admin/connectors` | AWS | List AWS connectors (`{connectors:[{id, kind, location, credentialsRef, priority, approval, capabilities}]}` sorted by kind, priority descending then id) or register one (`{connector:...}`). Registration is a closed six-field schema: `id` matches `^[a-z][a-z0-9-]{0,63}$`, `kind` is one of the nine AWS connector kinds, `location` matches the kind grammar, `credentialsRef` defaults to `aws://default` and matches `aws://<name>`, `priority` defaults to `100` in `0`-`1000`, and `approval` defaults to `none` in the closed set `none`/`required`; unknown fields or malformed values answer `422 E_AWS_BAD_CONNECTORS`, duplicate ids `409 E_AWS_CONNECTOR_CONFLICT`, and the 65th connector `409 E_AWS_CONNECTORS_LIMIT`. Since D-N15l `PUT`/`DELETE /admin/connectors/{id}` replace a connector under its existing id (full closed schema and approval policy re-validated, body `id` optional but must match the route id or `422 E_AWS_BAD_CONNECTORS`) or remove it (answering `{id, removed: true}`); absent ids answer `404 E_AWS_CONNECTOR_NOT_FOUND` and every mutation persists the snapshot |
| `GET /admin/connectors/audit`, `GET /admin/connectors/audit/verify` | AWS | Page and verify the connector mutation audit chain. Each accepted register, update and remove appends a hash-chained entry (`seq`, `at`, `action`, `connectorId`, `connectorKind`, `digest` of the canonical stored registration, `prev`, `hash`; at most 512 entries kept with a trimmed `{seq, hash}` head anchor) that answers `{audit:{entries, nextAfter, matched, head, anchor, intact}}`; closed query parameters are `action` (`register`/`update`/`remove`), `connectorId`, `after` (`0`-`9999999999`), `limit` (`1`-`200`, default `100`) and `format` (`json` or `jsonl`, the latter answering `application/x-ndjson` with `content-disposition: attachment; filename="aws-connector-audit.jsonl"` and `x-nova-applied`), and unknown or malformed values answer `422 E_AWS_BAD_CONNECTORS`. The verify route takes no query parameters and returns `{verification:{valid, checked, head, anchor, brokenAt, reason}}`. The node host persists the snapshot as schema 2 with `audit`, appends new entries to an immutable `aws-connector-audit.jsonl` archive and atomically writes `aws-connector-audit.anchor.json` beside `aws-connectors.json` |
| `POST /connectors/{id}/pull` | AWS | Read from a registered connector with body `{query?: object, cursor?: string}`. Requires the `batch-read` capability (`403 E_CAPABILITY_UNSUPPORTED` otherwise, and for the write-only `sns` kind); unknown ids answer `404 E_AWS_CONNECTOR_NOT_FOUND`. Returns `{rows, nextCursor, degraded}` where the driver of each kind validates `query` (`422 E_AWS_BAD_QUERY`) and issues an official AWS SDK v3 call signed with Signature Version 4; exhausted or unsupported cursors are reported as `nextCursor: null`, and SDK or transport failures map to `502 E_AWS_CONNECTOR_FAILED` (retryable) |
| `POST /connectors/{id}/push` | AWS | Write to a registered connector with body `{items:[...], reason?: string}` (1-100 objects; empty, oversized or non-object entries answer `422 E_AWS_BAD_QUERY`; a non-string or over-512-character `reason` answers `422 E_AWS_BAD_APPROVAL`). Requires the `batch-write` capability. Before an approval is recorded or any item is sent, the kind driver validates the complete batch against its item schema and connector target (`422 E_AWS_BAD_QUERY` on the first malformed item), so an invalid batch never creates an approval and never partially writes earlier items. With `approval: "none"` it executes the driver and returns `{applied, degraded}` where `applied` counts the accepted items; with `approval: "required"` it records a pending approval for the requesting principal and answers `202 {approval}` without calling the driver, and the driver runs only when a different principal approves the request |
| `GET /aws/push-approvals` | AWS | List push approvals as `{approvals:[...]}` projected without items (`itemCount` replaces the stored items), sorted by `requestedAt` descending then approval id sequence descending. Closed query parameters: `state` in `pending`/`approved`/`completed`/`failed`/`rejected`, `connectorId` matching a connector identifier, and `limit` (`1`-`128`, default `50`); undeclared or malformed parameters answer `422 E_AWS_BAD_APPROVAL` |
| `POST /aws/push-approvals/{approvalId}/approve` | AWS | Approve a pending push with optional body `{reason?: string}` (`reason` only, at most 512 characters; any other field answers `422 E_AWS_BAD_APPROVAL`). The approving principal must differ from `requestedBy` (`403 E_AWS_APPROVAL_FORBIDDEN`), unknown ids answer `404 E_AWS_APPROVAL_NOT_FOUND` and non-pending approvals `409 E_AWS_APPROVAL_CONFLICT`. The gateway then looks up the connector, re-checks `batch-write` and executes the stored items through the kind driver: success settles the approval as `completed` with `{applied, degraded}` and answers `200 {approval}`; a missing connector, unsupported capability or driver failure settles it as `failed` with `{error:{code, detail}}` and rethrows the mapped error (`404`/`403`/`422`/`502`) |
| `POST /aws/push-approvals/{approvalId}/reject` | AWS | Reject a pending push with optional body `{reason?: string}` and answer `200 {approval}` in the `rejected` state; the requesting principal may withdraw its own request, and unknown or non-pending ids answer `404 E_AWS_APPROVAL_NOT_FOUND` / `409 E_AWS_APPROVAL_CONFLICT` |
| `GET /connectors/{id}/health` | AWS | Probe a registered connector through its kind-specific SDK health call and return `{ok, message}` (`200` even when unhealthy, `message` carries the failure text); unknown ids answer `404 E_AWS_CONNECTOR_NOT_FOUND` |
| `GET /admin/storage/tiers` | Storage | List declared storage tiers in canonical order as `{tier, location, backendId, priority}`; resolves each tier with its location and `backendPriority` overrides and returns `applied` (engine LSN). The first call freezes the object store registry; `503 E_NO_BACKEND` / `409 E_TIE_BROKEN` map like `POST /admin/storage/resolve` |
| `GET /admin/storage/backends` | Storage | List registered object store backend descriptors sorted by name (`name`, `package`, `schemes`, `priority`, `configEpoch`, `globalEpoch`, `backendName`); never exposes backend methods or credentials |
| `POST /admin/storage/resolve` | Storage | Body `{tier, location}` resolves the winning backend for `hot`/`warm`/`cold`/`archive` and returns `{selected, reason, candidates}`; `reason` is `only-candidate`, `priority`, `configEpoch` or `globalEpoch`; exact ties answer `409 E_TIE_BROKEN` |
| `GET /admin/storage/tiers` (built-in defaults) | Storage | Without an injected registry the server resolves the four default `file:///var/lib/novadb/<tier>` tiers to `novadb-file` (priority 0) and `memory://` locations to `novadb-memory`; `s3`, `gs`, `azure` and `x-*` locations answer `503 E_NO_BACKEND` until an extension or injected registry contributes a backend |
| `POST /snapshots` | Storage | Capture one table at the applied LSN. Closed body `{table, lsn, chunks}` with `chunks` in 1..64; `lsn` must equal the current engine LSN (`409 E_SNAPSHOT_LSN_MISMATCH`). Builds the canonical JSON document, uploads balanced chunks to the table archive override or the `archive` tier and returns `{snapshotId, location, applied}`; the descriptor is available from `GET /snapshots/{id}`. Errors: `400 E_VALIDATION_FAILED`, `404 E_TABLE_NOT_FOUND`, `409 E_SNAPSHOT_LIMIT`, `413 E_SNAPSHOT_TOO_LARGE`, `502 E_SNAPSHOT_WRITE_FAILED`, `503 E_NO_BACKEND` / `409 E_TIE_BROKEN` / `409 E_STORAGE_EPOCH_FENCED`. Capture writes no engine state |
| `GET /snapshots/{id}` | Storage | Read an active tenant-scoped snapshot descriptor with `snapshotId`, `table`, `lsn`, `revision`, `location`, `backendId`, `fencingToken` (`<sequence>:<lsn>`), `chunks[{index,key,bytes,sha256}]`, `bytes`, `createdAt` and `retentionSeconds`; unknown, tombstoned or other-tenant ids answer `404 E_NOT_FOUND` |
| `POST /snapshots/{id}/restore` | Storage | Restore the table from the snapshot with an empty body: downloads every chunk, verifies byte count and SHA-256 (`409 E_SNAPSHOT_CORRUPT`), validates the document identity and current table key schema (`409 E_SNAPSHOT_DEFINITION_MISMATCH`), applies only the row diff through `batchWrite` in `limits.maxBatchItems` batches and returns `{applied, restoredTier:"hot"}`. Other errors: `404 E_NOT_FOUND`, `502 E_SNAPSHOT_READ_FAILED`, `503 E_SNAPSHOT_BACKEND_UNAVAILABLE` |
| `DELETE /snapshots/{id}` | Storage | Logically delete an active snapshot with an empty body: records a tombstone and returns `{applied, physicalRecycle:false}`; descriptor readback answers `404 E_NOT_FOUND` while archived chunks remain until recycled; `404 E_NOT_FOUND` for unknown, deleted or other-tenant ids |
| `POST /snapshots/recycle` | Storage | Physically delete chunks of the caller tenant's tombstones whose `archiveRetentionSeconds` elapsed (default 7 days) and return `{recycled, failed:[{snapshotId, code, message}]}`; a missing backend reports `E_SNAPSHOT_BACKEND_UNAVAILABLE`, a chunk delete failure reports `E_SNAPSHOT_RECYCLE_FAILED` and keeps the descriptor; records are removed only after every chunk was deleted. Empty body; writes no engine state |
| `GET`/`POST /admin/gcp/credentials` | GCP | Describe or update the credentials provider (`default`, `environment`, `service-account`, `metadata`) and expiry; embedded `privateKey`/`clientSecret`/`accessToken` fail with `422 E_GCP_BAD_CREDENTIALS` |
| `GET`/`POST /admin/gcp/connectors`, `PUT`/`DELETE /admin/gcp/connectors/{id}`, `POST /admin/gcp/connectors/resolve` | GCP | List, register, update, remove and resolve GCP connectors (`pubsub`, `bigquery`, `gcs`) with closed location grammars (`pubsub://<project>/<topic>`, `bigquery://<project>/<dataset>/<table>`, `gs://<bucket>[/<prefix>]`), `gcp://<name>` credential references (default `gcp://default`) and priorities (`0..1000`, default `100`); registrations, updates and removals persist in `gcp-connectors.json`. `PUT` replaces a connector under its existing id (full closed schema re-validated, body `id` optional but must match the route id or `422 E_GCP_BAD_CONNECTORS`); `DELETE` answers `{id, removed: true}`; absent ids answer `404 E_GCP_CONNECTOR_NOT_FOUND`. Duplicates `409 E_GCP_CONNECTOR_CONFLICT`, malformed bodies `422 E_GCP_BAD_CONNECTORS`, unknown kinds `404 E_CONNECTOR_KIND_UNKNOWN`, top-priority ties `409 E_TIE_BROKEN` |
| `GET /admin/gcp/connectors/audit`, `GET /admin/gcp/connectors/audit/verify` | GCP | Page the connector mutation audit chain as `{audit:{entries, nextAfter, matched, head, anchor, intact}}` and verify it as `{verification:{valid, checked, head, anchor, brokenAt, reason}}`. Each register, update and remove appends a hash-chained entry (`seq`, `at`, `action`, `connectorId`, `connectorKind`, `credentialsRef`, `digest`, `prev`, `hash`; at most 512 kept with a trimmed head anchor). Closed query parameters on the page: `action` in manage actions, `connectorId`, `after` (`0`-`10` digits), `limit` (`1`-`200`, default `100`) and `format` (`json` or `jsonl`, the latter answering `application/x-ndjson` with `content-disposition: attachment; filename="gcp-connector-audit.jsonl"`); unknown or malformed parameters answer `422 E_GCP_BAD_CONNECTORS`. The node host also appends new entries to an immutable `gcp-connector-audit.jsonl` archive and writes `gcp-connector-audit.anchor.json` beside the snapshot |
| `POST /gcp/connectors/{id}/pull`, `POST /gcp/connectors/{id}/push`, `GET /gcp/connectors/{id}/health` | GCP | Execute connector reads and writes through zero-dependency REST drivers against the configured endpoint (or the official GCP hosts) with an injected bearer token: BigQuery query (`{sql, maxResults?}`) and insertAll rows, Cloud Storage download (`{name}`) or list pages (`{prefix?, maxResults?, cursor}`) and uploads (`{name, content, contentType?}`), Pub/Sub publish (`{data, attributes?}`) and pull (`{subscription, maxMessages?}`). Push responses carry `{applied, degraded}` under `results`; health answers `200 {ok, capabilities, message}`; unknown ids `404 E_GCP_CONNECTOR_NOT_FOUND`; upstream failures `502 E_GCP_CONNECTOR_FAILED`; a driver without that direction `403 E_CAPABILITY_UNSUPPORTED` |
| `POST /v1/projects/{project}/topics/{topic}`, `POST`/`GET /v1/projects/{project}/subscriptions`, `GET`/`PATCH`/`DELETE /v1/projects/{project}/subscriptions/{id}`, `POST /v1/projects/{project}/subscriptions/{id}:{seek,pull,acknowledge,modifyAckDeadline}`, `POST /v1/projects/{project}/snapshots/{name}` | MQS | Shared-store topic, named-subscription, snapshot lifecycle with quota checks, filter/deadline/retention validation, per-subscription fan-out, pull/ack/deadline/seek control methods and `409`/`404`/`422` catalogued errors |
| `GET`/`PUT /control/mqs/quotas` | MQS | Per-tenant queue/subscription quotas (`maxQueues`, `maxSubscriptions`); super-admin only |
| `GET`/`PUT /control/mqs/policies`, `GET`/`POST /control/mqs/principals`, `GET`/`POST /control/mqs/resources`, `DELETE /control/mqs/resources/{id}`, `GET`/`POST /control/mqs/bindings`, `GET /control/mqs/decisions`, `POST /control/mqs/validate`, `GET /control/mqs/summary` | MQS | Governance plane over a persisted per-tenant document: XACML-style policies, log-materialized super admins, governed resources, all-or-nothing operation-set bindings, decision audit chain (`?replay=1`), validation reports and summary; super-admin only (`403 E_SUPERADMIN_REQUIRED`); see 7.7.3 |
| `POST /` (SQS protocol entry) | MQS | AWS SQS-compatible action surface in AWS JSON 1.0 and Query/XML encodings, including `Seek`, over the shared queue store; each action is authorized against the governance document (403 `AccessDenied`); see 7.7.1 and 7.7.3 |
| `GET`/`POST /control/connectors`, `PUT`/`DELETE /control/connectors/{id}`, `POST /control/connectors/resolve` | Virtualization | List, register, update, remove and resolve deterministic connectors (built-in kinds and `x-*` third-party kinds) by priority then id; `novadb` locations must be `novadb://host[:port]` (paths, userinfo and query strings `422 E_VIRTUALIZATION_BAD_REQUEST`); list entries redact `location` and a non-null `credentialsRef` to `[redacted]`. Registrations also accept the closed optional `tenant` scope (`*` default, shared with every tenant, or a tenant name matching `^[a-z0-9][a-z0-9-]{0,63}$`); listings and resolution only return connectors visible to the request tenant (`X-Nova-Tenant`), and reading or mutating a connector scoped to another tenant answers `403 E_DVS_TENANT_FORBIDDEN`. Registrations also accept `pullApproval` (`none` default, or `required`) with optional `pullApprovalQuorum` (`1`-`5`), `pullApprovalApprovers` (`1`-`64` unique principals of at most 128 characters) and `pullApprovalTtlMs` (`1000`-`86400000`), which are accepted only when `pullApproval` is `required` and stored on the registration. `PUT`/`DELETE` replace or remove a connector by id (`{connector}` / `{id, removed: true}`; body `id` optional but must match the route id; absent ids `404 E_CONNECTOR_UNKNOWN`); like every omitted field in the closed schema, omitting `tenant` on `PUT` resets the scope to `*`. `resolve` rejects a tied top priority with `409 E_TIE_BROKEN` (ties do not freeze the registry) and the first successful resolve freezes the registry so later mutations answer `409 E_REGISTRY_FROZEN` |
| `POST /control/connectors/{id}/health`, `POST /control/connectors/{id}/pull`, `POST /control/connectors/{id}/push` | Virtualization | Run the connector data plane: health returns `{id, kind, health:{state, ok, reason?}}` (a missing or throwing driver degrades to `state:'down'` with `200`); pull accepts `{table, reason?}` and returns `{connectorId, decisionId, table, columns, rows, watermark, replayDigest, approvalId?}`; push accepts `{items}` with 1..100 entries and returns `{connectorId, applied}`. When the effective pull policy (the connector registration composed with the node policy matrix, D-N15y) is `pullApproval: 'required'`, a pull without the `x-novadb-dvs-pull-approval` header answers `202 {approval}` with a pending approval and never calls the driver; a pull carrying the header redeems an approved approval once for its connector, table and requester (`approvalId` is echoed in the result), while malformed headers answer `422 E_DVS_BAD_APPROVAL`. `pull` on the read-only `novadb` kind and `push` on any read-only or driver-less kind answer `409 E_CAPABILITY_UNSUPPORTED`; unknown ids `404 E_CONNECTOR_UNKNOWN`; malformed bodies or table names `422 E_VIRTUALIZATION_BAD_REQUEST`; peer failures `502 E_CONNECTOR_UNREACHABLE` (`E_PEER_REFUSED` for non-2xx, `E_PEER_PROTOCOL` for malformed payloads, both retryable) |
| `GET /control/pull-approvals`, `GET /control/pull-approvals/{approvalId}`, `POST /control/pull-approvals/{approvalId}/{approve,reject,withdraw}` | Virtualization | List pull approvals newest first (closed query `state`, `connectorId`, `table`, `limit` 1..200, `offset`), read one approval (`404 E_DVS_PULL_APPROVAL_NOT_FOUND`), and decide a pending approval with a closed `{reason?}` body. Approvers must not be the requester and must be on the allowlist (`403 E_DVS_PULL_APPROVAL_FORBIDDEN`), a principal cannot approve twice or approve and then reject (`409 E_DVS_PULL_APPROVAL_CONFLICT`), quorum `1`-`5` distinct approvals move a record to `approved`, only the requester withdraws (`withdrawn`), and expired records answer `410 E_DVS_PULL_APPROVAL_EXPIRED`. Redemption consumes an approved record exactly once for its connector and table, and the ledger holds at most 128 records with eviction of terminal records (`409 E_DVS_PULL_APPROVAL_LIMIT` when every record is live) |
| `GET /control/pull-approvals/audit`, `GET /control/pull-approvals/audit/verify` | Virtualization | Page the hash-chained pull approval lifecycle log (closed query `approvalId`, `event`, `connectorId`, `after`, `limit`, `format`; `format=jsonl` answers `application/x-ndjson` as `dvs-pull-approval-audit.jsonl`) and verify it as `{valid, checked, head, anchor, brokenAt, reason}`; malformed parameters answer `422 E_VIRTUALIZATION_BAD_REQUEST` and the node host persists the ledger in `dvs-pull-approvals.json` with the immutable `dvs-pull-approval-audit.jsonl` archive and `dvs-pull-approval-audit.anchor.json` head anchor |
| `GET /control/policy-matrix`, `GET /control/connectors/{id}/policy` | Virtualization | Read the node policy matrix rules (`{rules:[{tenant, kind, pullApproval, pullApprovalQuorum, pullApprovalApprovers, pullApprovalTtlMs}]}`) and the effective pull policy of one connector for the request tenant (`{connectorId, kind, tenant, connectorTenant, pullApproval, pullApprovalQuorum, pullApprovalApprovers, pullApprovalTtlMs, matchedRule}`). Both reject query parameters with `422 E_VIRTUALIZATION_BAD_REQUEST`; unknown connector ids answer `404 E_CONNECTOR_UNKNOWN`, connectors scoped to another tenant `403 E_DVS_TENANT_FORBIDDEN`, and conflicting policy layers (disjoint allowlists or an effective quorum above the effective allowlist) `409 E_DVS_POLICY_CONFLICT` on pull and policy reads |

The AWS connector plane (D-N14x) executes every connector kind through the official AWS SDK v3
clients (`@aws-sdk/client-*`, `@aws-sdk/credential-providers`) and `@opensearch-project/opensearch`
with SigV4 signing, pinned to HTTP/1.1 (`@smithy/node-http-handler`) so local AWS-compatible endpoints
work. Each kind owns one closed location grammar: `s3://<bucket>`; absolute http(s) queue URL for `sqs`;
`arn:aws:sns:<region>:<account>:<topic>` for `sns`; `dynamodb://<table>`; `kinesis://<stream>`;
`cloudwatch://<namespace>`; `cloudwatch-logs://<log-group>[:<log-stream>]`; absolute http(s) domain URL
with a single index path segment for `opensearch`; and `aurora://<database>/<cluster-arn>/<secret-arn>`
for `aurora`. Pull queries are per kind: s3 `{key}` returns `{key, body, contentType, etag}`; sqs
`{maxMessages?, waitTimeSeconds?}` returns `{messageId, body, receiptHandle}` rows; dynamodb `{key}` in
DynamoDB JSON returns a row per item; kinesis accepts `{shardId, iteratorType?, limit?}` for the first
call and continues from `cursor` (the shard iterator); cloudwatch-metrics `{queries, startTime, endTime,
nextToken?}` returns `{id, value, timestamp}` datapoints; cloudwatch-logs `{filterPattern?, logStreamNames?,
nextToken?}` returns `{timestamp, message, logStreamName, ingestionTime}`; aurora `{sql, parameters?}`
returns `{<column>: <field>}` rows with RDS Data API field decoding; opensearch `{query?, size?}` returns
`{index, id, score, source}` hits. Push items are: s3 `{key, body, contentType?}`; sqs `{body,
delaySeconds?}`; sns `{message, subject?}`; dynamodb `{item}`; kinesis `{partitionKey, data}`;
cloudwatch-metrics `{metricName, value, unit?, timestamp?}`; cloudwatch-logs `{message, timestamp?}` (the
location must carry a log stream); aurora `{sql, parameters?}`; opensearch `{document, id?}`. Credentials
come from the credential chain selected by `GET`/`POST /admin/aws/credentials` and are cached for
`expireAfterMs`; a second-party package may wrap the chain or replace any driver by passing
`defineAwsExtension({credentials, overrides})` to the AWS gateway options.

Push approvals (D-N14y) make a connector's write path human-in-the-loop: registering a
connector with `approval: "required"` turns `POST /connectors/{id}/push` into a request that
records the items, the requesting principal and an optional reason, and answers
`202 {approval}` without contacting AWS. The approval is addressed as `awspush-<sequence>`
and exposed without its stored items (only `itemCount` is public). A different principal
approves or rejects it through `/aws/push-approvals/{approvalId}/approve` and
`/aws/push-approvals/{approvalId}/reject`; self-approval answers
`403 E_AWS_APPROVAL_FORBIDDEN`, while the requester may withdraw its own pending request
with `reject`. Attaching an approval executes the write once: the ledger moves `pending` to
`approved` during the driver call and settles as `completed` with `{applied, degraded}` or as
`failed` with `{error:{code, detail}}` when the connector disappeared, lost `batch-write` or
the driver failed. The ledger holds at most 128 approvals; a new request evicts the oldest
decided record when the ledger is full and otherwise answers `409 E_AWS_APPROVAL_LIMIT`
while any pending or in-flight approval occupies the capacity. The node HTTP server supplies
the data-directory store, which persists every transition atomically to
`aws-connector-approvals.json` (schema 1, mode `0600`) and tolerates a corrupt or missing
file on startup; an approval interrupted between claim and settle restores as `failed`
with `E_AWS_CONNECTOR_FAILED`.

The PromQL subset accepts vector selectors with `=`, `!=`, `=~` and `!~` matchers
(fully anchored regexes, at least one matcher that does not match the empty string),
range selectors such as `metric[5m]`, `offset`, the `@` modifier (`@ 1700000000`,
`@ start()` or `@ end()`; `start()`/`end()` resolve to the query-range bounds in range
queries and to the evaluation time in instant queries), parentheses, unary `+`/`-`,
arithmetic `+ - * / % ^`, comparisons `== != < <= > >=` with the `bool` modifier,
aggregations `sum`, `avg`, `min`, `max`, `count` with leading or trailing `by`/`without`
grouping, range functions `rate`, `increase`, `delta`, `sum_over_time`, `avg_over_time`,
`min_over_time`, `max_over_time`, `count_over_time` and `last_over_time`, and the
case-insensitive `Inf` and `NaN` number literals. Binary operators accept Prometheus
vector matching modifiers: `on(labels)` or `ignoring(labels)` choose the matching
signature, and `group_left(include...)` / `group_right(include...)` enable many-to-one or
one-to-many matching and copy the listed labels from the one side. Set operators `and`,
`or` and `unless` work on instant vectors with default, `on` or `ignoring` matching and
preserve labels from the retained side; `and`/`unless` bind tighter than `or`. Matching
and result-label rules follow Prometheus: default matching ignores `__name__`; arithmetic
and `bool` comparisons drop the metric name; filtered comparisons retain the left-side
name unless `on(...)` filters it out, and `group_right` retains the right-side name;
duplicate one-side signatures, one-to-one duplicate matches and group result-label
collisions are rejected with `400 bad_data`. Instant selectors use Prometheus'
five-minute lookback with the latest matching sample; range selectors are left-open and
right-closed; rate/increase/delta follow Prometheus counter-reset and boundary
extrapolation rules.

Subqueries use `expr[range:step]` (for example `max_over_time(rate(job:requests[5m])[30m:1m])`);
the step defaults to 60 seconds when omitted, the inner expression is evaluated on a
grid aligned to step multiples independently of the outer evaluation time, and at most
11,000 subquery points are evaluated per query. `offset` and `@ 1700000000` /
`@ start()` / `@ end()` may follow the subquery in either order; `start()`/`end()` still
resolve to the query-range bounds or the instant evaluation time. The inner expression
must produce an instant vector, and its grid timestamps become the sample timestamps of
the resulting matrix passed to range functions. String literals are accepted only as
arguments to `label_replace(v, dst, replacement, src, regex)` and
`label_join(v, dst, separator, src...)`. `label_replace` compiles the regex anchored to
the full source label value (`(?P<name>...)` is accepted as `(?<name>...)`) and expands
`$1`, `${1}`, `$name`, `${name}`, `$0` and `$$` in `replacement`; `label_join` joins the
listed source labels with `separator`, treating missing labels as empty strings. Both
functions keep the metric name unless `__name__` is the destination, delete the
destination label when the resulting value is empty, and reject queries whose output
would contain duplicate label sets (`vector cannot contain metrics with the same
labelset`). Label names in these functions use the classic subset
`[a-zA-Z_][a-zA-Z0-9_]*`; argument counts, string argument types, destination/source
label names and regex syntax are validated when the query is parsed (label_replace regex
length is capped at 256 characters), while scalar/matrix operands and duplicate result
label sets are rejected during evaluation. All of these failures return `400 bad_data`.

The function library also covers instant math and trigonometric functions (`abs`,
`ceil`, `floor`, `exp`, `ln`, `log2`, `log10`, `sqrt`, `sgn`, `deg`, `rad`, `sin`,
`cos`, `tan`, `asin`, `acos`, `atan`, `sinh`, `cosh`, `tanh`, `asinh`, `acosh`,
`atanh`), `round(v[, nearest])` (nearest defaults to 1; a zero nearest yields NaN),
`clamp(v, min, max)` (an empty result when `max < min`), `clamp_min`, `clamp_max`,
`sort` and `sort_desc` (ascending or descending value order with NaN last, keeping
labels and the metric name), `scalar(v)` (the value only when exactly one sample
remains, otherwise NaN), `vector(s)` (one unlabeled sample), `pi()`, `time()` (the
evaluation time in seconds), `absent(v)` and `absent_over_time(v[r])` (value 1 and
labels derived from unique equality matchers of a plain selector, ignoring
`__name__`), and range-vector `changes`, `resets`, `irate`, `idelta` and
`present_over_time`. Math, `round` and clamp functions drop the metric name;
`changes`/`resets` count pairwise differences or decreases across a range vector;
`irate`/`idelta` use the last two samples and drop series with fewer than two
samples or a zero interval. Function arguments are parsed as full expressions
(including set operators such as `abs(up and up)`), and arity plus argument types
are validated while parsing with Prometheus messages such as `expected 2 argument(s)
in call to "clamp", got 1` and `expected type instant vector in call to function
"abs", got scalar`; a subquery is statically a range vector, so `abs(v[5m:1m])`
is rejected at parse time. `clamp`, `clamp_min` and `clamp_max` keep Prometheus'
infinity-over-NaN and signed-zero behaviour, and formatted values render negative
zero as `-0`.

Range-vector statistics, regression and UTC calendar functions are also
available (62 functions in total). `stddev_over_time` and `stdvar_over_time`
return the sample standard deviation and variance over a range vector using
compensated summation. `quantile_over_time(q, v[range])` computes the phi-quantile
with linear interpolation between ranks, where `q < 0` yields `-Inf`, `q > 1`
yields `+Inf` and a NaN `q` yields NaN. `deriv(v[range])` returns the
least-squares slope per second and `predict_linear(v[range], t)` extrapolates
from the evaluation time using that slope; both drop series with fewer than two
samples. `day_of_month`, `day_of_week`, `day_of_year`, `days_in_month`, `hour`,
`minute`, `month` and `year` read a sample value as Unix seconds in UTC (an
optional instant-vector argument; omitted, `day_of_month()` uses the evaluation
time and returns an unlabeled sample), and date outputs drop the metric name.
Parse-time signatures enforce the scalar and range argument order of
`quantile_over_time` and `predict_linear`, trailing commas remain rejected, and
experimental Prometheus functions (`mad_over_time`, `sort_by_label`,
`double_exponential_smoothing`, `limitk`, `limit_ratio`, `info` and others)
stay unsupported with named errors.

The full Prometheus aggregation set is available (64 functions in total, including `histogram_quantile`):
`sum`, `avg`, `min`, `max`, `count`, `stddev`, `stdvar`, `topk`, `bottomk`,
`quantile`, `count_values` and `group`, each with prefix or suffix `by (...)` or
`without (...)` grouping and at most one grouping clause. `stddev` and `stdvar`
use incremental mean and squared deviations (a non-finite first sample yields
NaN); `quantile(q, v)` reuses Go-ordered rank interpolation; `topk(k, v)` and
`bottomk(k, v)` keep original labels and order (NaN last), return an empty vector
for `k < 1`, reject NaN `k` (`Parameter value is NaN`) and values at or above
2^63 (`Scalar value ... overflows int64`); `count_values("label", v)` writes
each sample value in Go fixed notation into the named label (an empty label name
returns `invalid label name ""`); and `group` emits 1 per group. The `timestamp`
function returns the sample timestamp for a direct selector (parentheses or
`offset`/`@` modifiers included) and the evaluation time for any other instant
vector, dropping the metric name. Aggregation parameter count, type and grouping
errors use Prometheus wording such as `no arguments for aggregate expression
provided` and `expected type scalar in aggregation parameter, got string`.
Dead-lettered release approval webhooks can also be redriven automatically on a bounded schedule (D-N6dg). Configure `deadLetterRedrive` on `extensionReleases` or `releaseGateDeadLetterRedrive` on the upgrade surface with `{ delayMs?, maxRedrives? }`: `delayMs` is an integer 0..3600000 milliseconds (default 60000), `maxRedrives` is an integer 1..10 (default 3), and omitting the option or passing `null` leaves automatic redrive off. A recipient parked in `webhookDeadLetters` carries `nextRedriveAt` when a redrive is scheduled; the instant is `failedAt + delayMs`, never scheduled beyond the approval `expiresAt`, and omitted once `redrives` reaches `maxRedrives`. On each dispatch sweep due dead letters are reset to `attempts: 0`, their delivery entries count one more `redrives`, sibling recipients are untouched, and delivery proceeds normally, so a healthy receiver completes the webhook while a still-failing receiver re-parks with the next schedule or stops at the budget. Manual replay still removes the dead letter, resets that recipient to `attempts: 0` and clears its automatic redrive counter. `GET /control/extensions/releases` reports `gate.deadLetterRedrive` as `{ delayMs, maxRedrives }` or `null`, and Workbench shows `redrive <max>x every <delay> | off`.
Release notifications can also be delivered by a built-in transport instead of a host callback (D-N6dk). Configure it on the server as `extensionReleases.notify` or on the upgrade surface as `releaseGateNotify`; the option requires a release gate and accepts: `{ kind: 'smtp', host, from, to, security?, port?, username?, password?, ca?, subjectPrefix?, heloDomain?, timeoutMs? }` where `to` is one address or 1..32 addresses, `security` defaults to `starttls` (`none`, `starttls`, `tls`), the default port is 25 for `none`, 587 for `starttls` and 465 for `tls`, `username` and `password` must be supplied together and use AUTH PLAIN when offered or else AUTH LOGIN, `ca` adds PEM trust anchors, `subjectPrefix` prefixes the subject, `heloDomain` defaults to `localhost` and `timeoutMs` defaults to 10000 ms within [1, 60000]; `{ kind: 'http', url, token?, headers?, timeoutMs? }` where `url` must not embed credentials and receives a POST with the JSON message, an optional `Authorization: Bearer` token and non-reserved single-line headers (at most 32); or a custom `{ id?, send }` object or bare send function whose `id` defaults to `custom`. With one transport configured, due reminders, escalation steps and new pending approvals all go out through it; a host reminder or escalation callback still runs first, and the webhook callback is appended to the recipients as `notify` (renamed `notify-2`, `notify-3`, ... if that id already exists). Delivery failures follow the existing retry, dead-letter and redrive policies. `GET /control/extensions/releases` reports `gate.notify` as `{ transport, target }` or `null`, with credentials, query strings and tokens stripped (for example `smtp://mail.example.test:587` or `https://chat.example.test/hook`), and Workbench shows `notify <transport> <target>` in the approvals summary. The SMTP subject is deterministic (reminder, escalation level and new approval wording) and the body lists approval id, slot, action, from/to version and entry, requested and expiry times, quorum, signoffs and escalation level.
Release-gate sweeps can also be coordinated by a cross-host lease so that only one node reminds, escalates, dispatches webhooks and expires approvals (D-N6dj). Configure it on the server as `extensionReleases.lease: { holderId, leaseMs? }` (or directly as `extensionUpgrades` surface option `releaseGateLease: { holderId, leaseMs?, file? }`); `holderId` is a stable per-node id matching `[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}`, `leaseMs` is an integer in `[1, 600000]` defaulting to 15000, and the lease document defaults to `<releaseGateFile>.lease`. The lease requires a durable `releaseGate` and `releaseGateFile`; without a configured lease every node sweeps as before. While the node holds the lease, each sweep runs normally and renews the claim once half its lifetime remains; before that, or when another node holds a live claim, `remindReleaseGate`, `escalateReleaseGate`, `dispatchReleaseGateWebhooks` and the deadline sweep return without touching records (answering `0` deliveries). When the holder stops renewing, the claim lapses at `expiresAt`, another node acquires it with the next fencing token, and the old holder's renewal or release is rejected, so it stops acting as leader on its next sweep. `GET /control/extensions/releases` reports the state under `gate.lease` (`localHolderId`, `leaseMs`, `holderId`, `token`, `expiresAt`, `remainingMs`, `expired`, `held`), and Workbench shows `lease <holder|free> t<token>` in the approvals summary. The module's `withExtensionLedgerLease` helper runs one action under the lease and fails with a retryable `E_NOT_LEADER` problem when another host owns it.
Release-gate decisions can also require a quorum of writers to agree before anything is applied (D-N6dl). Configure it on the server as `extensionReleases.quorum: { writerId, quorum?, writers?, ttlMs? }` or on the upgrade surface as `releaseGateQuorum` (which may add `file`); it requires a release gate and its durable gate file, and the quorum document defaults to `<releaseGateFile>.quorum`. `writerId` identifies this node (`[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}`), `quorum` is 2..10 (default 2), `writers` lists 1..16 unique ids and must include `writerId` (default `[writerId]`) and `ttlMs` is the proposal deadline in 1000..604800000 ms (default 300000). With a quorum enabled, `POST /control/extensions/releases/approvals/:id/approve` and `.../reject` answer 409 `E_EXTENSION_RELEASE_QUORUM_REQUIRED`; instead propose with `POST /control/extensions/releases/quorum/proposals` `{ approvalId, decision, decidedBy?, reason? }` and vote with `POST /control/extensions/releases/quorum/proposals/:proposalId/vote` `{ decision: 'approve' | 'reject', reason? }` from each listed writer's node. The proposer's approve vote counts immediately; each writer has one vote per proposal; two approvals with `quorum: 2` commit the decision (applying it under the same freeze-window and reload rules as a direct decision) and advance the ledger revision, while reaching `quorum` rejections sets the proposal to `rejected`. Proposals whose `baseRevision` is behind the current revision become `stale` and expired proposals become `expired`; a vote that cannot commit (for example the approval already expired) fails without writing the plan. `GET /control/extensions/releases/quorum` returns the summary (`revision`, counts and the newest eight proposals without payloads or reasons), `releases().gate.quorumLedger` reports the same data and Workbench renders `quorum-ledger <writer> <quorum>w rev<revision> pending ... committed ... rejected ... expired ... stale ...` on the approvals panel.
Deleted managed freeze windows stay auditable and the release gate now reports its aggregated policy (D-N6dm). Deleting a window archives its full definition, creation/update history, `archivedAt` and optional `archivedBy`/`reason` in the same checkpoint (up to 128 entries, newest kept; schema 1 checkpoints still read with an empty archive), and `GET /control/extensions/releases/freeze-windows/archive` lists the history oldest first. Pass metadata on deletion with `DELETE /control/extensions/releases/freeze-windows/:windowId?archivedBy=<actor>&reason=<text>` (closed parameters; actor up to 64 characters, reason up to 256). `GET /control/extensions/releases/policy` returns the effective policy aggregated from the static policy, its conditional rules and enabled managed windows: the effective `actions`/`slots`/`quorum`/`ttlMs`/ `remindBeforeMs`/`escalations`, merged `freezeWindows`, summarized `rules`, `sources` counts (`policyWindows`, `ruleWindows`, `managedWindows`, `enabledManagedWindows`, `archivedWindows`, `rules`) and `frozenUntil`, the latest end among policy and managed freeze windows active at the request clock (rule-scoped windows stay per rule). `releases().gate.effectivePolicy` and `gate.archivedFreezeWindows` carry the same data, and Workbench renders `archive <count> (latest <id>) | effective <windows>w q<quorum> src <policy>+<rule>+<managed> frozen <duration|no>`.
Approval alarm streams now retain their replay window on disk and serve cursor pages (D-N6dn). The node journals every published alarm event to `extension-approval-alarms.jsonl` in its data directory, so after a restart `Last-Event-ID` resume still replays the retained tail and sequence numbers continue instead of restarting at one. A separate dashboard or Workbench process can catch up with `GET /control/extensions/lifecycle/approvals/alarms/replay?after=<seq>&limit=<n>`: it returns `{events, count, after, nextAfter, earliestSeq, latestSeq, more}` with the retained events above `after`, oldest first, at most `limit` (default 100, 1-1000); pass `nextAfter` as the next `after` while `more` is true, or keep the cursor when the page is empty. An `after` ahead of `latestSeq` answers an empty page and lets the client detect a reset through `latestSeq < after`. Unknown query keys or invalid values answer `400 E_VALIDATION_FAILED`; without lifecycle settings the route answers `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE`. Journal writes and compaction are best effort and never fail an alarm.
Alarm streams can also follow events produced by another process and filter what each subscriber receives (D-N6do). The node polls the shared `extension-approval-alarms.jsonl` journal every second by default and syncs it before serving the alarm replay and SSE routes, so a dashboard process attached to the same data directory can subscribe to live alarm events from the main gateway without polling the replay route itself. Embedders can tune the interval with the `approvalAlarmFollowIntervalMs` surface option (integer 20..60000 ms; it requires `approvalAlarmJournalFile`), call `approvalAlarmStream().syncFromJournal()` for a manual sync, `dispose()` to stop following, or pass `subscribe(listener, { types: ['alarm.delivered'] })` to receive only selected event types; one throwing subscriber never blocks alarm delivery or other subscribers.
Alarm events now expire after a bounded age, expired journal lines can be pruned and the retained window can be exported for audit (D-N6dp). The node keeps alarm events and their `extension-approval-alarms.jsonl` journal lines for 24 hours by default (`DEFAULT_EXTENSION_APPROVAL_ALARM_RETENTION_MS`); embedders can tune it with `approvalAlarmRetentionMs` on the lifecycle surface (integer 1000..2592000000 ms) or `retentionMs` on `ExtensionApprovalAlarmStream`/`ExtensionApprovalAlarmJournal`. Expired events disappear from replay, `Last-Event-ID` resume, `size` and `oldestSeq` immediately, while sequence numbering stays monotonic across restarts even when every retained event expired. `ExtensionApprovalAlarmJournal.prune()` rewrites the file without expired, duplicate or malformed lines using a temporary file and rename. `GET /control/extensions/lifecycle/approvals/alarms/export` downloads the retained synced window as CSV (`format=csv`, the default) or newline-delimited JSON (`format=ndjson`); `since` and `until` are inclusive epoch-millisecond bounds.
Approval alarms can now be replicated between nodes and share one gap-free sequence space (D-N6dq). Each node tags its alarm events with its node id as `origin` and, when the lifecycle surface is given a shared `approvalAlarmSequenceLedgerFile`, allocates each event sequence from a file-locked ledger keyed by that file so nodes sharing it never mint the same sequence number; restarting the ledger keeps counting upward across processes. A replicator polls peer replay routes (`GET /control/extensions/lifecycle/approvals/alarms/replay`) on a bounded page size and persists a per-source cursor in `cursorFile`, skipping events it already holds, rejecting conflicting payloads for an existing sequence on ingest and resetting its cursor when a peer sequence space resets. Configure it through `extensionAlarmFederation` on the node (`sequenceLedgerFile` and `replication` with `sources`, `cursorFile`, `intervalMs`, `limit`, `maxPages`), and inspect `GET /control/extensions/lifecycle/approvals/alarms/replication`, which reports the ledger snapshot (`next`, `allocations`) and each source's cursor, ingested count, pages, error and last report. Ingested events are de-duplicated by sequence and keep the originating node id, so replay, export and SSE on any replica present one merged, ordered stream.
Approval alarm events that leave the active journal can now be tiered into an immutable disk archive with automatic cleanup (D-N6dr). When the journal is pruned, events that aged out or fell outside the newest window are first archived under an archive directory as `alarm-archive-<firstSeq>-<lastSeq>.jsonl` segments (a schema header plus JSON Lines events), and only then removed from the active journal; background maintenance runs on a bounded interval (20..86400000 ms, 30 seconds by default) and also removes archive segments whose newest event is older than the archive retention (seven days by default) and abandoned `alarm-archive-*.tmp` files. If the archive write fails, active events stay in the journal and the run report records an `error` for the next retry. Configure it on the node through `extensionAlarmArchive` (`{ enabled?, retentionMs?, intervalMs? }`; the archive is enabled by default under `<dataDir>/extension-approval-alarm-archive` and `enabled: false` disables it), or on the lifecycle surface with `approvalAlarmArchiveDirectory`, `approvalAlarmArchiveRetentionMs` and `approvalAlarmMaintenanceIntervalMs`. Operate and inspect it with `GET /control/extensions/lifecycle/approvals/alarms/archive` (directory, retention, segments, totals and maintenance state), `GET /control/extensions/lifecycle/approvals/alarms/archive/events` (query keys `since`, `until`, `after`, `limit` with a `{events, count, more}` page) and `POST /control/extensions/lifecycle/approvals/alarms/archive/run` (runs one maintenance pass and answers `{report}`).

Alarm archive segments can be compressed and writers on different nodes can share one archive directory safely (D-N6ds). `extensionAlarmArchive` accepts `compression: 'gzip'` (the node default; `'none'` keeps plain `alarm-archive-<firstSeq>-<lastSeq>.jsonl` segments), `compressionLevel` (1..9, default 6), and the lifecycle surface accepts `approvalAlarmArchiveCompression`/`approvalAlarmArchiveCompressionLevel` (require `approvalAlarmArchiveDirectory`). Compressed segments are named `alarm-archive-<firstSeq>-<lastSeq>.jsonl.gz`; reads mix plain and gzip segments in one directory, tolerate corrupt gzip payloads and report each segment's `compressed` flag and on-disk `bytes`, and `GET /control/extensions/lifecycle/approvals/alarms/archive` reports the configured `compression`. Every archive append and prune holds a cross-process `.archive.lock` beside the segments, so two nodes maintaining the same directory never write a duplicate segment: the writer that waited re-scans after the first commits and skips sequences already archived. The lock honours `lockTimeoutMs` (default 2000, 1..60000) and `lockStaleMs` (default 10000, 1..600000) and fails with retryable `E_EXTENSION_ALARM_ARCHIVE_FAILED` when it cannot be acquired; maintenance reports record prune failures as `error` as well.
Alarm archive segments can now be encrypted at rest, rehydrated into the active stream by cursor and maintained with jittered exponential backoff (D-N6dz). Set `extensionAlarmArchive.encryptionKey` (a 32-byte `Uint8Array` or 64 hexadecimal characters; lifecycle surface `approvalAlarmArchiveEncryptionKey`) to write new segments as `alarm-archive-<firstSeq>-<lastSeq>.jsonl.enc` or `.jsonl.gz.enc` protected by AES-256-GCM with the segment name bound as authenticated data; existing plain or gzip segments stay readable in the same directory, and segments that cannot be authenticated (missing key, wrong key, tampered bytes or renamed file) are skipped. `GET /control/extensions/lifecycle/approvals/alarms/archive` now reports `encryption` (`'none'` or `'aes-256-gcm'`, `null` without an archive) and each segment carries `encrypted` and a SHA-256 `digest` of its stored bytes alongside `compressed` and `bytes`. Rehydrate archived events back into the active stream and journal with `POST /control/extensions/lifecycle/approvals/alarms/archive/rehydrate` using the same `since`/`until`/`after`/`limit` query keys as the archive events route: it answers `{scanned, rehydrated, more}`, delivers newly ingested events to live subscribers, is idempotent for events still retained in the active window and refuses with `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE` when no archive is configured. Maintenance timers are jittered and back off exponentially after failures: configure `extensionAlarmArchive.jitterRatio` (0..1, default 0.2) and `extensionAlarmArchive.backoffMaxMs` (default 300000; lifecycle surface `approvalAlarmMaintenanceJitterRatio` and `approvalAlarmMaintenanceBackoffMaxMs`). Each run is scheduled by a chained timer whose delay varies symmetrically by `jitterRatio`; after consecutive failed runs the delay doubles per failure, is capped at `max(intervalMs, backoffMaxMs)` and never drops below the interval, and a clean run resets the failure streak. The archive status `maintenance` object reports `{intervalMs, jitterRatio, backoffMaxMs, consecutiveFailures, nextRunAt, lastReport}`.

Object storage backends can now be registered and resolved from declarative locations (D-N6ea). Create an `ObjectStoreRegistry` from `@agentix-e/novadb-node`, register one entry per backend with `{name, package, schemes, priority, configEpoch, globalEpoch, backend}` (the backend implements the six `@agentix-e/db-node/backup` `IStorageBackend` methods), pass it through `NovaServerOptions.objectStoreRegistry`, and resolve locations with `POST /admin/storage/resolve` using `{"tier":"archive","location":"s3://novadb-archive/snapshots?region=us-east-1"}`. Accepted schemes are `s3`, `gs`, `azure`, `file`, `memory` and extension schemes of the form `x-name`; `file:///absolute/path` forbids a host and a root-only path, every other scheme requires a bucket, path segments may be percent-encoded but never contain `.`/`..`, encoded slashes, backslashes or control characters, and query keys are validated and sorted (`region` is also projected as a top-level field). `GET /admin/storage/backends` lists frozen descriptors sorted by name. `GET`/`POST` responses use the five-key envelope; refusals use `application/problem+json` with `E_LOCATION_MALFORMED`/`E_BUCKET_REQUIRED`/`E_SCHEME_UNKNOWN` (400), `E_NO_BACKEND` (503), `E_TIE_BROKEN`/`E_DUPLICATE_BACKEND`/`E_REGISTRY_FROZEN` (409) and `engineWriteDelta: 0`. The registry freezes on the first resolution even when it fails, so register every backend before serving the first resolve request; an exact tie on priority, `configEpoch` and `globalEpoch` selects nothing rather than the first entry. Tier declarations, per-table archive locations and snapshot execution are not wired yet.

Storage tiers are now declared through `storage.tiers[]` in the configuration file (D-N6eb). Each entry accepts `tier` (`hot`, `warm`, `cold` or `archive`), `location` (any declarative object store location accepted by the registry parser), an optional `backendPriority` list of `{package, priority, configEpoch, globalEpoch}` entries and an optional integer `objectStoreRequestBudget` (1..1024). Omitted budgets are derived from the host's available parallelism as half the parallelism clamped to 1..16. Explicit declarations replace the four built-in tiers (`file:///var/lib/novadb/<tier>`) and may name any non-empty subset; parsed tiers are returned in canonical `hot`, `warm`, `cold`, `archive` order. From code, build a `StorageTierCatalog` (or pass one through `NovaServerOptions.storageTiers`) and call `GET /admin/storage/tiers` to list `{tier, location, backendId, priority}` entries: each tier resolves through the object store registry with its own location and per-tier `backendPriority` overrides, which replace the matching package's registration values before ranking while unlisted packages keep their own. The first tier resolution freezes the registry, errors stay `E_NO_BACKEND` (503) and `E_TIE_BROKEN` (409) with `engineWriteDelta: 0`, and per-table archive locations, snapshot execution and tier migration are not wired yet.

A table overrides its archive target through `PATCH /tables/{table}` with an `archive` object (D-N6ec): `{"archive":{"location":"s3://novadb-archive/snapshots","backendPriority":[{"package":"@agentix-e/novadb-extension-aws","priority":100,"configEpoch":1,"globalEpoch":1}]}}`. `location` is parsed by the same declarative parser as storage tiers; `backendPriority` is optional and, when given, replaces the matching package's ranking values for this table's arbitration. The server resolves the backend through the object store registry for the `archive` tier and stores the selected backend as the read-only `archive.backendId` alongside the declaration; `GET /tables/{table}` echoes `{location, backendPriority?, backendId}` and `PATCH` with `{"archive":null}` clears the override so the table inherits the `archive` tier again. A client-supplied `archive.backendId` or unknown field is rejected with `E_VALIDATION_FAILED`; malformed locations, unsupported schemes and missing buckets stay `E_LOCATION_MALFORMED` / `E_SCHEME_UNKNOWN` / `E_BUCKET_REQUIRED`, and a tie or missing backend answers `409 E_TIE_BROKEN` / `503 E_NO_BACKEND` with `engineWriteDelta: 0` and leaves the table unchanged. Malformed declarations are rejected before arbitration, so they never freeze the registry; a valid override freezes it when resolved. Snapshot execution, physical recycle and tier migration are not wired yet.

Built-in object store backends now make the default storage configuration usable without injecting a registry (D-N6ee). Importing from `@agentix-e/novadb-node` gives `FileObjectStoreBackend`, `createBuiltinObjectStoreRegistrations`, `createDefaultObjectStoreRegistry`, the constants `MAX_OBJECT_STORE_KEY_LENGTH` (1024), `FILE_OBJECT_STORE_PARTIAL_SUFFIX` (`.partial`), `BUILTIN_OBJECT_STORE_PACKAGE` (`@agentix-e/novadb-node`), `BUILTIN_MEMORY_BACKEND_NAME` (`novadb-memory`), `BUILTIN_FILE_BACKEND_NAME` (`novadb-file`), `BUILTIN_OBJECT_STORE_PRIORITY` (0), `BUILTIN_OBJECT_STORE_CONFIG_EPOCH` (0), `BUILTIN_OBJECT_STORE_GLOBAL_EPOCH` (0), and the option types `FileObjectStoreOptions` (`root`) and `BuiltinObjectStoreOptions` (`fileRoot`). `FileObjectStoreBackend` (backend name `filesystem`) maps relative POSIX keys under its root (default `/`, so `file:///var/lib/novadb/archive` is `/var/lib/novadb/archive`), rejects absolute paths, backslashes, control characters, empty segments and `.`/`..` with `400 E_VALIDATION_FAILED`, stages uploads and downloads through a `.partial` sibling followed by rename, removes the staging file when a copy fails, lists only the directory named by the prefix while filtering keys, skipping `.partial` files and non-regular entries, reports write access with `health()`, and sums regular non-partial files for `getUsageBytes()`. The memory backend wraps `InMemoryStorageBackend` (`in-memory`) as `novadb-memory`. Built-ins register with priority 0 and zero epochs, so an extension backend with a positive priority or epoch wins arbitration. `createNovaServer` uses `createDefaultObjectStoreRegistry()` when `objectStoreRegistry` is omitted; pass your own registry to replace the built-ins. `s3`, `gs`, `azure` and `x-*` schemes remain fail-closed (`503 E_NO_BACKEND`). Built-in cloud protocol clients, snapshot compression or encryption and tier migration execution are not wired yet.

An S3-compatible protocol backend is now available through `@agentix-e/novadb-node` (D-N6ef). `S3ObjectStoreBackend` implements the six storage methods over signed HTTP requests and `createS3ObjectStoreRegistration` wraps one as a registry registration with defaults `name: 'novadb-s3'`, `package: '@agentix-e/novadb-node'`, `schemes: ['s3']` and zero priority, configEpoch and globalEpoch. Build the backend with `{bucket, credentials, endpoint?, region?, addressing?, requestBudget?, requestTimeoutMs?, maxAttempts?, retryBaseDelayMs?, retryMaxDelayMs?, tlsCa?}`: `endpoint` defaults to `https://s3.<region>.amazonaws.com` and must be an `http` or `https` origin without credentials, query, fragment or path; `addressing` is `path` (default) or `virtual`; `credentials` is either static `{accessKeyId, secretAccessKey, sessionToken?}` or a function invoked for every attempt; `tlsCa` supplies a PEM CA for private HTTPS endpoints. Ranges are `requestBudget` 1..1024 (default 4), `requestTimeoutMs` 1..600000 (default 30000), `maxAttempts` 1..8 (default 3), `retryBaseDelayMs` and `retryMaxDelayMs` 0..60000 (defaults 100 and 5000, base must not exceed max), and invalid options, keys, prefixes or credentials fail with `400 E_VALIDATION_FAILED`. Every request carries an AWS Signature Version 4 `Authorization` header, `x-amz-date` and `x-amz-content-sha256` (plus `x-amz-security-token` when a session token is present); uploads hash the regular source file and stream it, downloads write `<dest>.partial` and rename, listings page `ListObjectsV2` (`list-type=2`, `max-keys=1000`, optional `prefix` and `continuation-token`), `DELETE` treats `404` as success, `health()` sends a single `HEAD` bucket probe and returns `{ok, message}` instead of throwing, and `getUsageBytes()` sums listed sizes. Retryable responses (`408`, `429`, `5xx`) and transport failures retry up to `maxAttempts` using `Retry-After` seconds or exponential backoff capped by `retryMaxDelayMs`, timeouts surface as `ETIMEDOUT`, and `requestBudget` caps concurrent in-flight attempts; final failures raise `S3ObjectStoreError` with `status` (`null` for transport failures) and `code`. Register the backend by composing it with the built-ins, for example `new ObjectStoreRegistry([...createBuiltinObjectStoreRegistrations(), createS3ObjectStoreRegistration({bucket: 'novadb-archive', endpoint: 'http://127.0.0.1:9000', credentials: {accessKeyId: '...', secretAccessKey: '...'}})])`, and pass the registry as `objectStoreRegistry`; the default registry still leaves `s3` fail-closed with `503 E_NO_BACKEND`, and snapshot routes wrap backend failures into the existing `E_SNAPSHOT_WRITE_FAILED` (502), `E_SNAPSHOT_READ_FAILED` (502) and `E_SNAPSHOT_RECYCLE_FAILED` (502) problems while `S3ObjectStoreError.status` and `.code` remain available to direct callers. GCS/Azure protocol backends, multipart upload, snapshot compression or encryption and tier migration execution are not wired yet.

A GCS-compatible protocol backend is now available through `@agentix-e/novadb-node` (D-N6eg). `GcsObjectStoreBackend` implements the six storage methods over the Google Cloud Storage JSON API and `createGcsObjectStoreRegistration` wraps one as a registry registration with defaults `name: 'novadb-gcs'`, `package: '@agentix-e/novadb-node'`, `schemes: ['gs']` and zero priority, configEpoch and globalEpoch. Build the backend with `{bucket, credentials, endpoint?, requestBudget?, requestTimeoutMs?, maxAttempts?, retryBaseDelayMs?, retryMaxDelayMs?, tlsCa?}`: `endpoint` defaults to `https://storage.googleapis.com` and must be an `http` or `https` origin without credentials, query, fragment or path; `credentials` is either static `{accessToken}` or a function invoked for every attempt; `tlsCa` supplies a PEM CA for private HTTPS endpoints. Ranges are `requestBudget` 1..1024 (default 4), `requestTimeoutMs` 1..600000 (default 30000), `maxAttempts` 1..8 (default 3), `retryBaseDelayMs` and `retryMaxDelayMs` 0..60000 (defaults 100 and 5000, base must not exceed max), and invalid options, keys, prefixes or credentials fail with `400 E_VALIDATION_FAILED`. Every request carries `Authorization: Bearer <accessToken>` and `accept: application/json`; uploads `POST /upload/storage/v1/b/<bucket>/o?uploadType=media&name=<encoded key>` stream a regular source file, downloads `GET /storage/v1/b/<bucket>/o/<encoded key>?alt=media` write `<dest>.partial` and rename, listings page `GET /storage/v1/b/<bucket>/o` with `maxResults=1000`, optional `prefix` and `pageToken`, decoding JSON `items` with decimal string or numeric int64 sizes and `nextPageToken`, `DELETE` treats `404` as success, `health()` sends a single bucket metadata `GET` and returns `{ok, message}` instead of throwing, and `getUsageBytes()` sums listed sizes. Retryable responses (`408`, `429`, `5xx`) and transport failures retry up to `maxAttempts` using integer-second `Retry-After` or exponential backoff capped by `retryMaxDelayMs`, timeouts surface as `ETIMEDOUT`, and `requestBudget` caps concurrent in-flight attempts; final failures raise `GcsObjectStoreError` with `status` (`null` for transport failures) and `code`. Register the backend by composing it with the built-ins, for example `new ObjectStoreRegistry([...createBuiltinObjectStoreRegistrations(), createGcsObjectStoreRegistration({bucket: 'novadb-archive', endpoint: 'http://127.0.0.1:4443', credentials: {accessToken: '...'}})])`, and pass the registry as `objectStoreRegistry`; the default registry still leaves `gs` fail-closed with `503 E_NO_BACKEND`, and snapshot routes wrap backend failures into the existing `E_SNAPSHOT_WRITE_FAILED` (502), `E_SNAPSHOT_READ_FAILED` (502) and `E_SNAPSHOT_RECYCLE_FAILED` (502) problems while `GcsObjectStoreError.status` and `.code` remain available to direct callers. Azure protocol backends, multipart upload, conditional writes, snapshot compression or encryption and tier migration execution are not wired yet.

An Azure Blob-compatible protocol backend is now available through `@agentix-e/novadb-node` (D-N6eh). `AzureObjectStoreBackend` implements the six storage methods over Shared Key signed Blob REST requests and `createAzureObjectStoreRegistration` wraps one as a registry registration with defaults `name: 'novadb-azure'`, `package: '@agentix-e/novadb-node'`, `schemes: ['azure']` and zero priority, configEpoch and globalEpoch. Build the backend with `{account, container, credentials, endpoint?, requestBudget?, requestTimeoutMs?, maxAttempts?, retryBaseDelayMs?, retryMaxDelayMs?, tlsCa?}` where `credentials` is `{accountKey}` (base64) or a provider invoked for every attempt, `endpoint` defaults to `https://<account>.blob.core.windows.net` and `tlsCa` trusts a private HTTPS CA. Requests carry `x-ms-date`, `x-ms-version: 2021-12-02` and `Authorization: SharedKey <account>:<signature>`; uploads use `PUT` with `x-ms-blob-type: BlockBlob`, downloads use `GET` into `<dest>.partial` then rename, `list(prefix)` follows container `comp=list` pages with `marker` and `maxresults=1000`, `delete` is idempotent on `404`, `health()` performs one container metadata `GET` and `getUsageBytes()` sums listed sizes. Inject the registration through `NovaServerOptions.objectStoreRegistry` with a tier location such as `azure://<account>/snapshots` or a table `archive.location`, then use the existing `GET /admin/storage/backends`, `GET /admin/storage/tiers`, `GET /admin/storage/resolve` and `/snapshots*` routes; backend failures surface as the existing `E_SNAPSHOT_*` problems. `408`, `429` and `5xx` responses and whitelisted transport failures retry up to `maxAttempts` with `Retry-After` or capped exponential backoff, while the default registry continues to answer `503 E_NO_BACKEND` for `azure` until a registration is supplied.

Archive snapshots can now be compressed and encrypted at rest through the server-level `snapshotCodec` option (D-N6ei): `createNovaServer(config, { snapshotCodec: { compression: 'gzip', encryption: 'aes-256-gcm', encryptionKey: '<base64 32-byte key>' } })`. `compression` accepts `identity` (default) or `gzip`; `encryption` accepts `none` (default) or `aes-256-gcm`; `encryptionKey` must be a canonical base64 32-byte key and is accepted only when encryption is enabled. Each chunk is gzip-compressed and then encrypted with its own random 12-byte IV and 16-byte GCM tag bound to the snapshot id and chunk index. `GET /snapshots/{id}` echoes `compression` and `encryption` and each encrypted chunk's `iv` and `tag`; `POST /snapshots` stores only encoded chunk bytes, so descriptor `bytes`, chunk `bytes` and chunk `sha256` describe the stored object. Restore follows the descriptor metadata, so an encrypted snapshot needs the same key on the restoring node (`409 E_SNAPSHOT_KEY_UNAVAILABLE` without a key, `409 E_SNAPSHOT_CORRUPT` for a wrong key, tampered ciphertext, decompression failure or an oversized decompressed document), while gzip-only and legacy uncompressed snapshots restore regardless of the server's current `snapshotCodec`. Snapshot metadata is written with schema 2 and legacy schema 1 files are still accepted; encryption keys never appear in `storage-snapshots.json`.

Archive snapshots are now content-addressed, deduplicated and chained (D-N6ej). `POST /snapshots` accepts two optional fields beside `table` and `lsn`: `chunking` (`"cdc"` default or `"fixed"`) and `parentSnapshotId` (a snapshot id or `null`). With `chunking: "cdc"` (or with neither `chunking` nor `chunks`) the server cuts the canonical document at content-defined boundaries, so a small table edit keeps most chunks identical and they are not uploaded again; `chunking: "fixed"` keeps the previous balanced split and requires `chunks` in 1..64 (sending `chunks` with `cdc` is `400 E_VALIDATION_FAILED`). Chunks are stored under content keys `<archive prefix>/objects/<sha256>` and a chunk whose object is already referenced by any snapshot (or already uploaded earlier in the request) is reused rather than uploaded. The response adds `chunking`, `parentSnapshotId`, `chunks`, `uploadedChunks`, `reusedChunks` and `bytes`; the descriptor on `GET /snapshots/{id}` records `chunking`, `parentSnapshotId` and `reusedChunks`. When `parentSnapshotId` is omitted the new snapshot chains to the latest active snapshot of the same table; `null` starts a new chain and an explicit id must name an active snapshot of the same table, otherwise the route answers `409 E_SNAPSHOT_PARENT_INVALID`. A content-addressed object is recycled only when the last snapshot referencing it expires: `POST /snapshots/recycle` deletes an object once, keeps objects shared with active or tombstoned snapshots, and deletes tombstones whose objects are still referenced without removing those objects. Snapshot metadata is schema 3 and schema 1 and 2 files still load; existing snapshot keys remain readable and are never rewritten.

Archive snapshots can now be listed, locked against deletion and verified (D-N6ek). `GET /snapshots` returns the caller tenant's active snapshots ordered by sequence in `results.snapshots`. `POST /snapshots/{id}/lock` with `{ "seconds": <integer 1..315360000> }` sets or extends an immutability window and returns `{ snapshotId, lockedUntil, extended }`; the deadline is the later of the existing lock and `now + seconds`, so a shorter request keeps the current deadline and answers `extended: false`, and the descriptor carries `lockedUntil` (`null` when unlocked). While a lock is active, `DELETE /snapshots/{id}` answers `409 E_SNAPSHOT_LOCKED`; once the deadline passes the snapshot can be tombstoned and recycled as before. `POST /snapshots/{id}/verify` performs a full integrity scrub: it downloads every chunk, checks its size and SHA-256, decodes the codec metadata, parses the canonical document and confirms identity and key schema against the descriptor without writing to the table, answering `{ snapshotId, table, lsn, revision, chunks, bytes, entries, verified: true }`; a corrupt chunk answers `409 E_SNAPSHOT_CORRUPT`, a missing or failed download `502 E_SNAPSHOT_READ_FAILED` and an encrypted snapshot without a configured key `409 E_SNAPSHOT_KEY_UNAVAILABLE`.
Multipart resumable uploads are available through `/admin/storage/uploads` (D-N6el). Start a session with `POST /admin/storage/uploads` and the closed body `{ "backendId", "key", "partCount"?, "bytes"?, "sha256"?, "ifMatch"?, "ifNoneMatch"? }`; `partCount` is 1..1000, `bytes` 1..67108864, `sha256` a lowercase hex digest, `ifMatch` a quoted `"<sha256>"` ETag and `ifMatch` with `ifNoneMatch` is refused. The response is the session view with `uploadId`, `missingParts`, `receivedParts`, `receivedBytes`, `ready` and `expiresAt`; `GET /admin/storage/uploads` lists your tenant's sessions and `GET /admin/storage/uploads/{id}` returns one. Upload each part with `PUT /admin/storage/uploads/{id}/parts/{part}` using `Content-Type: application/octet-stream` and the `x-nova-part-sha256` header holding the lowercase SHA-256 of that part body (non-empty, at most 8 MiB); part numbers are 1..1000 and must not exceed the declared `partCount`. A part whose bytes and checksum match the recorded part answers `stored: false` without writing again, so retries are idempotent, and a different body replaces the part. Parts may arrive out of order; after a restart the status view still lists what was received and `missingParts` tells you what to resume. `POST /admin/storage/uploads/{id}/complete` with an empty object body requires contiguous parts 1..N, re-verifies every staged part, assembles them in order, verifies the optional `bytes` and `sha256`, enforces the ETag precondition against the current target content (strong ETag `"<sha256>"`; mismatch answers `412 E_PRECONDITION_FAILED` with `currentEtag`), writes the object under `key`, deletes staged parts and returns `{ uploadId, backendId, key, etag, bytes, sha256, parts, stagedDeleted }`. `DELETE /admin/storage/uploads/{id}` aborts and removes staged parts (`502 E_UPLOAD_CLEANUP_FAILED` keeps the session for retry), and `POST /admin/storage/uploads/recycle` cleans expired sessions (lifetime configured by `storageUploads.sessionTtlMs`, default 24 hours; expired sessions answer `410 E_UPLOAD_EXPIRED`). Wrong media types answer `415 E_UPLOAD_UNSUPPORTED_MEDIA`, checksum or declared-size mismatches `409 E_UPLOAD_CHECKSUM_MISMATCH`, missing parts `409 E_UPLOAD_INCOMPLETE`, missing staged objects or backend reads `502 E_UPLOAD_READ_FAILED`, backend writes `502 E_UPLOAD_WRITE_FAILED`, unregistered backends `503 E_UPLOAD_BACKEND_UNAVAILABLE` and size violations `413 E_UPLOAD_TOO_LARGE`.

Scheduled snapshots, retention and point-in-time recovery are available through `/snapshots` routes (D-N6em). Create a schedule with `POST /snapshots/schedules` and the closed body `{ "table", "intervalSeconds", "retention": { "keepLast", "maxAgeSeconds"? } }`: `intervalSeconds` is 1..31536000, `keepLast` is 1..256 and `maxAgeSeconds` when present is 1..315360000; the table must exist. The response and `GET /snapshots/schedules` / `GET /snapshots/schedules/{id}` expose `scheduleId` (`c<number>`), `nextRunAt`, `lastRunAt`, `lastSnapshotId`, `lastStatus` (`pending`, `captured`, `failed`) and `lastError`. Due schedules run on the background timer configured by `snapshotSchedules.autoTickMs` (default 30 seconds, `null` disables) or on demand with `POST /snapshots/schedules/tick` (empty body, caller tenant only) and `POST /snapshots/schedules/{id}/run`; each successful run captures a snapshot at the applied LSN and then tombstones older snapshots beyond `keepLast` or older than `maxAgeSeconds` (if declared), never overriding an active `lockedUntil` lock and reporting such snapshots under `skippedLocked`; failed runs answer with a run result `{ scheduleId, table, status, snapshotId, retention, error, nextRunAt }` and keep the schedule for retry on the next interval. `DELETE /snapshots/schedules/{id}` removes a schedule. `POST /snapshots/retention` with `{ "table", "retention": { "keepLast", "maxAgeSeconds"? } }` applies the same policy ad hoc and returns `{ table, deleted, skippedLocked }`; deleted snapshots are tombstoned and physically recycled by `POST /snapshots/recycle`. `POST /snapshots/{id}/restore` accepts an empty body or `{ "targetLsn": <non-negative integer> }`; a target must lie within the snapshot LSN and the current applied LSN, and restores the snapshot rows with WAL `PUT_ITEM` and `DELETE_ITEM` mutations for that table replayed in LSN order up to the target; the response includes `targetLsn` and `replayedRecords`. Malformed bodies answer `400 E_VALIDATION_FAILED`, invalid targets `409 E_SNAPSHOT_PITR_TARGET_INVALID`, missing snapshots or schedules `404 E_NOT_FOUND` and unreadable WAL `502 E_SNAPSHOT_READ_FAILED`. Schedule state persists in `dataDir/snapshot-schedules.json` with mode `0600`; a corrupt state file answers `500 E_SNAPSHOT_SCHEDULE_STATE_CORRUPT` and a full catalog `409 E_SNAPSHOT_SCHEDULE_LIMIT`.

Snapshot operations can require human approval before execution (D-N6en). Configure `createNovaServer` with `snapshotApprovals: { operations?: ['restore' | 'delete' | 'recycle'], ttlMs?, approvers?, forbidSelfApproval?, now? }`; when `operations` is omitted or empty, nothing is gated and the routes behave as before. For every gated operation the request is validated first (closed body, active snapshot, immutable lock, point-in-time target), then answered `202` with `results.approval` in state `pending` instead of being executed. Inspect requests with `GET /snapshots/approvals?state=&limit=` (state `all`, `pending`, `completed`, `failed`, `rejected` or `expired`; `limit` 1..128 returns the most recent N records in identifier order) and `GET /snapshots/approvals/{id}`, both scoped to the caller tenant. Settle a pending request with `POST /snapshots/approvals/{id}/approve` or `POST /snapshots/approvals/{id}/reject` and an empty body or `{ "reason": "..." }` (1..512 characters). Approving executes the original operation once through an in-process serialized queue and answers `200` with the closed record: state `completed` with `result` (`restore` reports `{ applied, restoredTier: "hot", targetLsn, replayedRecords }`, `delete` reports `{ applied, physicalRecycle: false }` and `recycle` reports `{ recycled, failed }`), or state `failed` with `error: { code, message }` when execution failed (for example `E_SNAPSHOT_READ_FAILED` or `E_SNAPSHOT_LOCKED`); rejecting records state `rejected` with `decidedBy`, `decidedAt` and the optional reason. A pending request past `expiresAt` (default TTL 24 hours; `ttlMs: null` disables expiry) is projected as `expired` and can no longer be settled. Deciding answers `404 E_NOT_FOUND` for missing or foreign approvals, `409 E_SNAPSHOT_APPROVAL_STATE` when the request is no longer pending, `403 E_SNAPSHOT_APPROVAL_FORBIDDEN` when the actor is not in the configured `approvers` allowlist or self-approval is forbidden and the actor requested it, and `400 E_VALIDATION_FAILED` for malformed bodies or query parameters. Approval state persists in `dataDir/snapshot-approvals.json` with mode `0600` (schema 1, at most 128 records; a full catalog evicts its oldest settled or expired record, and refuses new pending requests only when all records are pending with `409 E_SNAPSHOT_APPROVAL_LIMIT`); a corrupt file answers `500 E_SNAPSHOT_APPROVAL_STORE_CORRUPT` at startup and a failed write answers `500 E_SNAPSHOT_APPROVAL_STORE_FAILED` with the in-memory change rolled back. `x-nova-principal` identifies the requester and the decider.

The Workbench reference page at `/workbench/ui/` includes a Storage section (D-N6eo). It loads automatically and with `Refresh storage`, using the current Tenant field as `x-nova-tenant`: active snapshots with table, LSN, bytes, chunk count, compression, encryption, creation time and lock expiry; retention schedules with interval, `keepLast`, optional `maxAgeSeconds`, next run and last status; registered storage backends with package, schemes and priority; and all snapshot operation approvals with their state, requester, expiry, decider, reason and error. For a pending approval, fill `Decision reason (optional)` (at most 512 characters) and, when the node configures an approver allowlist or forbids self-approval, `Approver principal (optional)` with an allowed actor; then press Approve or Reject. The panel sends the decision to `POST /snapshots/approvals/{id}/approve` or `/reject`; an approved operation executes once and the panel refreshes, an error such as `E_SNAPSHOT_APPROVAL_FORBIDDEN` is shown in the storage alert region and the approval remains pending. Creating snapshots, schedules, locks and retention policies, and restoring snapshots, remain available through their `/snapshots` REST routes described above.

The Storage panel can also start snapshot operations (D-N6ep). Choose an action in `Run storage action`: `capture` requires a Table and snapshots it at the applied LSN with one chunk; `restore` requires a Snapshot and optionally a Target LSN (omit it to restore the snapshot verbatim); `lock` requires a Snapshot and Lock seconds; `create-schedule` requires a Table, Interval seconds and Keep last plus an optional Max age seconds; `apply-retention` requires a Table and Keep last plus an optional Max age seconds; `tick-schedules` runs due schedules; `recycle` removes expired tombstones. All actions use the current Tenant field as `x-nova-tenant`, refresh the panel afterwards and report failures in the alert region. When `snapshotApprovals` gates an action, the server answers `202` and the panel shows `Approval requested: <id>.`; approve or reject it from the approvals list below. Use the Approval state selector to filter `GET /snapshots/approvals` to `all`, `pending`, `completed`, `failed`, `rejected` or `expired` within the latest 50 matched records.
Snapshot approvals can require several distinct approvers and notify an external endpoint (D-N6eq). Start the server with `snapshotApprovals: {operations: ["delete"], approvers: ["ops@acme", "lead@acme"], forbidSelfApproval: true, requiredApprovals: 2, notify: {url: "https://hooks.example.com/approvals", secret: "<secret>", timeoutMs: 2000, maxAttempts: 3}}`. With `requiredApprovals` of 2, the first allowed approver's `POST /snapshots/approvals/:id/approve` returns `200` with a still-`pending` record whose `votes` list has one entry, and the operation has not run; repeating the same approver returns `409 E_SNAPSHOT_APPROVAL_STATE` (`context.actor`) without changing the snapshot; the second distinct approver's call executes the operation and settles the record as `completed` or `failed` with both votes retained. `POST .../reject` settles as `rejected` immediately regardless of votes already cast. Each response from a gated route (`202`) or a decision route (`200`) carries `results.notification`, which is `null` when `notify` is unset or otherwise reports `{event, delivered, attempts, status, error}`. The webhook receives the canonical JSON body `{schema: 1, event, approval}` with headers `x-nova-event`, `x-nova-delivery` (SHA-256 of `<event>\n<body>`) and, when a `secret` is set, `x-nova-signature: sha256=<hex HMAC-SHA256 of the body>`. Delivery failures are retried up to `maxAttempts` and reported but never undo the decision. The Workbench Storage panel shows `approvals <votes>/<required> (<principals>)` in each approval row and reports a partial vote as `Approval recorded: <id> (<votes> of <required> approvals).`; use the `Approver principal` field to change which actor votes.

Snapshot approvals can be swept for expiry, reminded once before the deadline and searched in the browser (D-N6er). Configure `snapshotApprovals: { ttlMs: 86400000, remindBeforeMs: 3600000 }` so a pending request that enters the last hour of its change window is reminded once; `remindBeforeMs` must be `null` or an integer in 1000..604800000, requires a bounded `ttlMs` and must not exceed it, and invalid values raise `ConfigError`. `POST /snapshots/approvals/sweep` takes an empty body, is tenant-scoped through `x-nova-tenant`, runs through the serialized approval queue and answers `200` with `results: {expired, reminders, notifications}`: `expired` lists the identifiers that became persistently `expired`, `reminders` lists the identifiers stamped with `remindedAt` for the first time, and `notifications` carries the mirrored `expired` and `reminder` webhook outcomes (`null` entries when no webhook is configured). Sweeping again is a no-op with empty lists and no ledger write, expired records can no longer be approved or rejected (`409 E_SNAPSHOT_APPROVAL_STATE`), and the ledger is schema 3 while schema 1 and schema 2 files still load. `GET /snapshots/approvals` now also accepts `operation` (`restore`, `delete`, `recycle`), `q` (1..128 characters, case-insensitive substring over approval id, operation, snapshot, requester, decider, reason and vote principals and reasons) and `before` (an approval identifier that limits the page to older records), and answers `results: {approvals, nextBefore}` where `nextBefore` is the cursor for the next older page or `null`; `limit` still returns the most recent N matched records in identifier order. Invalid filter values answer `400 E_VALIDATION_FAILED`. In the Workbench Storage panel, choose `Approval operation`, type in `Search approvals` and leave the field to reload, press `Sweep approvals` to expire or remind (reported as `Approval sweep completed: N expired, M reminded.`), and press `Load older approvals` (disabled when no older page exists) to prepend the next older page.

Approval webhook deliveries can be queued in a durable outbox with retries and dead-letter replay (D-N6es). Configure `snapshotApprovals: { notify: { url }, outbox: { maxAttempts: 5, retryBaseMs: 1000, retryMaxDelayMs: 60000 } }`; `outbox` requires `notify`, `maxAttempts` is 1..10, `retryBaseMs` is 10..300000 and `retryMaxDelayMs` is between `retryBaseMs` and 3600000. Every approval event (`requested`, `voted`, `completed`, `failed`, `rejected`, `reminder`, `expired`) is persisted to `dataDir/snapshot-approval-outbox.json` with its exact payload and delivery digest before the first attempt, then delivered once immediately; a failed attempt schedules the next try after `min(retryMaxDelayMs, retryBaseMs * 2^(attempts-1))` and the entry becomes `dead` when the attempt budget is spent. List deliveries with `GET /snapshots/approvals/outbox?state=&limit=&before=` (`state` `all`, `pending`, `delivered` or `dead`; `limit` 1..256; `before` a `d<n>` delivery id; response `{deliveries, nextBefore}`), retry due entries with `POST /snapshots/approvals/outbox/flush` (empty body, response `{attempted, delivered, retried, dead}`), and re-deliver a `dead` or `delivered` entry with `POST /snapshots/approvals/outbox/{id}/replay` (empty body, response `{delivery, notification}`; a pending delivery answers `409 E_SNAPSHOT_APPROVAL_OUTBOX_STATE`). All three routes are tenant-scoped; invalid filters answer `400 E_VALIDATION_FAILED`, unknown or foreign deliveries `404 E_NOT_FOUND`, a corrupt outbox file `500 E_SNAPSHOT_APPROVAL_OUTBOX_STORE_CORRUPT` at startup and a failed write `500 E_SNAPSHOT_APPROVAL_OUTBOX_STORE_FAILED` (the change is rolled back; the approval response still succeeds and its `notification` reports `delivered: false`). The Workbench Storage section shows deliveries under `Approval deliveries` with a state filter (`#storage-outbox-state`), `Flush deliveries` (`#storage-outbox-flush`), `Load older deliveries` (`#storage-outbox-older`, disabled when no older page exists) and a `Replay` button on each `dead` or `delivered` entry, reporting `Delivery flush completed: <delivered> delivered, <retried> retried, <dead> dead.` and `Delivery replayed: <id> is <state>.`. Retries run only when flushed; there is no background timer.

Approval webhook deliveries can also be retried on a background schedule and with jitter (D-N6et). Add `autoFlushMs` (50..3600000) and/or `retryJitterPercent` (0..50) to `snapshotApprovals.outbox`; with `notify` and `outbox` configured, an `autoFlushMs` interval runs every due delivery across tenants through the approval queue and is stopped when the server closes. Each failed attempt now waits `min(retryMaxDelayMs, base + floor(base * retryJitterPercent * sample / 100))` where `base = min(retryMaxDelayMs, retryBaseMs * 2^(attempts-1))` and `sample` is drawn from an injectable `random` source (default `Math.random`; a value outside `[0, 1)` answers `400 E_VALIDATION_FAILED`), so a zero jitter ratio keeps the exact previous backoff. Inspect the scheduler with `GET /snapshots/approvals/outbox/scheduler` (no query keys), which answers `{autoFlushMs, runs, lastRunAt, lastResult, lastError}`; without an outbox runtime it answers `{autoFlushMs: null, runs: 0, lastRunAt: null, lastResult: null, lastError: null}`. A failed scheduled flush records `lastError` and keeps approvals and manual `flush`/`replay` working. The Workbench Approval deliveries panel shows the scheduler state beside the list: `Auto flush: disabled.` or `Auto flush: every <ms> ms | runs <n> | last <iso> | <d> delivered, <r> retried, <x> dead` with an optional ` | error <message>` suffix.

Approval webhook notifications can be sent to several endpoints and an unhealthy endpoint can be tripped off with a circuit breaker (D-N6eu). Configure `snapshotApprovals: { notify: { timeoutMs: 2000, maxAttempts: 1, endpoints: [{ id: "ops", url: "https://ops.example.com/hook", secret: "<secret>", events: ["requested", "completed"] }, { id: "audit", url: "https://audit.example.com/hook" }] }, outbox: { breakerFailureThreshold: 3, breakerCooldownMs: 30000 } }`; endpoint `id` values are lowercase slugs starting with a letter, `events` defaults to every approval event, `timeoutMs` inherits the top-level timeout, and `url`/`secret` must not be combined with `endpoints`. Each event is queued once per subscribed endpoint, so `GET /snapshots/approvals/outbox` lists deliveries with their `endpointId`. A failed attempt counts toward the endpoint's breaker: reaching `breakerFailureThreshold` (1..10) opens it until `now + breakerCooldownMs` (100..3600000 ms), entries for an open or unconfigured endpoint are skipped by flush without spending attempts, the next flush after the cooldown probes the endpoint once (a failure reopens the breaker, a success clears it), and replaying a delivery whose endpoint is no longer configured answers `400 E_VALIDATION_FAILED`. `GET /snapshots/approvals/outbox/scheduler` also reports `breakers`, one `{endpointId, consecutiveFailures, openUntil, blocked}` entry per configured endpoint (`[]` when no outbox runtime exists). The Workbench Approval deliveries panel shows them as `Breakers: none.`, `Breakers: unavailable.` or a `|`-separated list of `<id>: healthy`, `<id>: closed (<n> consecutive failures)` and `<id>: open until <iso> (<n> consecutive failures)`.

Outbox delivery attempts are claimed in flight and delivery health is observable per tenant (D-N6ev). Overlapping flushes, replays and immediate notifications never send the same pending delivery twice: an in-flight delivery is skipped by any other flush until its attempt settles, and a flush that still holds a stale due snapshot skips an entry whose retry was already rescheduled. `GET /snapshots/approvals/outbox/metrics` reports `{total, pending, delivered, dead, due, inFlight, latency, oldestPendingAgeMs}` for the request tenant: `due` counts pending deliveries whose retry time has arrived, `inFlight` counts deliveries currently being sent, `latency` is `{minMs, maxMs, averageMs}` across delivered entries (`null` before the first delivery) and `oldestPendingAgeMs` is the age of the oldest pending delivery (`null` without pending entries). `GET /snapshots/approvals/outbox/scheduler` additionally reports `running` (a scheduled flush is currently active) and `inFlight` (claimed delivery identifiers); a timer tick that fires while the previous scheduled flush is still running is skipped rather than queued, so a slow endpoint never builds an unbounded run backlog. The Workbench Approval deliveries panel shows `Metrics: unavailable.` or `Metrics: <pending> pending, <due> due, <in flight> in flight, <delivered> delivered, <dead> dead` with optional `| latency avg <ms> ms (min <ms>, max <ms>)` and `| oldest pending <ms> ms`.

Approval webhook delivery no longer blocks the approval ledger and respects a per-endpoint concurrency budget with expiring claims (D-N6ew). Approval events are written to the durable outbox while the approval ledger is locked, and the network attempt runs after the lock is released, so a slow or saturated webhook never delays other approve, reject, sweep, flush or replay requests. `snapshotApprovals.notify.maxConcurrent` (default 4, range 1..32) sets the default number of concurrent in-flight deliveries per endpoint and `endpoints[].maxConcurrent` overrides it for one endpoint; `snapshotApprovals.outbox.claimLeaseMs` (default 60000 ms, range 1000..3600000) is how long an in-flight claim stays reserved before it expires. A delivery whose endpoint circuit breaker is open, whose endpoint already holds its concurrency limit or that is already in flight stays pending with `attempts: 0` and a notification error such as `endpoint <id> concurrency limit reached` or `delivery <id> is already in flight`; `POST /snapshots/approvals/outbox/flush` skips such deliveries without counting them as attempted, and `POST /snapshots/approvals/outbox/:id/replay` follows the same rules. `GET /snapshots/approvals/outbox/scheduler` reports `concurrency` as one `{endpointId, maxConcurrent, inFlight}` object per configured endpoint, and the Workbench Approval deliveries panel shows `Concurrency: unavailable.`, `Concurrency: none.` or entries such as `audit 0/2 | ops 2/4`.

Approval decisions can require signed inbound callbacks (D-N6ex). Configure `snapshotApprovals.callback` with a shared `secret` (16..256 characters) and an optional `maxSkewMs` (default 300000 ms, range 1000..3600000) to make `POST /snapshots/approvals/:id/approve` and `POST /snapshots/approvals/:id/reject` require two headers: `x-nova-callback-timestamp` carrying the epoch-millisecond timestamp and `x-nova-callback-signature` carrying `sha256=<hex>`, the HMAC-SHA256 of the canonical JSON of `{action, approvalId, principal, reason, tenant, timestamp}` under the shared secret. Sign with `signSnapshotApprovalCallback(secret, {...})` from `@agentix-e/novadb-node` or reproduce the canonical JSON in the caller. Missing or malformed headers answer `401 E_SNAPSHOT_APPROVAL_CALLBACK_INVALID`, timestamps further than `maxSkewMs` from the server clock answer `401 E_SNAPSHOT_APPROVAL_CALLBACK_EXPIRED`, and a signature that does not match the request (including one replayed under another principal, action, reason or approval) answers `401 E_SNAPSHOT_APPROVAL_CALLBACK_INVALID`; a decision that already settled still answers `409 E_SNAPSHOT_APPROVAL_STATE`. `GET /snapshots/approvals/callback` returns `{enabled, maxSkewMs}` and the Workbench shows `Callback verification: disabled.` or `Callback verification: enabled (max skew <ms> ms).`.

Approval deliveries can be prioritized and given a deadline (D-N6ey). Set `snapshotApprovals.outbox.deliveryTtlMs` (an integer in 1000..86400000 milliseconds, or `null` for no deadline) so every new delivery gets `expiresAt = createdAt + deliveryTtlMs`, and set `snapshotApprovals.outbox.eventPriorities` to map any of `requested`, `voted`, `completed`, `failed`, `rejected`, `reminder` or `expired` to `low`, `normal` or `high` (unlisted events default to `normal`). Pending deliveries past their `expiresAt` become `expired` instead of being sent: they contribute to the `expired` count in `GET /snapshots/approvals/outbox/metrics`, can be listed with `GET /snapshots/approvals/outbox?state=expired`, and `POST /snapshots/approvals/outbox/:id/replay` re-arms one with a fresh `expiresAt` computed from the policy TTL. `POST /snapshots/approvals/outbox/flush` sends due deliveries in `high`, `normal`, `low` order and then by creation order, and `GET /snapshots/approvals/outbox?priority=high` filters the list; an unknown priority answers `400 E_VALIDATION_FAILED`. `GET /snapshots/approvals/outbox/policy` reports `{enabled, deliveryTtlMs, eventPriorities}`, and the Workbench shows `Policy: unavailable.`, `Policy: disabled.` or `Policy: delivery ttl <ms> ms | priorities completed=high, reminder=low.` beside the outbox state selector that now includes `expired`.
Callback secrets can be rotated and replayed requests rejected (D-N6ez). Set `snapshotApprovals.callback.keyId` (`[A-Za-z0-9._-]{1,64}`) to label the primary secret, list retired secrets in `snapshotApprovals.callback.previousKeys` (at most 8 entries of `{keyId, secret}`, unique key ids, each secret 16..256 characters) and set `snapshotApprovals.callback.nonceTtlMs` (integer 1000..86400000) to enable replay protection. Callers send `x-nova-callback-key-id` with the key they sign with and include `keyId` in the signed canonical payload; callers that still use the primary secret without a key id keep working with the legacy payload. With `nonceTtlMs` set, every signed decision also needs `x-nova-callback-nonce` (8..128 characters of `[A-Za-z0-9._-]`) covered by the signature: a missing, malformed or tampered nonce answers `401 E_SNAPSHOT_APPROVAL_CALLBACK_INVALID`, an unknown `keyId` answers the same code, and sending the same nonce again for the same key id within the window answers `409 E_SNAPSHOT_APPROVAL_CALLBACK_REPLAYED`. Nonces are kept per process in a 10000-entry cache and can be reused after `nonceTtlMs`. `GET /snapshots/approvals/callback` returns `{enabled, maxSkewMs, keyId, previousKeyIds, nonceTtlMs}` and the Workbench shows `Callback verification: enabled (max skew <ms> ms | key <id> | previous keys <ids> | nonce ttl <ms> ms).` with only the configured segments.

Follow storage activity live in the Workbench or from your own client (D-N7m). `GET /snapshots/events` with header `x-nova-tenant: <tenant>` is a Server-Sent Events stream: it replays the most recent `limit` records (1..200, default 50) and then pushes each new record for that tenant as `event: storage` with `id: storage-<n>` and JSON data `{eventId, sequence, type, tenant, at, subjectId, summary}`. Query bounds are `heartbeatMs` (100..60000, default 15000), `timeoutMs` (0, the default, keeps the stream open; otherwise 1000..600000), and `maxEvents` (1..1000, default 500); reaching `maxEvents` or the lifetime ends the stream with `event: closed` and `{"reason":"max_events"}` or `{"reason":"timeout"}`. To resume, reconnect with `Last-Event-ID: storage-<n>`; every retained record after that marker is replayed before live records continue, including records from a paused Workbench stream. A malformed marker answers 400 `E_VALIDATION_FAILED`; a marker ahead of the log or older than the retained window (256 records per tenant by default) answers 409 `E_RESUME_UNAVAILABLE` with `{lastEventId, latestSequence, oldestSequence}`. The closed event set is `snapshot.created`, `snapshot.verified`, `snapshot.locked`, `snapshot.restored`, `snapshot.deleted`, `snapshot.recycled`, `retention.applied`, `schedule.created`, `schedule.deleted`, `schedule.ticked`, `schedule.ran`, `approval.requested`, `approval.voted`, `approval.approved`, `approval.rejected`, `approval.failed`, `approval.swept`, `outbox.flushed`, `outbox.replayed`, `upload.created`, `upload.completed`, `upload.aborted` and `upload.recycled`. In the Workbench Storage section, **Live activity** opens the stream automatically, **Pause activity** stops it and **Live activity** resumes from the last seen event id; the list keeps the 50 most recent events and the storage tables refresh when new events arrive.
Storage activity survives restarts, can be filtered by type and can be exported (D-N7n). The node persists each tenant's journal in `storage-events.json` under `dataDir`, so after a restart the per-tenant `storage-<n>` sequence and the retained window continue where they stopped; `storageEvents.capacity` (1..4096) sets the per-tenant window. `GET /snapshots/events` now accepts `type=<type>[,<type>...]`, filtering both the replayed records and live delivery to the selected kinds (duplicates collapse; an empty or unknown type answers 400 `E_VALIDATION_FAILED`). To list or download retained activity, call `GET /snapshots/events/history` with header `x-nova-tenant: <tenant>`: `limit` (1..200, default 50), optional `type`, optional `before=storage-<n>` (exclusive cursor for older pages) and `format=json` (default) or `format=ndjson`. The JSON response is `{events, latestSequence, oldestSequence, nextBefore}` with events oldest first; pass `nextBefore` as `before` to fetch the next older page. `format=ndjson` returns one JSON event per line as an `application/x-ndjson` download named `storage-events.ndjson` and sets `x-nova-storage-next-before` when older matching records remain. In the Workbench Storage activity section, the **Activity type** selector reloads the filtered history and filters live arrivals, and **Export filtered activity** downloads the selected type as `<tenant>[-<type>].ndjson` (up to 200 records). The journal is still in-process for live fan-out and is not replicated across cluster nodes.
Storage activity history can also be walked forward, bounded by time and retained by age, and exported as a stream (D-N7o). On `GET /snapshots/events/history`, pass `after=storage-<n>` as an exclusive lower cursor to page forward in ascending order: the JSON page reports `nextAfter` (the last returned id when newer matches remain) and never combines with `before`; a cursor at or past `latestSequence` returns an empty page, while a cursor that fell behind the retained window answers 409 `E_RESUME_UNAVAILABLE` with `{lastEventId, latestSequence, oldestSequence}` so a client never silently misses activity. NDJSON history pages set `x-nova-storage-next-after` when `nextAfter` is present. `from` and `to` are inclusive ISO-8601 timestamp bounds (`2026-12-29T00:00:00Z`, optional fractional seconds and offsets; numeric epochs and reversed bounds answer 400) accepted by `GET /snapshots/events` (replay and live frames), `/snapshots/events/history` and `GET /snapshots/events/export`. Set `limits.storageEventMaxAgeMs` (default `0` = disabled, otherwise `1000`–`31536000000` ms) or the `storageEvents.maxAgeMs` server option to expire records at or before `now - maxAgeMs`: expiry runs across every tenant on the next append, when a persisted journal loads and when `StorageEventLog.prune()` is called; `latestSequence` is kept monotonic and old cursors then answer 409. `GET /snapshots/events/export` accepts `type`, `from`, `to`, `after` and `before` (`after` and `before` may be combined) and returns every retained matching record as one streamed `application/x-ndjson; charset=utf-8` attachment named `storage-events.ndjson` with `x-nova-storage-exported` carrying the record count; the response is written in 64-record chunks with backpressure. In Workbench, **Export filtered activity** now calls this streaming endpoint (no 200-record cap) and reports `Activity export: <n> event(s) downloaded.`. The journal is still in-process for live fan-out, not replicated and pruned only on append, explicit `prune()` or load.

The `queueMaxBytes` default can be set for the node and the stream metrics can be scraped in Prometheus format (D-N7t). Set `limits.storageEventStreamQueueMaxBytes` in the user configuration (`0`, the default, keeps only the frame-count bound; otherwise `256`–`4194304`), or pass `storageEvents.queueMaxBytes` to the server factory. Requests that omit `queueMaxBytes` use that default; an explicit `queueMaxBytes` parameter still overrides it and `queueMaxBytes=0` disables the byte bound for that stream. Invalid defaults fail configuration parsing (`ConfigError`) or server construction (`E_VALIDATION_FAILED`). `GET /snapshots/events/metrics` accepts `format=json` (the default) or `format=prometheus`, which returns the Prometheus text exposition format (`text/plain; version=0.0.4; charset=utf-8`) with `novadb_storage_event_streams_opened_total`, `novadb_storage_event_streams_active`, `novadb_storage_event_streams_closed_total{reason="max_events|timeout|slow_consumer|disconnect"}`, `novadb_storage_event_stream_dropped_frames_total` and `novadb_storage_event_stream_dropped_bytes_total`. Configure a Prometheus scrape job with `metrics_path: /snapshots/events/metrics` and `params: {format: ["prometheus"]}`; unknown formats or query parameters answer 400 `E_VALIDATION_FAILED` and the metrics remain node-wide cumulative counters.
Snapshot schedule retry policies accept jitter and non-retryable error classification (D-N12c). Add `jitterPercent` (integer 0..50, default 0) and `nonRetryableErrorCodes` (up to 32 unique uppercase codes such as `E_VALIDATION_FAILED`, default empty) to the `retryPolicy` object on `POST /snapshots/schedules` or `PATCH /snapshots/schedules/{id}`. The automatic retry delay becomes `min(maxDelaySeconds * 1000, baseDelay + floor(baseDelay * jitterPercent * sample / 100))` with `baseDelay = min(maxDelaySeconds * 1000, baseDelaySeconds * 1000 * 2^(attempt - 1))` and `sample` in `[0, 1)`; `jitterPercent: 0` keeps the deterministic delay. Failed jobs are classified by the error code before the first `:`: codes listed in `nonRetryableErrorCodes` or marked non-retryable in the error catalog (for example a malformed request) are recorded with `retrySuppressed: true`, no `nextRetryAt` and no automatic retry, but `POST /snapshots/schedules/{id}/jobs/{jobId}/retry` still runs them manually. Run results and job objects expose `retrySuppressed`; a suppressed job never carries `retryCancelledAt`. Editing `retryPolicy` re-evaluates the job timeline under the new jitter and classification: pending retries are retimed, non-retryable pending retries are suppressed instead of cancelled, and old failures are suppressed when the new policy classifies them non-retryable. Workbench schedule creation adds `Retry jitter percent` and `Non-retryable error codes`, the `Retry policy` column shows `jitter N%` and `non-retryable ...`, and suppressed job rows end with `non-retryable`.

Snapshot schedule misfire policies now support grid catch-up and missed-run threshold auto-pause (D-N12d). `misfirePolicy` on `POST /snapshots/schedules` and `PATCH /snapshots/schedules/{id}` accepts `skip`, `fire-once` or `catchup` (default `skip`). With `catchup`, a tick that finds overdue grid points backfills them one job per grid point from the oldest unrun grid point, records trigger `catchup` and `scheduledFor`, advances `nextRunAt` to that grid instant plus one interval, and runs at most `MAX_SNAPSHOT_SCHEDULE_CATCHUP_RUNS = 10` grid points per tick; remaining grid points stay due for the next tick, and grid points within `startingDeadlineSeconds` are treated as on time. Every job now exposes `scheduledFor` (`null` for `manual`/`retry`/`auto`), and run results and `GET /snapshots/schedules/{id}/jobs` include it. Add `missedRunThreshold` (`null` or integer `>= 1`, default `null`) to auto-suspend a schedule once cumulative missed runs reach the threshold; the schedule then has `paused: true` and `pauseReason: 'missed-run-threshold'`, and a `schedule.paused` event records `Schedule <id> auto-paused after <n> missed runs reached its threshold of <t>`. Manual `pause` on an already-suspended schedule keeps the automatic reason; `resume` clears `pauseReason`, resets `missedRunCount` and `lastMissedAt` to zero/null, and re-anchors `nextRunAt` per the existing rule. The state document is schema 12; older documents migrate with `missedRunThreshold: null`, `pauseReason: 'manual'` when paused, and `scheduledFor = startedAt` for legacy schedule jobs. Workbench schedule creation adds `Misfire policy`, `Starting deadline seconds` and `Missed run threshold`; the schedules table adds a `Threshold` column and renders `paused (manual)` or `paused (missed-run-threshold)` in the state column, while scheduled/catchup job rows end with ` | for <scheduledFor>`.

Cancelling a pending retry can carry a reason and the run ledger exposes aggregate metrics (D-N12i). Call `DELETE /snapshots/schedules/:id/jobs/:jobId/retry?reason=<text>` (URL-encoded, at most 200 characters); the returned job and `GET /snapshots/schedules/:id/jobs` show `retryCancelledReason`, and the `schedule.retry_cancelled` activity entry ends with `: <reason>`. Other query parameters are rejected with `E_VALIDATION_FAILED`; retry-policy edits that retire pending retries record `retry policy changed` as the reason. Every terminal run record in the durable ledger also carries a `reason` (`replaced by newer run`, `run lease lost`, `schedule removed before completion`, the failure code, or `owner inactive or run lease expired`); existing schema 1 ledger documents still load with `null` reasons. Read aggregate metrics from `GET /snapshots/schedules/runs/summary` (optional `scheduleId` filter): `{ summary: { total, running, captured, failed, replaced, lease_lost, abandoned, unsuccessful, schedules, reasons, capturedDurationMs } }`, where `reasons` lists `{ reason, count }` by descending count and `capturedDurationMs` is `{ average, max }` or `null`. Workbench displays the same counts above the schedule job list and appends the cancellation reason to the job timeline.

Snapshot schedule runs are tracked in a durable ledger and recovered after crashes (D-N12h). Every capture opens a `running` record before starting and records `captured`, `failed`, `replaced` or `lease_lost` afterwards (see `GET /snapshots/schedules/runs?limit=&before=&scheduleId=&status=`, which returns `{runs, nextBefore}` newest first and defaults to 20 entries up to 100). On startup, on ticks and on demand via `POST /snapshots/schedules/runs/recover`, records left `running` by a dead process become `abandoned` and log a `schedule.run_abandoned` activity event, unless the run is still active in this process or its run lease is still live for the recorded holder. Configure `snapshotScheduleRunLedger` with optional `stateFile` (default `<dataDir>/snapshot-schedule-run-ledger.json`) and `capacity` (10 to 4096, default 256; oldest finished records are evicted first). The ledger is safe to share between processes: mutations reload under a cross-process lock and write atomically, duplicates and unreadable documents are ignored, and a late completion never overwrites a recorded outcome. Workbench adds `schedule.run_abandoned` to the activity type filter.

Nodes can mirror the storage activity journal and snapshot schedule job ledger of other nodes (D-N12g). Configure `storageFleetReplication` with `sources` (1 to 16 peers, each `{ id, baseUrl, headers? }`; use headers such as `x-nova-tenant` when the peer serves another tenant), optional `stateFile` (default `<dataDir>/storage-fleet-replication.json`), `intervalMs` (default 2000, `null` disables background polling), `activityLimit` (1 to 200, default 50), `jobLimit` (1 to 100, default 20), `maxPages` (1 to 100, default 10), `activityCapacity` and `jobCapacity` (1 to 10000, default 1000). Each round pulls `GET /snapshots/events/history` with `after` forward paging and `GET /snapshots/schedules` plus `GET /snapshots/schedules/:id/jobs` newest first, deduplicating by source and record id; a peer whose activity cursor fell out of its retention window answers 409 `E_RESUME_UNAVAILABLE` and the replicator re-bootstraps from the newest retained page. Read the merged view with `GET /snapshots/fleet/activity?limit=&source=&type=`, `GET /snapshots/fleet/jobs?limit=&source=&scheduleId=&status=` and `GET /snapshots/fleet/replication`, and run a round on demand with `POST /snapshots/fleet/replication/tick`. Routes answer 404 `E_NOT_FOUND` when replication is not configured, and the replicator stops with the server.

Replication sources are health-tracked and back off after failures, peers can push records in, and replicated activity can be consumed as an incremental SSE stream (D-N12j). Configure `backoffBaseMs` (default 1000, 100 to 60000) and `backoffMaxMs` (default 30000, 100 to 600000, at least the base). A failed round increments the source failure streak and sets `nextAttemptAt = now + min(backoffMaxMs, backoffBaseMs * 2^(failures-1))`; `GET /snapshots/fleet/replication` now includes `health`, one entry per source with `sourceId`, `state` (`healthy` with zero failures, `degraded` below three, `down` from three), `consecutiveFailures`, `lastAttemptAt`, `lastSuccessAt`, `nextAttemptAt` and `lastError`. Sources still inside their backoff window are skipped by `POST /snapshots/fleet/replication/tick` (`skipped: true` in the report, no peer request made); pass `?force=true` to contact every source immediately. Health fields persist across restarts in `storage-fleet-replication.json` (schema 2; schema 1 files still load and upgrade on the next write). Push records from a peer with `POST /snapshots/fleet/ingest` and body `{ "source": "<source id>", "activity": [...], "jobs": [{ "scheduleId": "c1", "job": {...} }] }` (each list optional, at most 500 records); the source id must be one of the configured `sources`, every record is validated before anything is merged, duplicates are counted, and the response is `{ "ingest": { "source", "activity": { "accepted", "duplicates" }, "jobs": { "accepted", "duplicates" } } }`. Subscribe to replicated activity with `GET /snapshots/fleet/stream?limit=&source=&type=&after=f<n>&heartbeatMs=&maxEvents=`: the stream replays matching backlog records and then pushes new ingestions as `id: f<n>` / `event: fleet` frames with `{ "sequence", "source", "event" }` payloads, supports `Last-Event-ID: f<n>` resume (`after` and the header must agree when both are supplied), emits `: heartbeat` comments every `heartbeatMs` (default 15000, 100 to 60000) and closes with `event: closed` `{"reason":"max_events"}` after `maxEvents` frames (default 100, 1 to 1000). Both routes answer 404 `E_NOT_FOUND` when replication is not configured.
A running schedule capture can be cancelled before it records a snapshot (D-N12k). List active runs with `GET /snapshots/schedules/runs?status=running` and cancel one with `POST /snapshots/schedules/runs/:runId/cancel?reason=<text>` (empty body, URL-encoded reason of at most 200 characters; when omitted the reason is `cancelled by operator`). The run is aborted in flight: the in-flight chunk upload receives the cancellation on its abort signal with the reason, chunks uploaded by that run are rolled back, no snapshot descriptor and no schedule job are recorded, and the response is `{ "run": {...}, "cancelled": true, "reason": "<text>" }` where `run` is the terminal ledger record with `status: "cancelled"`. Cancelling a manual or retry run makes that request answer 409 `E_SNAPSHOT_SCHEDULE_RUN_CANCELLED`; cancelling a due `schedule` or `catchup` run advances the schedule to its next grid point. Unknown, settled or foreign-tenant runs answer 409 `E_SNAPSHOT_SCHEDULE_RUN_NOT_ACTIVE`, malformed run ids or query parameters answer 400 `E_VALIDATION_FAILED`, and a `schedule.run_cancelled` activity event records the cancellation with its reason. The run ledger schema is 3: `cancelled` joins the status list, old schema 1 and 2 documents still load and upgrade on the next write, and `GET /snapshots/schedules/runs/summary` counts cancelled runs inside `cancelled` and `unsuccessful`. Workbench adds the cancelled count to the run summary line and `schedule.run_cancelled` to the activity type filter.
Abandoned automatic runs are requeued at recovery and the run ledger can be compacted (D-N12l). When crash recovery marks a `running` record `abandoned`, `POST /snapshots/schedules/runs/recover` (and every tick and startup recovery) now also returns `requeued`: one decision per abandoned run with `runId`, `tenant`, `scheduleId`, `trigger`, `status` (`requeued` or `skipped`), `reason` and `nextRunAt`. A `schedule` run whose schedule still exists, is active, is not under `misfirePolicy: "catchup"`, and whose `nextRunAt` is due at or before the recovery instant is requeued: the schedule's `nextRunAt` moves to the recovery instant (clamped one millisecond past `lastRunAt` when they would coincide) without touching `lastRunAt`, `lastStatus` or `missedRunCount`, so the next tick retries the abandoned grid point as a fresh on-time run instead of counting a misfire or tripping `missedRunThreshold`; a `schedule.run_requeued` event records the new instant, and a tick that recovers and requeues in the same pass captures the retried run immediately with `scheduledFor` set to the requeue instant. Runs skipped are reported with one of `only scheduled runs are requeued`, `catchup policy backfills the run`, `schedule not found`, `schedule paused` or `next run already scheduled`; `manual`, `retry` and `auto` runs keep their own recovery paths. Configure a retention window with `snapshotScheduleRunLedger.retentionMs` (integer milliseconds, 60000 to 2592000000, default `null` disabled): settled records whose settlement instant (`finishedAt`, or `abandonedAt` for abandoned runs) is at or before `now - retentionMs` are pruned on every ledger mutation, while running records and records without a settlement instant are never expired, capacity eviction still applies afterwards, and schema-3 documents stay unchanged. Run compaction on demand with `POST /snapshots/schedules/runs/compact` (empty body; optional `retentionMs` query overrides the configured window, unknown keys and out-of-range values answer 400 `E_VALIDATION_FAILED`): the tenant's expired settled records are pruned, the document is rewritten canonically only when its bytes differ, the response is `{ "compaction": { "kept", "removed", "rewritten" } }` and a `schedule.runs_compacted` activity event is recorded when any record was removed. Workbench lists `schedule.run_requeued` and `schedule.runs_compacted` in the activity type filter.

Nodes can share a monotonic hybrid logical clock and a unified causal watermark (D-N12m). Configure the server option `clusterClock` with a stable `nodeId` matching `[A-Za-z0-9][A-Za-z0-9._-]{0,63}` and optionally `stateFile` (default `cluster-clock.json` under the data directory), `watermarkStateFile` (default `cluster-watermark.json`) and `now` (a deterministic millisecond clock); only those four keys are accepted. Without `clusterClock` the four routes below answer 404 `E_NOT_FOUND`. Stamps use the canonical text `<wallMs>-<counter>-<nodeId>` and order by wall milliseconds, then counter, then node id. `GET /cluster/clock` ticks the local clock once and returns `{ "clock": "<stamp>" }`. `POST /cluster/clock/observe` accepts only `{ "clock": "<stamp>" }`, records the remote stamp in the watermark and merges it into the local clock without ever moving backwards, and returns the merged local stamp. `GET /cluster/watermark` returns `{ "watermark": { "nodeId", "clock", "watermark", "peers": [{ "peerId", "clock" }] } }`, where `peers` is sorted by peer id and `watermark` is the maximum of the local clock and every peer entry. `POST /cluster/watermark/wait` accepts only `minStamp` and an optional integer `timeoutMs` in [0, 60000] (default 5000): it answers `{ "wait": { "reached", "watermark", "waitedMs" } }` immediately when the unified watermark already covers `minStamp`, otherwise it polls every 20 milliseconds without ticking the clock until an observation raises the watermark or the timeout expires with `reached: false`. Both JSON files are written atomically before a change takes effect and survive restarts; a failed write answers 500 `E_CLUSTER_CLOCK_STATE_FAILED` or `E_CLUSTER_WATERMARK_STATE_FAILED` and leaves the in-memory state unchanged. When `storageFleetReplication` runs on a node with a clock configured, it also merges pushed `clock` values from ingest bodies and pulls `GET /cluster/clock` from each source through `onRemoteClock`, ignoring malformed or unreachable peers so replication results and source health are unaffected.

Nodes can also issue causally consistent session tokens over that clock and watermark (D-N12r) by enabling the `clusterSessions` server option (requires `clusterClock`; accepted keys `stateFile`, `capacity`, `ttlMs` and `now`; without the option the seven routes below answer 404 `E_NOT_FOUND`, and enabling it without `clusterClock` fails configuration with `clusterSessions: requires clusterClock`). `POST /cluster/sessions` accepts only `{}` or `{ "ttlMs" }` in [1000, 86400000] and answers 201 with `{ "id", "nodeId", "token", "floor", "createdAt", "updatedAt", "expiresAt" }`; the token text is `cs1:<sessionId>:<stamp>`, identifiers are `s1`, `s2`, ... allocated monotonically and persisted as `nextId`, and the floor starts at the local clock stamp taken when the session was created. `GET /cluster/sessions` answers `{ "sessions", "total" }` ordered newest first by `createdAt` then descending id; `GET /cluster/sessions/:id` returns one session; `DELETE /cluster/sessions/:id` closes it and returns the final view. `POST /cluster/sessions/:id/advance` accepts only `{ "stamp" }` and raises the floor to that stamp, leaving the session untouched when the stamp is at or below the current floor. `POST /cluster/sessions/:id/await` accepts only `{ "timeoutMs" }` (integer in [0, 60000], default 5000) and answers `{ "session", "wait": { "reached", "watermark", "waitedMs" } }` using the same barrier semantics as `POST /cluster/watermark/wait`. `POST /cluster/sessions/token/await` accepts only `{ "token", "timeoutMs" }` and waits for the token stamp against the local unified watermark without needing a session record, answering `{ "token", "id", "nodeId", "stamp", "wait" }`; a token is a causal hint, not an attested credential. Unknown or malformed session ids, unknown body fields, out-of-range values and malformed tokens answer 400 `E_VALIDATION_FAILED`; unknown, expired or closed sessions answer 404 `E_NOT_FOUND`. Sessions live in `cluster-sessions.json` (schema 1, capacity 1 to 1024 default 64 evicting the lowest session number first, default TTL 300000 ms), are written atomically before in-memory changes and answer 500 `E_CLUSTER_SESSION_STATE_FAILED` without changing the table when the write fails; expired sessions are pruned by the next mutation and are excluded from reads.

A reviewer can settle one active conflict through `POST /cluster/replication/conflicts/:id/resolve` (D-N12t). The body accepts only `{ "decision": "winner" }` or `{ "decision": "loser" }` and the path id must match `c[1-9][0-9]{0,15}`; malformed ids or bodies answer 400 `E_VALIDATION_FAILED`, an unknown id answers 404 `E_NOT_FOUND`, and the route answers 200 with `{ "resolution", "record", "records", "conflicts", "resolutions" }`. `winner` keeps the deterministic winner and records the acknowledgement; `loser` writes the loser payload as a fresh local version stamped above the stored winner (after advancing the local cluster clock past it), so later merges carry that decision causally instead of reopening the conflict. The decision leaves the active conflict log and is appended to the resolution audit log as `{ "id", "target", "key", "winner", "loser", "rule", "at", "decision", "resolvedBy", "resolvedAt" }`, where `resolvedBy` is the request principal and the log keeps at most `conflictCapacity` entries. `GET /cluster/replication/resolutions` lists the audit log newest first with optional `target`, `key` and `limit` (1 to 500, default 100). Stored documents without a `resolutions` field still load, and the Workbench replication console offers `Keep winner` and `Adopt loser` buttons for each active conflict.

Nodes can synchronize the replication register automatically (D-N12u) by enabling the `clusterReplicationSync` server option, which requires `clusterReplication`. Configure 1 to 16 peers as `{ "peerId", "baseUrl", "mode"?, "headers"? }`, where `mode` is `pull`, `push` or `both` (default `both`), plus optional `stateFile` (default `cluster-replication-sync.json`), `intervalMs` (100 to 60000 ms, default 5000, `null` for manual rounds), `backoffBaseMs` (100 to 60000, default 1000), `backoffMaxMs` (100 to 600000, default 30000, at least the base), `timeoutMs` (100 to 60000, default 5000), `fetch` and `now`. Each round pushes the local export in chunks of at most 512 records before pulling the peer export, so conflicts are observed on both sides before the winner replaces the local entry. `GET /cluster/replication/sync` returns `{ "nodeId", "intervalMs", "peers", "lastRound" }`; each peer reports `state` (`healthy`, `degraded` or `down`), `consecutiveFailures`, timestamps, `lastError`, and total `pulled`, `pushed` and `conflicts`. `POST /cluster/replication/sync/tick` runs a round and returns `{ "at", "peers" }`, accepting only optional `force=true|false`; without `force`, peers still inside their exponential backoff window are reported as `skipped`. Peer health persists best effort to schema 1 and damaged or foreign documents are ignored. The Workbench replication console displays the sync summary and a `Sync now` button that posts a forced round and reloads the register and conflicts.

The replication register can also be followed live over server-sent events (D-N12v). `GET /cluster/replication/stream` accepts only `limit` (1 to 500, default 100), `intervalMs` (100 to 60000, default 1000), `timeoutMs` (1 to 120000, default 30000), `maxEvents` (1 to 100, default 10) and `heartbeatMs` (100 to 600000, default 15000); a `Last-Event-ID` header must carry a lowercase SHA-256 digest, matching the current observation skips the initial frame, and any malformed query or marker answers `400 E_VALIDATION_FAILED`; without `clusterReplication` the route answers 404 `E_NOT_FOUND`. Each `event: snapshot` frame has `id: <digest>` and data `{ "digest", "overview" }`, where `overview` holds `nodeId`, the bounded `records`, `conflicts`, `resolutions` pages and `sync` (or `null` when `clusterReplicationSync` is not configured). A snapshot is sent at open (unless resumed on the same digest) and afterwards only when the canonical digest changes, comment frames mark heartbeats, and the stream ends with `event: closed` and `{ "reason": "max_events" | "timeout" | "source_error" }`. In the Workbench replication console, `Live updates` opens this stream (limit 50, 250 ms interval) and updates the register, conflicts, resolutions and sync summary automatically; click `Stop live` to return to manual refreshes.

Nodes can poll the replication register incrementally instead of exporting it whole (D-N12w). `GET /cluster/replication/changes` accepts only `since` (non-negative safe integer, default 0), `target`, `prefix` and `limit` (1 to 500, default 100); malformed values or a `since` above the current revision answer `400 E_VALIDATION_FAILED`, and without `clusterReplication` the route answers 404. The response reports `nodeId`, `epoch`, `since`, `cursor`, `nextSince`, `hasMore`, `total` and `records` sorted by revision, where each record carries its `revision`; pass `nextSince` as the next `since` while `hasMore` is true and keep `cursor`/`epoch` to detect a restarted peer. `epoch` changes whenever the peer's register restarts empty, so a client must reset to `since=0` when it changes. Configured synchronizers use this feed automatically: the peer state file records `pullCursor` and `pullEpoch` (both visible as `pullCursor` in `GET /cluster/replication/sync`), a pull consumes at most 64 pages, a `400` or epoch change resets to zero once and fails on a second rejection without discarding the stored cursor, and a peer without `/changes` (404 on the first probe) falls back to `/export`. `GET /cluster/replication/peers` reports the node's configured seeds and the peers discovered through them (`via`, `firstSeenAt`, `lastSeenAt`), and `POST /cluster/replication/peers/refresh` re-queries each seed's directory (both require `clusterReplicationSync`, reject query parameters and a refresh body); discovered peers are informational and are never synchronized automatically. The Workbench replication panel shows each peer's cursor and the peer directory summary.

Peer directory refreshes avoid lockstep and expose staleness, and the scrape endpoint exports request latency histograms (D-N12z). When `clusterReplicationSync.intervalMs` schedules background discovery, each refresh delay is the configured interval jittered by up to `jitterRatio` (default `0.2`), and after consecutive rounds in which every seed failed the delay grows exponentially up to `maxBackoffMs` (default 300000 ms). `GET /cluster/replication/peers` reports `stale` (`true` before the first refresh or once the view is older than `staleAfterMs`, which defaults to twice the interval), `ageMs`, `consecutiveFailures` and `nextRefreshAt`; the replication metrics export adds `novadb_cluster_replication_directory_stale`, `_age_seconds` and `_consecutive_failures`. `GET /cluster/replication/metrics` also exports retained bytes (`novadb_cluster_replication_records_bytes`) and per-target counters (`novadb_cluster_replication_target_records{target}`, `novadb_cluster_replication_target_bytes{target}`). Every handled request other than `GET /metrics` is counted in `novadb_http_requests_total{method,route,status}` and timed in the `novadb_http_request_duration_seconds` histogram (buckets 5 ms to 10 s plus `+Inf`) using the matched route template so cardinality stays bounded; `GET /metrics` includes this section between storage events and run progress, and `format=json` carries the same data under `http`.

Package artifacts are checked before release (D-N13c). `npm run release:gate` (included in `npm run verify`) packs all eleven workspace packages with `pnpm pack` and validates the tarball manifest and contents: exact semver version, `publishConfig.access: public`, repository metadata, `engines.node >= 22.18`, exports equal to the manifest exports without the `development` condition, existing export/main/types/bin targets, workspace dependency ranges resolved to the workspace version, pinned external dependencies, bundled LICENSE matching the repository LICENSE, bundled README, no compiled tests, source maps, build info or sources, no secret markers and the tarball/file budgets. The `ontology-worker`, `federated-worker` and `workbench-gateway` bins load compiled `dist/src` modules, so they work from an installed package as well as from the repository.

The Workbench reference page opens with a system overview summarizing the local node (D-N13b). A sticky navigation bar links ten in-page sections (Overview, Query, Storage, Runs, Replication, Extensions, Layout, View, Event stream, Compiled program), and the Overview panel shows six cards loaded automatically at page start and reloadable through Refresh overview: replication (node id, record, byte and conflict counts, synchronizer peer totals by `healthy`/`degraded`/`down` and directory seeds and staleness), HTTP requests (total and routes), queries (total split into `ok` and `error` plus rows), extensions (slots and pending/total approvals), storage events (active and opened streams, dropped frames) and run progress (running, succeeded, failed and cancelled runs plus events). `GET /workbench/overview` returns `{ results, applied }` where `results` is the frozen summary or `null` when the node does not expose the overview source. Sections whose feature is not enabled on the node report `configured: false` with zero counters instead of omitting fields. A Cluster overview area below the local cards adds a Refresh cluster overview button, six aggregate cards (fleet reachability, HTTP requests, queries, extensions, storage events, run progress) and a per-node table with the local node and every configured replication synchronization peer. `GET /workbench/overview/cluster` queries each peer's local `/workbench/overview` in parallel with the peer's configured headers and timeout, validates the response and reports status, latency and node-local counters per peer; an unreachable, slow, non-2xx or malformed peer appears as `Unreachable` with its error and is excluded from the aggregate without failing the request. Only configured replication peers are contacted; discovered directory peers remain observational, replicated register counters are shown per node rather than summed, and no peer headers or base URLs appear in the response. The Overview history area (D-N13f) loads `GET /workbench/overview/history?limit=60` on demand and shows a time-range selector (all retained, last 5, 15 or 60 minutes, anchored at the newest sample), a refresh button, an inline SVG chart of new requests and new rows per sample, and a table of the latest 20 samples; a sample is recorded each time `/workbench/overview` is read, including the local leg of a cluster overview request. D-N13g adds fixed-interval background sampling, durable history and bucket aggregation: the optional `workbench.overview` block accepts `sampleIntervalMs` (default 30000, `0` disables background sampling, otherwise 10..3600000), `maxSamples` (default 120, 1..1000) and `persistence` (default `true`). With persistence enabled the bounded ring is mirrored atomically to `workbench-overview-history.json` under `dataDir`, restored after a restart (malformed or inconsistent files load as empty), and failed writes never disturb request handling. The history route accepts `step` (1..86400000 ms) and folds the selected samples into `floor(at / step)` buckets whose points report the last cumulative counters, the sum of clamped deltas and the folded sample count; `query.step` echoes the applied width and `truncated` reflects only the `limit` cut. The page adds an Aggregation selector (raw, 10 second, 30 second, 1 minute or 5 minute buckets) that reloads the route with `step` and a Samples column in the table. The cluster node table adds a filter box matching node id or status, sort controls for configured order, node name, latency or requests in ascending or descending order (nodes without a latency sort last) and a `Showing X of Y node(s).` status line. D-N13h adds an Overview alerts area between the history and cluster panels: a Refresh overview alerts button, a status line reporting how many rules fire, an Add alert rule form (rule id, metric from the eight recognised counters, comparator, non-negative integer threshold and severity) and a rule table whose columns show the rule id, metric, condition, severity, observed value, Firing or Ok state and a Remove button. Adding or removing a rule sends the whole rule set through `PUT /workbench/overview/alerts` and reloads the evaluation; rules persist in `workbench-overview-alerts.json` under `dataDir` and are evaluated against the live overview on each `GET`, so a rule can fire, clear or change value as node counters move. The alert panel is part of the same Overview section and reports `Overview alerts are not available on this node.` when the node exposes no overview or rule source. D-N13i adds sustained alert durations and transition history: the Add alert rule form includes a For (ms) field (0..86400000, default 0), the rule table adds a For column and shows Pending while a true condition is still waiting out its `for` duration, and a Recent alert transitions table (newest first) lists the time, rule, `from -> to` transition, observed value and severity for the last 100 transitions. The status line reads `Overview alerts loaded: X of Y rule(s) firing, P pending, T transition(s) recorded.`; rules with `for` positive report `pending` on first evaluation and fire only once the condition has held for at least that long, including across a restart, while a false condition cancels a pending rule or resolves a firing rule. Alert state is stored in `workbench-overview-alert-state.json` under `dataDir` and malformed files are ignored rather than failing the page. D-N13j adds alert silences and webhook notifications. The Alert silences panel lists active silences (Silence, Rule, Starts at, Ends at, Reason, Remove) and an Add alert silence form with Silence ID, Rule (empty silences every rule), Duration (ms) and Reason; creating a silence posts `startsAt = now` and `endsAt = now + duration`, and firing or resolved events covered by a silence (the named rule, or every rule when Rule is empty) are recorded as suppressed deliveries without a webhook attempt. The Alert notifications panel lists deliveries newest first with Delivery, Rule, Receiver, Event, State, Attempts, Last status, Last error and a Replay button for dead entries; the State column renders `suppressed (silence)` or `suppressed (inhibition)` for suppressed entries, and shows `Alert notifications are not configured on this node.` when the node was created without an `overviewAlertNotify` endpoint. Status lines read `Alert silences loaded: N active.` and `Alert deliveries: P pending, D delivered, X dead, S suppressed.`. Silences are stored in `workbench-overview-alert-silences.json` and deliveries in `workbench-overview-alert-outbox.json` under `dataDir`; expired silences are pruned, malformed files are ignored, and a delivery that exhausts its attempts stays dead until replayed with the same delivery identity. Receivers, routes and inhibitions are configured through `overviewAlertNotify` (D-N13k): the grouped shape takes `receivers` with a per-receiver URL, optional bearer token and HMAC secret, timeout, attempt budget, base delay and `repeatIntervalMs` (0 disables repeats; 1..604800000 ms re-notifies a sustained firing rule once per interval), optional `routes` (`{ receiver, ruleId?, severity? }`, each constraining a rule and/or severity; unmatched events use the `default` receiver and routes require a `default` receiver) and optional `inhibitions` (`{ sourceRuleId, targetRuleId }`, suppressing the target's firing events while the source rule is firing while resolved events stay deliverable); the legacy single-webhook `url` shape keeps working unchanged. Receivers are limited to 16, routes to 64 and inhibitions to 32; duplicate or invalid receiver names, routes referencing unknown receivers or constraining neither rule nor severity, and self or duplicate inhibitions are rejected at startup. The outbox file is schema 2 (`receiver` and `suppressedBy` per entry) and still loads schema 1 files as `default` entries.
Overview history charts can be inspected, aggregated and zoomed (D-N13l). The Bucket statistic selector chooses `last`, `avg`, `min` or `max` for bucket gauges through `GET /workbench/overview/history?aggregate=...`; hovering the chart shows a crosshair, SVG tooltip and the live `#overview-history-inspector` point summary, dragging across the chart zooms to the selected `since`/`until` window, Reset zoom returns to the full series, and clicking an aggregated point drills into the raw samples of that bucket.
Alert routes and silences can target alert labels (D-N13m). Matchers are written as `label=value`, `label!=value`, `label=~regex` or `label!~regex` over the labels `alertname`, `metric`, `comparator` and `severity`; regular expressions are anchored at both ends. The Add alert silence form accepts an optional comma-separated Matchers field (for example `severity=critical, metric=~queries\\..*`), and the active silences table shows the matcher list beside the rule scope. Server-side routes configured on `overviewAlertNotify.routes[]` accept a `matchers` array next to `ruleId` and `severity`.
Alert routes now stop at the first matching route unless `continue: true` is set (D-N13n). A route matches when its `ruleId`, `severity` and matchers hold; the first match selects its receiver and ends routing unless `continue` lets the next routes add more receivers (duplicates are skipped, and a route pointing at an unconfigured receiver is ignored without ending routing). Inhibitions in `overviewAlertNotify.inhibitions[]` accept either the legacy `{ sourceRuleId, targetRuleId }` pair or label matchers: `sourceMatchers`, `targetMatchers` and optional `equalLabels` chosen from `metric`, `comparator` and `severity`. A firing alert from another rule that matches the source matchers and agrees on every equal label suppresses the target rule's firing event, resolved events still deliver, and `equalLabels` lets a critical alert on a metric silence warnings on the same metric without matching unrelated rules.
Routes can now be nested to build policy trees (D-N13o). Each entry in `overviewAlertNotify.routes[]` may carry a `children` array of child routes and may omit `receiver` when it has children; such a grouping node only dispatches to its children. A node matches when its `ruleId`, `severity` and matchers hold, and children therefore inherit the parent's constraints. Matching nodes try their children first: if a child selects a receiver the parent's own receiver is not used, and if no child matches the parent's receiver is the fallback. The first matching sibling that selected a receiver stops the walk unless it sets `continue: true`, which accumulates later siblings' receivers in the same order without duplicates; `continue` acts per sibling level. A grouping node without a receiver and without a matching child falls through to the next sibling or the `default` receiver. Trees may nest up to four levels and hold at most 64 route nodes in total, each node still needs `ruleId`, `severity` or `matchers`, and sibling routes must be distinguishable by their full subtree.
Alerts can be grouped and batched per receiver (D-N13p). Set `overviewAlertNotify.groupBy` to any of `alertname`, `metric`, `comparator` and `severity` (at most four) and optionally `groupWaitMs` (0..300000, default 0), `groupIntervalMs` (0..3600000, default 0) and `repeatIntervalMs` (0..604800000; `null` at the root falls back to the receiver repeat interval). Any route node may override these four fields and its children inherit them; leaving `groupBy` empty keeps grouping off. With grouping enabled, alerts that share the selected label values are buffered into one group per receiver: the first batch is sent after `groupWaitMs`, later batches no sooner than `groupIntervalMs` after the previous send, a buffer of 64 alerts is sent immediately, and a quiet group repeats its active firing alerts every `repeatIntervalMs` (alerts still silenced or inhibited are left out and the repeat clock advances). Each batch is one webhook delivery whose `event` is `firing`, `resolved` or `mixed` and whose body lists every alert; the deliveries table in the Workbench shows a Group column such as `ops|alertname=errors x3` for a batch and `-` for a single event.
Alert delivery can be tuned and routed to chat (D-N13q). Every receiver (or the legacy single-webhook configuration) accepts `format`: `json` (default) keeps the canonical delivery payload, while `slack` sends a Slack-compatible `{ text }` message suitable for incoming webhooks: `*[FIRING]*`, `*[RESOLVED]*` or `*[MIXED]*` headings, a bold batch heading with the alert count and group key, one `- FIRING` or `- RESOLVED` line per batched alert, Slack escaping of `&`, `<` and `>` and a 4000-character ceiling truncated with `...`. `retryJitterMs` (0..60000, default 0) adds a deterministic jitter offset derived from the delivery id and attempt number to each exponential retry delay, capped at the maximum retry delay. Set `overviewAlertDeliveryIntervalMs` (10..3600000, requires `overviewAlertNotify`) to start a background scheduler that dispatches due group batches, repeats and retries on a fixed interval without anyone opening the Workbench or querying the outbox; the timer is unref'd and stopped when the server closes.
Alert receivers and silences are inspectable and role-gated (D-N13r). Open the Workbench Alert receivers panel to list every configured receiver with its sanitized endpoint (`scheme://host[:port][/path]`, no credentials, query string or fragment), format, authentication and signing flags, timeout, attempt budget, base delay, retry jitter and repeat interval, together with the total route node count, inhibition count and root grouping; the endpoint is `GET /workbench/overview/alerts/receivers` and answers `null` when notifications are not configured. Each alert silence now records `createdBy`, the principal from `x-novadb-principal` (default `root@platform`), shown in the Created by column and stored in schema 3 persistence. Set the server option `overviewAlertSilenceRoles` (1..8 role names) to require a matching `x-novadb-roles` header for creating or deleting silences; callers without one receive 403 `E_VIEW_FORBIDDEN`.
Alert receivers can be added, replaced and removed from the Workbench or over HTTP (D-N13s): use the Add alert receiver form (name, URL, format, token, secret, timeout, attempts, base delay, jitter, repeat interval——`token` and `secret` are masked inputs and never echoed back) and the Remove button in the Action column. Receiver writes accept `POST /workbench/overview/alerts/receivers`, `PUT /workbench/overview/alerts/receivers/:name` and `DELETE /workbench/overview/alerts/receivers/:name` and persist to `workbench-overview-alert-receivers.json` (mode `0600`), surviving restarts; a receiver referenced by a route cannot be removed (409 `E_VIEW_REFERENCED`). Silences show an Extend button that pushes `endsAt` one hour later through `PATCH /workbench/overview/alerts/silences/:silenceId`, which edits `ruleId`, `matchers`, `startsAt`, `endsAt` and `reason` only. Set `overviewAlertReadRoles`, `overviewAlertSilenceRoles` and `overviewAlertReceiverRoles` (1..8 role names each) to gate reads, silence writes and receiver writes, and `overviewAlertSilenceOwnerActions: true` so a silence creator can edit or delete their own silences without holding a silence role.
Alert receivers can deliver to on-call services as well as JSON webhooks and Slack (D-N13t). Choose format `pagerduty` and set the token to the Events API v2 routing key: firing alerts trigger incidents deduplicated by `novadb:<ruleId>` (or `novadb:group:<groupKey>` for batches) and resolved alerts send the matching `resolve` action without an Authorization header. Choose format `opsgenie` and set the token to the Alerts API GenieKey: firing alerts create alerts with priority `P1` (critical) or `P3` (warning) and resolved alerts close the alert through `<endpoint>/<alias>/close?identifierType=alias`. Both formats require a token and show `Routing key` or `GenieKey` in the Authentication column; the optional HMAC secret still signs every delivery body.
Alert receivers can also deliver plain-text email over SMTP (D-N13u). In the Add alert receiver form choose format `email`: the endpoint URL, token and HMAC secret fields are replaced by SMTP host, optional port, security (`starttls` by default, or `none`/`tls`), from address, comma-separated to addresses, optional username and password (both or neither), optional CA PEM, optional subject prefix and EHLO domain. The receiver table shows the `smtp://host:port` endpoint, the `email` format and `SMTP auth` when a username is configured; passwords and recipient addresses are never echoed. Firing, resolved and grouped batch alerts each send one email whose subject names the event, rule or group and whose body lists the alert fields; failures stay in the outbox with the SMTP reply and dead-letter after the attempt budget.
Receiver management is auditable and signed deliveries support zero-downtime secret rotation (D-N13v). In the Alert receivers panel a receiver whose Signing column shows `HMAC-SHA256` gains a `Rotate secret` button: activating it generates a new signing secret, shows it exactly once in the New HMAC signing secret notice and records a `receiver.secret-rotated` audit event. Until the rotation window ends (60 seconds to 7 days, default 24 hours; API callers may pass `windowMs`), each delivery carries both the current `x-nova-alert-signature` and the previous `x-nova-alert-signature-previous` HMAC-SHA256 headers so webhook consumers can switch verification keys; replacing or deleting the receiver clears the rotation. The Receiver audit trail table lists the most recent events (newest first) with sequence, timestamp, action, receiver, format, actor and changed field names and never shows credential values; `GET /workbench/overview/alerts/audit?limit=` returns the same events as JSON.
The Overview history panel adds percentile bucket statistics (`50th`, `95th` and `99th` percentile), a `Points` limit input and a `Requests/s` table column (D-N13w). The `Saved views` panel beneath the table stores the current time range, bucket size, statistic and point limit under a name through `PUT /workbench/overview/history/views/:name`; `Apply` restores a saved preset and reloads the series, `Delete` removes it, and saved views survive a node restart.
The Overview history panel adds a `Scope` selector (`This node` or `Cluster (local + peers)`). Choosing Cluster loads `GET /workbench/overview/history/cluster` with the current time range, bucket size, statistic and point limit, merges retained samples from configured replication peers, lists each node's status, contributed points and error in the `Cluster history nodes` table, and reports reachable, failed and evicted counts in the status line (D-N13x).
The Receiver audit trail adds filter controls and cursor pagination (D-N13y): choose an action, receiver or actor and select `Apply filters` to query `GET /workbench/overview/alerts/audit`; `Load older` fetches the next page using the returned `before` sequence without duplicating rows, and `Reset filters` restores the default listing. Every successful dead-letter delivery replay is recorded as `delivery.replayed` with the receiver, format and acting principal, still without secret values.
Saved views now distinguish visibility (D-N13z): choose `Shared (all callers)` or `Private (owner only)` before selecting `Save current view`, filter the table with the `Show` selector (`All visible views`, `Shared only` or `Mine only`), and read the Visibility and Owner columns. The View audit table lists recent `view.saved` and `view.removed` events with sequence, timestamp, action, view, visibility, owner and actor; `Refresh view audit` reloads it. Private views are only returned to the principal that owns them, and roles listed in `overviewHistoryViewRoles` are required to change shared views you do not own.
Overview history pages older samples (D-N14a): when more retained samples exist than the configured point limit, `Load older samples` becomes enabled and appends the next older page from the server using the current bucket size, statistic and time bounds while resetting any zoom window and switching the time range to all retained samples. The button stays disabled for the cluster scope and once `nextBefore` is exhausted; the status line reports how many of the recorded samples are shown after each page.
Overview history percentiles can trade exactness for bounded memory (D-N14b): add `quantiles=sketch` to `GET /workbench/overview/history` or `GET /workbench/overview/history/cluster` alongside `aggregate=p50|p95|p99` to evaluate bucket percentiles with a relative-error DDSketch (default alpha 0.01); omit it for exact nearest-rank values. The cluster scope now supports `Load older samples` as well, fetching older merged pages from every configured peer with the `before` cursor.
Alert deliveries can now be acknowledged by their receivers (D-N14c). Call `POST /workbench/overview/alerts/receipts` with `{deliveryId, receiver, status, actor, note}` where `status` is `acknowledged`, `resolved` or `rejected`, plus the `x-nova-alert-receipt-timestamp` (millisecond instant) and `x-nova-alert-receipt-signature` (`sha256=<hex>` HMAC over `receipt.v1\n<timestamp>\n<receiver>\n<deliveryId>\n<status>\n<actor>\n<note>` using the receiver secret or a previous secret still inside its rotation window). The first receipt answers 201, repeating the same state answers 200, and a conflicting state or receiver answers 409 `E_VIEW_CONFLICT`; receipts outside the 5-minute clock skew or with an invalid signature answer 401 `E_UNAUTHORIZED`. `GET /workbench/overview/alerts/receipts` lists the latest receipt per delivery in the `Alert receipts` Workbench panel, and accepted receipts appear in the receiver audit trail as `receipt.recorded` with their `Receipt status`.

Alert silence changes are audited (D-N14d). Creating, updating (including `Extend`) or deleting a silence records `silence.created`, `silence.updated` or `silence.deleted` in the alert audit trail with the acting principal, the silence identifier, the changed silence field names (`ruleId`, `matchers`, `startsAt`, `endsAt`, `reason`) and `null` receiver and format. In the Workbench audit panel choose one of the three new actions or type a silence identifier into the `Silence` filter, then `Apply filters`; the table's `Silence` column shows the identifier and silence events render `-` for receiver and format. `GET /workbench/overview/alerts/audit?silenceId=<id>` returns the same filtered trail over HTTP, and the audit endpoint now answers an empty page instead of `null` on nodes without configured notifications.

Alert audit events can be forwarded to an external append-only endpoint (D-N14e). Start the node with `overviewAlertAuditSink: { url, token?, secret?, timeoutMs?, batchSize?, intervalMs?, baseDelayMs?, maxDelayMs?, jitterMs? }`; the URL must be http or https without credentials, query or fragment, `token` is sent as `Authorization: Bearer <token>`, `secret` signs the exact request body as `x-novadb-audit-signature: sha256=<hex>` and every batch carries `x-novadb-audit-batch` with an id derived from the batch content so retries and restarts replay the same idempotent request. Batches are schema 1 JSON `{ schema, batchId, events }` with events in strictly increasing sequence order and at most `batchSize` (default 32) events; failed attempts stay pending with exponential backoff and the backlog (up to 500 events, oldest evicted and counted as dropped on overflow) persists in `workbench-overview-alert-audit-sink.json` across restarts. `GET /workbench/overview/alerts/audit/sink` reports `url`, `authenticated`, `signed`, `pending`, `deliveredEvents`, `droppedEvents`, `failedAttempts`, `lastDeliveredAt`, `lastAttemptAt`, `lastStatus` and `lastError` (never the token or secret), or `null` when no sink is configured; the Workbench Receiver audit panel shows the same counters in its `External audit sink` status line and refreshes it with `Apply filters`, `Reset filters` and `Refresh alert receivers`.

Overview history samples can be exported and pruned by range (D-N14f). `GET /workbench/overview/history/export` accepts optional `since` and `until` epoch-millisecond bounds (closed key set; malformed, negative, fractional, unsafe or inverted bounds answer 422 `E_VIEW_BAD_INPUT`, unknown keys answer 400 `E_VALIDATION_FAILED`) and answers an `application/json; charset=utf-8` attachment named `overview-history-<compact ISO>.json` carrying `{ schema: 1, exportedAt, range: { since, until }, total, dropped, removed, count, samples }` where `samples` are the retained samples inside the inclusive window and `count` is their number; a node without a history exporter answers `results: null`. `DELETE /workbench/overview/history` accepts the same two closed query keys, requires at least one bound so a bare delete can never wipe the ring, rejects inverted windows with 422 `E_VIEW_BAD_INPUT`, requires a role from `overviewHistoryRetainRoles` in `x-novadb-roles` when that option is configured (403 `E_VIEW_FORBIDDEN` otherwise) and answers `{ results: { removed, range } }`; deleted samples are counted in a persisted `removed` counter so `dropped + removed + samples.length === total` holds across restarts, and a range matching nothing neither changes nor writes the document. The history panel adds `Export history JSON` and `Delete history range` buttons that act on the current time range or zoom window, a confirmation dialog before deletion, a status line reading `Overview history exported: N sample(s) downloaded.` or `Overview history deletion: N sample(s) removed.`, and reloads the chart afterwards.

Workbench downloads can require a second person's approval (D-N14g). Start the node with `workbenchDownloadApproval: { enabled?, ttlMs?, allowSelfApproval?, bypassRoles?, approverRoles?, readRoles? }` where `ttlMs` is an integer between 1000 and 86400000 (default 600000), `allowSelfApproval` defaults to false, and each role list is an optional list of role names matched against `x-novadb-roles`. With the option present, `GET /workbench/overview/history/export`, `GET /workbench/extensions/alarm-activity/export` and `GET /workbench/transcript` answer `202` with `{ results: { approval } }` instead of a file; the approval carries the download kind, the requested query, the requesting principal and an expiry. Calls holding a role in `bypassRoles` still download directly. List approvals with `GET /workbench/download-approvals` (requires a `readRoles` role when configured; answers `{ results: null }` when approvals are not configured) and decide one with `POST /workbench/download-approvals/<id>/approve` or `.../reject` (requires an `approverRoles` role; body `{ decision, reason? }` where `decision` must match the route and `reason` is 1..200 printable characters or `null`). The requester cannot decide their own approval unless `allowSelfApproval` is true (403 `E_VIEW_FORBIDDEN`); unknown identifiers answer 404 `E_VIEW_NOT_FOUND`, and an already decided, expired or consumed approval answers 409 `E_VIEW_CONFLICT` for a conflicting decision. To download, retry the original request with `x-novadb-download-approval: <id>`: only an approved approval for the same download kind and query key/value fingerprint is accepted (403 `E_VIEW_FORBIDDEN` while pending or rejected, 409 `E_VIEW_CONFLICT` when expired, consumed or requested for a different download, 422 `E_VIEW_BAD_INPUT` for a malformed identifier), and a successful redemption answers the usual attachment and marks the approval consumed so it cannot be replayed. Approvals persist in `workbench-download-approvals.json` (`0600`, schema 1) and survive restarts until they expire; the table keeps at most 500 records, first evicting rejected, consumed and expired records and then the oldest. The Workbench page adds a `Download approvals` panel listing approvals with Approve/Reject actions and refresh, retry and clear controls; exporting history, transcript or alarm activity CSV from the page requests the approval, reports the pending identifier, and `Retry pending download` redeems it once approved.

Overview history deletion can be previewed and is audited (D-N14h). `DELETE /workbench/overview/history` accepts an optional `dryRun` query parameter whose only accepted values are the exact strings `true` and `false` (an absent flag means false, anything else answers 422 `E_VIEW_BAD_INPUT`) alongside the existing closed `since` and `until` keys. The route still requires at least one bound and a role from `overviewHistoryRetainRoles` when that option is configured, for previews as well as deletions. With `dryRun=true` the node counts the retained samples the window would remove without modifying the ring, the `removed` counter or the persisted document and answers `{ results: { removed, range, dryRun: true, audit? } }`; without it the node removes the samples and answers `{ results: { removed, range, dryRun: false, audit? } }` where `audit` is the recorded event. Both actions append one audit event with action `history.previewed` or `history.deleted`, the acting principal (empty when unknown), the inclusive window and the sample count. Read the trail with `GET /workbench/overview/history/audit` accepting closed `limit` (1..200, default 50) and `before` (exclusive sequence cursor) keys; it answers `{ results: { events, total, nextBefore } }` newest first, or `{ results: null }` when no audit reader is configured. The trail persists in `workbench-overview-history-audit.json` (`0600`, schema 1) and keeps the newest 500 events; malformed documents load empty and a failed write never fails the retention action. The Workbench history panel adds a `Preview range deletion` button reporting `Overview history preview: N sample(s) would be removed.` and a `Deletion audit` panel listing Sequence, At, Action, Actor, Since, Until and Samples (open bounds appear as `open`, empty actors as a dash) with a refresh button.
Download approvals can require several distinct approvers and their listing can be filtered and paged (D-N14i). Add `requiredApprovals` (an integer from 1 to 5, default 1) to the `workbenchDownloadApproval` server option; every new approval records that count and a `decisions` list. Each distinct approver records at most one decision: repeating an identical decision while the approval is still pending is an idempotent duplicate, reversing it answers 409 `E_VIEW_CONFLICT`, and the requester still needs `allowSelfApproval` to decide. The approval stays `pending` until `requiredApprovals` distinct approvers approve it (the quorum-completing approver becomes `decidedBy`), the first rejection rejects it at once, and a download attempted before the quorum answers 403 `E_VIEW_FORBIDDEN`. `GET /workbench/download-approvals` accepts `state`, `kind`, `requestedBy`, `limit` (1..200, default 50) and `offset`; unknown query keys answer 400 `E_VALIDATION_FAILED`, invalid filter or window values answer 422 `E_VIEW_BAD_INPUT`, and the response is `{ results: { approvals, total, limit, offset } }` where `total` counts every matching approval before the window. The ledger is written as schema 2 and schema 1 documents keep loading as one-approver records. The Workbench page adds a `State filter` select, an `Approvals` column showing `k of n approved` and a status line for a recorded partial approval.
The approval decision ledger lists every download approval request and every recorded decision newest first and can be filtered, cursor-paged and exported (D-N14j). `GET /workbench/download-approvals/decisions` accepts `action` (`requested`, `approved`, `rejected`), `actor`, `kind`, `approvalId`, `limit` (1..200, default 50) and `before` (an exclusive sequence cursor returned as `nextBefore` by the previous page); filters must match retained approvals exactly, unknown query keys answer 400 `E_VALIDATION_FAILED`, malformed values answer 422 `E_VIEW_BAD_INPUT`, reading requires one of `readRoles` and the response is `{ results: { entries, total, nextBefore } }` where `total` counts every matching event before the cursor and page window. Each entry carries `sequence`, `at`, `action`, `actor`, `approvalId`, `kind`, `subject`, `reason` and `requiredApprovals`; a request is ordered before decisions recorded at the same millisecond and decisions keep their recording order. `GET /workbench/download-approvals/decisions/export` accepts the same filters without paging, requires reading approval and opens a `download-approval-export` approval unless the caller already carries an approved `x-novadb-download-approval` header or a bypass role, and then downloads `download-approval-decisions-<compact ISO timestamp>.json` containing `{ schema: 1, exportedAt, count, entries }`. The Workbench page adds a `Decision ledger` panel with an `Action filter` select, `Refresh decision ledger`, `Export decision ledger` and the cursor-driven `Load older decisions` button that enables only while older matching events remain; exporting the ledger under approval follows the same pending, approve and retry flow as every other download.
A requester can withdraw their own pending download approval before any download redeems it (D-N14k). `POST /workbench/download-approvals/<approvalId>/withdraw` takes an optional JSON body with only a `reason` (1..200 printable characters; an absent body means no reason) and answers `{ approval }` with `state: "withdrawn"`, `decidedBy` set to the requester and `decidedAt` to the withdrawal time. Every other caller answers 403 `E_VIEW_FORBIDDEN`, an unknown identifier answers 404 `E_VIEW_NOT_FOUND`, and withdrawing an approved, rejected, expired or consumed approval answers 409 `E_VIEW_CONFLICT`; repeating the requester's own withdrawal is idempotent and keeps the first time and reason. A withdrawn approval keeps any approvals it already collected, cannot be decided anymore (409), cannot redeem a download (403) and appears under the `state=withdrawn` listing filter; its ledger carries a trailing `withdrawn` event (also selectable with `action=withdrawn` and present in exports). The Workbench page adds a `Withdraw` button to pending approval rows, a `Withdrawn` option in the state filter and ledger action filter, and clears the pending download when the withdrawn approval is that download's approval.
Each download kind can carry its own approval policy (D-N14l). Add `policies` to `workbenchDownloadApproval`: an array of at most four entries, one per guarded kind (`overview-history-export`, `alarm-activity-export`, `transcript-export`, `download-approval-export`), each holding `kind` plus at least one of `ttlMs` (1000..86400000), `requiredApprovals` (1..5), `allowSelfApproval` or `approverRoles` (1..8 distinct role names). Omitted fields inherit the node-wide values, duplicate kinds, unknown keys, entries without an override and out-of-range values are rejected at startup, and the resolved policy is stored on each approval from the moment it is requested: its `expiresAt` uses the policy lifetime, its `requiredApprovals` the policy quorum, decisions apply the policy's `allowSelfApproval` and the `approve`/`reject` routes require the policy's `approverRoles` for the approval's kind (the node-wide `approverRoles` still apply to kinds without a policy). Configurations without `policies` behave exactly as before.
Request and decision events of download approvals can be announced to a webhook (D-N14m). Add `notify` under `workbenchDownloadApproval`: a required absolute http or https `url`, an optional `token` sent as `Authorization: Bearer <token>`, and the optional bounds `maxAttempts` (1..10, default 5), `baseDelayMs` (10..60000, default 1000) and `timeoutMs` (100..30000, default 5000). Every newly requested approval and every transition from pending to approved, rejected or withdrawn enqueues one JSON payload containing `event`, the approval snapshot (`approvalId`, `kind`, `state`, `subject`, `fingerprint`, `requestedBy`, `requestedAt`, `expiresAt`, `requiredApprovals`, `decisions`) plus `actor`, `reason` and `occurredAt`; idempotent repeated requests and decisions do not enqueue duplicates. Entries live in `workbench-download-approval-outbox.json` under `dataDir`, are posted with `x-nova-download-approval-delivery` and `x-nova-download-approval-event` headers, retry with exponential backoff until `maxAttempts` is spent and then become dead letters. `GET /workbench/download-approvals/notifications` (read roles) flushes due deliveries and lists them newest first with `state`, `approvalId`, `event`, `limit` and `offset` filters; `POST /workbench/download-approvals/notifications/:deliveryId/replay` (node approver roles) returns a dead delivery to pending. A background scheduler flushes due retries every `workbenchDownloadApprovalDeliveryIntervalMs` milliseconds (10..3600000, default 5000 when `notify` is configured).
The Workbench page exposes an outbound notification outbox under Overview as Notification deliveries (D-N14n). The listings show the newest deliveries first with delivery identifier, approval identifier, download kind, event, state, attempt count against the configured budget, last HTTP status, last error and delivery timestamp. Filter by delivery state (`pending`, `delivered`, `dead`), event (`requested`, `approved`, `rejected`, `withdrawn`) or download kind (`overview-history-export`, `alarm-activity-export`, `transcript-export`, `download-approval-export`); invalid values on the HTTP API return 422 `E_VIEW_BAD_INPUT`. Twenty deliveries are shown per page and Load older deliveries appends the next page until every matching delivery is visible. A dead delivery carries a Replay button (node approver roles on the HTTP API) that returns it to pending and reloads the first page.
Download approval notifications can fan out to named targets with their own subscriptions and retry settings (D-N14o). Add an optional `targets` array (1..8 entries) under `notify`; each entry accepts `id` (`[a-z0-9][a-z0-9-]{0,31}`, unique), an optional `url`, an optional `token` (`null` disables an inherited token), optional `maxAttempts`, `baseDelayMs` and `timeoutMs`, and optional non-empty `events` and `kinds` subsets. Every omitted field inherits the node-wide `notify` value; `notify.url` may be omitted only when every target supplies its own URL, and a `notify` without `targets` behaves as the single implicit `default` target. Subscribed targets each receive their own delivery (same payload, distinct delivery identifier and target header `x-nova-download-approval-target`) with their own retry budget and backoff; events and download kinds a target does not subscribe to produce no delivery for it. Deliveries whose target is later removed from the configuration become dead letters immediately with `notification target "<id>" is not configured` and can be replayed. `GET /workbench/download-approvals/notifications` accepts a `target` filter (malformed identifiers return 422) and its page lists the configured target identifiers under `targets`; the outbox document is written as schema 2 while schema 1 files still load as `default` deliveries. The Notification deliveries panel shows a Target column and a target select built from the configured targets.
Download approval notification deliveries can be searched and inspected in Workbench (D-N14p). `GET /workbench/download-approvals/notifications` accepts an optional `q` query parameter: a non-empty string of at most 128 characters matched case-insensitively against the delivery identifier, target identifier, approval identifier, event, download kind, delivery state, last error and serialized payload body, combined with the existing state, approvalId, event, kind and target filters before paging; blank or longer values return 422. In the Notification deliveries panel type into Search deliveries and press Enter or the Search notification deliveries button (or clear the field) to reload the first page with the search applied; every row has a View button that opens Delivery details showing the timestamps, attempts, last status and error and the formatted JSON payload, and Close delivery details hides the region.
Download approval notification webhooks can be signed with HMAC-SHA256 and rotated without downtime (D-N14q). Configure `workbenchDownloadApproval.notify.secret` as the shared signing secret (targets inherit it; a target sets `secret: null` to opt out) and optionally `previousSecret` together with `previousSecretExpiresAt` (epoch milliseconds) to keep co-signing the previous secret during a rotation window; targets accept the same fields as overrides. Each signed delivery carries `x-nova-download-approval-signature: sha256=<hex>` over the exact request body, and while the clock is before `previousSecretExpiresAt` also `x-nova-download-approval-signature-previous: sha256=<hex>`; verify either signature during a rotation and only the current one after the window ends. Configurations that pair a previous secret with a missing, non-integer or non-positive expiry, or declare a rotation without a signing secret, are rejected at startup with the exact field path.
Download approval notification deliveries can be reviewed per target and administered in Workbench (D-N14r). The notification panel lists per-target totals of pending, delivered, dead and cancelled deliveries computed over every retained entry; filters narrow the delivery table without changing those totals. Pending rows expose a Cancel action backed by `POST /workbench/download-approvals/notifications/:deliveryId/cancel` that prevents further attempts; cancelling while an attempt is in flight discards that attempt's outcome. Dead rows still replay individually; Replay dead deliveries calls `POST /workbench/download-approvals/notifications/replay-dead` and replays every dead delivery for the selected target filter, or every dead delivery on the node when no target is selected. Purge terminal deliveries calls `POST /workbench/download-approvals/notifications/purge` and removes delivered, dead and cancelled deliveries for the selected target filter (or all targets), never pending deliveries. The delivery state filter includes `cancelled`.

Receivers can acknowledge or reject a delivered approval notification with a signed receipt (D-N14s). After receiving a delivery, compute the canonical string `receipt.v1`, the request timestamp in epoch milliseconds, the delivery identifier, the receipt status (`acknowledged` or `rejected`), and the optional actor and note joined by newlines; sign it with the target's HMAC secret and call `POST /workbench/download-approvals/notifications/:deliveryId/receipt` with the JSON body `{"deliveryId", "status", "actor", "note"}`, the `x-nova-download-approval-receipt-timestamp` header and the `x-nova-download-approval-receipt-signature: sha256=<hex>` header. The receipt must arrive within 300000 ms of the node clock and is verified against the target's current secret or a previous secret inside its rotation window. A first receipt answers 201; repeating the recorded status answers 200 and keeps the original receipt; a different status answers 409; receipts for pending, dead or cancelled deliveries answer 409 as well, unsigned or stale requests answer 401 and unknown deliveries answer 404. The notification panel shows the receipt status in a Receipt column and the receipt status, actor, note and receive time in the delivery details section, and search matches those receipt fields.

Receivers can verify the timestamped outbound signature of each approval notification delivery (D-N14t). Signed targets receive the `x-nova-download-approval-signature-timestamp` header carrying the attempt instant in epoch milliseconds, the `x-nova-download-approval-signature: sha256=<hex>` header computed over the canonical string `notification.v1`, that timestamp, the delivery identifier, the event and the exact raw body joined with newlines, and during a secret rotation also `x-nova-download-approval-signature-previous` computed the same way with the previous secret. To verify a request, read the timestamp with `parseWorkbenchDownloadApprovalNotificationSignatureTimestamp(header, now)`, which accepts at most 300000 ms of clock skew and raises 401 `E_UNAUTHORIZED` otherwise, then call `verifyWorkbenchDownloadApprovalNotificationSignature(secret, { deliveryId, event, body }, timestampMs, signature)` with the delivery and event headers and the unmodified body. Each retry re-signs with its own attempt timestamp so stale timestamps fall outside the window; unsigned targets receive none of these headers and the body format is unchanged.

Operators can rotate the signing secret of a download approval notification target without restarting the node (D-N14u). Call `POST /workbench/download-approvals/notifications/rotate-secret?target=<id>` with an approver role and an optional JSON body `{ "windowMs": <60000..604800000> }` (the default window is one day). The response carries the new `dlsec_<48 hex>` secret exactly once with its `target` and the ISO `expiresAt` of the window in which the replaced secret is still accepted; the request fails with 422 `E_VIEW_BAD_INPUT` when the target is unsigned or the body or window is invalid and with 404 `E_VIEW_NOT_FOUND` when the target is not configured. After a rotation, deliveries and receipt verification use the new secret, the previous `x-nova-download-approval-signature-previous` header and receipt verification still accept the replaced secret until `expiresAt`, and the rotation is stored in `workbench-download-approval-notify-rotations.json` under `dataDir` so it survives a restart. Editing the configured secret in the node configuration supersedes the persisted rotation because a rotation applies only while the target still carries the configured secret it replaced.

Operators can supply their own replacement signing secret and inspect the rotation audit trail (D-N14v). `POST /workbench/download-approvals/notifications/rotate-secret?target=<id>` accepts `{ "windowMs": <60000..604800000>, "secret": "..." }`; when `secret` is omitted the node generates a `dlsec_<48 hex>` secret, while a supplied secret must be a visible ASCII string of 32 to 512 characters and must differ from the current signing secret (otherwise the request fails with 422 `E_VIEW_BAD_INPUT`). Every successful rotation appends one `secret.rotated` audit event naming the target, the acting principal, the source (`generated` or `operator`), the accepted window, the non-reversible `sha256:<16 hex>` fingerprints of the new and replaced secrets and the ISO expiry of the previous-secret window; secrets are never stored or returned in the trail. `GET /workbench/download-approvals/notifications/rotations` requires a read role and accepts `limit` (1..200, default 50), the exclusive sequence cursor `before`, `target`, `actor` and `source`; it returns `{ "events": [...], "matched": <n>, "total": <n>, "nextBefore": <sequence|null> }` with the newest event first, where `nextBefore` is the cursor for the next older page. The trail keeps the 200 most recent events in a `0600` `workbench-download-approval-notify-audit.json` document under `dataDir` and survives restarts.

Notification targets can deliver Slack Block Kit or PagerDuty Events API v2 payloads instead of the generic envelope (D-N14w). Configure `workbenchDownloadApproval.notify` with `"format": "generic" | "slack" | "pagerduty"` (default `generic`), optional `slack` settings and optional `pagerduty` settings, either at the top level or per entry of `targets`. `slack` accepts `channel` (`#channel`, `@user` or a bare identifier of up to 80 characters), `username` (up to 80 visible ASCII characters) and `iconEmoji` (a `:name:` shortcode of up to 64 characters); Slack deliveries carry `text`, a Block Kit `blocks` array (header, approval fields, optional reason and a context line) and only the overrides that are set. `pagerduty` requires `routingKey` of 16..64 alphanumeric characters; the first `requested` event triggers a `warning` incident with the notification as `custom_details` and every later event (`approved`, `rejected`, `withdrawn`) resolves the same approval-scoped `dedup_key`. A target without an explicit `format` inherits the top-level format and its Slack or PagerDuty settings; a target declaring its own `format` uses only its own settings, and setting `slack` on a non-Slack target or `pagerduty` on a non-PagerDuty target fails startup with a `ConfigError` naming the offending field. The PagerDuty routing key is injected only into the delivered JSON envelope and is covered by the outbound HMAC signature; the persisted outbox document and `GET /workbench/download-approvals/notifications` never contain it. Listings of tried deliveries show the stored Block Kit or routing-key-free PagerDuty body of each target.

Replication byte counters, exchange latency histograms, per-seed backoff and query/extension scrape metrics are available (D-N13a). `GET /cluster/replication/sync` reports cumulative `pulledBytes` and `pushedBytes` per peer, and `GET /cluster/replication/metrics` adds `novadb_cluster_replication_sync_peer_pulled_bytes{peer,mode}`, `novadb_cluster_replication_sync_peer_pushed_bytes{peer,mode}` and the `novadb_cluster_replication_sync_exchange_duration_seconds{peer,mode,direction}` histogram (buckets 5 ms to 10 s plus `+Inf`, only for peers that completed at least one exchange). Peer directory refreshes keep per-seed health visible as `seeds` in `GET /cluster/replication/peers`: each entry reports `consecutiveFailures`, `nextAttemptAt`, `lastAttemptAt`, `lastSuccessAt` and `skipped`. Background rounds skip seeds inside their exponential backoff window, while `POST /cluster/replication/peers/refresh` and other explicit refreshes still contact every configured seed; a round that skips every seed leaves the directory view and its timestamps unchanged. `GET /metrics` adds query counters `novadb_query_requests_total{lang,outcome}`, per-language duration histograms `novadb_query_duration_seconds`, successful row totals `novadb_query_rows_total{lang}` and, when extension lifecycle is enabled, `novadb_extension_slot_info`, `_installed_versions`, `_busy`, `novadb_extension_approvals{state}`, eleven approval gauges and `novadb_extension_approvals_next_deadline_timestamp_seconds`; the JSON snapshot carries them under `queries` and `extensions`. The Workbench peer directory line ends with `; seeds <peer> ok|failing (N)` and marks skipped seeds with `[skipped]`.

A change cursor that fell behind the replicated register's retention window answers `410 Gone` (D-N12y). The ledger retains at most `capacity` entries and records the highest evicted revision as `retainedFrom` (also returned on every change page and in `GET /cluster/replication/metrics`). `GET /cluster/replication/changes?since=<n>` answers `410` with `E_CLUSTER_REPLICATION_CURSOR_EXPIRED` whenever `n` is below that floor; the problem `context` carries `retainedFrom`, `cursor` and `epoch` so a client can resynchronize from `GET /cluster/replication/export` and resume from `cursor`. Cursors at or above the floor keep working, and overwriting a key never advances the floor. The synchronizer applies this recovery automatically, counts each reset in its per-peer `pullResets` field (`novadb_cluster_replication_sync_peer_pull_resets`) and resumes incremental pulls from the peer's supplied cursor after one full-export reconciliation. For monitoring, `GET /metrics` composes the Prometheus text exports of cluster replication (when `clusterReplication` is configured), the storage event journal and run progress (when `runProgress` is configured) into one scrape document in that fixed order; it accepts only `format` (`prometheus` default, `json` for the structured snapshot) and rejects other keys or formats with `400 E_VALIDATION_FAILED`.

`GET /cluster/replication/metrics` exports replication health for scraping (D-N12x). With `format=json` (default) it answers `nodeId`, the `replication` counters (`records`, `capacity`, `conflicts`, `resolutions`, `revision`, `epoch`), and `sync` (`intervalMs`, per-peer health with `pulled`, `pushed`, `conflicts`, `pullCursor`, `lastSuccessAt`) and `directory` (`configured`, `discovered`, `failedSources`, `refreshedAt`) sections; the last two are `null` when synchronization or peer discovery is not configured. With `format=prometheus` it answers the Prometheus text exposition format: `novadb_cluster_replication_records_retained`, `novadb_cluster_replication_records_capacity`, `novadb_cluster_replication_conflicts_retained`, `novadb_cluster_replication_resolutions_retained`, `novadb_cluster_replication_revision`, per-peer `novadb_cluster_replication_sync_peer_state{peer,mode,state}`, `..._consecutive_failures`, `..._pulled`, `..._pushed`, `..._conflicts`, `..._pull_cursor` (`0` before the first pull), `..._last_success_timestamp_seconds` (only for peers that have succeeded), and directory gauges `novadb_cluster_replication_directory_configured`, `_discovered`, `_failed_sources`, `_last_refresh_timestamp_seconds` (`0` before the first refresh). The route requires `clusterReplication` (404 otherwise), rejects query keys other than `format` and formats other than `json`/`prometheus` with `400 E_VALIDATION_FAILED`, and never contacts peers. The peer directory now also refreshes in the background on the synchronizer's scheduled interval when `clusterReplicationSync.intervalMs` is set (manual mode refreshes only through `POST /cluster/replication/peers/refresh`), coalesces concurrent refreshes into one seed round and stops its timer when the server closes. The Workbench replication panel shows a `Refresh peers` button whenever peer discovery is configured and reports the refresh outcome below the directory line.


Nodes can replicate a keyed object-manifest register in both directions and resolve conflicts deterministically (D-N12s) by enabling the `clusterReplication` server option (requires `clusterClock`; accepted keys `stateFile`, `capacity`, `conflictCapacity` and `now`; without the option the five routes below answer 404 `E_NOT_FOUND`, and enabling it without `clusterClock` fails configuration with `clusterReplication: requires clusterClock`). `POST /cluster/replication/records` accepts only `{ "target", "key", "sha256", "size" }` or a tombstone `{ "target", "key", "deleted": true }` (optional `sha256: null` and `size: 0`) and answers 201 with `{ "record", "conflict", "records", "conflicts" }`; a local write takes a fresh clock tick as its stamp and the previous clock reading as its causal floor, and the stored record is `{ "target", "key", "sha256", "size", "deleted", "origin", "stamp", "floor" }`. `GET /cluster/replication/records` returns `{ "records", "total" }` ordered by `target` then `key` with optional `target`, `prefix` and `limit` (1 to 500, default 100); `GET /cluster/replication/export` returns `{ "nodeId", "records" }`. `POST /cluster/replication/merge` accepts only `{ "peerId", "records" }` with at most 512 entries and returns `{ "peerId", "accepted", "applied", "unchanged", "conflicts", "records", "totalConflicts" }`, where `conflicts` lists the identifiers of conflicts newly recorded by this merge. `GET /cluster/replication/conflicts` returns `{ "conflicts", "total" }` newest first with optional `target`, `key` and `limit`, each `{ "id", "target", "key", "winner", "loser", "rule", "at" }` where `rule` is `stamp` or `digest` and both versions carry `{ "origin", "stamp", "sha256", "size", "deleted" }`. A version whose floor covers another's stamp overwrites it causally without a conflict; concurrent versions with the same payload converge on the newer metadata without a conflict; concurrent versions with different payloads record one conflict resolved by the higher stamp (or by payload digest when a corrupted pair reuses one stamp) so repeated or reordered merges converge to the same register. Registers live in `cluster-replication.json` (schema 1, capacity 1 to 4096 default 256 evicting the oldest stamp first, conflict capacity 1 to 1024 default 128 evicting the oldest conflict id first), are written atomically before in-memory changes and answer 500 `E_CLUSTER_REPLICATION_STATE_FAILED` without changing state when the write fails; malformed bodies, records, queries or peer identifiers answer 400 `E_VALIDATION_FAILED`.
Object conditional writes can be coordinated across processes through the write ledger (D-N12n). Configure the server option `storageWriteLedger` with optional `stateFile` (default `storage-write-ledger.json` under the data directory), `capacity` (16 to 4096, default 256), `now`, `lockTimeoutMs` and `lockStaleMs`; only those keys are accepted. Without it the three routes below answer 404 `E_NOT_FOUND`. `GET /storage/object-ledger` accepts the optional query parameters `target` (namespace slug), `prefix` and `limit` (1 to 500, default 100) and returns `{ "entries": [...], "total" }` sorted by target then key; each entry names `target`, `key`, a monotonic `generation`, `sha256`, `size`, the strong ETag `"<sha256>"` and `updatedAt`. `GET /storage/object-ledger/head` requires `target` and `key` and returns `{ "entry": <entry or null> }`. `POST /storage/object-ledger/commit` accepts a closed `{ "ops": [...] }` body with 1 to 64 operations, each holding `target`, `key`, `sha256`, `size` and the optional preconditions `ifMatch` (quoted ETag), `ifNoneMatch` (boolean, exclusive with the other two) and `expectedGeneration` (absent objects are generation 0). All preconditions are checked against the state before the commit under a cross-process lock, so a conflicting batch answers 412 `E_PRECONDITION_FAILED` and writes nothing, while a successful batch increments each object's generation and answers `{ "committed": [...], "entries" }`. The ledger document is written atomically, survives restarts, evicts the stalest entries first when full, loads empty when damaged and fails with 500 `E_STORAGE_WRITE_LEDGER_STATE_FAILED` when it cannot be persisted.

Multi-step runtimes can publish step-level progress, replayable events and Prometheus metrics (D-N12o). Configure the server option `runProgress` with optional `stateFile` (default `run-progress.json` under the data directory), `capacity` (4 to 1024, default 64), `now`, `lockTimeoutMs` and `lockStaleMs`; only those keys are accepted. Without it the seven routes below answer 404 `E_NOT_FOUND`. `POST /snapshots/runs/progress` accepts `{ "runId", "steps" }` with 1 to 32 unique step names and answers 201 with the run view (`running`, every step `pending`) and the first event `run.started`; a duplicate run id answers 412 `E_PRECONDITION_FAILED`. `POST /snapshots/runs/progress/:runId/steps` accepts `{ "step", "status", "reason"?, "detail"? }` where `status` is `running`, `succeeded`, `failed`, `skipped` or `cancelled`; `failed` and `cancelled` require a typed `reason` from `timeout`, `cancelled`, `lease-lost`, `backend-error`, `validation-error`, `precondition-failed`, `not-found` and `unknown`, the other statuses reject one, and `detail` is 1 to 240 printable characters. `POST /snapshots/runs/progress/:runId/complete` accepts `{ "status", "reason"?, "detail"? }` with `succeeded`, `failed` or `cancelled` under the same reason rule and closes open steps as `skipped` first. `GET /snapshots/runs/progress/:runId` accepts an optional `afterSeq` cursor and answers `{ "run", "events" }` where every event carries a global `seq`, type, step, statuses, reason, detail and instant, so clients replay from the last seen sequence after a reconnect or restart. Repeating the identical terminal transition is a no-op; any other change to a settled step or run answers 409 `E_RUN_PROGRESS_TRANSITION`. `GET /snapshots/runs/progress/metrics` answers run, step and failure counts with the lifetime event count, or with `?format=prometheus` the text exposition series `novadb_run_progress_runs`, `novadb_run_progress_steps`, `novadb_run_progress_step_failures` and `novadb_run_progress_events_total`. The journal is written atomically, survives restarts, evicts the oldest settled runs before active ones when full, loads empty when damaged and fails with 500 `E_RUN_PROGRESS_STATE_FAILED` when it cannot be persisted.


`GET /snapshots/runs/progress` lists every retained run newest first by `startedAt` then `runId` and returns `{ "runs": [...], "total": <count> }`; without `runProgress` it answers 404 `E_NOT_FOUND` (`run progress is not configured`). The Workbench page served at `/workbench/ui/` includes a **Runs and object writes** section that calls the run progress and object ledger routes directly (sending the tenant header from the Tenant field): **Refresh runs** reloads the tracked-run table, the object ledger table and the run metrics line; **Start run**, **Update step** and **Complete run** post, respectively, a run with 1 to 32 unique step names, a step transition with optional typed reason and detail, and a terminal run status (`succeeded`, `failed` or `cancelled`, with a reason for the last two); **View events** replays a run's events after the given sequence cursor; **Look up object** calls the head route; **Commit object** posts one operation with optional create-only (`ifNoneMatch`) or expected-generation precondition, which cannot be combined. Client-side checks require a run id and at least one step, a non-negative integer size and expected generation, and a SHA-256 value; any server error such as 412 `E_PRECONDITION_FAILED` is shown in the section alert region with its code and detail. When a feature is not configured on the node, its panel reports that state instead of failing.

`GET /snapshots/runs/progress/stream` is a server-sent event stream over the durable journal (D-N12q). It accepts `afterSeq` (default 0), optional `runId`, `follow` (`true` or `false`, default `true`), `maxEvents` (1 to 10000, default 1000), `heartbeatMs` (100 to 600000, default 15000) and `timeoutMs` (0 disables, up to 86400000). A `Last-Event-ID: run-<seq>` header takes precedence over `afterSeq` so a reconnecting client resumes after the last delivered frame. Each frame carries `id: run-<seq>`, `event: run.started|step.updated|run.completed` and the full event JSON as `data:`; heartbeat comments are `: keep-alive`. The stream replays recorded events first, then follows events appended by later mutations in the same node process, and ends normally at `maxEvents`, at `timeoutMs` when non-zero, on client disconnect or when a slow consumer exceeds a 64-frame backpressure queue. Query values outside their closed ranges, malformed cursors, invalid `runId` values or a malformed `Last-Event-ID` answer 400 `E_VALIDATION_FAILED`; without `runProgress` the route answers 404 `E_NOT_FOUND` (`run progress is not configured`). The Workbench **Runs and object writes** section includes **Follow live events**, which opens this stream with the tenant header, appends arriving events to the event list, refreshes the tracked-run table and metrics, keeps the last sequence for resumption after **Stop live follow**, and reports connected, stopped and failed states; the session remains single-node.


Snapshot schedules coordinate across processes and nodes with run leases (D-N12f). Configure `snapshotSchedules.runLease` with optional `leaseMs` (milliseconds, 100 to 600000, default 15000), `heartbeatMs` (1 to `leaseMs - 1`, default a third of `leaseMs`) and `holderId` (stable node identity matching the lease pattern, default sanitized `hostname:pid`). Lease documents are written under `<dataDir>/snapshot-schedule-runs` as `<scheduleId>.<encoded tenant>.lease`, so two server processes sharing a data directory never run the same schedule at once: a tick on a node that does not hold the lease skips the schedule and records a `schedule.run_skipped` activity event, while `POST /snapshots/schedules/{id}/run` and job retries answer 409 `E_SNAPSHOT_SCHEDULE_RUN_IN_PROGRESS` when another node holds a live lease, naming the holder and remaining lease time. While a capture runs a heartbeat renews the lease; if renewal fails or another node takes over, the captured snapshot is tombstoned, no job is recorded, a `schedule.run_skipped` event is written, manual and retry triggers fail with 500 `E_SNAPSHOT_SCHEDULE_STATE_FAILED` and automatic ticks return no result. Releasing is idempotent, and a node whose lease lapsed cannot renew or release the new holder's claim. `SnapshotScheduleRunLeaseStore` and `parseSnapshotScheduleRunLeaseOptions` are exported from the package index for custom tooling.

Storage transports accept cancellation through `AbortSignal` (D-N12e). `packages/node/src/http/storage-abort.ts` (re-exported from the package index) provides `STORAGE_ABORT_ERROR_CODE = 'ABORT_ERR'`, `createStorageAbortError`, `isStorageAbortError`, `throwIfStorageAborted`, `linkStorageAbort`, `sleepWithStorageAbort` and `uploadStorageObject` for custom backends. `FileObjectStoreBackend.upload(sourcePath, destKey, signal?)` refuses an aborted signal before touching disk and removes the `.partial` file when a signalled stream copy is cancelled; S3, GCS and Azure backends accept `signal` on `upload`, throw `AbortError` with `code: 'ABORT_ERR'` for external cancellation (never confused with `ETIMEDOUT`), never retry a cancelled upload and stop retry backoff when the signal aborts. Existing two-argument backends ignore the optional third argument. Every HTTP request exposes an abort signal tied to its response and passes it to upload part and completion handlers: a client that disconnects mid-write cancels the in-flight backend upload and the part is not recorded; a cancellation before or during completion returns `E_UPLOAD_WRITE_FAILED` (`upload <id> cancelled before completion` / `upload <id> cancelled during final write`) and keeps the session and staged parts so the client can retry. Snapshot captures with `activeDeadlineSeconds` abort their in-flight chunk upload when the deadline elapses (`E_SNAPSHOT_SCHEDULE_RUN_TIMEOUT`) and best-effort delete the chunk key if an upload settles after the timeout, preventing orphan objects; uploads failing before the deadline still report `E_SNAPSHOT_WRITE_FAILED`.

Editing `retryPolicy` on a snapshot schedule re-evaluates its job timeline (D-N8f). Pending automatic retries are rescheduled from the job's `finishedAt` under the new policy; a pending retry the new policy no longer allows (a cleared policy, or an attempt above the new `maxRetries`) is cleared and stamped with `retryCancelledAt` at the later of the edit time and the job finish time. Failed jobs that never had a pending retry are stamped the same way, so turning retries back on never revives old failures; cancelled jobs, already retried parents and captured jobs are left alone. In Workbench the job rows show the new `next retry` timestamp or the cancelled marker, and the schedule reloads cleanly after a restart.
Snapshot schedules can choose how a tick that missed its starting deadline is handled (D-N8e). Pass `misfirePolicy` (`skip` or `fire-once`; default `skip`) to `POST /snapshots/schedules` or `PATCH /snapshots/schedules/{id}`. Every schedule reports the cumulative `missedRunCount` and the `lastMissedAt` timestamp of the latest miss. When a due scheduled tick arrives past `startingDeadlineSeconds`, the missed grid points are counted (every whole interval elapsed since `nextRunAt`, at least one) and added to `missedRunCount`, `schedule.run_missed` is logged, and then `skip` discards the tick and moves `nextRunAt` one interval past the tick while `fire-once` runs one late capture right away (logged as `schedule.ran` as well). Schedule state is written as schema 10 in `snapshot-schedules.json`; schema 1 through 9 files load with `misfirePolicy: "skip"`, `missedRunCount: 0` and `lastMissedAt: null` and are upgraded on the next change. In Workbench, the schedule table shows the policy in the `Misfire` column and the cumulative count in the `Missed` column.
Snapshot schedules can be edited in place (D-N8d). Send `PATCH /snapshots/schedules/{id}` with one or more of `intervalSeconds`, `retention`, `retryPolicy`, `successfulJobsHistoryLimit`, `failedJobsHistoryLimit`, `concurrencyPolicy`, `startingDeadlineSeconds` and `activeDeadlineSeconds`. Omitted fields stay unchanged; `retryPolicy: null`, `startingDeadlineSeconds: null` and `activeDeadlineSeconds: null` clear the corresponding setting. `table`, `scheduleId`, `paused` and run outcomes cannot be patched (use pause/resume for pause state); an empty body or unknown field is rejected with 400 `E_VALIDATION_FAILED`, and an unknown or other-tenant schedule is 404 `E_NOT_FOUND`. Changing `intervalSeconds` restarts the next run one full new interval after the edit; other edits keep the pending run, and shrinking a history quota removes excess jobs at once (pending retries stay). Every successful edit records a `schedule.updated` activity event whose summary lists the changed fields; Workbench offers a `schedule.updated` filter.
Snapshot schedules can bound how long a run may stay active (D-N8c). Pass `activeDeadlineSeconds` (an integer from 1 to 86400, or `null`; default `null`) to `POST /snapshots/schedules`; the schedule object returned by `GET /snapshots/schedules` and `GET /snapshots/schedules/{id}` carries the value. When a run stays active longer than the deadline, the capture is aborted: in-flight chunk uploads are cut off, already uploaded chunks are deleted, no snapshot is recorded, the job is stored as failed with `E_SNAPSHOT_SCHEDULE_RUN_TIMEOUT`, `schedule.run_timed_out` is logged, and the retry policy applies to the failure. A run finishing exactly on the deadline still succeeds, and `null` waits indefinitely. Schedule state is written as schema 9 in `snapshot-schedules.json`; schema 1 through 8 files load with `activeDeadlineSeconds: null` and are upgraded on the next change. In Workbench, the schedule table shows the timeout in the `Timeout` column as `<seconds> s`, or `-` when unset, and the activity filter offers `schedule.run_timed_out`.
Snapshot schedules can declare a starting deadline (D-N8b). Pass `startingDeadlineSeconds` (an integer from 1 to 86400, or `null`; default `null`) to `POST /snapshots/schedules`; the schedule object returned by `GET /snapshots/schedules` and `GET /snapshots/schedules/{id}` carries the value. When a scheduled tick arrives later than `nextRunAt` plus the deadline, the run is missed: nothing is captured, no job is recorded, the event `schedule.run_missed` is logged and `nextRunAt` moves one interval past the tick. A tick exactly on the deadline still runs, and manual runs, manual retries and automatic retries ignore the deadline. Schedule state is written as schema 8 in `snapshot-schedules.json`; schema 1 through 7 files load with `startingDeadlineSeconds: null` and are upgraded on the next change. In Workbench, the schedule table shows the deadline in the `Deadline` column as `<seconds> s`, or `-` when unset, and the activity filter offers `schedule.run_missed`.
Snapshots schedules now declare a concurrency policy (D-N8a). Pass `concurrencyPolicy` as `allow`, `forbid` or `replace` to `POST /snapshots/schedules`; the default is `allow`, which lets every trigger start even while another run of the same schedule is in flight. `forbid` keeps at most one run: a manual `POST /snapshots/schedules/{id}/run` or `POST /snapshots/schedules/{id}/jobs/{jobId}/retry` while a run is active answers 409 `E_SNAPSHOT_SCHEDULE_RUN_IN_PROGRESS`, a due tick is skipped and its `nextRunAt` moves one interval past the tick while the event `schedule.run_skipped` is recorded, and a due automatic retry is skipped with its pending `nextRetryAt` kept for the next tick. `replace` lets the new trigger start and marks the in-flight run superseded: the event `schedule.run_replaced` is recorded, the superseded run discards its result, and a superseded manual run or retry answers 409 `E_SNAPSHOT_SCHEDULE_RUN_REPLACED`. Superseded runs leave no job entry in the job timeline; a snapshot they already captured stays in the snapshot catalog until retention recycles it. Schedule state is written as schema 7 in `snapshot-schedules.json`; schema 1 through 6 files load with the `allow` policy and are upgraded on the next change. In Workbench, the schedule table shows the policy in the `Concurrency` column.
Snapshot schedule job history is now capped separately for successes and failures (D-N7z). Pass `successfulJobsHistoryLimit` and/or `failedJobsHistoryLimit` (integers from 0 to 20, default 20) to `POST /snapshots/schedules`; the schedule object returned by `GET /snapshots/schedules` and `GET /snapshots/schedules/{id}` carries both. After each run the job timeline keeps the newest quota captured jobs and the newest quota failed jobs for that schedule; a failed job that still has a pending automatic retry is never dropped by these quotas, only by the global 256-job cap. Cancelling a pending retry can therefore retire the oldest non-pending failure, and a quota of `0` keeps no jobs of that status. Schedule state is written as schema 6 in `snapshot-schedules.json`; schema 1 through 5 files load with both quotas at 20 and are upgraded on the next change. In Workbench, the schedule table shows the quotas in the `History` column as `<successful> ok / <failed> failed`.
Snapshot schedules can now be paused and resumed without catch-up (D-N7y). `POST /snapshots/schedules/{id}/pause` suppresses scheduled captures and pending automatic retries until `POST /snapshots/schedules/{id}/resume`; both endpoints are idempotent, return the updated schedule and answer 404 `E_NOT_FOUND` when the schedule is missing or belongs to another tenant. Pausing does not clear pending `nextRetryAt` values: they resume draining after the schedule is resumed. Resuming skips missed intervals, setting `nextRunAt` to one full interval after the resume instant when the previous `nextRunAt` already passed, and preserving a still-future `nextRunAt`. Manual runs and manual retries remain allowed while paused and preserve `paused: true`. `POST /snapshots/schedules` accepts an optional boolean `paused` field to create a paused schedule directly. State is written as schema 5 in `snapshot-schedules.json`; schema 1 through 4 files load with `paused: false` and are upgraded on the next change. Real transitions record `schedule.paused` or `schedule.resumed`. Workbench shows `active`/`paused` in the schedule table with a `Pause` or `Resume` button and reports `Schedule paused: <scheduleId>.` or `Schedule resumed: <scheduleId>.`.
Snapshot schedule jobs with a pending automatic retry can now be cancelled, and their timelines page by cursor (D-N7x). `DELETE /snapshots/schedules/{id}/jobs/{jobId}/retry` clears the pending `nextRetryAt`, records `retryCancelledAt` and returns `{scheduleId, job}`; the failed job stays in the timeline and can still be retried manually. Calling it when no retry is pending answers 409 `E_SNAPSHOT_SCHEDULE_RETRY_NOT_PENDING`. `GET /snapshots/schedules/{id}/jobs` accepts `before=j<n>` (exclusive, must match a job id) alongside `limit` and returns `nextBefore` (`null` on the last page), walking older jobs newest first; `?before=j<n>` with an invalid value answers 400 `E_VALIDATION_FAILED`. Cancellation records a `schedule.retry_cancelled` storage activity event. State is written as schema 4 in `snapshot-schedules.json`; schema 1 through 3 files load with `retryCancelledAt: null` and are upgraded on the next change. Workbench shows a `Cancel retry` button for failed jobs with a pending retry, reports `Schedule retry cancelled: <jobId>.`, renders `retry cancelled <timestamp>` in the job timeline and includes `schedule.retry_cancelled` in the activity type filter.
Snapshot schedules can now retry failed jobs automatically with exponential backoff (D-N7w). Add an optional `retryPolicy` object to `POST /snapshots/schedules`: `{ maxRetries, baseDelaySeconds, maxDelaySeconds }` where `maxRetries` is an integer 1..9, `baseDelaySeconds` is 1..3600, `maxDelaySeconds` is 1..86400 and must be at least `baseDelaySeconds`; omit it or pass `null` to disable automatic retries. A failed job with a policy and `attempt <= maxRetries` reports `nextRetryAt` and is retried by the next `POST /snapshots/schedules/tick` or background tick after that instant; the delay is `min(maxDelaySeconds, baseDelaySeconds * 2^(attempt-1))` seconds after completion, and the retry is recorded with `trigger: "auto"`, `attempt + 1` and `retryOf` set to the failed job. Automatic retries never advance the schedule's `nextRunAt` and never change `lastRunAt`, `lastStatus` or `lastSnapshotId`; a manual `POST /snapshots/schedules/{id}/jobs/{jobId}/retry` also clears the parent's pending `nextRetryAt`, and deleting the schedule removes pending retries. Job objects gain `nextRetryAt` (ISO timestamp or `null`), run results gain `nextRetryAt`, and automatic retry runs appear in the tick `runs` array and in `schedule.ran` summaries as `(auto retry attempt <n>)`. Schedule state is written as schema 3 in `snapshot-schedules.json`; schema 1 and schema 2 files load with automatic retries disabled and are upgraded on the next change. Workbench schedule creation accepts `Max auto retries`, `Retry base seconds` and `Retry max delay seconds`, the schedules table shows a `Retry policy` column, and pending automatic retries are shown as `next retry <timestamp>` in the job timeline.
Snapshot schedules now record a durable job for every run and expose a retry timeline (D-N7v). `GET /snapshots/schedules/{id}/jobs` returns the schedule's jobs newest first as `{ scheduleId, jobs }`; each job is `{ jobId, scheduleId, tenant, table, trigger, attempt, retryOf, status, snapshotId, error, startedAt, finishedAt }` where `trigger` is `schedule`, `manual` or `retry`, `attempt` starts at 1 and increments along a retry chain and `retryOf` names the failed parent job. The endpoint accepts only `limit` (1..100, default 20); unknown query keys answer 400 `E_VALIDATION_FAILED` and missing or foreign schedules 404 `E_NOT_FOUND`. `POST /snapshots/schedules/{id}/jobs/{jobId}/retry` with an empty body retries a failed job that has not been retried and is below 10 attempts; the response has the same run shape as `POST /snapshots/schedules/{id}/run` (`jobId`, `attempt`, `trigger`, `retryOf`, `status`, `snapshotId`, `retention`, `error`, `nextRunAt`), the retry captures and applies retention like a normal run, and the schedule's `nextRunAt`, `lastRunAt`, `lastStatus` and `lastSnapshotId` are not modified by a retry. Retrying a captured job, an already retried job or a job at attempt 10 answers `409 E_SNAPSHOT_SCHEDULE_JOB_NOT_RETRYABLE`; unknown schedules or jobs answer 404. Deleting a schedule removes its job history. Schedule state is written as schema 2 in `snapshot-schedules.json`; schema 1 files from earlier releases still load and are rewritten as schema 2 on the next change. Workbench lists the newest jobs of each schedule under `Schedule jobs` with trigger, attempt, retry parent, status, outcome and completion time and provides a `Retry` button on failed jobs.
Storage activity endpoints also accept a NATS-style tokenized `subjectTopic` filter (D-N7u). Tokens are separated by `.`; a token equal to `*` matches exactly one token and a final token equal to `>` matches one or more trailing tokens. For example `orders.*` matches `orders.created` but not `orders.created.v1` or `orders`, `orders.>` matches `orders.created` and `orders.created.v1` but not `orders`, `orders.*.v1` matches `orders.created.v1` and `>` alone matches every non-null subject. A wildcard must occupy a whole token and `>` may only appear last; empty tokens, empty values, control characters and values longer than 256 characters answer 400 `E_VALIDATION_FAILED`. The filter applies to SSE replay and live frames, JSON/NDJSON history pages and streaming exports, and is combined with `subject`, `subjectPattern`, `type` and `from`/`to` using logical AND; records with a null subject identifier never match. Matching is linear in the number of tokens and uses no regular expression. In Workbench, use the `Subject topic` field next to the existing pattern field; the field filters the live timeline and history, is applied to exports and contributes a sanitized `-topic-<value>` segment to downloaded filenames.

Subjects can also be matched with a wildcard pattern (D-N7s). Pass `subjectPattern` to `GET /snapshots/events`, `GET /snapshots/events/history` or `GET /snapshots/events/export`: `*` matches any run of characters (including `.` and `/`) and `?` matches exactly one character, the whole `subjectId` must match, and records without a subject never match. Patterns are 1–256 characters without control characters (empty, over-long or control characters answer 400 `E_VALIDATION_FAILED`). Matching is linear-time without regular expressions. `subject` (exact) and `subjectPattern` can be combined and must both match, as must `type` and `from`/`to`; the pattern applies to live SSE frames as well as replay, history and exports. In Workbench, use the `Subject pattern` field (for example `orders-*` or `snapshot-?`); the timeline filters live rows with the same rule, history and export send `subjectPattern`, and exported files gain `-pattern-<sanitized>` in the filename.

Streams can also be bounded by queued bytes and their stream counters now survive restarts (D-N7r). `GET /snapshots/events` accepts `queueMaxBytes`: `0` (the default) keeps only the frame-count bound, and `256`–`4194304` also caps the UTF-8 bytes of frames queued while the client is not reading. A queued frame that would push the queue past either `queueLimit` frames or `queueMaxBytes` closes the stream with `event: closed` and reason `slow_consumer`, discarding the queued frames plus that frame; `GET /snapshots/events/metrics` now also reports `droppedBytes`, the UTF-8 bytes of every discarded frame. The stream counters are stored in `storage-events.json` alongside the activity records (without the transient `activeStreams` gauge, which restarts at zero), so `openedStreams`, close counts, `droppedFrames` and `droppedBytes` continue after a node restart; a failed counter write never fails a stream and is retried on the next journal write. Workbench shows `Activity streams: N opened, N active, N slow-consumer closes, N dropped frames, N dropped bytes.` and streams with `queueLimit=64&queueMaxBytes=262144`.

Retention can also be capped by total bytes, swept in the background and inspected through stream counters (D-N7q). Set `limits.storageEventMaxBytes` (0 or 256..1073741824) to keep retained activity within a UTF-8 JSON byte budget across all tenants: the oldest records are evicted first and the newest record is always kept, even when it alone exceeds the budget. Set `limits.storageEventMaxAgeMs` and `limits.storageEventPruneIntervalMs` (0 or 1000..3600000) to let the node call `prune()` on a timer; the sweep interval requires a positive age bound, a failed sweep keeps the previous records and retries on the next tick, and the timer stops when the server closes. `GET /snapshots/events/metrics` returns the node-wide counters `activeStreams`, `openedStreams`, `maxEventsCloses`, `timeoutCloses`, `slowConsumerCloses`, `disconnectCloses` and `droppedFrames`; `slow_consumer` closes count the overflowing frame and dropped queued frames as dropped, and disconnects count dropped queued frames. Workbench displays the same summary as `Activity streams: N opened, N active, N slow-consumer closes, N dropped frames.` below the activity timeline and refreshes it on load, refresh and history fetches.

Storage activity can also be filtered to one affected resource and streamed under an explicit slow-consumer policy (D-N7p). `subject` is accepted by `GET /snapshots/events`, `/snapshots/events/history` and `/snapshots/events/export` and matches the record's `subjectId` exactly (1..256 characters without control characters; empty, over-long or control-character values answer 400 `E_VALIDATION_FAILED`); it combines with `type`, `from`/`to`, `before`/`after` and `format` and applies to SSE replay, live frames, history pages and exports. `GET /snapshots/events` accepts `queueLimit` (default 64, 1..256): when the client stops reading, the stream queues at most that many frames, flushes them on `drain`, skips heartbeats while blocked and, once the bound is exceeded, closes with `event: closed` and reason `slow_consumer`. In Workbench, enter an `Activity subject` to filter the timeline, history query and export; the exported filename gains `-subject-<subject>` and an unmatched subject shows `No storage activity for this filter.`.

Archive snapshots are now captured, read back, restored and physically recycled through the storage backends (D-N6ed). `POST /snapshots` accepts the closed body `{"table":"orders","lsn":12,"chunks":2}` where `lsn` must equal the applied engine LSN and `chunks` is an integer in 1..64; the server writes the canonical table document (format 1, at most 100000 entries and 64 MiB) as balanced chunks to the table's `archive` override or the `archive` tier, uploads each chunk through the six-method storage backend and returns `{snapshotId, location, applied}`. `GET /snapshots/{id}` returns the tenant-scoped descriptor including `location`, `backendId`, `fencingToken` (`<sequence>:<lsn>`), chunk keys, sizes and SHA-256 digests, total `bytes`, `createdAt` and `retentionSeconds` taken from `lifecycleRule.archiveRetentionSeconds` (default 604800 seconds). `POST /snapshots/{id}/restore` with an empty body downloads and verifies every chunk, validates the document and current table key schema, deletes rows that are absent from the snapshot, writes changed and missing rows through `batchWrite` in `limits.maxBatchItems` batches and returns `{applied, restoredTier:"hot"}`; a snapshot whose rows already match performs no write. `DELETE /snapshots/{id}` only records a logical tombstone and returns `{physicalRecycle:false}`; the chunk objects stay in the archive backend. `POST /snapshots/recycle` with an empty body separately removes chunks of tombstones whose retention has elapsed, returning `{recycled, failed}`; failed snapshots keep their catalog entries so a later pass can retry. Snapshot metadata lives in `storage-snapshots.json` under the data directory, is written atomically with mode `0600`, refuses corrupt state at startup, keeps at most 256 active and tombstoned records and enforces `GET`/`POST`/`DELETE` through `novadb.table:read` and `novadb.table:write`. Capture, logical delete and recycle leave the engine LSN unchanged; restore advances it. Remote archive segment indexing, tier migration execution and real S3/GCS/Azure protocol backends are not wired yet.


Competing consumers coordinate on a named subscriber through a lease (D-N6dv). Claim one with `POST /control/extensions/lifecycle/approvals/alarms/subscribers/<tenant>/<name>/lease` and a JSON body `{"owner":"worker-a"}` (optional `"ttlMs"` in 1000..600000, default 30000); the answer carries `results.subscriber` and `results.lease` (`owner`, `expiresAt`, `epoch`). A second consumer only wins once the lease lapses or is released, otherwise the route answers 409 `E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD` with the holder, expiry and epoch in `details`. While you hold a lease, send `"epoch"` beside `"cursor"` in `POST .../subscribers/<tenant>/<name>/ack`; an acknowledgment without the epoch, or with a stale epoch, is refused and the holder renews to keep the lease (renewal never shortens a longer lease). Named SSE accepts `?epoch=<n>` beside `tenant` and `subscriber` so every automatic acknowledgment is bound to your lease. Release with `DELETE .../subscribers/<tenant>/<name>/lease?owner=<owner>`, which advances the epoch and fences the old holder; `claim` and `release` also exist as `claimApprovalAlarmSubscriberLease` and `releaseApprovalAlarmSubscriberLease` on the lifecycle surface. Event quotas are charged on a rolling sixty-second window: each returned page records a timestamped batch that lapses on its own, a refused page carries `retryAfterSeconds` until enough capacity lapses and charges nothing, and `GET .../subscribers/<tenant>/<name>/events` still pages and counts without moving the cursor.

Alarm journal following now falls back to polling, retries the watcher and applies SSE backpressure (D-N6dx). A watcher that fails to start or stops on an error keeps `GET /control/extensions/lifecycle/approvals/alarms/replication` reporting `watching: false`, a non-empty `watchError`, an incrementing `watchRetries` and `fallbackPolling: true` while the configured follow interval or a dedicated one-second fallback poll timer keeps reading the journal; the watcher is retried every `watchRetryMs` (option `watchRetryMs` on the stream, `approvalAlarmWatchRetryMs` on the lifecycle surface, `extensionAlarmWatch.retryMs` on the server, default 1000ms in 20..60000), and a successful retry clears `watchError`, resets `watchRetries` to zero and sets `fallbackPolling` back to false. Slow SSE clients on `/approvals/alarms/stream` are bounded: when the response reports backpressure, at most 256 alarm frames are queued, heartbeats pause, events are acknowledged only as frames are handed to the response, `drain` flushes them in order, a client stuck past the bound is closed with a `closed` frame carrying `{"reason":"backpressure"}` and undelivered frames stay unacknowledged, and queued frames are flushed before a `max_events` closed frame.

Subscriber pages now support ack-wait redelivery and burst token-bucket quotas (D-N6dy). Configure `ackWaitMs` (registry option `ackWaitMs`, lifecycle surface `approvalAlarmSubscriberAckWaitMs` or server option `extensionAlarmSubscribers.ackWaitMs`, 1000..600000): `GET .../subscribers/<tenant>/<name>/events` then returns `redelivered` and `inflight` counts beside the existing page fields, delivered events stay hidden from later pages for the wait, lapsed deliveries reappear (redelivered events increment their delivery count), `POST .../ack` clears in-flight entries up to the acknowledged cursor, and taking over or releasing a lease or changing a filter abandons the subscriber's in-flight entries; without `ackWaitMs` pages stay stateless peeks. Configure a burst allowance with `burstEvents` (1..1000000) on `PUT .../subscriber-quotas/<tenant>` or the `extensionAlarmSubscribers.quota` default: the tenant then uses a persisted token bucket that starts full, refills at `eventsPerMinute` with exact millisecond remainders, allows bursts up to capacity, refuses pages that need more tokens than remain with `E_QUOTA_EXCEEDED` carrying `used`, `capacity`, `tokens` and `retryAfterSeconds`, and reports `bucket: {tokens, capacity}` plus bucket-mode `eventsUsed`/`windowResetAt` from `GET .../subscriber-quotas/<tenant>`. `burstEvents: null` switches the tenant back to the rolling window and drops its bucket, changing capacity preserves refilled whole tokens clamped to the new capacity, and `DELETE .../subscriber-quotas/<tenant>` returns to the configured default. The registry file is schema 3 and older schema 1/2 files migrate in memory on the next write.

Named subscribers, their leases and quota usage also appear in the Workbench extension panel (D-N6dw). `GET /workbench/extensions` (and every extension stream snapshot and delta) now carries `results.alarmSubscribers` - each entry with `tenant`, `name`, `cursor`, `types`, `createdAt`, `updatedAt`, `lease` (`{owner, expiresAt}` or `null`) and `leaseEpoch` - beside `results.alarmSubscriberQuotas` with `tenant`, `subscribers` (limit), `eventsPerMinute` (limit), `subscriberCount`, `eventsUsed` and `windowResetAt`. The observation summary adds `alarmSubscribers`, `leasedAlarmSubscribers` and `alarmSubscriberTenants`, both lists are bounded by the request `limit`, and both change sets appear in `delta=true` stream frames (`alarmSubscribers`, `alarmSubscriberQuotas`). The Workbench page lists subscribers with their cursor, filter, lease holder, lease expiry (marked `[active]` or `[expired]` against the browser clock) and epoch, shows each tenant's quota usage and window reset, and summarizes `Alarm subscribers: <n> across <m> tenants (leased <l>).` Declare a subscriber through the control routes and refresh, or keep Live updates on, to watch the panel change.

Approval alarms also support named subscribers with durable per-tenant cursors and quotas (D-N6du). Declare one with `PUT /control/extensions/lifecycle/approvals/alarms/subscribers/<tenant>/<name>` and a JSON body such as `{"types":["alarm.failed"],"cursor":0}` (`cursor` defaults to the current stream head, `types` may be omitted or `null` for all types and an empty body declares with defaults). Read a filtered page with `GET .../alarms/subscribers/<tenant>/<name>/events?limit=100` (1..1000, default 100); the page lists `events`, `count`, `cursor`, `nextAfter`, `earliestSeq`, `latestSeq`, `pending` and `more` and does not move the cursor. Commit progress with `POST .../alarms/subscribers/<tenant>/<name>/ack` and `{"cursor":<seq>}`; cursors only move forward, may not pass the stream head and acknowledging the current cursor is idempotent. `GET .../alarms/subscribers` lists subscribers (`?tenant=` narrows), `DELETE .../alarms/subscribers/<tenant>/<name>` removes one, and `GET`/`PUT`/`DELETE .../alarms/subscriber-quotas/<tenant>` read, override or clear the tenant limits (`subscribers`, `eventsPerMinute`; defaults 32 and 600, bounded 1..1024 and 1..1000000). Every returned event charges the tenant a fixed 60-second event window; a page that would exceed the remaining window refuses with `429 E_QUOTA_EXCEEDED` and `retryAfterSeconds` without charging, while declaring beyond the subscriber limit refuses with the same code. An SSE connection may name a subscriber with `?tenant=<tenant>&subscriber=<name>`: it resumes from the stored cursor (a valid `Last-Event-ID` overrides it), applies the subscriber's type filter and acknowledges each delivered alarm frame, so a reconnecting dashboard continues exactly where it stopped. Subscribers are persisted in `extension-alarm-subscribers.json` under `dataDir` by default (`extensionAlarmSubscribers: { enabled: false }` keeps them in memory, `quota` changes the default limits); the lifecycle surface accepts the same through `approvalAlarmSubscriberFile` and `approvalAlarmSubscriberQuota`.

Alarm monitoring is also push-based across processes and nodes (D-N6dt). Set `approvalAlarmJournalFile` plus `approvalAlarmFollowMode: 'watch'` on the lifecycle surface (optionally `approvalAlarmWatchDebounceMs`, default 10ms, 1-1000) to follow the journal through `fs.watch` instead of a poll interval; the watcher coalesces bursts into one sync, creates missing parent directories, records `watchError` instead of failing when watching cannot start, and closes on `close()`/`dispose()`. Nodes watch their own alarm journal by default via `extensionAlarmWatch` (`{ enabled: false }` keeps the 1s poll only; `debounceMs` overrides the debounce). For cross-node push, configure `extensionAlarmFederation.replication` (or `approvalAlarmReplication`) with `mode: 'stream'` and optional `retryMs` (default 250, 20-60000): each source is followed through `GET /control/extensions/lifecycle/approvals/alarms/stream` with a `Last-Event-ID` cursor, reconnects after clean closes or failures, resets its cursor when the peer answers `409 E_RESUME_UNAVAILABLE`, ignores malformed or non-alarm frames and stops cleanly on shutdown. `GET /control/extensions/lifecycle/approvals/alarms/replication` now reports the replicator's `mode` and per-source `connections` (`sourceId`, `connected`, `reconnects`, `lastEventAt`, `lastError`) together with the local `stream` watcher state (`journalFile`, `followMode`, `watching`, `watchError`).
Release notifications also retry with exponential backoff, park callback failures and route broadcasts (D-N6di). Extend `deadLetterRedrive` on `extensionReleases` (or `releaseGateDeadLetterRedrive` on the upgrade surface) with `backoffMultiplier` (1..10, default 2) and `maxDelayMs` (0..3600000 ms, default 3600000): after each spent redrive the next delay is multiplied by the factor and capped at the ceiling, so a `{ delayMs: 1000, maxRedrives: 4, backoffMultiplier: 2, maxDelayMs: 10000 }` policy redrives after 1s, 2s, 4s and 8s instead of every second. Reminder and escalation callbacks now use the same dead-letter machinery: when a reminder or escalation attempt exhausts `retry.maxAttempts`, the record stores `reminderDeadLetter` (`{ attempts, failedAt, nextRedriveAt? }`) or appends to `escalationDeadLetters` (`{ level, attempts, failedAt, nextRedriveAt? }`, ordered by level). A `nextRedriveAt` is only scheduled when a redrive policy is configured, its budget is not spent and the instant falls before `expiresAt`. Each reminder and escalation sweep first processes due dead letters: it clears the parked letter and its exhausted retry, increments `reminderRedrives` (reminder) or `escalationRedrives` by the number of due levels (escalation, keeping not-yet-due letters) and then retries the callback. Delivering an escalation at a reached level clears dead letters and retry at or below that level, and delivering a reminder clears both `reminderRetry` and `reminderDeadLetter`. Webhook entries may be objects `{ id, callback, when, template }` (a bare callback still works and gets `recipient-<index>` as its id): `when` is a release gate condition such as `slot == "ai" && action == "updated"` evaluated against each change record, so a recipient only receives matching records; `template` renders a broadcast message into `delivery.message` using the closed placeholders `approvalId`, `slotId`, `action`, `fromVersion`, `fromEntry`, `toVersion`, `toEntry`, `requestedAt`, `expiresAt`, `quorum` and `signoffs` (for example `"{{slotId}} {{fromVersion}}->{{toVersion}} due {{expiresAt}}"`); `delivery.recipientId` carries the recipient id. A record matched by no recipient is completed without delivery. `GET /control/extensions/releases` shows the resolved policy under `gate.deadLetterRedrive` including both backoff fields and the recipients under `gate.webhooks` as `{ id, when?, template? }`; Workbench shows the redrive schedule, the broadcast ids and callback dead letters on the approvals panel.
Webhook signing keys also have an auditable lifecycle (D-N6dh). Each signing key may declare `expiresAt` (epoch milliseconds, integer); an expired key stops signing and verifying at `now >= expiresAt`. At dispatch time the rotation list is walked in order and the first key that is neither expired nor revoked signs the payload, so a retiring key hands over to the next standby key automatically; if webhook signing is configured and no key is usable, no delivery happens (the surface never falls back to an unsigned webhook). Revoke a key permanently with `POST /control/extensions/releases/signing-keys/revoke` and body `{ "keyId": "...", "reason"?: "..." }` (or `revokeReleaseSigningKey` on the surface). Revocation is idempotent: repeating it answers the stored record, an unknown or unconfigured key answers `404 E_NOT_FOUND`, and the ledger keeps up to 32 oldest-first revocations per manifest in `extension-release-signing-revocations.json` shared across nodes. `GET /control/extensions/releases/signing-keys` (and `releaseSigningKeys()`) reports `{ toleranceMs, keys: [{ id, status, expiresAt }], revocations }` where `status` is `active`, `standby`, `expired` or `revoked`; `GET /control/extensions/releases` repeats the same data under `gate.signingKeys`, `gate.signingRevocations` and `gate.signatureToleranceMs`. Configure the receiver-facing tolerance with `extensionReleases.signatureTolerance` or `releaseGateSignatureTolerance` (number of ms, `{ toleranceMs? }`, or `null` for the default 300000 ms, maximum 3600000 ms). Receivers can call `verifyExtensionReleaseGateWebhook({ signature, payload, signing, now, toleranceMs?, revokedKeyIds? })`, which answers `{ ok, reason }` with `unsupported-algorithm`, `unknown-key`, `key-revoked`, `key-expired`, `future-timestamp`, `stale-timestamp` or `invalid-signature`; the tolerance bounds `|now - signature.timestamp|` on both sides, so replayed deliveries outside the window are refused as `stale-timestamp`. Workbench shows the key states, revocations and tolerance on the release approvals panel.

Outbound release approval webhooks can be signed and dead-lettered deliveries can be replayed (D-N6df). Configure `webhookSigning` on `extensionReleases` or `releaseGateWebhookSigning` on the upgrade surface with a bare secret, a `{ id, secret }` key, or an ordered rotation list of up to 8 distinct keys: the first key is the active signer, key ids match `[A-Za-z0-9][A-Za-z0-9._:-]{0,63}`, secrets are non-empty at most 256 characters, and a bare secret or key without an id uses `default`. Each webhook callback receives `(webhook, delivery)` where `delivery` is `{ recipient, attempt, signature? }`; when signing is configured `signature` is `{ algorithm: "hmac-sha256", keyId, timestamp, signature }`, the hex HMAC-SHA256 of `${timestamp}.${JSON.stringify(webhook)}` with `timestamp` equal to the attempt instant, so receivers can verify it with the shared secret (for example `verifyExtensionReleaseGateWebhookSignature`). `GET /control/extensions/releases` reports `gate.webhookSigning` as `{ activeKeyId, keyIds }` (and `null`/`[]` when signing is off) without exposing secrets. A recipient whose attempts reach `retry.maxAttempts` is parked in `approval.webhookDeadLetters` as `{ recipient, attempts, failedAt }`; an operator replays it with `POST /control/extensions/releases/approvals/{approvalId}/dead-letters/replay` and body `{ recipient }`. Replay validates the recipient range (0..7), resets that recipient's delivery to `attempts: 0`, removes its dead letter, immediately dispatches due webhooks and returns `approval`, `delivered` and refreshed `releases`; a malformed body answers `400 E_VALIDATION_FAILED` and an unknown, non-pending, non-dead-lettered or concurrently pruned approval answers `404 E_NOT_FOUND`.

Operators can open, pause and remove release change-freeze windows without editing the server policy (D-N6de). Managed windows live in the shared `extension-release-freeze-windows.json` checkpoint (schema 1, at most 64 per manifest, identifiers matching `[A-Za-z0-9][A-Za-z0-9._:-]{0,63}`) and are managed through `GET`/`POST /control/extensions/releases/freeze-windows` and `PATCH`/`DELETE /control/extensions/releases/freeze-windows/{windowId}`; a POST body takes `id`, `window`, optional `label` and optional `createdBy`, a PATCH body takes `enabled` and optional `updatedBy`, and write responses include the affected `freezeWindow` together with refreshed `releases`. Enabled windows join the configured and rule-scoped windows when the gate evaluates a change: they hold back manifest-driven application until the window ends or the window is disabled or deleted, while sign-offs still proceed and an already approved record applies on the next refresh once the freeze is gone. Duplicate ids answer `409 E_EXTENSION_RELEASE_FREEZE_WINDOW_EXISTS`, unknown ids answer `404 E_NOT_FOUND`, and the 65th window is rejected with `400 E_VALIDATION_FAILED`. Delivery retries are configured with `retry` (`maxAttempts`, default 3, 1..10; `backoffMs`, default 1000, 0..3600000) on `extensionReleases` or `releaseGateRetry` on the surface: reminders, escalations and webhook recipients retry with exponential backoff (`min(backoffMs * 2^(attempts-1), 3600000)`), record their attempt state on the approval, stop after the budget is spent and clear retry state after success. `webhook` accepts a single callback or an ordered array of up to 8 recipient callbacks; each recipient retries independently and `webhookAt` appears only after every recipient accepted. `callbackToken` accepts a single secret or an array of up to 8 distinct secrets so an old and new secret can authenticate callbacks during rotation.

Release approval gate records and declaration history can be shared by multiple nodes pointing at the same checkpoint pair (D-N6dd). Configure the shared release gate store with optional `lockTimeoutMs` (default 2000, 1..60000) and `lockStaleMs` (default 10000, 1..600000); the history store accepts the same two budgets. Writers acquire the existing ledger file lock, re-read the newest records or declarations, and atomically replace the checkpoint only when they changed it, so an approval, sign-off, reminder, escalation, webhook dispatch or expiry sweep on one node never overwrites another node's changes. If the lock cannot be acquired within its budget or the checkpoint cannot be replaced, the operation fails with the retryable `E_EXTENSION_RELEASE_STORE_FAILED` (HTTP 500) instead of silently dropping the change. A declaration accepted by one node is visible to the others: its history entry records a `textDigest` (SHA-256 of the manifest text), so re-observing the same text does not append a duplicate or move its accepted timestamp, while rewriting the manifest to semantically equivalent text with a different spelling records one new declaration. `releases()` and each gate evaluation refresh the local journal from the shared history, and a record pruned by another node is treated safely (a completion is a no-op and sweep callbacks skip it).

Conditional release gate rules can also use a declarative `condition` expression instead of (or in addition to) the fixed action, slot, major and path predicates (D-N6dc). Write a boolean expression over the change facts `action`, `slot`, `version`, `fromVersion`, `entry`, `fromEntry`, `major`, `fromMajor` and `majorDelta`; the numeric facts are `null` when a version is absent or not a semantic version. Supported syntax: single- or double-quoted strings (with `\\`, `\'`, `\"`, `\n`, `\t`, `\r` escapes), decimal numbers, `true`, `false`, `null`, non-empty lists of strings or numbers, string methods `startsWith(...)`, `endsWith(...)` and `contains(...)`, unary `!` and `-`, `*` `/` `%`, `+` `-`, comparisons `==` `!=` `<` `<=` `>` `>=`, membership `in`, and `&&`/`||`, with parentheses for grouping. A condition is at most 512 characters, 128 tokens and 32 list items, and must be a boolean expression; a rule carrying only `condition` is valid. Syntax errors, unknown facts or methods and operand type mismatches fail policy loading with `ConfigError` at `extensionReleases.gate.rules[i].condition`. Evaluation is total: `null` propagates through arithmetic, unary operators and string methods, ordering with `null` is false, equality treats `null` only as equal to `null`, and `&&`/`||`/`!` read `null` as false, so the rule matches only when the condition yields exactly `true` (for example `slot == "ai" && majorDelta >= 1 && fromEntry.startsWith("/legacy/")` never matches an added change because its `fromEntry` is `null`). Matching rules widen gating, raise quorum, shorten TTL and scope freeze windows like every other rule predicate. The `GET /control/extensions/releases` summary carries the condition source, observations expose `condition` as a string or `null`, and the Workbench rule text shows `when <condition>`.

Classic histograms are aggregated with `histogram_quantile(q, v)`: pass a quantile between 0 and 1 and an instant vector of classic bucket series carrying an `le` label. Samples are grouped by every label except `__name__` and `le`, and a sample whose `le` value is not a decimal number or one of `+Inf`, `Inf`, `Infinity`, `-Inf` or `-Infinity` is ignored. Inside a group the buckets are sorted, duplicate upper bounds are summed, counts are forced monotonic and a `+Inf` bucket is required. Result labels keep the grouping labels only. Interpolation follows Prometheus: rank `q * observations`, linear between the previous and the containing bucket bound, `q` NaN gives NaN, negative `q` gives `-Inf`, `q` above 1 gives `+Inf`, a rank past the last finite bucket returns the second-highest bound, a non-positive first bound is returned as is, and a group without observations returns NaN; samples without a valid `le` bound never form buckets.

Negative `offset`, an `@` modifier placed before a range selector, a string literal outside a
string-function argument, and `@` or non-selector expressions in `match[]` selectors are
rejected with `400 bad_data`.
Attributes from OTLP or Prometheus ingestion become labels (strings, finite numbers and
booleans are stringified); malformed `obs_metrics` rows are skipped.

Remote-Write 2.0 (`io.prometheus.write.v2.Request`) shares the
`POST /ingestion/prometheus/remote-write` route: the `Content-Type` `proto` parameter alone
selects the schema, so the informational `X-Prometheus-Remote-Write-Version` header is
ignored for 2.0, while plain `application/x-protobuf` without a `proto` parameter still
accepts an absent or `0.1.0` version header (any other value is rejected with `400`) so a 2.0 payload can never be decoded as 1.0. `symbols` must start with an
empty string and be valid UTF-8; every reference must address an existing symbol and pair up
as name/value; `labels_refs` may be packed or unpacked. Each `TimeSeries` must carry at
least one sample or exemplar; unknown fields are skipped for forward compatibility and
negative int64 timestamps are rejected. `exemplars` are syntactically validated and counted,
`metadata` (`type`, `help_ref`, `unit_ref`) is decoded with bounds checks, and native
histograms (`histograms`) are rejected with `400` rather than silently dropped. In
`stateless` and `stateless-st` modes metadata type must be present, metadata-only or
exemplar-only series and classic histogram samples under `HISTOGRAM` metadata are rejected,
and non-stale counter samples require `start_timestamp`; UTF-8 metric and label names are
accepted for 2.0. Non-finite values (`NaN`, `+Inf`, `-Inf` and the Prometheus `StaleNaN`
marker) are stored as tagged strings and restored by PromQL evaluation. Per-series
high-watermarks loaded from `obs_metrics` reject older samples with `400` unless
`limits.monitorOutOfOrderWindowMs` (default `0`, range `0..86400000` ms) allows samples
that far behind the watermark; the `monitor-remote-write-compliance` CI job runs the
pinned official `prometheus/compliance` receiver suite against a real NovaDB process.
Native histograms, metadata and exemplars are still not persisted. The
`monitor-benchmarks` workflow records TSBS cpu-only and 1.34M-series high-cardinality
readings against real processes started with `--config`; the TSBS job sets a one-hour
out-of-order window and loads with `--workers 4`. D-M3 adds an in-memory per-process
`MetricsIndex` over `obs_metrics`: canonical series, label-value postings and selector
unions are cached per tenant/table and rebuilt after writes or restart via
`engine.tableRevision`. D-M4 pushes ungrouped scalar aggregations (`count`, `sum`, `avg`,
`min`, `max`, `group`, `stddev`, `stdvar`) over a plain instant selector onto postings
and samples without materializing labeled vectors, using a single-equality posting fast
path and a single-sample fast path; every other query still evaluates matching series in
JavaScript, and there is no columnar storage. D-M5 keeps the cached index
current without a full rebuild for append-only ingestion: the engine records a bounded
per-table change log and `tableChangesSince` reports row inserts (and invalidations for
overwrites, deletes and table changes), which the node server applies through
`MetricsIndex.insertRows`; grouped `by`/`without` versions of the same eight aggregations
are also pushed down, and `query_range` evaluates those expressions directly on the index at
each step. D-M6 persists the index per tenant and table as a
checksummed NDJSON snapshot under `dataDir/monitor-index` (format version, table revision,
series/sample counts, FNV-1a trailer, atomic chunked async writes after a two-second idle
debounce, flushed on server close); on the first query after a restart the snapshot is
loaded only when its revision matches the engine table revision, otherwise the index is
rebuilt and a fresh snapshot is scheduled. D-M7 moves the snapshot to version 2: samples
are stored per series in one-hour columnar segments (delta-of-delta timestamps and Gorilla
XOR values), chunks of up to 512 series are raw-DEFLATE compressed and base64-encoded in
NDJSON lines with a `{v, revision, series, samples, segments, chunks}` header and an
FNV-1a checksum trailer; invalid versions, revisions, counts, chunks or decoded segments
are rejected and the index is rebuilt. The index also remembers each series'
`minTimestampMs`/`maxTimestampMs`, so `/api/v1/labels`, `/api/v1/label/<name>/values` and
`/api/v1/series` accept the `start`/`end` range and skip series outside it, matching
pushed-down aggregations prune non-overlapping series as well. Local 1.34M-series restart
readings moved from a 127.4 MB v1 snapshot to a 9,656,693-byte (9.21 MiB) v2 snapshot with
the first count query served in 7.130 s versus 19.132 s rebuilding without a snapshot in
the same environment; D-M4 local count p50 was 119.24 ms and D-M6 first post-restart count
was 79.259 ms from a 127.4 MB snapshot under lighter host load, while the D-M7 local count
p50 was 266.482 ms under a busier host, so compare readings only within the same run.
On the GitHub-hosted runner the D-M7 workflow reports 1.34M-series count p50 165.524 ms
(1.74x faster than D-M4's 288.772 ms) and TSBS query p50 1.428 ms. D-M8 widens index
pushdown beyond the eight scalar aggregations: all twelve aggregations (`sum`, `avg`,
`min`, `max`, `count`, `stddev`, `stdvar`, `group`, `quantile`, `topk`, `bottomk`,
`count_values`) are evaluated directly from selector postings and per-series samples, and
the aggregated expression may be a series-local transform of one instant selector — unary
signs, vector-scalar arithmetic or comparison (`bool` included), `round`, `clamp`/
`clamp_min`/`clamp_max`, unary math and date functions, `timestamp`, and nested
combinations. Results match the shared evaluator value for value, including error messages
for invalid `topk`/`count_values` parameters; expressions that use vector-vector
operations, `on`/`ignoring`, set operators, subqueries or label rewriting are still
evaluated by the general engine over materialized series. D-M9 pushes the 19 per-series
range functions (`rate`, `increase`, `delta`, `sum_over_time`, `avg_over_time`,
`min_over_time`, `max_over_time`, `count_over_time`, `last_over_time`, `changes`,
`resets`, `irate`, `idelta`, `present_over_time`, `stddev_over_time`,
`stdvar_over_time`, `quantile_over_time`, `deriv`, `predict_linear`) down as well:
each compiles from one range selector (honouring `offset` and `@`), slices the
half-open window, reuses the shared `evalRangeFunction` so extrapolation, resets,
variance, regression and quantile results match, and composes with all twelve
aggregations and the series-local transforms. `absent_over_time` and range functions
over subqueries or non-selector matrices still use the general engine. D-M10 pushes
vector-vector binary expressions inside aggregations down as well — `a + b`, `a / on(job) b`,
`group_left`/`group_right` with include lists, `bool` comparisons, nested binaries such as
`sum((a + b) * c)` and scalar wrappers around them — reusing the shared `applyVectorVector`
so labels, duplicate/many-to-one errors and ordering match the general engine exactly. Pushed
rows are also accumulated in the general engine's canonical order (including the reorder after
`__name__` is dropped across several metric names). D-M11 pushes set operators
(`and`/`or`/`unless` with `on`/`ignoring`), `label_replace`, `label_join` and
`sort`/`sort_desc` down as well, reusing the shared `applyVectorSet`, `applyLabelReplace`
and `applyLabelJoin` so membership, duplicate-labelset errors and order match the general
engine, and the parser now accepts full expressions inside parentheses so
`sum((a or b) * 2)` works. Subqueries, `absent_over_time`, range functions over subqueries
and scalar operands containing selectors still fall back. D-M12 makes the monitor index
snapshot incremental and shareable: a snapshot file is a base document followed by appended
delta documents carrying the rows inserted since the previous revision, linked by revision and
checksum and replayed through the same row path as live ingest. Insert-only refreshes append a
delta (pending rows merge across the debounce window), the store compacts with an atomic base
rewrite at 16 deltas or whenever a rebuild, overwrite or delete invalidates the chain, and
`monitorIndexSnapshots.readDirs` lets a replica restore another replica's snapshot from a
read-only shared directory after trying its local file first. Overwrites, deletes and rebuilds
still rewrite the base; columnar segments persist only inside snapshot chunks. D-M13 adds a persisted columnar segment table and vectorized aggregation for monitor
queries. Each tenant/table writes `<base>.manifest.json` and `<base>.segments.bin`: one
deflate-compressed block per (512-series chunk, hourly window), a manifest with revision,
counts, a validated block directory and compressed series metadata, and canonical sorted
series ids. Opening rejects any inconsistent manifest or segment size (`null`) so callers
fall back to the snapshot or rows. `ColumnarMetricsTable` reads only the blocks and series
chunks a query touches through a 32-block LRU cache, raises
`E_MONITOR_COLUMNAR_CORRUPT` (500, retryable) on corrupt blocks, and evaluates single
instant selectors (optional `offset`) under parameterless scalar aggregations with no
grouping or `by`/`without` using `Float64Array` vector passes that match `MetricsIndex.query`
and `evaluatePromql`; other shapes fall back. Columnar files are rewritten atomically only
after snapshot base rewrites, so they stay at the old revision while insert-only deltas
append, and can be disabled with `monitorIndexSnapshots.columnar = false`. Honest limits:
native histograms, exemplars and metadata are still not persisted; the vectorized path
covers single-selector parameterless scalar aggregations only; the block cache is per open
table instance. On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M13 `monitor-benchmarks` workflow is green: 1.34M-series ingest 24.732 s (54,180.3 samples/s, 1,340 requests, p50 13.459 ms, p95 15.878 ms, p99 33.713 ms, max 109.586 ms) with the count query p50 166.837 ms (p95 169.682 ms, result `1340000`), and TSBS cpu-only with 4 workers ingested 14.545 s (24,749.88 samples/s) with the query p50 1.861 ms (p95 2.683 ms) returning `1000`. The benchmark server keeps the in-memory metrics index warm and never restarts, so these unchanged workloads do not exercise the new columnar table; compared with the D-M12 run (ingest 28.339 s, count p50 107.486 ms, TSBS 11.100 s / 1.306 ms), ingest was faster while both queries slowed, which points to runner allocation variance rather than a query-path regression (D-M13 only adds an optional columnar load on cold cache and leaves the warm index path unchanged), and no SOTA claim is made. On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M12 `monitor-benchmarks` workflow is green: 1.34M-series ingest 28.339 s (47,284.15 samples/s, 1,340 requests, p50 15.153 ms, p95 17.835 ms, p99 33.264 ms, max 180.943 ms) with the count query p50 107.486 ms (p95 109.989 ms, result `1340000`), and TSBS cpu-only with 4 workers ingested 11.100 s (32,431.96 samples/s) with the query p50 1.306 ms (p95 2.797 ms) returning `1000`. Snapshot delta writes are not on the query path and the workloads are unchanged from D-M11; the count query p50 is the fastest recorded so far and no SOTA claim is made. On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M11 `monitor-benchmarks` workflow is green: 1.34M-series ingest 40.241 s (33,299.77 samples/s, 1,340 requests, p50 20.8 ms, p95 25.562 ms, p99 42.52 ms, max 389.173 ms) with the count query p50 283.427 ms (p95 507.007 ms, result `1340000`), and TSBS cpu-only with 4 workers ingested 14.725 s (24,446.97 samples/s) with the query p50 2.147 ms (p95 4.617 ms) returning `1000`. Compared with the D-M10 run (ingest 27.842 s, count p50 121.846 ms, TSBS 10.475 s / 2.050 ms), the unchanged ingest path and the 1000-series TSBS query slowed by similar ratios (1.45x and 1.41x), so the D-M11 reading is runner allocation variance rather than a pushdown regression; D-M11 adds only one AST compilation per query over the same index scan and makes no SOTA claim. On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M10 `monitor-benchmarks` workflow is green: 1.34M-series ingest 27.842 s (48,128.78 samples/s, 1,340 requests, p50 15.009 ms, p95 17.392 ms, p99 31.441 ms, max 111.631 ms) with the count query p50 121.846 ms (p95 126.635 ms, result `1340000`), the fastest count p50 recorded so far, and TSBS cpu-only with 4 workers ingested 10.475 s (34,367.33 samples/s) with the query p50 2.050 ms returning `1000` (a 0.5 ms shift on a tiny 1000-series query, consistent with runner noise); no SOTA claim is made. On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M9 `monitor-benchmarks` workflow is green: 1.34M-series ingest 23.190 s (57,784.41 samples/s, 1,340 requests, p50 12.122 ms, p95 15.549 ms, p99 31.821 ms, max 103.091 ms) with the count query p50 171.360 ms (p95 174.194 ms, result `1340000`), and TSBS cpu-only with 4 workers ingested 11.503 s (31,294.56 samples/s) with the query p50 1.534 ms returning `1000`. This is the fastest runner ingest so far and confirms the D-M8 slowdown was runner allocation variance rather than a pushdown regression; no SOTA claim is made. On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M8 `monitor-benchmarks` workflow is green: 1.34M-series ingest 40.954 s (32,719.91 samples/s, 1,340 requests, p50 21.448 ms, p95 25.870 ms, p99 44.087 ms, max 133.575 ms) with the count query p50 258.356 ms (p95 260.373 ms, result `1340000`), and TSBS cpu-only with 4 workers ingested 12.017 s (29,956.98 samples/s) with the query p50 1.604 ms returning `1000`. Compared with the D-M7 run (ingest 25.952 s, count p50 165.524 ms, TSBS 13.87 s / 1.428 ms), the unchanged ingest path slowed by the same 1.58x ratio as the count query (1.56x) while TSBS ingest was faster, which points to runner allocation variance rather than a pushdown regression; D-M8 adds only one AST compilation per query over the same index scan, and both readings are recorded without a SOTA claim. These are improvements but not a SOTA claim.

#### 7.7.1 MQS message plane: SQS compatibility and Pub/Sub subscriptions (D-N8q, D-N8r, D-N8t)

The MQS extension accepts AWS SQS protocol requests on `POST /` and exposes a per-tenant
queue store shared with the Pub/Sub management plane; queue URLs returned by the service
use the design-document URN contract `urn:novadb:mqs:<queueName>:<subscriptionId>`
(currently `urn:novadb:mqs:<queueName>:default`). Request parsing accepts that URN form
(after validating its queue-name and subscription-id segments), a bare queue name and the
legacy `http(s)://<host>/mqs/<tenant>/<queueName>` path for follow-up calls in the same
tenant, and rejects malformed URNs with `InvalidAddress`. Two encodings share the same
state:

- **AWS JSON 1.0**: send `content-type: application/x-amz-json-1.0` and
  `x-amz-target: AmazonSQS.<Action>` with a JSON object body (or empty body). Official
  `@aws-sdk/client-sqs` clients work out of the box with `endpoint` pointing at the node
  listener and any static credentials in a dev environment.
- **Query/XML**: send `content-type: application/x-www-form-urlencoded` with
  `Action=<Action>&...` in the form body (or in the URL query string on a POST without a
  form body). Responses are `text/xml` `<ActionResponse>` documents; failures are
  `<ErrorResponse>` documents.

Every non-default tenant must be supplied with `x-nova-tenant`; queues are isolated per
tenant. Supported actions are `CreateQueue`, `GetQueueUrl`, `ListQueues`, `DeleteQueue`,
`GetQueueAttributes`, `SetQueueAttributes`, `SendMessage`, `SendMessageBatch`,
`ReceiveMessage`, `DeleteMessage`, `DeleteMessageBatch`, `ChangeMessageVisibility`,
`ChangeMessageVisibilityBatch`, `PurgeQueue`, `TagQueue`, `UntagQueue`, `ListQueueTags`,
`Seek`, `AddPermission` and `RemovePermission`.

Queue attributes are a closed set: `VisibilityTimeout` (0-43200 seconds, default 30),
`DelaySeconds` (0-900, default 0), `MaximumMessageSize` (1024-1048576 bytes, default
262144), `MessageRetentionPeriod` (60-1209600 seconds, default 604800),
`ReceiveMessageWaitTimeSeconds` (0-20, default 0), `ContentBasedDeduplication`
(`true`/`false`) and create-only `FifoQueue` (`true`/`false`, implied by a `.fifo` queue
name). `GetQueueAttributes` also returns computed `QueueArn`
(`arn:aws:sqs:novadb:<tenant>:<queue>`), `CreatedTimestamp`, `LastModifiedTimestamp` and
`ApproximateNumberOfMessages`/`ApproximateNumberOfMessagesNotVisible`/
`ApproximateNumberOfMessagesDelayed` plus a `Policy` document once an uploaded policy or
queue permission statements exist. Omit `AttributeNames` or pass `["All"]` for all;
requesting `Policy` on a queue without either returns an empty attribute map, while other
unsupported names answer `InvalidAttributeName`.

Message semantics:

- `SendMessage` accepts a non-empty `MessageBody` up to the queue's
  `MaximumMessageSize`, optional `DelaySeconds`, `MessageAttributes` and
  `MessageSystemAttributes` whose entries declare `DataType` of `String`, `Number` or
  `Binary` (optionally suffixed `.custom`) and require `StringValue` (non-binary) or
  `BinaryValue` (binary). Responses report `MD5OfMessageBody`,
  `MD5OfMessageAttributes` and `MD5OfMessageSystemAttributes`.
- `ReceiveMessage` selects up to `MaxNumberOfMessages` (1-10) visible messages in sequence
  order and applies `VisibilityTimeout` (0-43200, default queue attribute). Each returned
  message carries a `ReceiptHandle` bound to the queue, sequence, receive count and
  visibility deadline; the message stays invisible until the deadline passes, after which
  a new receive increments `ApproximateReceiveCount` and issues a new handle. Old handles
  answer `ReceiptHandleIsInvalid`. `ChangeMessageVisibility` with timeout 0 makes the
  message immediately visible again; `DeleteMessage` removes it. `WaitTimeSeconds` (0-20)
  selects long polling and overrides the queue's `ReceiveMessageWaitTimeSeconds` (an
  explicit `0` forces a short poll): when no message is visible the call waits in 25 ms
  steps until a message is sent or the wait expires, returning `{Messages: []}` on
  timeout; requests that can answer immediately still respond synchronously and the HTTP
  server keeps the connection open only while a wait is pending.
- FIFO queues require `MessageGroupId`. Sending with a `MessageDeduplicationId`, or with
  `ContentBasedDeduplication: "true"` (dedup id derived from the body SHA-256), returns
  the original `MessageId`/`SequenceNumber` for duplicates inside a five minute window;
  sequence numbers are 20-digit zero-padded counters and are reported in the message
  `Attributes` alongside `MessageGroupId` and `MessageDeduplicationId`.
- `SendMessageBatch`, `DeleteMessageBatch` and `ChangeMessageVisibilityBatch` accept 1-10
  entries with distinct `Id` values matching `[A-Za-z0-9_-]{1,80}` and report per-entry
  `Successful` and `Failed` lists (`SenderFault: true`, `Code`, `Message`).
- `PurgeQueue` clears messages and dedup state and refuses a second purge within 60
  seconds (`PurgeQueueInProgress`). `TagQueue` merges tags up to 50 per queue
  (`TagLimitExceeded` beyond that); `UntagQueue` deletes 1-50 keys; `ListQueueTags`
  returns `{Tags}`.
- Queue names match `[A-Za-z0-9_-]{1,76}` optionally followed by `.fifo`.
- `Seek` takes the queue URL plus exactly one of `Offset` (non-negative sequence),
  `Time` (seconds since the epoch) or `Snapshot` (a snapshot name created through the
  management plane) and moves the default subscription cursor to the last message at or
  before that target, pruning expired messages first. The response carries `SeekedTo` and
  `ReplayableAcked` (strings). A target older than retention answers
  `SEEK_BEYOND_RETENTION`; a missing snapshot answers `SNAPSHOT_NOT_FOUND`.
- `AddPermission` stores a labeled statement for 1-50 twelve-digit `AWSAccountIds` and 1-7
  distinct `Actions` from the SQS action set (or `*`). Labels are 1-80 characters from
  `[A-Za-z0-9_-]`; repeating a label replaces its statement; a queue holds at most 20
  statements and the rendered policy at most 8192 bytes (`OverLimit`). Statements surface
  as an AWS-shaped `Policy` attribute on `GetQueueAttributes` (`Version`, `Id`,
  label-sorted `Statement` entries with `Sid`, `Effect`, `Principal.AWS` root ARNs,
  `SQS:`-prefixed actions and the queue ARN), disappear when the last statement is removed,
  and persist in `mqs-state.json`. `RemovePermission` removes a label idempotently. Query
  encoding uses `AWSAccountId.N` and `ActionName.N`; the decoder maps them onto
  `AWSAccountIds` and `Actions`.
- **Queue resource policies (`SetQueueAttributes` `Policy`).** Upload a JSON document with
  optional `Version` (`2008-10-17` or `2012-10-17`, default `2012-10-17`), optional `Id`
  and a `Statement` object or non-empty array. Each statement accepts `Sid`
  (`[A-Za-z0-9_-]{1,80}`), `Effect` (`Allow`/`Deny`), exactly one of `Principal` (`*` or
  `{AWS: ...}` with `*`, twelve-digit account ids or
  `arn:aws:iam::<account>:(root|user/<name>|role/<path>)`) or `NotPrincipal`, exactly one
  of `Action` (`*`, `SQS:*` or a supported `SQS:<Action>`) or `NotAction`, `Resource`
  (`*` or an `arn:aws:sqs:` expression, with a trailing `*` wildcard) and an optional
  `Condition` block. `NotPrincipal` and `NotAction` negate the principal or action match.
  `Condition` maps one of the supported operators to condition keys and scalar or array
  values: `StringEquals`, `StringNotEquals`, `StringEqualsIgnoreCase`,
  `StringNotEqualsIgnoreCase`, `StringLike`, `StringNotLike`, `Bool`, `NumericEquals`,
  `NumericNotEquals`, `NumericLessThan`, `NumericLessThanEquals`, `NumericGreaterThan`,
  `NumericGreaterThanEquals`, `ArnEquals`, `ArnNotEquals`, `ArnLike`, `ArnNotLike`,
  `DateEquals`, `DateNotEquals`, `DateLessThan`, `DateLessThanEquals`,
  `DateGreaterThan`, `DateGreaterThanEquals` and `Null`. Operators accept the IAM set
  prefix `ForAnyValue:` or `ForAllValues:` and the `IfExists` suffix (combinable, for
  example `ForAnyValue:StringLikeIfExists`): `ForAnyValue:` passes when at least one
  context value satisfies the operator, `ForAllValues:` passes when every context value
  satisfies it (and for an absent key or empty value list), `IfExists` passes an absent
  key, and an invalid context value never satisfies a comparison. Any set modifier or
  `IfExists` on `Null` is rejected. Unknown fields, unknown operators, malformed modifier
  combinations, empty condition blocks, invalid keys, non-finite numerics, malformed dates
  or ARNs and non-boolean `Bool`/`Null` values answer `InvalidAttributeValue`; documents
  over 8192 bytes answer `OverLimit` and `CreateQueue` rejects `Policy` with
  `InvalidAttributeName`. Conditions are ANDed across operators and keys; positive
  operators match when any policy value matches, negated operators match when no policy
  value matches, a missing context key fails positive operators and passes negated
  operators, `Null` (`true`/`false`) tests key absence/presence, and context values of the
  wrong type fail closed. `StringLike` and `ArnLike` use `*` and `?` wildcards (matched
  linearly, without regular-expression backtracking). Each SQS request supplies
  `aws:PrincipalAccount` and `aws:PrincipalArn` for IAM callers (a bare twelve-digit
  account is treated as its `:root` ARN), `aws:CurrentTime` (ISO-8601) and
  `aws:EpochTime` (seconds) from the request clock, `aws:ResourceTag/<tagKey>` for every
  queue tag, and the HTTP request facts `aws:SourceIp` (IPv4-mapped IPv6 addresses are
  normalized to IPv4), `aws:SecureTransport` (`false` on the plain HTTP listener) and
  `aws:UserAgent` when present; other AWS context keys such as `aws:SourceArn` are absent.
  For example:

  ```json
  {
    "Version": "2012-10-17",
    "Statement": {
      "Sid": "partner-send-prod",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::123456789012:root" },
      "Action": "SQS:SendMessage",
      "Resource": "arn:aws:sqs:novadb:default:orders",
      "Condition": {
        "StringEquals": { "aws:ResourceTag/env": "prod" },
        "ArnLike": { "aws:PrincipalArn": "arn:aws:iam::123456789012:user/*" }
      }
    }
  }
  ```

  The document persists in `mqs-state.json` and `GetQueueAttributes` returns it verbatim
  for `Policy` (the ACL projection remains the fallback when only `AddPermission`
  statements exist). During SQS authorization the uploaded statements and ACL statements
  are evaluated together against the caller principal, the action name, the queue ARN and
  the request context: an explicit `Deny` rejects even a bound principal
  (`E_RESOURCE_POLICY_DENY` in the audit plan), otherwise a matching `Allow` permits a
  caller without governance bindings (`RESOURCE_POLICY_ALLOW`), while `ListQueues` still
  filters by governance bindings. An account id or `:root` principal entry matches every
  principal of that account; callers may present IAM ARN principals such as
  `arn:aws:iam::123456789012:user/partner` in `x-nova-principal`/`x-novadb-principal`.

Pub/Sub subscriptions share the same queue log. A topic is a queue in the default
project; a named subscription created with `POST /v1/projects/{project}/subscriptions`
carries an optional filter such as `attributes.region=eu && attributes.tier="gold"`
(quoted or bare values, clauses joined by `&&`), an ack deadline (1-600 seconds) and a
retention period (60-2678400 seconds). Each subscription keeps an independent watermark,
acknowledged set, lease table and attempt counters, so every matching subscription and the
SQS default subscription receive the same message stream without consuming each other's
copies. Messages that fail a subscription filter are auto-acknowledged. Four custom
methods reuse the subscription route by appending a suffix to the subscription id:

| Method | Request | Behavior |
|---|---|---|
| `:pull` | `{"maxMessages": 1-100}` | Lease up to `maxMessages` visible matching messages; returns `{messages:[{ackId, messageId, body, md5OfBody, receiveCount, sentTimestamp, ...}]}` |
| `:acknowledge` | `{"ackIds": [...]}` | Acknowledge active leases; every id must be an active lease or the call fails `E_MQS_BAD_REQUEST`; advances the watermark across contiguous acks |
| `:modifyAckDeadline` | `{"ackIds": [...], "ackDeadlineSeconds": 0-600}` | Change lease deadlines; zero redelivers immediately with a new handle |
| `:seek` | `{"offset": n}` or `{"time": seconds}` or `{"snapshot": name}` | Reset the cursor; returns `{seekedTo, replayableAcked}`; out-of-retention targets answer `422 E_MQS_SEEK_BEYOND_RETENTION`, foreign or unknown snapshots `404 E_MQS_SNAPSHOT_NOT_FOUND` |

Snapshots created with `POST /v1/projects/{project}/snapshots/{name}` record the queue
position and the subscription's acknowledged sequences, so seeking to a snapshot replays
messages acknowledged after it. Every mutating SQS action and subscription method writes
the shared store atomically to `mqs-state.json` in the node data directory (temporary
file plus rename); a restarted node restores queues, subscriptions, filters, watermarks,
messages, leases and snapshots before serving requests.

Failures use the protocol-native error shapes and SQS error codes: JSON bodies carry
`__type: "com.amazonaws.sqs#<Code>"` with header `x-amzn-query-error: <Code>;Sender`
(HTTP 400, or 500 for `InternalError`); XML bodies carry `<Error><Code>`/`<Message>`.
Common codes include `InvalidAction`, `InvalidAddress`, `MissingAction`,
`MissingParameter`, `InvalidParameterValue`, `InvalidAttributeValue`,
`InvalidAttributeName`, `QueueDoesNotExist`, `QueueNameExists`, `EmptyBatchRequest`,
`TooManyEntriesInBatchRequest`, `InvalidBatchEntryId`, `BatchEntryIdsNotDistinct`,
`ReceiptHandleIsInvalid`, `MessageTooLong`, `PurgeQueueInProgress` and
`TagLimitExceeded`. Setting `extensions.mqs: false` removes the `POST /` entry (and the
management routes), and `/capabilities` no longer lists `mqs`.

Current limits: persistence is a node-local JSON file rather than a commit-chain WAL
and there is no CDC yet. Queue resource policies evaluate SQS actions only; Pub/Sub and
Kafka requests continue to rely on governance bindings. Policy conditions only see
`aws:PrincipalAccount`, `aws:PrincipalArn`, `aws:CurrentTime`, `aws:EpochTime`,
`aws:ResourceTag/<key>`, `aws:SourceIp`, `aws:SecureTransport` and `aws:UserAgent` (other
service-supplied AWS context keys such as `aws:SourceArn` are absent). Every Pub/Sub, SQS
and Kafka request is authorized against the governance document (7.7.3).

#### 7.7.2 MQS Kafka binary wire listener (D-N8u, D-N9b, D-N9z, D-N12a)

When `config.extensions.mqs` is true and `config.mqs.kafka.enabled` is true, the server
also opens a Kafka non-flexible binary listener on the shared queue store, so Kafka
producers and consumers read and write the same queues as the SQS and Pub/Sub faces. The
plaintext listener binds `mqs.kafka.host`/`mqs.kafka.port`; when `mqs.kafka.tls` is set
the server additionally binds a TLS 1.3 listener on `mqs.kafka.tls.port` (default 9093)
that requires a client certificate signed by the configured CA and always requires SASL
PLAIN. Configuration is validated at startup:

```json
{
  "extensions": { "mqs": true },
  "mqs": {
    "kafka": {
      "enabled": true,
      "host": "127.0.0.1",
      "port": 9092,
      "tenant": "default",
      "requireSasl": false,
      "users": [{ "username": "producer", "password": "mqs-secret", "tenant": "default" }],
      "tls": { "port": 9093, "key": "<PEM>", "cert": "<PEM>", "ca": "<PEM>" }
    }
  }
}
```

`mqs.kafka` accepts only `enabled`, `host`, `port`, `tenant`, `requireSasl`, `users` and
`tls`. User passwords are converted to SHA-256 hex digests during configuration parsing;
the plaintext password is never kept in the parsed configuration. Usernames must match
`[A-Za-z0-9][A-Za-z0-9_.@-]{0,47}` and must be unique; a user's `tenant` defaults to
`default`. `requireSasl` or a non-null `tls` block requires at least one user. TLS
material must be parsable PEM and the private key must match the certificate, otherwise
startup fails with `invalid TLS material` or a mismatch error.

Protocol support (non-flexible requests and responses, 4-byte length prefix, `int16`
apiKey, `int16` apiVersion, `int32` correlationId, nullable client id):

| ApiKey | Versions | Behavior |
|---|---|---|
| ApiVersions (18) | 0–2 | Returns an error code (0) and the seventeen advertised ApiKeys with their version ranges; v1+ appends `throttle_time_ms` |
| Metadata (3) | 0–4 | Broker node (`mqs.kafka.host` and the listener port), controller id, rack and `isInternal` (v1+), cluster id (v2+), throttle (v3+), one partition entry per queue partition (leader 0, replicas `[0]`, ISR `[0]`); explicit topics answer per-topic error codes (`0` authorized, `3` missing, `29` existing but unauthorized with zero partitions), explicit `-1` lists only authorized queues sorted by name |
| CreateTopics (19) | 0 | Creates a queue with default attributes and `numPartitions` partitions (1-64; `-1` or omitted means 1; values below 1 or above 64 answer error code 37 `invalid partitions` and create nothing; existing topics answer success unchanged); `*.fifo` becomes a FIFO queue; invalid SQS queue names answer error code 42; new queues are persisted |
| Produce (0) | 0–7 | Accepts `transactionalId` (v3+), decodes legacy message sets (magic 0/1) and magic-2 record batches including gzip and zstd compression, appends each record through the shared queue store (record timestamp becomes `sentAtMs`, zero uses server time; null values become empty bodies) and persists; per-partition base offset (`baseOffset` is the first assigned offset of that partition) and `logStartOffset` (v5+); error code 3 for unknown topics or partitions outside `0..partitions-1`; `acks=0` produces no response |
| Fetch (1) | 0–5 | Returns up to 100 records from the requested offset within a per-partition `maxBytes` budget (default 1 MiB, first record always fits) as legacy message sets (v0–v3) or magic-2 batches (v4+), with the high watermark, `lastStableOffset` and aborted transactions (v4+) and `logStartOffset` (v5+); long-polls up to `maxWaitMs` (capped at 5 s) for future offsets; negative offsets or offsets past the per-partition high watermark answer error code 1 (`OFFSET_OUT_OF_RANGE`); records are filtered and ordered by per-partition offset; unknown topics or partitions outside `0..partitions-1` answer error code 3 with an empty set |
| ListOffsets (2) | 0–3 | per partition, `timestamp = -1` returns the partition's next offset (high watermark), `-2` returns the earliest offset (0), other timestamps return the first record in that partition with `sentAtMs` at or after the timestamp or `-1`; v2/v3 prepend `throttle_time_ms` and accept `isolationLevel`; unknown topics or partitions outside `0..partitions-1` answer error code 3 with offset `-1` |
| OffsetCommit (8) | 0–2 | Commits per-topic/partition group offsets into `mqs-state.json` (v0 has no generation/member fields; v1/v2 validate the member generation when `generationId >= 0`, with `-1` and an empty member for simple commits and `KAFKA_UNKNOWN_MEMBER_ID`/`KAFKA_ILLEGAL_GENERATION`/`KAFKA_REBALANCE_IN_PROGRESS` otherwise); unknown topics or partitions outside `0..partitions-1` answer per-partition error code 3 |
| OffsetFetch (9) | 0–2 | Returns committed offsets, metadata and `committedAtMs` (as a string) for the requested topic/partitions, `-1` with empty metadata for uncommitted partitions, all committed offsets of the group when the topic list is null (`-1`), and an empty result for unknown groups; v2 appends a group-level error code |
| FindCoordinator (10) | 0–1 | Validates the group key and answers the broker host, port and node id (`0`), or error code 24 (`INVALID_GROUP_ID`) for an empty key |
| JoinGroup (11) | 0–2 | Joins a classic consumer group with protocol type and candidate assignor protocols: the first member starts a rebalance, anonymous members receive `<clientId or member>-<16 hex>` ids, protocol types must match, and known members are awaited up to a 5 s rebalance grace window; the leader response carries the generation, chosen protocol and member metadata, followers receive an empty member list |
| SyncGroup (14) | 0–2 | The leader's assignment list is applied and broadcast to waiting followers; followers block until the leader syncs or their rebalance timeout elapses, and duplicate follower syncs resolve the earlier request with `KAFKA_REBALANCE_IN_PROGRESS` |
| Heartbeat (12) | 0–2 | Validates group membership and generation (error codes 22/25/27) and refreshes the member's session deadline |
| LeaveGroup (13) | 0–1 | Removes a member, resolves its pending join/sync with `KAFKA_UNKNOWN_MEMBER_ID` and starts a rebalance for the remaining members; an unknown group answers 0 and an unknown member answers 25 |
| DescribeGroups (15) | 0–1 | Reports each requested group's state, protocol type, protocol, members (id, client id, host, metadata, assignment) or `Dead` with no members for unknown groups |
| ListGroups (16) | 0–1 | Lists the tenant's groups with their protocol type |
| SaslHandshake (17) | 0 | Only `PLAIN` is accepted; other mechanisms answer error code 33 |
| SaslAuthenticate (36) | 0 | Parses SASL PLAIN payload `\0user\0password`, verifies the stored SHA-256 digest in constant time, and switches the session to the user's tenant; malformed payloads, unknown users or wrong passwords answer error code 58 |
| Any other | — | Unsupported API keys or versions answer error code 35 |

Record set decoding is shared with SQS and Pub/Sub through `kafka-records.ts`: CRC32
covers legacy messages, CRC32C covers magic-2 batches, varints use zigzag encoding,
control batches are skipped, and decompression is capped at 16 MiB. Corrupt record sets
answer per-partition error code 2 (`CORRUPT_MESSAGE`); snappy, lz4 and unknown
compression codecs answer error code 76 (`UNSUPPORTED_COMPRESSION_TYPE`).

SASL gating: when the listener (or the TLS port) requires SASL, every business request
before a successful `SaslAuthenticate` answers error code 34; `SaslHandshake` and
`SaslAuthenticate` remain available. Records written over Kafka appear to SQS
`ReceiveMessage` and Pub/Sub `:pull` with the same message ordering and retention rules,
and SQS `SendMessage` records appear in Kafka `Fetch`; because Kafka record timestamps
become `sentAtMs`, a producer that supplies a timestamp older than the queue retention
window creates an immediately expired record, so producers should send current
timestamps or zero. Queues, records and offsets persist through `mqs-state.json` and
survive restart.

Consumer groups coordinate in memory per listener tenant: group state moves
`Empty → PreparingRebalance → CompletingRebalance → Stable`, the first member in a
round becomes leader, the first leader-assigned protocol supported by every member is
chosen, generation ids increase per completed rebalance, members whose session timeout
passes are swept and a 5 s rebalance grace window drops known members that do not rejoin.
Committed offsets live in `mqs-state.json` and survive restart; group membership does
not. Group APIs require SASL when the listener requires it (an unauthenticated request
answers error code 34 shaped to the API version) but are not yet checked against
governance resource bindings.

Multi-partition topics: `CreateTopics` creates a queue with `numPartitions` partitions
(1-64, default 1; `-1` means 1). `Metadata` lists every partition (leader 0, replicas
`[0]`, ISR `[0]`), and `Produce`, `Fetch`, `ListOffsets` and `OffsetCommit` accept
partitions `0..partitions-1`; any other partition answers error code 3 and creates
nothing. Each partition has its own offset sequence starting at 0; offsets stay monotonic
after `PurgeQueue` and across restarts because the store persists `partitionNext`.
Messages produced through Kafka carry their partition and offset, while messages written
through SQS or Pub/Sub default to partition 0 with offsets following the queue sequence;
SQS/Pub/Sub queues created outside Kafka keep one partition. Legacy `mqs-state.json`
files without partition metadata load as a single partition with offsets equal to
`seq - 1`. Partition counts cannot be changed after creation (no CreatePartitions API),
and the broker does not re-hash record keys: Kafka clients choose the partition.

Kafka APIs are authorized against the governance document (see 7.7.3): Produce requires
`mqs.queue:send` on `mqs.queue:default:<topic>`, Fetch requires
`mqs.subscription:receive` on `mqs.subscription:default:<topic>:default`, ListOffsets
requires `mqs.queue:describe` on `mqs.queue:default:<topic>`, CreateTopics requires
`mqs.queue:create` on `mqs.queue:default:<topic>` (after the name check, which still
answers 42), and Metadata answers explicit topics with per-topic error codes: `0` when
`mqs.queue:describe` is allowed, `29` when the queue exists but describe is denied
(zero partitions), and `3` when the topic does not exist; the `-1` listing returns only
queues the principal may describe, sorted by name. A denied Produce
partition answers error code 29 with baseOffset `-1`; a denied Fetch partition answers
error code 29 with highWatermark `0` and an empty record set; a denied ListOffsets
partition answers error code 29 with offset `-1`; a denied CreateTopics entry answers
error code 29 with message `not authorized` and creates or registers nothing. The SASL
username (or the configured `principal` for plaintext sessions) is the principal, and no
identity is granted implicitly.

Current Kafka limits: the listener supports 1-64 partitions per queue created through
CreateTopics `numPartitions` (SQS and Pub/Sub queues stay single-partition) with no
CreatePartitions or broker-side key hashing, legacy
message sets (magic 0/1) and magic-2 record batches with gzip or zstd compression but
not snappy or lz4; there are no transactions, idempotent-producer sequence checks,
flexible protocol versions or static membership (`group.instance.id`), consumer groups
are classic non-flexible versions only with in-memory membership (offsets persist),
assignments are opaque bytes, and there are no OffsetDelete/DeleteGroups APIs or
multiple partitions.

#### 7.7.3 MQS governance plane and per-request authorization (D-N8v)

Each tenant owns a governance document persisted in the same `mqs-state.json` file as the
queues. The document contains declared resources, role bindings, one policy, the
super-admin set and the decision chain. The extension owns the vocabularies and a
primitive port; the node composition root binds it to the installed
`@agentix-e/db-node@3.3.0` `auth`/`audit` primitives (`packages/node/src/mqs-authz.ts`).

**Vocabulary.** Two host resource types are enforced:

| Resource type | Operations (namespaced ids) | Type attribute |
|---|---|---|
| `mqs.queue` | `mqs.queue:{create,describe,send,receive,purge,tag,acl,seek,attributes,delete}` (10) | `queue` (string) |
| `mqs.subscription` | `mqs.subscription:{create,describe,receive,ack,seek,filter,snapshot,delete}` (8) | `topic` (string) |

Both types also accept the shared `classification` (string) and `region` (string)
attributes. Governed resource ids derive from names as
`mqs.queue:<project>:<queue>` and
`mqs.subscription:<project>:<queue>:<subscription>`; each segment keeps lowercase
letters, digits, `.` and `-` and encodes every other UTF-8 byte as `_xx`.

**Super-admin routes.** All of the following answer `403 E_SUPERADMIN_REQUIRED` unless
the caller is in the tenant's super-admin set (default `root` and `root@platform`).
Grant or revoke with `POST /control/mqs/principals` `{principal, grant}`.

| Route | Request | Response |
|---|---|---|
| `GET /control/mqs/quotas` | - | `{maxQueues, maxSubscriptions}` |
| `PUT /control/mqs/quotas` | `{maxQueues?, maxSubscriptions?}` | Updated quota object |
| `GET /control/mqs/policies` | - | `{policy, algorithms}` (`policy` is `null` until declared) |
| `PUT /control/mqs/policies` | `{id?, combining?, rules:[{id?, effect, subjectMatch?, actionMatch?, resourceMatch?, operation?, resourceType?}]}` | `{declared: true, policyId, digest}`; `effect` is `permit`, `deny` or `indeterminate`; `combining` defaults to `deny-overrides` and must be one of `deny-overrides`, `permit-overrides`, `first-applicable`, `only-one-applicable`; the default id is `policy-<digest[:12]>` |
| `GET /control/mqs/principals` | - | `{superAdmins, logMaterialized: true}` |
| `POST /control/mqs/principals` | `{principal, grant}` | `{declared: true, superAdmins}`; granting an existing principal and revoking an absent one are idempotent |
| `GET /control/mqs/resources` | - | `{resources, total}` |
| `POST /control/mqs/resources` | `{resourceId, kind, attributes?, source?, integrity?, operations?}` | `201 {declared: true, resource}`; `kind` must be a known type, `source` is `host` or `extension` (default `extension`), `integrity` defaults to the catalog digest, duplicate ids answer `409 E_ALREADY_REGISTERED` |
| `DELETE /control/mqs/resources/:id` | - | `{removed}`; removing a resource also drops its bindings |
| `GET /control/mqs/bindings` | - | `{bindings, total}` |
| `POST /control/mqs/bindings` | `{items:[{roleId, resourceId, operationSet, effect?, condition?, mask?, grantorOperations?}]}` | `201 {code: "OK", materialized}`; the whole batch is judged before any change (`E_UNKNOWN_UNIT`, `E_MISSING_UNITS`, `E_ESCALATION_REFUSED`, `E_CONDITION_INVALID` with `materialized: 0`); a binding replaces any existing binding of the same `(roleId, resourceId)` |
| `GET /control/mqs/decisions` | `?limit=&before=&after=&replay=1` | `{chainValid, length, headDigest, entries, page: {limit, before, after, hasMore, nextBefore, nextAfter}, replayValid?}`; `limit` is 1-100 (default 20); `before` keeps entries with `seq < before` and returns the newest `limit` matches with `nextBefore` set to the oldest returned `seq` while more remain; `after` (non-negative, `0` starts at the first entry) keeps `seq > after` and returns the earliest `limit` matches with `nextAfter` set to the last returned `seq` while more remain; both cursors bound the range to `(after, before)` and `after >= before` answers `422 E_MQS_BAD_REQUEST`; malformed numbers also answer `422 E_MQS_BAD_REQUEST` |
| `POST /control/mqs/validate` | `{kind, attributes?, operations?, contiguous?}` | `{codes, unknownUnit, rangeHole, missingUnits, allOrNothing: true}` |
| `GET /control/mqs/summary` | - | `{resources, bindings, policyId, chainLength, chainHead, chainValid}` |

**Decision semantics.** A super admin is allowed with code `SUPERADMIN`. Otherwise the
matching policy rules are combined with the declared `combining` algorithm. Selectors
`subjectMatch`, `actionMatch`, `resourceMatch` (all match `*` or the exact value),
`operation` and `resourceType` must all agree when present; rules with no selectors
match every request. `deny-overrides` chooses deny over indeterminate over permit;
`permit-overrides` chooses permit over indeterminate over deny; `first-applicable` takes
the effect of the first matching rule in declaration order; `only-one-applicable` takes
the single matching rule's effect and is indeterminate when more than one rule matches.
A combined `deny` refuses with `E_POLICY_DENY` and a combined `indeterminate` refuses
with `E_INDETERMINATE_DENY`, both with `plan: {policyId, ruleId}` (`ruleId: null` when
the rule has no id or the ambiguity is not tied to one rule); `permit` and
not-applicable outcomes do not short-circuit and proceed to the principal's bindings
for the resource, evaluated through the db-stack tenancy check: an explicit `deny`
binding wins (`E_EXPLICIT_DENY`), a binding condition that does not hold refuses
(`E_CONDITION_UNMET`), a missing grant refuses (`E_NOT_GRANTED`), and a mask whose
`unless` condition does not hold reports masked properties. Every enforced decision
appends `{seq, prevDigest, at, actor, operation, resourceId, type, allowed, code, masked,
plan, digest}` to the audit chain (`prevDigest` starts at `sha256:genesis`; `digest` is
64 lowercase hex characters from chained canonical JSON); `?replay=1` recomputes every
link and digest, while `limit`, `before` (tail pages) and `after` (forward or range pages)
select the returned page.

**Data-plane authorization.** Every request is checked before any state change:

| Surface | Mapping | Denial |
|---|---|---|
| Pub/Sub project routes | topic create -> `mqs.queue:create`; subscription create -> `mqs.subscription:create`; GET subscription -> `describe`; PATCH -> `filter`; DELETE -> `delete`; snapshot -> `snapshot`; `:seek` -> `seek`; `:pull` -> `receive`; `:acknowledge`/`:modifyAckDeadline` -> `ack`; GET subscription list filters by `describe` | `403 E_ACCESS_DENIED` with `context.operation`, `context.resourceId` and `context.code` |
| SQS actions | CreateQueue `mqs.queue:create`; GetQueueUrl/GetQueueAttributes `mqs.queue:describe`; SetQueueAttributes `mqs.queue:attributes`; SendMessage/Batch `mqs.queue:send`; PurgeQueue `mqs.queue:purge`; Tag/Untag/ListTags `mqs.queue:tag`; Add/RemovePermission `mqs.queue:acl`; DeleteQueue `mqs.queue:delete`; ReceiveMessage `mqs.subscription:receive`; Delete/ChangeVisibility (and Batch) `mqs.subscription:ack`; Seek `mqs.subscription:seek`; ListQueues filters by `mqs.queue:describe` | HTTP 403 `AccessDenied` (JSON `__type: com.amazonaws.sqs#AccessDenied` and `x-amzn-query-error: AccessDenied;Sender`, or XML `<Code>AccessDenied</Code>`) |
| Kafka APIs | Produce checks `mqs.queue:send` on `mqs.queue:default:<topic>`; Fetch checks `mqs.subscription:receive` on `mqs.subscription:default:<topic>:default`; ListOffsets checks `mqs.queue:describe` on the queue; CreateTopics checks `mqs.queue:create` on the named queue; Metadata checks explicit topics by `mqs.queue:describe` | partition error code 29 (baseOffset `-1` on Produce; highWatermark `0` and an empty record set on Fetch; offset `-1` on ListOffsets; message `not authorized` on CreateTopics); explicit Metadata topics answer `29` when unauthorized and `3` when missing, and the `-1` listing omits unauthorized queues |

SQS queue resource ids use the `default` project (`mqs.queue:default:<queue>`).
The principal is the HTTP caller's `x-nova-principal` (or `x-novadb-principal`,
default `root@platform`; IAM ARN principals such as `arn:aws:iam::123456789012:user/<name>`
are accepted for queue-policy evaluation), the
Kafka SASL username after a successful `SaslAuthenticate`, or `mqs.kafka`'s configured
`principal` default for plaintext sessions. Creating a topic/queue or a subscription
registers its governed resource automatically, and deleting a queue/subscription
unregisters it together with its bindings; create your bindings after creating the
queue or declare the resource first with `POST /control/mqs/resources`.

Example:

```bash
# super-admin declares a binding for the producer identity
curl -s -X POST http://127.0.0.1:20324/control/mqs/bindings \
  -H 'content-type: application/json' \
  -d '{"items":[{"roleId":"producer","resourceId":"mqs.queue:default:orders","operationSet":["mqs.queue:send"]}]}'
# 201 {"code":"OK","materialized":1}

# the producer can now send messages; without a binding the call answers 403 AccessDenied
curl -s -X POST http://127.0.0.1:20324/ \
  -H 'content-type: application/x-amz-json-1.0' -H 'x-amz-target: AmazonSQS.SendMessage' \
  -H 'x-nova-principal: producer' \
  -d '{"QueueUrl":"orders","MessageBody":"hello"}'
```

For SQS actions the decision also evaluates the queue's effective resource-policy
statements (an uploaded `Policy` document plus `AddPermission` grants): an explicit
`Deny` rejects even a bound principal (`E_RESOURCE_POLICY_DENY`), otherwise a matching
`Allow` can permit a principal without bindings (`RESOURCE_POLICY_ALLOW`), and the audit
`plan` records `resourcePolicy: {effect, sid}`. Governance XACML `deny`/`indeterminate`
and super-admin short-circuits keep precedence, and `ListQueues` remains binding-filtered.

Current limits: masks report masked property names without rewriting payload fields;
queue resource policies evaluate SQS actions only, expose only the five documented request
context keys and reject unsupported condition operators and set modifiers fail-closed.

### 7.8 Ontology grounding plane

The deterministic grounding face lives in the node kernel module
`src/ontology/grounding`; models are stored per tenant in `novadb_grounding_models`
(created on the first publish). Model publishing uses the out-of-contract storage entry
`POST /ontology/grounding/{model}` (the response mirrors the control-plane view and lists
rejected bindings); a model whose `name` differs from the path parameter is rejected.

| Route | Behavior |
|---|---|
| `POST /ontology/grounding/{model}` | Validate and store a model document `{name, sourceId, tables, terms, metrics?, entities?}`; `201` with `{model, rejected}`. Invalid tables/terms/metrics/entities, unknown fields, duplicate names or IRIs answer `422 E_ONTOLOGY_BAD_QUERY` |
| `GET /ontology/grounding/{model}` | `200` with `{model, rejected}` where `model` has `name`, `sourceId`, `datasets` (`table`, `location`, `primaryKey`, `columns`), `fields`, `relationships` and `metrics`; unknown model `404 E_NOT_FOUND` |
| `POST /ontology/grounding/{model}/rebind` | Body `{prefixMap}`; rewrites dataset locations by longest matching prefix, persists the new model and answers `200 {model, unbound}`; datasets matching no prefix are listed in `unbound`, never dropped. Empty or malformed `prefixMap` answers `422 E_ONTOLOGY_BAD_QUERY` |
| `POST /v1/ontology/grounding/ground` | Body `{mentions, model?}`; grounds mentions against the declared identities of the selected model(s): `proposed` identifiers must be declared and label-consistent, otherwise `label` and `alias` matches apply. Responses are five-key envelopes with `explain.projection: "ontology"`; `results` carries `{grounded, held, fabricated: 0, total}` with closed held reasons and sorted candidates. More mentions than `ontology.grounding.maxMentions` (default 256) answers `422 E_ONTOLOGY_BAD_QUERY`; a malformed mention object is held as `not-a-mention` |
| `POST /v1/ontology/grounding/resolve` | Body `{iri, model?}`; returns `{iri, label, synonyms, kind, physical, modelFingerprint}` with `checks.catalogDigest`. Unknown terms answer `404 E_ONTOLOGY_UNKNOWN_IRI`; a term whose bound table or column is absent answers `422 E_MAPPING_UNKNOWN_TERM` |
| `POST /v1/ontology/grounding/bridges` | Optional body `{model?}`; returns one row per catalog table `{table, verdict, reason, left, right, links, provenance}` with `checks.bridges` counting bridge tables. Reasons are closed: `no-foreign-key`, `single-foreign-key`, `three-or-more-foreign-keys`, `same-table-pair`, `foreign-keys-overlap`, `surrogate-primary-key`, `composite-key-not-covered` and `composite-key-of-two-foreign-keys` (the only `bridge` verdict) |

Data-plane calls on this plane are authorized as `novadb.ontology.grounding:ground`,
`novadb.ontology.grounding:resolve` and `novadb.ontology.grounding:read`; tenants outside
the default tenant must hold a role carrying the corresponding operation. The kernel module
also exports `detectDrift` for calibration loops (`column-missing`, `unknown-table`,
`unbound-property`, `unbound-column`), which is not yet wired to an HTTP route.

### 7.9 Third projection faces: query, reasoning, validation, traversal and document

These five routes read the tenant's committed ontology records (`ONTOLOGY_LOAD` writes) as
one projection snapshot. The snapshot epoch is the sum of the committed closure epochs of
those records; its closure digest chains the canonical document manifest, closure digest and
derived count through SHA-256. Every response is a five-key envelope with
`barrier: "READ_YOUR_WRITES"`, `explain.projection: "ontology"` and a route-specific
`explain.face`; request bodies are closed-key objects (an unknown key answers
`422 E_ONTOLOGY_BAD_QUERY`) and `epoch`, when supplied, must equal the snapshot epoch or the
call answers `409 E_ONTOLOGY_EPOCH_FENCED` (`retryable: true`,
`context.publishedClosureEpoch`). All five routes are registered only when
`ontology.projection.enabled` is `true` (the default); otherwise they answer `404` and
`/capabilities` omits `ontology`.

| Route | Behavior |
|---|---|
| `POST /v1/ontology/query` | Body `{query, entailment?, epoch?}`. Evaluates a read-only SPARQL 1.1 query over the asserted graph (`none`) or the materialised closure (`rdfs` or `rl`; default `ontology.projection.entailment.default`, itself default `none`). `results` is the row array; `checks` adds `closureEpoch`, `closureDigest`, `entailment` and `assertions`; `explain` adds `face: "query"`, `operators` and `regime`. SPARQL parse, path-budget, poison-graph, write-statement and service refusals answer `422 E_ONTOLOGY_BAD_QUERY` with `context.cause` |
| `POST /v1/ontology/reasoning/entail` | Optional body `{epoch?}`. Saturates the asserted graph under OWL 2 RL (bounded by `ontology.projection.closure.maxIterations`) and answers `via: "owl2-rl"` with `{consistent, derived, asserted, iterations, reachedFixpoint, inconsistencies, coverage, fingerprint}`. `coverage` reports `implemented`, `declared`, `falseHeadedImplemented` and `falseHeadedDeclared`: the in-kernel materialiser currently applies 17 of 78 rules and 1 of 17 false-headed rules, and the report states those counts verbatim |
| `POST /v1/ontology/reasoning/validate` | Optional body `{data?, epoch?}` where `data` is an array of N-Triples strings, one triple per entry. Merges `data` with the asserted graph, saturates under RL and validates every shape id referenced by the tenant's ontology records; answers `via: "shacl-over-rl-closure"` with `{conforms, results, byComponent, focusCensus}` |
| `POST /v1/ontology/reasoning/traverse` | Body `{start, hopCap, epoch?}`. Walks the class/property document from the class `start` using object properties whose domain is the class or one of its superclasses and whose range is declared; hops are sorted by property then target, the walk stops at `hopCap` and `truncated` reports whether more licensed hops exist. Answers `via: "typed-traversal"` with `{start, hopCap, depth, paths, truncated, census}` where each path is `{start, hops: [{property, to}], end}` and `census` counts `expanded`, `refused`, `external` and `revisits`. Unknown `start` answers `404 E_ONTOLOGY_UNKNOWN_IRI`; a non-string or empty `start` or a negative/non-integer `hopCap` answers `422 E_ONTOLOGY_BAD_QUERY`. `checks.closureDigest` is the asserted-graph digest |
| `GET /v1/ontology/documents/current` | Answers `{epoch, classes: [{id, label, subClassOf}], properties: [{id, label, domain, range, redacted}]}` with `checks.{closureEpoch, closureDigest, masked: []}` and `explain.face: "document"`. Classes come from `owl:Class`/`rdfs:Class` and `rdfs:subClassOf`; properties come from `owl:ObjectProperty`/`owl:DatatypeProperty`, `rdfs:domain` and `rdfs:range`; labels come from `rdfs:label` literals. Attribute-level masking is not implemented yet: every property reports `redacted: false` and `masked` is empty |

Data-plane calls are authorized as `novadb.ontology.projection:query` (query and traverse),
`novadb.ontology.projection:entail`, `novadb.ontology.projection:validate` and
`novadb.ontology.document:read`. Tenants outside the default tenant must hold a role that
carries the corresponding operation. Both the `rdfs` and `rl` closures start from the shared
vocabulary axioms (D-N6q): every predicate is typed `rdf:Property` (rdf1), every property is
its own `rdfs:subPropertyOf` (rdfs6), every class is its own `rdfs:subClassOf` (rdfs10) and
every `rdfs:domain`/`rdfs:range` declaration fires (rdfs2/rdfs3), so `derived`, `factCount`
and the closure digests include those triples. Not yet implemented on this plane: per-attribute
masking and condition-language authorization (`checks.authz.bindingId` is not emitted),
projection input from catalog/binding/vocabulary commit artifacts, ABox generation from table
rows, and the `ontology.mapping.sync` scanner.

### 7.10 Ontology learning control plane

The deterministic learning plane lives in `packages/node/src/ontology/learning` and
`packages/node/src/service/ontology-learning.ts`. It proposes candidate ontology axioms
from existing tables and optional literal texts with no model call: every candidate carries
`stats: {llmCalls: 0, repairs: 0, judgeRejections: 0, fallbackToDirectMapping: 0}`.
Learning is disabled by default (`ontology.learning.enabled: false`); while disabled every
route in this section answers `404 E_ONTOLOGY_LEARNING_DISABLED`. Candidates persist in the
tenant-scoped `novadb_learning_candidates` table (created on first successful completion);
jobs and idempotency claims persist in the tenant-scoped `novadb_ontology_control` table
under `job:{jobId}` and `idem:{scope}:{sha256(key)}` keys, so job state and replay survive
restarts.

| Route | Contract |
|---|---|
| `POST /ontology/learn` | Closed body `{sourceId?, tables, texts?, mode?, maxRepair?, maxCandidates?, reasoning?}`: `sourceId` defaults to `default`, `tables` must be a non-empty string array (duplicates collapse), `texts` is an optional string array, `mode` is `propose-and-ground`, `maxRepair` is `0`–`16` (default from configuration), `maxCandidates` is `1`–`1000` (default `50`), `reasoning` is `{enabled?, effort?}`. Answers `202` with `results: {jobId, state}` (`state` is `RUNNING`), `duplicate: false` and `Location: /ontology/jobs/{jobId}`. A 1–128 character `Idempotency-Key` replays the same request digest with `duplicate: true` and the same job, while a different digest answers `409 E_IDEMPOTENCY_CONFLICT`. At least one requested table must exist, otherwise `422 E_ONTOLOGY_BAD_QUERY`; a valid request completes on a queued microtask and persists one `IN_REVIEW` candidate |
| `GET /ontology/jobs/{jobId}` | `200` with `results: {job}`: `jobId`, `kind: "ONTOLOGY_LEARN"`, `state` (`RUNNING`, `SUCCEEDED` or `FAILED`), echoed `params`, `result` (on success `{candidateId, digest, axiomCount, coverage}`) and `error: {code, detail}` on failure. Unknown jobs answer `404 E_NOT_FOUND` |
| `GET /ontology/candidates` | Query `cursor?` (decimal ordinal of the last row of the previous page) and `limit?`; answers `200` with `results: {candidates, nextCursor}`. Each summary carries `candidateId`, `sourceId`, `state`, `coverage`, `provisional`, `digest` and `axiomCount`; `nextCursor` is `null` on the last page |
| `GET /ontology/candidates/{id}` | `200` with `results: {candidate}` adding `axioms` (each `{kind, iri, label, provenance}` with `kind` one of `class`, `property`, `term`), `stats` and `missingTables`. Unknown candidates answer `404 E_CANDIDATE_NOT_FOUND` |
| `POST /ontology/candidates/{id}/review` | Closed body `{actor?, decision, note?, editedAxioms?}`; `actor` defaults to the request principal, `decision` is `approve`, `reject` or `edit`, `editedAxioms` is required for `edit` and refused otherwise. Answers `200` with `results: {candidateId, state, epoch, digest}` |
| `GET /ontology/candidates/{id}/stream` | `200` `text/event-stream` with dense `id:` frames for seven AG-UI events: `RUN_STARTED`, `STEP_STARTED` (`learning`), one `TOOL_CALL_START`/`TOOL_CALL_END` pair named `connector.pull` per learned table, `STEP_FINISHED`, `STATE_SNAPSHOT` and `CUSTOM on_interrupt` handing the candidate to human review |

Review is a state machine over `IN_REVIEW -> APPROVED`, `IN_REVIEW -> REJECTED` and
`IN_REVIEW -> (new IN_REVIEW, old SUPERSEDED)`. Only `IN_REVIEW` candidates can be
reviewed; any other state answers `409 E_HITL_ILLEGAL_TRANSITION`. `approve` sets
`provisional: false` and returns `epoch` equal to the tenant's approved candidate count
plus one; `reject` keeps the epoch count. `edit` atomically writes the new candidate and the
`SUPERSEDED` old candidate in one `batchWrite` guarded by `VERSION_EQ` on the old item and
`NOT_EXISTS` on the new id; a concurrent write race maps to
`409 E_HITL_ILLEGAL_TRANSITION`. `editedAxioms` must be a non-empty array whose `provenance`
carries a table for `property` axioms; malformed entries answer `422 E_ONTOLOGY_BAD_QUERY`
and repeated IRIs answer `409 E_LEARNING_DUPLICATE_ENTITY`. `approve` and `reject` persist
with `putItem` `ifMatch`.

```bash
curl -s -X POST http://127.0.0.1:8080/ontology/learn \
  -H 'content-type: application/json' -H 'Idempotency-Key: learn-1' \
  -d '{"sourceId":"erp","tables":["orders"],"texts":["purchase order"]}'

curl -s http://127.0.0.1:8080/ontology/jobs/job-learn-1
curl -s 'http://127.0.0.1:8080/ontology/candidates?limit=10'
curl -s http://127.0.0.1:8080/ontology/candidates/<candidateId>

curl -sN http://127.0.0.1:8080/ontology/candidates/<candidateId>/stream
curl -s -X POST http://127.0.0.1:8080/ontology/candidates/<candidateId>/review \
  -H 'content-type: application/json' -d '{"decision":"approve"}'
```

### 7.11 Ontology grounding jobs and HITL resume

Grounding compiles an approved learning candidate into a semantic model stored in the
tenant-scoped `novadb_grounding_models` table, and HITL resume answers the pending review
interrupt of a learning run. Both routes belong to the learning control plane: while
`ontology.learning.enabled` is false they answer `404 E_ONTOLOGY_LEARNING_DISABLED`.

| Route | Contract |
|---|---|
| `POST /ontology/ground` | Closed body `{ontologyRef, connectorId, model?, compiler?, metrics?}`: `ontologyRef` is an `APPROVED` candidate (`409 E_HITL_ILLEGAL_TRANSITION` otherwise, `404 E_CANDIDATE_NOT_FOUND` when unknown), `connectorId` is the connector binding recorded in dataset locations, `model` defaults to the candidate id and is refused with `409 E_GROUNDING_MODEL_EXISTS` when it already exists, `compiler` is closed to `ossie`, and `metrics` is an array of unique `{name, expression, grain?}` definitions. Accepts a 1..128 character `Idempotency-Key` (same digest replays with `duplicate: true`, a different digest answers `409 E_IDEMPOTENCY_CONFLICT`, replay preflight runs before candidate and model validation) and answers `202` with `results: {jobId, state}` and `Location: /ontology/jobs/{jobId}` |
| `GET /ontology/jobs/{jobId}` | Also serves `ONTOLOGY_GROUND` jobs: `SUCCEEDED` carries `result: {model, fingerprint, datasets, fields, metrics, rejected}`; `FAILED` carries `error: {code, detail}` |
| `GET /ontology/grounding/{model}` | Returns the model produced by a ground job with its compiler rejections (`{model, rejected}`); the model stays rebindable through `POST /ontology/grounding/{model}/rebind` |
| `POST /ontology/runs/{runId}/resume` | Closed body `{interruptId, actor?, decision, note?, editedAxioms?}` with the review contract; `runId` is `learn-{candidateId}` and `interruptId` is `int-{candidateId}` as advertised by the candidate stream's `on_interrupt` event |

Job entries and idempotency claims are written to `novadb_ontology_control` in one
conditional `batchWrite`: the next per-kind ordinal is allocated from the stored maximum
(`job-learn-N`, `job-ground-N`), a lost race re-reads a competing claim or retries, and
four contended attempts answer `409 E_ONTOLOGY_JOB_CONTENTION` (`retryable: true`). The
terminal `SUCCEEDED`/`FAILED` state and result are written back to the job entry, so jobs,
duplicate replays, candidates and compiled models survive an engine restart; if the
terminal write also fails the job keeps its last durable `RUNNING` state.

The ground job completes on a queued microtask. It scans the candidate's learned tables
(paginated across cursors, as is tenant table listing), infers each column name and JSON
type from observed rows (mixed types join sorted names with `|`, e.g. `null|string`),
keeps the table primary key (partition key plus optional sort key), sets dataset
`location` to `novadb://<connectorId>/<table>` and composes terms from the candidate
axioms: bound `property` axioms map to their table column, unbound `property` axioms stay
unbound and `class`/`term` axioms become unbound `class` terms. Tables whose rows expose
no column are omitted rather than invented, so their property terms surface in `rejected`
(`E_MAPPING_UNKNOWN_TERM`) on the stored model while the job still succeeds.

Resume validates the run (`learn-{candidateId}`), the candidate and the pending interrupt
id; any mismatch answers `404 E_INTERRUPT_UNKNOWN`. It then applies the same
`decideReview` state machine and conditional writes as `POST /ontology/candidates/{id}/review`
and answers `text/event-stream` with six dense frames: `RUN_STARTED`,
`CUSTOM on_interrupt_resolved` (`{interruptId, decision}`), `STEP_STARTED hitl`,
`STATE_DELTA` with `replace` operations for `/reviewState` and `/epoch`, `STEP_FINISHED
hitl` and `RUN_FINISHED`. A candidate that is no longer `IN_REVIEW` answers
`409 E_HITL_ILLEGAL_TRANSITION`.

```bash
curl -s -X POST http://127.0.0.1:8080/ontology/ground \
  -H 'content-type: application/json' \
  -d '{"ontologyRef":"<candidateId>","connectorId":"site-a-csv",
       "metrics":[{"name":"revenue","expression":"SUM(orders.amount)","grain":["orders"]}]}'

curl -s http://127.0.0.1:8080/ontology/jobs/job-ground-1
curl -s http://127.0.0.1:8080/ontology/grounding/<candidateId>

curl -sN -X POST http://127.0.0.1:8080/ontology/runs/learn-<candidateId>/resume \
  -H 'content-type: application/json' \
  -d '{"interruptId":"int-<candidateId>","decision":"approve","actor":"alice"}'
```

## 8. Configuration

Configuration follows a three-level permission model: **frozen** (immutable after startup),
**startup** (read from environment or config file at boot), and **HTTP** (hot-updatable
through the control plane).

| Area | Representative keys | Level | Default |
|---|---|---|---|
| LLM provider | `llm.enabled`, `llm.provider`, `llm.baseUrl`, `llm.apiKeyRef`, `llm.model`, `llm.reasoningStyle`, `llm.timeoutMs`, `llm.headers`, `llm.priority` | startup | enabled, provider `openai-compatible`; key reference required for real calls; timeout `30000`; priority `0` |
| Embeddings | `embedding.enabled`, `embedding.provider`, `embedding.baseUrl`, `embedding.apiKeyRef`, `embedding.model`, `embedding.dimensions`, `embedding.batchSize`, `embedding.waitTimeMillis`, `embedding.maxPending`, `embedding.priority` | startup | enabled, provider `noop`; batch `64`; wait `50`; max pending `1024`; priority `0` |
| AI budget, routing and cache | `ai.budget.enabled`, `ai.budget.maxTokensPerTenant`, `ai.budget.maxTokensPerRun`, `ai.budget.promptPerMillionCny`, `ai.budget.completionPerMillionCny`, `ai.budget.embeddingPerMillionCny`, `ai.routing.enabled`, `ai.routing.strongModel`, `ai.routing.weakModel`, `ai.routing.strongReasoningStyle`, `ai.routing.weakReasoningStyle`, `ai.embedding.cache.enabled`, `ai.embedding.cache.scope`, `ai.embedding.cache.maxEntries`, `ai.usage.scope` | startup | budget disabled, caps `0`/`0`, prices `0`; routing disabled, models `null`; cache enabled, scope `tenant`, max entries `1024`; usage scope `tenant` |
| AI semantic cache | `ai.semanticCache.enabled`, `ai.semanticCache.scope`, `ai.semanticCache.threshold`, `ai.semanticCache.maxEntries` | startup | `false`, `tenant`, `0.92` (`(0, 1]`), `256` (`1`–`100000`); embedding-backed LRU cache of streaming and non-streaming chat completions bucketed by model/sampling/format/reasoning and matched by cosine similarity |
| AI state persistence | `ai.persistence.enabled` | startup | `true`; atomically writes ledger, embedding cache, semantic cache and runtime providers to `ai-state.json` in `dataDir` (mode `0600`), appends delta records to `ai-state.json.journal` and compacts at `journalCompactBytes` (64 KiB; D-N9u), merging concurrent processes' pending deltas under an exclusive `.lock` file (409 `E_AI_STATE_LOCKED` on timeout), reloading changed state on reads (D-N9t) and restoring them on restart |
| Extension switches | `extensions.workbench`, `extensions.ai`, `extensions.monitor`, `extensions.aws`, `extensions.gcp`, `extensions.mqs`, `extensions.virtualization` | startup | all `true`; each value must be a boolean; disabling a capability removes its routes, static assets, OpenAI facade and `/capabilities` entry (requests answer `404 E_NOT_FOUND`) |
| AWS connector plane | `aws.region`, `aws.endpoint`, `aws.requestTimeoutMs`, `aws.pushApprovalTtlMs`, `aws.pushApprovalQuorum`, `aws.pushApprovers`, `aws.pushApprovalGroups` | startup | region `AWS_REGION` when it matches the region grammar else `us-east-1`; endpoint `null` (official AWS endpoints), otherwise an absolute http(s) URL without credentials, query or fragment; request timeout `5000` (`100`-`60000` ms) applied to every SDK client the AWS extension builds (connection and request timeout); pending push-approval lifetime `86400000` (24 h, `1000`-`2592000000` ms) after which an undecided approval expires; push-approval quorum `1` (`1`-`5` distinct approvers per approval), approver allowlist `[]` (at most 64 unique principals of at most 256 characters; empty accepts any principal) and approval groups `[]` (at most 16 `{name, members}` entries, names matching `^[a-z][a-z0-9-]{0,31}$`, each with `1`-`64` unique non-empty members of at most 256 characters; a group expands into the effective allowlist of approvals that name it) |
| Ontology learning | `ontology.learning.enabled`, `ontology.learning.stopwords`, `ontology.learning.minCount`, `ontology.learning.maxWords`, `ontology.learning.minCohesion`, `ontology.learning.maxRepair` | startup | disabled, `[]`, `1` (`1`–`1000000`), `3` (`1`–`8`), `0.5` (`0`–`1`), `0` (`0`–`16`) |
| Workbench session | `workbench.link.maxHops`, `workbench.link.channels`, `workbench.transports.offered`, `workbench.transports.accept`, `workbench.transports.require`, `workbench.transports.mode`, `workbench.audit.enabled`, `workbench.actionForwarding` | startup | `16`, `[]`, `["sse","long-poll"]`, `[]`, `["transport.resume"]`, `"strict"`, `false`, `true` |
| Workbench session persistence | `workbench.persistence.enabled` | startup | `true`; atomically writes link buses, audit chains, stored views and cached result sets to `workbench-state.json` in `dataDir` (mode `0600`, schema version 2 with version 1 migration), appends delta records to `workbench-state.json.journal` and compacts at `journalCompactBytes` (64 KiB; D-N9u), merges concurrent processes' pending changes under the lock file instead of replacing the file, reloads changed state on tenant-scoped reads (D-N9t), and restores them on restart |
| Workbench control plane | `workbench.copy.availableLocales`, `workbench.copy.defaultLocale`, `workbench.copy.fallbackLocale`, `workbench.copy.catalogs`, `workbench.supportedMajors`, `workbench.allowThirdPartyRenderers`, `workbench.rendererDefaultPriority` | startup | `["zh-CN"]`, `"zh-CN"`, `null`, `{}`, `[1]`, `false`, `100` |
| Mapping and calibration | `ontology.mapping.shortlistSize`, `ontology.mapping.sync.enabled`, `ontology.mapping.sync.intervalMillis`, `ontology.mapping.sync.autoPublish` | startup / HTTP | `8`, disabled, `60000` (`1`–`86400000`), frozen `false` |
| Transport and retries | `ai.transport.maxRetries`, `ai.transport.timeoutMs`, `ai.transport.retryBudgetMs` | startup | `8`, `60000`, `120000` |
| Ontology projection | `ontology.projection.enabled`, `ontology.projection.entailment.default`, `ontology.projection.epochFence`, `ontology.projection.closure.maxIterations` | startup | enabled `true`; default entailment `none` (one of `none`, `rdfs`, `rl`); epoch fence frozen `true` (disabling answers a configuration error); max iterations `64` (`1`–`10000`) |
| Ontology grounding | `ontology.grounding.maxMentions`, `ontology.grounding.caseFold` | startup | `256` (`1`–`1000000`); case fold frozen `true` |
| Request limits | `limits.maxBodyBytes`, `limits.maxItemBytes`, `limits.maxBatchItems`, `limits.defaultPageSize`, `limits.maxPageSize`, `limits.requestsPerMinute`, `limits.monitorOutOfOrderWindowMs`, `limits.storageEventCapacity`, `limits.storageEventMaxAgeMs` | startup | `1048576`, `262144`, `1000`, `100`, `1000`, `600`, `0` (out-of-order window `0`–`86400000` ms), `256` (`1`–`4096`), `0` (storage activity age: `0` disabled or `1000`–`31536000000` ms) |
| PostgreSQL wire | `pg.enabled`, `pg.host`, `pg.port`, `pg.users`, `pg.hba`, `pg.tls`, `pg.requireTls` | startup | disabled, `127.0.0.1`, `5432`, `[]`, `[]`, `null`, `false` |
| MQS Kafka wire | `mqs.kafka.enabled`, `mqs.kafka.host`, `mqs.kafka.port`, `mqs.kafka.tenant`, `mqs.kafka.requireSasl`, `mqs.kafka.users`, `mqs.kafka.tls` | startup | disabled, `127.0.0.1`, `9092`, `default`, `false`, `[]`, `null`; `tls` is `null` or `{port=9093, key, cert, ca}`; user `password` is hashed to SHA-256 at parse time; `enabled` requires `extensions.mqs` |
| SPARQL SERVICE federation | `federation.allow`, `federation.authToken`, `federation.timeoutMs`, `federation.quotaPerMinute`, `federation.endpointQuotas`, `federation.maxPathNodes`, `federation.pushdown.maxRows`, `federation.pushdown.maxChunks`, `federation.pushdown.adaptive`, `federation.cache.enabled`, `federation.cache.maxEntries`, `federation.cache.ttlMs`, `federation.cache.directory`, `federation.invalidation.endpoint`, `federation.invalidation.authToken`, `federation.invalidation.pollIntervalMs`, `federation.invalidation.timeoutMs` | startup | `[]`, `null`, `600`, `1000`, `{}` (allowlisted endpoint key to per-minute integer limit in `1`–`1000000`), `64`, `64` (`1`–`4096`), `8` (`1`–`64`), `false`, `true`, `128` (`1`–`4096`), `0` (`0`–`600000` ms), `null` (non-empty path to share the cache across processes on a common volume), `null` (invalidation bus HTTP(S) URL), `null`, `1000` (`0`–`600000` ms), `1000` (`1`–`60000` ms) |

Secret material is never stored in configuration values: `llm.apiKeyRef` and
`embedding.apiKeyRef` name an environment variable or secret-store key. The value is
resolved at call time and never written to logs, tables, or response bodies.

The single-node CLI loads a JSON configuration object from `--config <file>` or
`NOVADB_CONFIG`; `--data-dir` (or `NOVADB_DATA_DIR`), `--host`, `--port`, `--profile`,
`--no-fsync` and `NOVADB_AUTH_TOKENS` override the corresponding file sections. An empty
path, unreadable file, non-object JSON document or missing `dataDir` exits with code 2 and
a `configuration: ...` error on stderr.

The same binary exposes the offline archive verifier as `novadb verify-audit --data-dir
<path>` (or `NOVADB_DATA_DIR`): it recomputes every connector and approval audit archive in
that directory without starting a listener, writes the JSON report described in section 7.7
to stdout and exits `0` when every archive verifies, `1` when any archive is invalid and `2`
for a missing directory, dangling `--data-dir` value or unknown argument.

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

Extension upgrade control (D-N6bc) is optional and configured through
`NovaServerOptions.extensionUpgrades` (`extensionUpgrades` in the library API):
`configuredVersion` and `load` are the required callbacks, alongside optional `inUse`,
`sleep`, integer `retireTimeoutMs` in `[0, 600000]` (default 30000) and integer
`retirePollMs` in `[1, 60000]` (default 100). The object is validated and frozen before the
engine opens, so an invalid port object raises `ConfigError('extensionUpgrades...')`
without creating data files. Slots are the closed set of seven extension families
(`workbench`, `ai`, `monitor`, `aws`, `gcp`, `mqs`, `virtualization`): the config-source
wrapper answers `undefined` for any other id, so a host callback cannot create a slot from
a typo, and refuses an invalid version string with `500 E_INTERNAL`. A server with ports
advertises `extension-upgrade` in `GET /capabilities` and registers nine routes (five
per-slot routes and four declarative-release routes); without ports it omits the capability
and all nine answer `503 E_UPGRADE_UNAVAILABLE`.

| Route | Behavior |
|---|---|
| `POST /control/extensions/{slotId}/upgrade` | C-47. Closed body `{version, retireTimeoutMs?}` (version `[A-Za-z0-9][A-Za-z0-9._+-]{0,63}`, timeout integer in `[0, 600000]`); registers the version, awaits `load` and drains the previous lease; returns `{extension}` with `slotId`, `fromVersion?`, `toVersion`, `loaded`, `retired`, `phase` (`completed` or `retiring`), `pendingVersion?` and `reason?` (`already-active` or `E_EXTENSION_RETIRE_TIMEOUT`). Replaying the active version is idempotent (`loaded: false`); a failed load restores the previous active lease and answers `500 E_EXTENSION_LOAD_FAILED` with `context {slotId, version}` |
| `POST /control/extensions/{slotId}/rollback` | C-48. Swaps the active lease back to the retiring version; returns `{extension}` with `slotId`, `rolledBack`, `fromVersion?`, `toVersion?` and `reason?` (`no-retiring-version` when nothing retires) |
| `POST /control/extensions/{slotId}/retire` | Finalize a timed-out retirement once `inUse` reports the old version drained; returns `{extension}` with `slotId`, `retired` and `reason?` (`E_REFERENCES_LIVE` or `no-retiring-version`). This completion route is NovaDB-specific because the upstream control surface exposes only C-47 and C-48 |
| `GET /control/extensions/{slotId}/audit` | Read the durable operation trail for one slot; closed query keys `limit` (integer in `[1, 1000]`, default 100), `before` (positive safe integer) and `after` (non-negative safe integer), with `after < before`. Returns `{audit, page}`: `audit` keeps `slotId`, `total` and `entries` ordered oldest to newest (`{seq, action, slotId, timestamp, ok, outcome, error?, events}`) and `page` carries `{limit, total, before, after, hasOlder, hasNewer, olderCursor, newerCursor}` where edge cursors are `seq` values present only when another page exists in that direction. Without `after`, pages walk backward from the newest with optional `before`; with `after`, pages walk forward up to optional `before`. Unknown query keys, out-of-range limits, malformed or unsafe cursors and `after >= before` answer `400 E_VALIDATION_FAILED`; an id outside the closed slot set answers `404 E_NOT_FOUND`; a known slot answers even when currently unconfigured or when persistence is disabled (`entries: []`) |
| `GET /control/extensions/{slotId}/lease` | Read the current two-version lease for one slot (no query keys). Returns `{lease}` with `slotId`, `active` (string or `null`), `retiring` (string or `null`), `revoked` (versions revoked in this process, oldest first), `activeSince` and `retiringSince` (epoch milliseconds when the respective version took or began draining the lease, or `null` when never observed or restored from a schema 1 checkpoint), and `history` (versions that left the active/retiring pair, oldest first: `{version, outcome, since, until}` where `outcome` is `replaced` or `retired`, `since` is epoch milliseconds or `null` when unknown and `until` is the epoch millisecond when the version left; at most 32 entries). Unknown query keys answer `400 E_VALIDATION_FAILED`; an id outside the closed slot set answers `404 E_NOT_FOUND`; a known slot without a lease answers `{slotId, active: null, retiring: null, revoked: [], activeSince: null, retiringSince: null, history: []}` |
| `GET /control/extensions/releases` | Read the declarative release-watch state (no query keys). Returns `{releases}` with `manifest`, `running` and `events` (the upstream watcher event trail, oldest first: `manifest_applied`, `manifest_rejected`, `slot_upgraded`, `slot_skipped`, `slot_failed`). Requires a configured manifest: answers `404 E_NOT_FOUND` when `extensionReleases` is absent; unknown query keys answer `400 E_VALIDATION_FAILED` |
| `POST /control/extensions/releases/refresh` | Run one manifest pass. Closed optional body `{force}` (an empty body means `force: false`); returns `{release, releases}` where `release` is the upstream apply result `{path, changed, outcomes}` (`changed: false` with empty `outcomes` when the manifest text was already processed and `force` is not set) and `releases` is the status above. Unknown query keys and malformed bodies answer `400 E_VALIDATION_FAILED`; an unreadable or invalid manifest answers `400 E_EXTENSION_MANIFEST_INVALID`; individual slot failures are `failed` outcomes rather than route errors |
| `POST /control/extensions/releases/start` | Apply the manifest once and begin polling on the configured interval; returns `{release, releases}` with `running: true`. Calling it while already polling refreshes without installing a second timer; a first pass over an unreadable or invalid manifest answers `400 E_EXTENSION_MANIFEST_INVALID` and leaves polling stopped |
| `POST /control/extensions/releases/stop` | Stop polling (idempotent); returns `{releases}` with `running: false` |

Unknown or unconfigured slots answer `404 E_NOT_FOUND` with `context.slotId`, unknown query
keys and malformed bodies answer `400 E_VALIDATION_FAILED`, and concurrent mutations of a
slot while an upgrade awaits `load` answer `409 E_UPGRADE_IN_PROGRESS` with
`context.slotId`. Every successful upgrade, rollback and retire checkpoints the committed
two-version lease to `<dataDir>/extension-upgrade-leases.json` (D-N6be): on startup a slot
is restored only when `configuredVersion` still names the checkpoint's active version, so
an idempotent replay answers `already-active` without reloading and a pending rollback or
retire completes after a restart, while a moved configuration or a throwing probe skips
the stale checkpoint; failed loads are never checkpointed. The checkpoint uses schema 3
(D-N6c), carrying the observed `activeSince`/`retiringSince` epoch milliseconds and the
bounded per-slot `history` beside each slot's `active` and `retiring` versions; every
version that leaves the active/retiring pair is appended as
`{version, outcome, since, until}` (`replaced` for upgrade, rollback and release passes,
`retired` for `retire`, `since` from its observation or `null`, `until` the mutation
time) and the newest 32 entries are kept. Schema 1 and schema 2 checkpoints remain
readable and restore missing timestamps as `null` and a missing `history` as `[]`
until a later mutation rewrites the file. A timestamp
is recorded when a committed upgrade, rollback, retire or release pass changes that
version, kept while it stays unchanged (including refused and idempotent operations) and
cleared when it leaves the state; the injectable `now` clock is used for both lease
timestamps and audit record times. Every completed or refused
upgrade, rollback and retire is appended best effort to
`<dataDir>/extension-upgrade-audit.jsonl` as one JSON line per operation with the
orchestrator's `events` trail (D-N6bd): sequence numbers continue across restarts from the
highest readable entry, malformed or crash-truncated lines are ignored when reading, and a
write failure never fails the operation. The audit file rotates before an append would
push it past one MiB into gzipped archives (`<file>.1.gz`, `<file>.2.gz`, ...) retaining
the newest three by default, and reads span archives plus the active file (D-N6be); a
failed rotation falls back to appending in place. Requests rejected before execution (bad
body, in-flight conflict, unknown slot) are neither audited nor checkpointed. Version
discovery and code loading stay in the host `load` port, and `inUse` is polled with the
injected `sleep` only inside an upgrade call.

Declarative extension releases (D-N6bg) are optional and configured through
`NovaServerOptions.extensionReleases` (`extensionReleases` in the library API): `{manifest,
pollMs?}` names a JSON manifest `{ "slots": { "ai": { "version": "2.0.0", "entry":
"/srv/ext/ai/2.0.0/index.js" } } }` and an optional integer `pollMs` in `[1, 60000]`
(default `500`). The option requires `extensionUpgrades` ports and is validated before
the engine opens, so an invalid option raises `ConfigError('extensionReleases...')`
without creating data files. Polling is opt-in: the watcher applies one pass on the first
`POST /control/extensions/releases/start` and then polls until `POST
/control/extensions/releases/stop` or `server.close()`, and a server without a configured
manifest answers `404 E_NOT_FOUND` on all four release routes. Every manifest slot upgrade
runs through the same per-slot in-flight guard, audit trail and lease checkpoint as an
HTTP upgrade, and the manifest `entry` is passed to the host `load` port as its optional
third argument (`{entry}`). A manifest slot outside the seven extension families, a slot
not configured on this node and a malformed version fail that slot before any lease moves
(no audit entry); an already-active slot is skipped without calling `load`; an unchanged
manifest is a no-op until `force` is requested; a failed load restores the previous active
version and records a failed audit entry; a retiring slot reports `phase: "retiring"` in
its outcome and its audit entry. An unreadable or invalid manifest answers `400
E_EXTENSION_MANIFEST_INVALID` with `context {path, manifestError}` and leaves every slot
serving what it had. The upstream downloader, lifecycle manager and rollout coordinator
are wired through the optional lifecycle surface below; the upstream SuperAdmin control
routes are not wired into the node.

Extension lifecycle control (D-N6bi) is optional and configured through
`NovaServerOptions.extensionLifecycle` (`extensionLifecycle` in the library API). The
closed settings object accepts `nodeId` (non-empty string of at most 214 characters,
default `node`), `rootDirectory` (non-empty path without NUL bytes, default
`<dataDir>/extensions`), `registries` (array of `{url, name?, scope?, auth?}` npm
registries where `auth` is `{type: "bearer", token}` or `{type: "basic", username,
password}`), `defaultRegistry` (the name or URL of one configured registry),
`maxTarballBytes` (integer in `[1, 1073741824]`), `fetch` (fetch implementation for the
default downloader), `downloader` (custom `ExtensionDownloader` with a `download`
function and optional `remove`) and `coordinator` (custom
`IExtensionRolloutCoordinator` with `open`, `report`, `verdict`, `promote`, `fail`,
`close` and `list`). Either non-empty `registries` or a custom `downloader` is required;
`defaultRegistry` and `maxTarballBytes` are accepted only with the default downloader.
The option is validated before the engine opens, so an invalid object raises
`ConfigError('extensionLifecycle...')` without creating data files. The upstream
`ExtensionLifecycleManager` is built with host identity `EXTENSION_HOST_IDENTITY`
(`novadb` / `0.1.0`), the configured root directory, the default
`NpmExtensionDownloader` or the custom downloader, and the in-process rollout ledger or
the custom coordinator. A server with settings advertises `extension-lifecycle` in
`GET /capabilities` and registers eleven routes; without settings it omits the
capability and all eleven answer `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE`.

| Route | Behavior |
|---|---|
| `GET /control/extensions/lifecycle` | No query keys. Returns `{lifecycle}` with `nodeId`, `slots` (live snapshots in first-touch order with `restored: false`, followed by checkpoint-restored slots in closed slot-id order with `restored: true`: `{slotId, state, version?, activeVersion?, standbyVersion?, installedVersions, resources, busy, restored}` where `state` is `absent`, `installed`, `loaded` or `active`) and `rollouts` (verdicts held by the coordinator) |
| `GET /control/extensions/lifecycle/events` | Closed query key `limit` (integer in `[1, 500]`, default 100). Returns `{events}` with the last `limit` lifecycle events oldest first (`{type, timestamp, slotId, nodeId, version, details}`), merging events restored from the checkpoint with fresh events produced by this process and applying the optional event TTL |
| `GET /control/extensions/lifecycle/{slotId}/snapshot` | No query keys. Returns `{snapshot}` for one known slot; answers `404 E_NOT_FOUND` when the slot has no lifecycle record yet, and `404 E_NOT_FOUND` with `context.slotId` for an id outside the seven extension families |
| `POST /control/extensions/lifecycle/{slotId}/install` | Closed body `{version, packageName?, registry?, entry?}` (`packageName` an npm package name, `registry` a registry name or URL, `entry` a relative entry path). Downloads, verifies and unpacks the version into `<rootDirectory>/<slotId>/<version>`; returns `{snapshot}` in state `installed`. Download refusals answer `502 E_EXTENSION_DOWNLOAD_FAILED` with `context.downloadError` (the upstream code) |
| `POST /control/extensions/lifecycle/{slotId}/load` | Closed body `{version}`. Runs `beforeLoad`/`load`/`afterLoad` with the standby resource scope; returns `{snapshot}` in state `loaded` |
| `POST /control/extensions/lifecycle/{slotId}/start` | Closed body `{version}`. Loads the version when it is not in standby, then runs `beforeStart`/`activate`/`afterStart`; returns `{snapshot}` in state `active` |
| `POST /control/extensions/lifecycle/{slotId}/stop` | Closed body `{version}`. Runs `beforeStop`/`deactivate`/`afterStop` and releases the serving resource scope; returns `{snapshot}` in state `loaded` |
| `POST /control/extensions/lifecycle/{slotId}/unload` | Closed body `{version}`. Runs `beforeUnload`/`unload`/`afterUnload` and releases the standby scope; returns `{snapshot}` in state `installed` |
| `POST /control/extensions/lifecycle/{slotId}/restart` | Closed optional body `{version}` (an empty body restarts the current version). Re-runs the hooks of the current state with a fresh resource scope; returns `{snapshot}` |
| `POST /control/extensions/lifecycle/{slotId}/uninstall` | Closed body `{version}`. Removes an installed version that is neither loaded nor active through the downloader `remove`; returns `{snapshot}` in state `absent` |
| `POST /control/extensions/lifecycle/{slotId}/rolling-update` | Closed body `{version, nodes, policy?, packageName?, registry?, entry?}` (`nodes` a non-empty unique array of 1 to 256 node ids, `policy` `all` or `quorum`). Loads the version in standby, reports this node's confirmation and promotes only when the policy is satisfied; returns `{rollout}` with `slotId`, `version`, `verdict`, `promoted` and the resulting `snapshot` |

All lifecycle routes validate query keys and bodies (`400 E_VALIDATION_FAILED`) and the
closed slot set (`404 E_NOT_FOUND` with `context.slotId`) before the manager moves.
When an approval gate is configured (see below), an action that the gate defers answers
`202` with `{approval}` instead of the `200` result in the table above.
Lifecycle refusals map onto named catalogue errors with the upstream code kept in
`context.lifecycleError`: `404 E_EXTENSION_LIFECYCLE_UNKNOWN_SLOT` for a known slot with
no lifecycle record, `404 E_EXTENSION_LIFECYCLE_UNKNOWN_VERSION` for an uninstalled
version, `409 E_EXTENSION_LIFECYCLE_STATE` for a disallowed transition, `409
E_EXTENSION_LIFECYCLE_IN_PROGRESS` while another action on the slot runs, `500
E_EXTENSION_LIFECYCLE_HOOK_FAILED` when a hook throws (with `context.phase` and
`context.hook`) and `409 E_EXTENSION_LIFECYCLE_ROLLOUT_FAILED` when a rolling update
cannot advance. A module the loader refuses answers `500 E_EXTENSION_LOAD_FAILED` with
`context.loadError`; a download refusal answers `502 E_EXTENSION_DOWNLOAD_FAILED` with
`context.downloadError`. Live lifecycle state (installed directories, loaded modules, tracked resources, busy flags)
is process-local: unpacked files under the root directory and, since D-N6d, the slot
snapshots and event trail in the lifecycle checkpoint survive a restart. Restored
snapshots are last-known states, not live process state: they answer `restored: true`
until this process mutates the slot.
Rollout confirmations are durable and shareable since D-N6bx: unless a custom
`coordinator` is configured, the server wires `ExtensionRolloutLedger` over
`<dataDir>/extension-rollouts.json` (the library surface takes
`ExtensionLifecycleSurfaceOptions.rolloutFile`), so a restart keeps every confirmation
and several nodes pointed at the same file see the same verdicts; a custom coordinator
still takes precedence.

Durable rollout ledger (D-N6bx). `ExtensionRolloutLedger` implements the upstream
`IExtensionRolloutCoordinator` over a schema 1 JSON document (`EXTENSION_ROLLOUT_FILE`,
`EXTENSION_ROLLOUT_STORE_SCHEMA`). Every mutation takes a sibling `<file>.lock`
(exclusive create, mode `0600`, waits up to `lockTimeoutMs` default 2000 ms, reclaims
locks older than `lockStaleMs` default 10000 ms or a dangling symlink lock), reloads
the document, applies the upstream coordinator rules, then renames a per-process
`<file>.<pid>.<n>.tmp` file into place (mode `0600`) before releasing the lock; `verdict`
and `list` reload the document on every call. Policy (`all`/`quorum`), phases
(`collecting`, `ready`, `promoted`, `failed`), `missing`/`confirmed`/`failed` fields,
idempotent promotion and `E_ROLLOUT_*` refusals are unchanged; a stored verdict is
replayed through a fresh upstream coordinator at load time and a document whose replay
differs from its stored canonical shape is rejected. A missing document is an empty
ledger; an unreadable file, invalid JSON, a schema mismatch, a malformed or duplicate
verdict or an unreplayable verdict answers `500 E_EXTENSION_ROLLOUT_STORE_FAILED` or
`500 E_EXTENSION_ROLLOUT_STORE_CORRUPT` (corrupt not retryable, failed retryable); a
failed write leaves the previous document intact. Cross-process sharing relies on the
shared file and its exclusive lock, not on a distributed consensus service.

Durable lifecycle checkpoint (D-N6d). `ExtensionLifecycleManager` keeps slot snapshots
and the event trail in memory only, so `ExtensionLifecycleSurfaceOptions.lifecycleFile`
persists them to `<dataDir>/extension-lifecycle.json` on a server (schema 1,
`EXTENSION_LIFECYCLE_CHECKPOINT_FILE`, `EXTENSION_LIFECYCLE_CHECKPOINT_SCHEMA`,
`MIN_EXTENSION_LIFECYCLE_CHECKPOINT_SCHEMA`, `MAX_EXTENSION_LIFECYCLE_CHECKPOINT_EVENTS`
500, `EXTENSION_LIFECYCLE_CHECKPOINT_STATES`, `EXTENSION_LIFECYCLE_CHECKPOINT_EVENT_TYPES`,
`ExtensionLifecycleCheckpointStore`). Every lifecycle action and every approved action
writes the slot snapshots plus the merged event trail through a sibling temporary file
(mode 0600); a failed write never fails the action and `close()` flushes once more.
Reading is strict: a missing, non-JSON, wrong-schema, non-object or invalid-`savedAt`
file restores nothing; malformed slot entries are skipped (key and `slotId` must agree,
the slot must be in the seven closed families, `state` must be `absent`, `installed`,
`loaded` or `active`, optional versions and `installedVersions` must match
`EXTENSION_VERSION_PATTERN`, `updatedAt` must be a non-negative safe integer);
malformed event entries are dropped (closed event type, non-negative safe timestamp,
closed slot, non-empty `nodeId` of at most 128 characters, non-empty `version` of at
most 64 characters, plain-object `details`); only the newest 500 events survive.
`ExtensionLifecycleSurfaceOptions.lifecycleEventTtlMs` (a positive safe integer, else
`ConfigError('extensionLifecycleEventTtlMs')`) drops events older than that age from
reads and writes; omitted keeps every event. `status()` lists live slots first with
`restored: false`, then checkpoint-restored slots in closed slot-id order with
`restored: true`, `busy: false` and `resources: []`; `snapshot(slotId)` falls back to
the restored entry and answers `null` only when neither source knows the slot;
`events(limit)` merges the restored trail with fresh manager events without duplicates
and keeps the last `limit`. Restored slots can be mutated normally; the first live
mutation answers `restored: false` and the trail continues. Live modules and tracked
resources remain process-local.

Extension lifecycle approval gates (D-N6bj) add human-in-the-loop and external-system
authorization. `extensionLifecycle.approvals` is an optional closed `{gate, actions?,
ttlMs?, requiredApprovals?, approvers?, approverGroups?, policies?, templates?,
slotTemplates?, reminder?, roles?, routing?, forbidSelfApproval?, alarms?}` object: `gate` provides
`authorize(request)` returning `{decision}` where `decision` is `allow`, `deny` or
`pending` with an optional `reason`, optionally `remind(request, reminder)` (D-N6e), optionally `escalate(request, escalation)` (D-N6f) and optionally `alarm(request, alarm)` (D-N6ca); `actions` narrows which of the eight lifecycle
actions are gated and defaults to all eight; `ttlMs` is an integer in `[1000,
604800000]` (default 86400000) bounding how long a pending approval stays actionable.
Approval governance (D-N6bn) adds three more keys: `requiredApprovals` is an integer
in `[1, 5]` (default 1) naming how many distinct approvers a pending request needs
before the action runs; `approvers` is a non-empty array of at most 64 unique actor
names (each at most 128 characters) allowed to approve or reject, and omitting it lets
any identified actor decide; `forbidSelfApproval` is a boolean (default false) that
stops the requester from approving or rejecting its own request. The gate is consulted
before the action reaches the manager, so a pending install downloads and unpacks
nothing until approved. `allow` runs the action and returns the normal result; `deny`
answers `403 E_EXTENSION_APPROVAL_DENIED` with `context.reason`; `pending` creates an
approval record and answers `202` with `{approval}`; a throwing, timed-out or malformed
gate answers `502 E_EXTENSION_APPROVAL_GATE_FAILED` with `context.gateError`. When a
gate is configured, a gated action route answers `202` with `{approval}` instead of the
`200` body in the table above. The authenticated principal (`X-Nova-Principal` or the
token principal, see Authentication) is the requester recorded as `requestedBy` and
the actor that decides approvals; `requestedBy` is also forwarded to the gate in the
approval request.

`createWebhookExtensionGate({url, token?, timeoutMs?, fetch?})` is the built-in adapter
for an external approval API: it POSTs `{id, slotId, action, version, nodeId,
requestedAt, details}` as JSON to `url`, sends `token` as `Authorization: Bearer ...`
and expects `{"decision": "allow" | "deny" | "pending", "reason"?: string}`.
`timeoutMs` is an integer in `[1, 60000]` (default 10000); non-2xx answers, invalid
JSON, invalid decisions and timeouts fail closed as `502
E_EXTENSION_APPROVAL_GATE_FAILED`. Approval records are kept in insertion order, up
to 500 records: when full, the oldest already-decided or expired record is evicted,
and a new gated request answers `429 E_EXTENSION_APPROVAL_LIMIT` if every record is
still pending.

With a quorum above one (D-N6bn) an approval stays `pending` while collecting
signatures: each approve call appends `{approver, decidedAt, reason?}` to the record's
`signatures`, requires a decider (`400 E_VALIDATION_FAILED` without one), refuses a
repeated actor with `409 E_EXTENSION_APPROVAL_DUPLICATE`, and returns `{approval}` only
(no `snapshot` or `rollout`, nothing executed) until the last needed signature arrives;
that signature transitions the record to `approved` and runs the action. A reject is
immediate, vetoes the request and keeps the signatures collected so far. `approvers`
and `forbidSelfApproval` make the authenticated actor authoritative: a `decidedBy` in
the body that conflicts with the actor answers `400 E_VALIDATION_FAILED`, an actor
outside `approvers` answers `403 E_EXTENSION_APPROVAL_FORBIDDEN` with
`context.reason: "actor_not_allowed"`, a pending request created without an identified
requester under `forbidSelfApproval` answers `403` with `context.reason:
"requester_unknown"`, and a decision by the requester answers `403` with
`context.reason: "self_approval"`. Without those two keys a body `decidedBy` still
wins over the principal, so single-approver deployments keep their existing requests.

On a server, the approval ledger at `<dataDir>/extension-approvals.json` is a
JSON document shared across processes since D-N6by (written as schema 9 since
D-N6cc; schema 1 through 8 still load). Every read reloads the
document; every mutation takes a sibling `<file>.lock` created exclusively with mode
`0600` (waiting up to `lockTimeoutMs`, default 2000 ms, reclaimed once older than
`lockStaleMs`, default 10000 ms, or when its stat fails such as a dangling symlink),
reloads the document, applies the change and atomically renames a sibling temporary
file with mode `0600` into place before updating memory, then releases the lock.
Schemas 1 through 8 still load (schema 1 gains a derived single signature,
schema 5 escalation stamps count as level one, schema 7 documents have no alarm
retry state, schema 8 documents have no alarm acknowledgements or snooze windows)
and are rewritten as schema 9 on the next mutation; a missing file starts
an empty ledger, and a
corrupt or unreadable file answers `E_EXTENSION_APPROVAL_STORE_CORRUPT` or
`E_EXTENSION_APPROVAL_STORE_FAILED` on startup or on the next operation without
clearing the document. Lock, read or write failures answer `500
E_EXTENSION_APPROVAL_STORE_FAILED` (or corrupt) and leave both the previous document
and the in-memory view unchanged, so no pending request is queued. A pending record
older than its TTL (`ttlMs` stored on the record when its action policy set one, else
the ledger-wide `ttlMs`) projects as `expired` with `expiredAt = requestedAt + ttlMs`
and keeps any partial signatures: approve, reject, complete and fail all answer `409
E_EXTENSION_APPROVAL_STATE` with `context.state: "expired"`, the record is evictable at
the cap, and the next mutation or sweep writes the expired state to disk. A stored
record may carry `version: ""` for a restart request on a slot without a snapshot;
such records round-trip as valid pending requests.
`ExtensionApprovalLedger.sweepExpired()`/`ExtensionLifecycleSurface.sweepExpiredApprovals()`
durably settle every expired pending record and answer `{swept, approvals}` (the sweep
writes only when something changed). `ExtensionApprovalSweeper` runs the same sweep on
an unref'd interval (`intervalMs` 100–3600000, default 60000; `start()`/`stop()` are
idempotent and `sweepNow()` answers the swept count or `null` after reporting to
`onError` or ignoring the failure); the node server starts it with
`ExtensionLifecycleSurfaceOptions.approvalSweepIntervalMs` at the default interval and
stops it when the server closes. The lock timing constants are
`DEFAULT/MAX_EXTENSION_APPROVAL_LOCK_TIMEOUT_MS` (2000/60000) and
`DEFAULT/MAX_EXTENSION_APPROVAL_LOCK_STALE_MS` (10000/600000), with the same lock
helper shared by the rollout ledger (`extension-ledger-lock.ts`).

Approver groups and per-action approval policies (D-N6bz) let one gate distinguish
what an action requires. `approverGroups` maps a group name matching
`^[A-Za-z][A-Za-z0-9._-]{0,63}$` (at most 32 groups) to a non-empty duplicate-free
actor list of at most 64 names, each at most 128 characters and not starting with
`@`; entries of `approvers` starting with `@` expand to the named group's actors
(overlapping groups merge, an unknown group, a repeated literal entry, an empty list
or a list expanding past 64 actors answer `ConfigError`). `policies` maps a gated
lifecycle action to `{requiredApprovals?, approvers?, ttlMs?, forbidSelfApproval?}`:
`requiredApprovals` is an integer in `[1, 5]`, `approvers` is an expanded allowlist
that replaces the global allowlist for that action, `ttlMs` is an integer in `[1000,
604800000]`, and `forbidSelfApproval` is a boolean; every omitted field inherits the
global value, and an unknown action, an action outside `actions`, an unknown field or
an out-of-range value answers `ConfigError`. The parser materialises each policy and
`resolveExtensionApprovalPolicy(settings, action)` answers it, or the global policy
for an unscoped action or `null`. Opening a pending record uses that action's quorum
and stores its `ttlMs` on the record (`ExtensionApprovalRecord.ttlMs`, also accepted
by `OpenExtensionApprovalInput.ttlMs`); expiry projection, `expiredAt` and
`sweepExpired()` use the record `ttlMs` when present and the ledger default otherwise,
so an action's shorter expiry survives reloads and sweeps. Deciding an approval uses
the record action's expanded allowlist, self-approval guard and quorum; an unknown
record or a surface without `approverGroups`/`policies` keeps the global rules.
Named groups can nest (see D-N6e below), and no new error codes are introduced.

Nested approver groups, slot approval templates and reminder resends (D-N6e) extend
the same gate. A group member starting with `@` references another group: nested
groups expand recursively (overlapping groups merge; an unknown reference, a cycle or
an expansion past 64 actors answers `ConfigError`) and every group, template and slot
lookup is guarded against prototype keys with `Object.hasOwn`. `templates` maps up to
16 template names (matching the group-name pattern) to `{requiredApprovals?,
approvers?, ttlMs?, forbidSelfApproval?, policies?}` objects and `slotTemplates` binds
any of the seven closed slot ids to a defined template name. `resolveExtensionApprovalPolicy(settings, action, slotId?)`
answers the mapped slot's template policy for that action when the template defines
one, else the template's defaults (omitted fields inherit the global defaults), and
only then the global per-action or default policy; every approval opened or decided
for a slot uses its bound template. `reminder` is an optional `{intervalMs?,
maxAttempts?}` object: `intervalMs` is an integer in `[100, 86400000]` (default
300000 ms, `DEFAULT_EXTENSION_APPROVAL_REMIND_INTERVAL_MS`) and `maxAttempts` an
integer in `[1, 10]` (default 3, `DEFAULT_EXTENSION_APPROVAL_REMIND_ATTEMPTS`), and it
requires the gate to expose a `remind(request, reminder)` function, else parsing
answers `ConfigError('extensionLifecycle.approvals.reminder', 'requires a gate with a
remind function')`. `remind(request, reminder)` receives the original approval request
plus `{approvalId, attempt, requestedAt, remindedAt}`; the built-in
`createWebhookExtensionGate` sends the same JSON as `authorize` with extra headers
`x-nova-approval-id` and `x-nova-approval-reminder: <attempt>`, the same bearer token
and timeout, ignores the response body and fails on non-2xx. The ledger counts
reminders per record (`reminders`, `lastRemindedAt`) from schema 4 on (at most 1000
reminders per record); `ExtensionApprovalReminder` checks pending records every
`intervalMs` (an unref'd timer; `start()`/`stop()` are idempotent, and `remindDueNow()`
runs the same pass by hand) and calls the gate for a pending record whose attempts are
below `maxAttempts` and whose last reminder (or request time) is at least `intervalMs`
ago. Only a successful delivery increments the count; a failed send is retried on the
next tick without consuming an attempt, a record decided while a reminder is in flight
is never revived, and an expired record is skipped. A server starts the configured
reminder with the lifecycle surface, stops it on close, and exposes
`POST /control/extensions/lifecycle/approvals/{approvalId}/remind` for an immediate
manual resend; when no gate with `remind` is configured the lifecycle does not start a
reminder and the manual route answers `502 E_EXTENSION_APPROVAL_GATE_FAILED` with
`context.gateError` without changing the record. Records are rewritten as schema 4 on
the next mutation; schema 1, 2 and 3 documents still load (records without reminders
project `reminders: 0` and `lastRemindedAt: null`). `ExtensionLifecycleSurface.remindApproval(approvalId)`
performs the manual resend in-process and returns the updated record.

Approval alarm snooze policies and acknowledgement metrics (D-N6cd) extend alarm
settings with `defaultSnoozeMs` (five minutes unless configured, bounded in
`[1, 604800000]`) and `snoozeTemplates`, which maps known extension slot ids to
bounded default durations. A snooze control body may omit `snoozeMs`: the lifecycle
surface then uses the record's slot template when configured, otherwise
`defaultSnoozeMs`, otherwise the built-in five-minute default; an explicit `snoozeMs`
still wins and remains validated in `[1, 604800000]`. Unknown approval ids answer
`E_NOT_FOUND`; invalid durations and unknown fields answer `E_VALIDATION_FAILED`.
`GET /control/extensions/lifecycle/approvals/metrics` and the Workbench summary now
expose `nearDueAcknowledged`, `nearDueSnoozed`, `expiredAcknowledged` and
`expiredSnoozed` (rendered as `acked N, snoozed N`), counting only acknowledgements
for the current deadline window and snoozes that have not elapsed. The ledger schema
stays 9 and schema 1 through 8 documents still load.

Approval alarm activity timeline and actor metrics (D-N6cg) keep an auditable history
of operator alarm actions across restarts. Every acknowledgement and snooze appends a
timestamped entry carrying the alarm kind, approval id, slot id, deadline window, the
actor when named and, for snoozes, the suppression deadline; the ledger retains the
newest 500 entries (evicting the oldest first) and writes them in ledger schema 10, while
schema 1 through 9 documents still load with an empty timeline. `GET
/control/extensions/lifecycle/approvals/alarms/activity` returns `{activity, metrics}`
with the newest entries oldest first; add `?limit=N` (1-500) to read only the latest N
entries while `metrics` totals still cover the whole retained timeline. `metrics.actors`
lists per-actor acknowledgement and snooze counts ordered by total descending, then actor
name ascending, with actions recorded without an actor grouped last. The Workbench panel
shows an `Alarm activity` timeline with actor and snooze deadline plus an
`Alarm activity: acked A, snoozed S across N actors.` summary line, updated live by the
observation delta stream.

Durable rolling upgrade recovery and journal TTL (D-N6cm) let an operator continue an interrupted rollout after a restart and cap how long finished history is kept. Configure `upgradeJournal.ttlMs` (1000-2592000000) to expire plans whose last journal activity is older than the TTL; expired plans disappear from `GET /control/upgrades` and `GET /control/upgrades/{planId}` and are removed from the file on the next append. After a node restarts mid-rollout, read the recorded state with `GET /control/upgrades/{planId}` and call `POST /control/upgrades/recover` (no body, or `{ "planId": "..." }` to pick a specific plan) once the cluster is healthy. The response carries `recovery.planId`, the `skippedNodes` that the last snapshot already marked completed (their drain and upgrade ports are not called again), and the resumed `status`. A paused plan resumes rolling under the same id and `pause`/`resume`/`rollback` work on it again; an empty anonymous recovery, an unknown or already finished plan answers `404`, a malformed body `400`, and a node already running another rollout `409 E_UPGRADE_IN_PROGRESS`.

Conditional release gate rules can also target manifest entry paths (D-N6da). Add `entryPatterns` to require the target entry path to match any listed pattern, `fromEntryPatterns` to require the previous entry path to match any listed pattern, or both for a conjunctive condition. Each field takes 1 to 16 non-empty strings of at most 256 characters without surrounding whitespace, control characters or duplicates. Patterns use `*` for any run of characters inside one path segment, `**` for any run including `/`, a leading or inner `**/` for zero or more whole segments, `?` for one non-slash character, and every other character literally, so `**/ai/2.*/index.js` matches an absolute entry under the `ai` slot while `monitor/1.0.0/index.js` does not. An empty target entry never matches `entryPatterns`; added changes have no previous entry and therefore never match `fromEntryPatterns`. A rule with only path patterns is valid, and matching rules raise the required quorum, shorten the TTL and apply their freeze windows as usual. The `GET /control/extensions/releases` summary returns the declared lists, observations expose `entryPatterns`/`fromEntryPatterns` as arrays (empty when unconstrained), and the Workbench rule text shows `entry <patterns>` and `from-entry <patterns>`.

Weekly freeze windows can be written against a local time zone (D-N6cz). Add an optional `timezone` field (an IANA time zone identifier such as `America/New_York` or `Asia/Kolkata`, trimmed, non-empty, at most 64 characters and accepted by the runtime's time zone database) to a weekly window; its `days`, `startMinute` and `endMinute` then mean the local week day, inclusive start minute and exclusive end minute in that zone, with the window end resolved to the matching instant across daylight saving transitions. Omitting `timezone` keeps the previous UTC evaluation; a dated window refuses `timezone` with a `ConfigError` on `freezeWindows[i].timezone`. The `GET /control/extensions/releases` summary, observation and Workbench carry `timezone` (`null` for UTC or dated windows) and format weekly windows as `<days> HH:MM-HH:MM <zone>` (for example `Mon 09:00-17:00 America/New_York`).

Release freeze windows support weekly schedules, one-off dated windows and slot or rule scoping (D-N6cy). Each entry of `freezeWindows` (policy level) or of a rule's `freezeWindows` is either weekly `{ days, startMinute, endMinute }` in UTC (week days 0-6, inclusive `startMinute` 0-1439, exclusive `endMinute` 1-1440 greater than `startMinute`) or dated `{ startAt, endAt }` in epoch milliseconds (safe non-negative integers, `endAt > startAt`, inclusive start, exclusive end). Both shapes accept an optional non-empty unique `slots` list; omitted or empty means every slot (an explicitly empty `slots` list is refused). Mixing weekly and dated fields in one window is refused. Policy windows apply to every change of a covered slot; a rule's `freezeWindows` apply only to changes that match that rule (actions, slots and version predicates). Inside any applicable window, a change that would apply is refused with `E_EXTENSION_RELEASE_FROZEN` reporting the latest end among overlapping windows; approvals still open and collect sign-offs, and an approved record defers its application until the next refresh after the latest applicable window ends. `GET /control/extensions/releases` returns both window shapes and each rule's windows; the Workbench Release approvals line formats weekly windows as `<days> HH:MM-HH:MM UTC`, dated windows as `one-off <ISO>..<ISO> UTC`, appends `[slots]` when scoped, and prints `freeze ...` on rules with windows.

Release approvals can notify an external approval system and accept its decisions back (D-N6cx). Supply an outbound callback as `releaseGateWebhook` (surface option) or `extensionReleases.webhook` (server option); every pending approval is delivered once as `{ approvalId, slotId, action, fromVersion, fromEntry, toVersion, toEntry, requestedAt, expiresAt, quorum, signoffs }` where `expiresAt` is `null` for an open deadline, the delivery time is stored as `webhookAt`, failures are retried on the next sweep, a record decided inside the callback is not marked, and the release watcher polling interval dispatches automatically. Configure `callbackToken` (server option) or `releaseGateCallbackToken` (surface option) to enable the inbound route `POST /control/extensions/releases/approvals/:approvalId/callback`; send the same value in the `x-novadb-callback-token` header with the body `{ callbackId, decision: 'approve' | 'reject', decidedBy?, reason? }`. Callbacks reuse the local approve/reject path, store a receipt per accepted `callbackId` (at most 10), answer a replayed `callbackId` with `replayed: true` without deciding twice, deduplicate concurrent deliveries of one id, reject missing or wrong tokens with 401 `E_UNAUTHORIZED`, and answer 503 `E_EXTENSION_RELEASE_CALLBACK_UNAVAILABLE` when no token is configured. `GET /control/extensions/releases` adds each record's `webhookAt` and `callbackReceipts`; the Workbench pending rows append `[webhook <ISO>]` and `[callback <decision> <ISO>]`.

Release approvals can escalate through ordered levels before they expire (D-N6cw). Add `escalations` (one to eight `{ beforeMs }` steps, each an integer from 1000 to 604800000) to `extensionReleases.gate` (or the surface `releaseGate` option) and supply a callback as `releaseGateEscalation` (surface option) or `extensionReleases.escalation` (server option). Steps are sorted from the earliest threshold (level 1) to the latest; a pending record with a deadline reaches level `n` at `expiresAt - beforeMs` and never at or after `expiresAt`. Only the highest reached level is delivered per sweep, so a clock jump skips intermediate levels instead of replaying them; the callback receives `{ approvalId, slotId, action, toVersion, requestedAt, expiresAt, quorum, signoffs, level, escalateAt, totalLevels }`. Successful delivery stores `escalatedLevel` and `escalatedAt`; a throwing or rejecting callback leaves the record untouched so the next sweep retries, a callback that decides the record suppresses the marker, concurrent sweeps share one delivery, and a synchronous reentrant call from inside a callback returns 0. `GET /control/extensions/releases` returns `releases.gate.escalations` (each `{ beforeMs }`) and each record's `escalatedLevel`/`escalatedAt`; the Workbench Release approvals line shows `escalate <durations|none>` and pending rows add `[escalated L<level> <ISO>]`.

Release approvals can send a reminder before they expire (D-N6cv). Add `remindBeforeMs` (an integer from 1000 to 604800000) to `extensionReleases.gate` (or the surface `releaseGate` option) and supply a reminder callback as `releaseGateReminder` (surface option) or `extensionReleases.reminder` (server option). The callback receives `{ approvalId, slotId, action, toVersion, requestedAt, expiresAt, remindAt, quorum, signoffs }` and may be synchronous or return a promise; use it to post to a chat channel or an external approval system. A pending record with a deadline is due from `expiresAt - remindBeforeMs` (inclusive) until `expiresAt` (exclusive); it is reminded at most once and the delivered timestamp is stored as `remindedAt` on the record. When the watcher is running, reminders are delivered on the polling interval; `reminder` failures leave the record unreminded so the next sweep retries it, and concurrent sweeps share one delivery. Records without a deadline, records without a lead time, decisions made inside the callback and non-pending records are never reminded. `GET /control/extensions/releases` returns `releases.gate.remindBeforeMs` (`null` when unset) and each record's `remindedAt`; the Workbench Release approvals line shows `remind <duration|none>` and pending rows add `[reminded <ISO>]`.

Release approvals can be frozen by a weekly change calendar (D-N6cu). Add `freezeWindows` to `extensionReleases.gate` (or the surface `releaseGate` option): a non-empty array of at most 16 windows, each `{ days, startMinute, endMinute }` where `days` lists unique UTC week days `0` (Sunday) to `6` (Saturday), `startMinute` is inclusive in `0`–`1439` and `endMinute` is exclusive in `1`–`1440` and greater than `startMinute`. Inside a window, any manifest change that would apply is refused per slot with the `E_EXTENSION_RELEASE_FROZEN` outcome (HTTP 409 on direct changes, `frozenUntil` epoch ms in details) and a message such as `frozen until 2026-01-04T12:00:00.000Z`; nothing is loaded and no record is touched. Approvals stay open during a window: a gated change still opens a pending record, sign-offs still accumulate, and the final sign-off that reaches quorum marks the record `approved` without applying it; the next refresh after the window ends applies it automatically (records go to `applied`). Ungated changes are held back the same way and apply on the first refresh outside the window. Overlapping windows hold until the latest end; windows are evaluated in UTC and never cross midnight (use two windows instead). `GET /control/extensions/releases` returns `releases.gate.freezeWindows`, and the Workbench Release approvals line shows `freeze none` or each window as `<days> HH:MM-HH:MM UTC`.

Release approvals can expire (D-N6ct). Add `ttlMs` (an integer from 1000 to 604800000, i.e. 1 second to 7 days) to `extensionReleases.gate` (or the surface `releaseGate` option) and optionally to each rule. When a gated change opens a pending approval, the record captures `expiresAt` equal to its `requestedAt` plus the TTL; when several TTLs apply the shortest wins. After `expiresAt` passes, the record is `expired`: `POST .../approvals/:id/approve` and `POST .../approvals/:id/reject` answer `409 E_EXTENSION_RELEASE_APPROVAL_EXPIRED` and mark the record expired without recording the decision, any partial sign-offs stay on the record, and the next manifest refresh (or a forced refresh) opens a fresh pending record with a new id and deadline. While the release watcher is running, due pending records are swept to `expired` on the polling interval, so `GET .../approvals` reflects the deadline without waiting for a manual refresh. `GET /control/extensions/releases` returns the policy TTL under `releases.gate.ttlMs` (`null` when unset), each rule's `ttlMs` when set, and each record's `expiresAt`; the Workbench Release approvals line shows the policy and rule TTL and the state cell shows the expiry time of pending records.

Conditional release rules (D-N6cs) let a policy require more sign-offs, or gate more changes, depending on what changed. Add a `rules` array to `extensionReleases.gate` (or the surface `releaseGate` option); at most 16 rules are accepted. Each rule is an object with at least one condition and an optional `quorum` (1-10, default 1): `actions` restricts the manifest change kinds, `slots` restricts slot ids, `minMajorDelta` requires the target version to be at least that many strict semantic major versions above the previous version, and `toMajorAtLeast` requires the target version major to be at least that number. A matching rule can gate a change the base `actions`/`slots` would skip, and raises the required quorum; when several rules match, the highest quorum among the base gate and all matching rules wins and is captured on the pending record when it opens. Versions must be strict `major.minor.patch` semantic versions to satisfy version conditions; other version strings simply do not match those predicates. `GET /control/extensions/releases` returns the resolved rules under `releases.gate.rules`, and the Workbench Release approvals line lists each rule and the rule count.

Release approval quorum (D-N6cr) requires several distinct operators to sign off a gated manifest change before it applies. Set `quorum` in `extensionReleases.gate` (or in the surface `releaseGate` option) to an integer from 1 to 10; the default is 1. The required quorum is captured on each pending record when it opens, so raising or lowering the policy later does not change records that already exist. Each call to `POST /control/extensions/releases/approvals/:approvalId/approve` records a sign-off for its `decidedBy` actor (an omitted `decidedBy` is the anonymous local operator and counts as a single actor). A sign-off below the quorum answers `200` with the record still `pending`, its `signoffs` list grown, and the active lease unchanged; signing again with the same actor answers `409 E_EXTENSION_APPROVAL_DUPLICATE`. The sign-off that reaches the quorum approves the record, applies its target through the same guard, audit trail and lease checkpoint, and sets `decidedBy`/`decidedAt`/`reason` from that completing decision. Partial sign-offs survive restarts, are preserved when the record is rejected, and are kept when a completed application fails and is later retried. Legacy checkpoints without `quorum` or `signoffs` read as one required sign-off. The release status exposes the policy quorum under `releases.gate.quorum`, and each record carries `quorum` and `signoffs`; the Workbench Release approvals table shows `quorum`, `pending signed/required` and the signer list.

Release manifest change approvals (D-N6cq) let an operator hold manifest-driven upgrades that match a configured policy until they are reviewed. Configure `extensionReleases.gate` with optional `actions` (a non-empty subset of `added`, `removed`, `updated`; all three when omitted) and optional `slots` (a non-empty list of slot ids; every slot when omitted or empty). While a matching change is unapproved, the slot outcome of a refresh reports `failed` with a reason containing `requires approval`, the active lease does not move, and one pending record is persisted under `dataDir/extension-release-gate.json` (schema 1, at most 200 records, scoped to the manifest path). `GET /control/extensions/releases` exposes the policy and records under `releases.gate` (`{ actions, slots, approvals }`), `GET /control/extensions/releases/approvals` lists the records, and `POST /control/extensions/releases/approvals/:approvalId/approve` or `.../reject` decides one with an optional `{ decidedBy, reason }` body. Approving applies the declared target through the same slot guard, audit trail and lease checkpoint as a direct upgrade and records `applied`, or `failed` with an `error` that a later `refresh` with `force` can retry; rejecting leaves the active version serving and later refreshes report the target as `rejected` until the declared target changes. A decision that is no longer pending answers `409 E_EXTENSION_APPROVAL_STATE`, an unknown id answers `404 E_NOT_FOUND`, and a gate-less node answers an empty approvals list while decisions are refused as not configured. The Workbench Release watcher panel lists the same records under Release approvals.

Persisted release declaration history (D-N6cp) keeps accepted release declarations across restarts. The node stores an atomically replaced JSON checkpoint at `dataDir/extension-release-history.json` (schema 1) scoped to the configured manifest path, keeping at most 32 accepted declarations oldest first; a missing, malformed or foreign checkpoint simply answers an empty history and malformed entries are skipped. `GET /control/extensions/releases` (and the `releases` object returned by the refresh, start and stop replies) exposes `history`: an array of `{ acceptedAt, slots }` entries ordered newest first, where `slots` lists the accepted declaration's slots sorted by slot id. Each accepted declaration appends one entry and the oldest entries beyond 32 are dropped. After a restart the node restores the accepted baseline and the structured `diff` from the checkpoint: the first refresh that re-reads an unchanged manifest neither duplicates history nor moves `acceptedAt`, while a manifest edited while the node was down is accepted and appended like any other change. A checkpoint write that cannot replace its destination reports failure without failing the refresh. The Workbench Release watcher panel lists the same history under Accepted declarations.

Structured release manifest declaration diff (D-N6co) answers what the last accepted manifest changed. `GET /control/extensions/releases` (and the `releases` object returned by `POST /control/extensions/releases/refresh`, `/start` and `/stop`) carries `diff` once a manifest has been accepted: `{ manifest, acceptedAt, changed, added, removed, updated, unchanged }`. `added` and `removed` list slot declarations only in the newer or the previous manifest; `updated` lists slots present in both with `fromVersion`, `toVersion`, `fromEntry`, `toEntry`, `versionChanged` and `entryChanged`; `unchanged` counts slots declared identically in both, and every list is sorted by slot id. The comparison is semantic: rewriting the file with different whitespace, key order or formatting reports `changed: false` and every slot as unchanged. A rejected manifest or a forced refresh of identical text does not move the journal, and `diff` is `null` before the first accepted declaration. The Workbench Release watcher panel shows the same information under Manifest changes.

Rolling upgrade startup auto-recovery and event trajectory merge (D-N6cn) save the operator call after a restart and preserve the rollout history. Set `upgradeAutoRecover: true` in the cluster node configuration (it requires `upgrade` ports) and a starting node attempts to resume its newest interrupted plan once federation starts; the report is available from `GET /control/upgrades/recovery` as `{ recovery }` with `attempted`, `recovered`, `planId`, `skippedNodes`, `inheritedEvents` or an `error` `{ code, message }`. A plan that no longer validates (a removed member or an unregistered hook) leaves the node running with `recovered: false` and the error code, and the same report is `null` before any attempt or when auto-recovery is off. Resume manually at any time with `POST /control/upgrades/recover`. After recovery the status returned by `GET /control/upgrades/{planId}`, `POST .../pause`, `POST .../resume` and `POST .../rollback` lists the interrupted snapshot's events first, then the events of the resumed run, and the journal keeps the merged list; `inheritedEvents` tells how many events came from before the restart. Starting a new plan with a reused plan id clears that inherited prefix.

Lifecycle replay of checkpointed extension installs (D-N6cl) makes a restarted node resume its installed extensions without contacting a registry. When the lifecycle checkpoint contains slots with installed versions, `listen()` replays them before the HTTP listener binds: each package is checked under `<root>/<slot>/<version>` (manifest, declared version, entry inside the package), registered, then started or loaded to the recorded state. A slot whose package is missing, corrupt or fails a start or load hook is reported instead of being half-restored, and its restored snapshot remains in the checkpoint for the next attempt; other slots continue. `GET /control/extensions/lifecycle/replay` returns the report (`replayed`, `failed`, `failures` with slot, version, action and message) or `null` when no replay has run; `ExtensionLifecycleSurface.replayInstalled()` and `lastReplay()` expose the same result to embedders. Replay runs offline through `ExtensionReplayDownloader`, which refuses to reach the configured downloader while a replay window is active.
Durable Workbench replay windows (D-N6ck) keep the resumable alarm and observation feeds working across a gateway restart. The gateway writes its retained replay windows and alarm sequence counter to `<dataDir>/extension-replay.json` (schema 1, mode 0600, atomically replaced) after every pushed alarm frame and every recorded observation. A restarted gateway restores those windows, so a reconnecting client using `Last-Event-ID: alarm-<n>` or an observation digest from before the restart still receives the retained frames or delta chain; new alarm frames continue numbering from the persisted counter instead of restarting at `alarm-1`. A missing, corrupt or wrong-schema file simply restores nothing (the stream falls back to a snapshot), and malformed records are skipped.

Bounded replay of Workbench alarm push frames (D-N6cj) lets a client resume the live alarm feed without losing pushed events. Alarm SSE frames now carry `id: alarm-<N>` with monotonically increasing sequence numbers; a gateway-scoped replay log retains the most recent 32 alarm frames (capacity 1-128 in the library). Sending `Last-Event-ID: alarm-<N>` replays every retained alarm frame pushed after `N` in order and then emits a `snapshot` so the observation state is current; replayed frames count against `maxEvents`. A malformed alarm marker (for example `alarm-0` or `alarm-x`) answers `400 E_RESUME_UNAVAILABLE`; an alarm marker that was never issued or whose gap was already evicted answers a `snapshot` without replay. Observation digest markers keep the existing delta-chain resume. In the reference page the `Live updates` stream prefers the last alarm frame id as its reconnect marker, clears it once a `snapshot` or `delta` arrives, and otherwise reconnects by digest.

Sequenced alarm activity pages and exports (D-N6ci) let operators slice and download the approval alarm history. `GET /control/extensions/lifecycle/approvals/alarms/activity` now accepts `activity` (`acknowledged`/`snoozed`), `kind` (`near-due`/`expired`), `slotId`, `approvalId`, `actor`, inclusive `since` and `until` epoch milliseconds, `limit` (1-500, default 500) and exclusive `before`/`after` sequence cursors; the response keeps `activity` and `metrics` and adds `page` with `total`, `hasOlder`, `hasNewer`, `olderCursor` and `newerCursor`. `GET /control/extensions/lifecycle/approvals/alarms/activity/export` takes the same filters plus `format=csv|ndjson` (default `csv`) and answers an attachment with a stable CSV header or one JSON object per line. Entries now include a monotonic `sequence`, so clients can page reliably across new appends and restarts; schema 10 ledgers are numbered oldest first on read. In the Workbench page the `Alarm activity` section adds `Activity` and `Alarm` filter selects, a `Load older` button driven by the older cursor, an `Export CSV` link, and `#<sequence> | ` prefixes on timeline entries.

Workbench alarm push frames and quiet windows (D-N6ch) make the Workbench alarm timeline follow the node alarm push channel live. The Workbench observation stream (`/workbench/extensions/stream`) now subscribes to the node alarm event stream and forwards each pushed alarm lifecycle event (`alarm.enqueued`, `alarm.delivered`, `alarm.failed`, `alarm.dead`, `alarm.cancelled`, `alarm.acknowledged`, `alarm.snoozed`) as an `alarm` SSE frame carrying `seq`, `type`, `at`, `approvalId`, `kind`, `deadlineAt` and optional `attempts`, `retryAt`, `snoozedUntil` and `actor`. Alarm frames carry no SSE `id`, so `Last-Event-ID` reconnects keep resuming by observation digest; each pushed event also refreshes the observation immediately, emitting a field delta (or a full snapshot when `delta=true` is omitted) whenever its digest changed. Pushed frames share the stream `maxEvents` budget, and a malformed event, an observation source failure or a failing host subscription closes the stream with reason `source_error`. In the reference page the `Live alarm events` list keeps the latest 12 pushed events, and `Alarm activity` entries for snoozes show their quiet window as `quiet <duration> until <ISO> [quiet active|quiet ended]`; both update from live frames without clicking Refresh.

Approval alarm quiet windows (D-N6cf) let deployments suppress alarm delivery during
recurring UTC maintenance or off-hours windows without acknowledging or snoozing alarms.
`extensionLifecycle.approvals.alarms.quietWindows` accepts at most 16 windows shaped
`{slot?, days, startMinute, endMinute}`: omit `slot` for a global window or name one
extension slot, list unique UTC weekdays in `days` (0 = Sunday), and give integer minutes
in 0-1439 that differ. A window whose `endMinute` is smaller than its `startMinute` wraps
past midnight, and the end minute is exclusive. While a matching window is active, alarm
passes skip delivery without marking the ledger or spending a retry attempt; with an alarm
outbox the entry stays `queued` and is delivered by the first pass after the window ends,
while a window whose retry budget is already spent still settles `dead`.
`GET /control/extensions/lifecycle/approvals/alarms/quiet` returns the configured
`windows` and the `active` subset at the current time. The ledger schema stays 9.

Approval alarm outbox and push stream (D-N6ce) give alarm delivery a durable outbound
queue and a live event channel. With `approvalAlarmOutboxFile` configured on the lifecycle
surface (the node server uses `<dataDir>/extension-alarm-outbox.json`), the notifier
enqueues each due window before calling the gate and drains queued entries due for an
attempt, so a crash between queueing and the ledger marker leaves durable work for the
next pass and a crash after delivery settles from the ledger marker without re-delivery.
An entry is keyed by `<approvalId>:<kind>:<deadlineAt>`, becomes `delivered` with the
ledger marker, `dead` once the retry budget is spent, and `cancelled` when the window
moved, the record vanished, the alarm kind was disabled or another worker delivered it;
at the bounded capacity (200 by default) the oldest settled entry is evicted. The alarm
stream keeps the last 256 events by default with monotonic sequence numbers and emits
`alarm.enqueued`, `alarm.delivered`, `alarm.failed`, `alarm.dead`, `alarm.cancelled`,
`alarm.acknowledged` and `alarm.snoozed` events. `GET /control/extensions/lifecycle/approvals/alarms/outbox`
returns `{entries, stats}`; `GET /control/extensions/lifecycle/approvals/alarms/stream`
serves Server-Sent Events with `id:`-stamped `alarm` frames, optional `Last-Event-ID`
replay, `: heartbeat` comments, and an id-less `closed` frame carrying `max_events` or
`timeout`; a malformed, negative or future `Last-Event-ID` answers
`409 E_RESUME_UNAVAILABLE` before the stream starts. The ledger schema stays 9.

Approval alarm acknowledgements and snooze windows (D-N6cc) let operators confirm
a delivered alarm or silence an undelivered one. `ExtensionApprovalLedger.acknowledgeAlarm(approvalId, kind, deadlineAt, acknowledgedBy?)`
records one acknowledgement of a delivered near-due (pending record) or expired
(expired record) window and refuses a repeat or a window whose alarm has not been
delivered; `snoozeAlarm(approvalId, kind, deadlineAt, snoozeMs, snoozedBy?)` bounds
`snoozeMs` in `[1, 604800000]`, stores `snoozedUntil = now + snoozeMs`, replaces an
earlier snooze for the same window and refuses an already delivered window. Both
validate closed fields, a non-empty actor of at most 128 characters, the deadline
floor `max(requestedAt, escalatedAt ?? 0)`, exact state and window matching, and
answer `E_NOT_FOUND` for unknown ids and `E_VALIDATION_FAILED` for malformed input.
The notifier skips a window while `now < snoozedUntil` (and ignores snoozes from an
earlier window); decisions, escalations, deliveries, failures and expiry projections
clear stale acknowledgements and snoozes together with retries. `ExtensionLifecycleSurface`
adds `acknowledgeApprovalAlarm` and `snoozeApprovalAlarm`; the control API adds
`POST /control/extensions/lifecycle/approvals/{approvalId}/alarms/ack` with
`{kind, deadlineAt, acknowledgedBy?}` and
`POST /control/extensions/lifecycle/approvals/{approvalId}/alarms/snooze` with
`{kind, deadlineAt, snoozeMs, snoozedBy?}` (the request principal fills the actor
when omitted). Observations and `WorkbenchExtensionApprovalObservation` project
`nearDueAlarmAcknowledgedAt`, `nearDueAlarmSnoozedUntil`, `expiredAlarmAcknowledgedAt`
and `expiredAlarmSnoozedUntil`; a pending Workbench label appends ` [alarm snoozed]`
when `nearDueAlarmSnoozedUntil` is a number and ` [alarm ack]` when
`nearDueAlarmAcknowledgedAt` is a number. The ledger writes schema 9; schemas 1
through 8 still load, schema 8 ledgers have no acknowledgements or snoozes, and
malformed ack/snooze fields reject the record as corrupt.

Approval SLA alarm retries and ledger schema 8 (D-N6cb) retry failed alarms with
backoff and a persisted attempt budget. `extensionLifecycle.approvals.alarms`
extends its closed object with `maxAttempts` (integer in `[1, 10]`, default `3`) and
`backoffMs` (integer in `[0, 3600000]`, default `1000`), rejected under
`extensionLifecycle.approvals.alarms.maxAttempts` and
`extensionLifecycle.approvals.alarms.backoffMs` when malformed. A failed delivery
records `nearDueAlarmRetry` or `expiredAlarmRetry` `{deadlineAt, attempts, retryAt}`
through `ExtensionApprovalLedger.markAlarmFailed(approvalId, kind, deadlineAt,
retryAt)`: the attempt count starts at one for a deadline window, grows inside the
same window, restarts at one for a new window (an escalation moves the deadline),
refuses an already-alarmed window with `E_EXTENSION_APPROVAL_STATE`, answers
`E_NOT_FOUND` for an unknown id, `E_VALIDATION_FAILED` for malformed arguments or a
deadline before `max(requestedAt, escalatedAt ?? 0)` and
`E_EXTENSION_APPROVAL_LIMIT` beyond 1000 stored attempts. `ExtensionApprovalAlarmNotifier`
accepts the same `maxAttempts` and `backoffMs` options and getters (invalid values
answer `ConfigError` under `extensionApprovalAlarm.maxAttempts` / `.backoffMs`),
suppresses a retrying window until `retryAt`, skips it once `attempts` reached
`maxAttempts`, and schedules the next attempt at `now + min(backoffMs * 2 ^ (attempts
- 1), 3600000)`; failures recorded after a concurrent decision or escalation are
swallowed so one record changing state never rejects a pass. Retry state is cleared
when the record is marked alarmed, decided, escalated or projected expired, so a
stale retry never outlives its window. The ledger stores retry state in schema 8;
schemas 1 through 7 still load (schema 6 ledgers keep their alarm markers and
escalation counts), schema 7 ledgers gain retry fields on the next write, and
malformed retry state rejects the record as corrupt. Observations project
`nearDueAlarmAttempts` (0), `nearDueAlarmRetryAt` (`null`), `expiredAlarmAttempts`
(0) and `expiredAlarmRetryAt` (`null`); a pending Workbench label whose
`nearDueAlarmRetryAt` is a number appends ` [alarm retry <attempts>]` after
` [alarmed]`.

Approval SLA alarm delivery and ledger schema 7 (D-N6ca) push due-date alerts to the
gate. `ExtensionLifecycleGate` adds an optional `alarm(request, alarm)` port receiving the
approval request and a frozen `ExtensionLifecycleApprovalAlarm`
`{approvalId, kind: "near-due" | "expired", requestedAt, deadlineAt, emittedAt, remainingMs}`
(`remainingMs` is `deadlineAt - emittedAt`, negative once the deadline passed).
`extensionLifecycle.approvals.alarms` is an optional closed `{intervalMs?, nearDue?,
expired?}` object: `intervalMs` is an integer in `[100, 3600000]` (default `30000`), and
`nearDue` and `expired` are booleans (default `true`). Unknown keys answer `ConfigError`
under `extensionLifecycle.approvals.alarms.<key>`, malformed values answer `ConfigError`
under their own field path, and configuring `alarms` without a gate `alarm` function answers
`ConfigError('extensionLifecycle.approvals.alarms', 'requires a gate with an alarm
function')`. `createWebhookExtensionGate` implements `alarm` with the same POST body and
bearer token as `authorize`, adding `x-nova-approval-id`, `x-nova-approval-alarm`
(`near-due` or `expired`) and `x-nova-approval-deadline` headers and ignoring the answer
body, so a non-2xx answer fails with `approval webhook answered HTTP <status>`.

`ExtensionApprovalAlarmNotifier` (`{ledger, gate, intervalMs?, nearDue?, expired?,
nearDueMs?, now?}`) scans the ledger on a timer from `start()` (idempotent, unref'ed,
non-overlapping ticks) until `stop()` (idempotent) and exposes `alarmDueNow()`, which
returns the number of alarms delivered. A pending record is due for `near-due` when
`deadlineAt - now <= nearDueMs` (the same near-due window as D-N6k metrics) and its
`nearDueAlarmDeadlineAt` does not equal that deadline; an expired-projected record is due
for `expired` when its `expiredAlarmDeadlineAt` does not equal that deadline. Each
delivery calls `gate.alarm(request, alarm)` and records the delivered window through
`ExtensionApprovalLedger.markAlarmed(approvalId, kind, deadlineAt)`; a failed call records
nothing and is retried on the next pass, and a record whose deadline moved (escalation) is
armed again for the new window. `markAlarmed` requires the projected state matching the
kind (`pending` for `near-due`, `expired` for `expired`) and the exact window deadline; an
unknown id answers `E_NOT_FOUND`, a wrong state or an already alarmed window answers
`E_EXTENSION_APPROVAL_STATE`, and malformed arguments or a deadline before
`max(requestedAt, escalatedAt ?? 0)` answer `E_VALIDATION_FAILED`. `ExtensionLifecycleSurface`
starts the notifier when `alarms` is configured, stops it on `close()` and exposes
`deliverApprovalAlarms()` (`0` when alarm delivery is not configured);
`POST /control/extensions/lifecycle/approvals/alarms` runs one pass and answers
`{delivered}`. The ledger stores optional `nearDueAlarmDeadlineAt` (integer at or after
`requestedAt`) and `expiredAlarmDeadlineAt` (integer equal to `expiredAt`) in schema 7;
schemas 1 through 6 still load, schema 6 documents gain the markers on the next write and
schema 1 through 6 reject alarm fields as corrupt. Observations project both fields (`null`
when never alarmed) and a pending Workbench label whose `nearDueAlarmDeadlineAt` equals its
`deadlineAt` appends ` [alarmed]` after ` [due soon]`.

Approval SLA metrics and near-due alarms (D-N6k) summarise pending approval urgency.
`extensionLifecycle.approvals.nearDueMs` (closed settings key, integer in
`[0, 604800000]`, default `300000`) sets the lead time in which a pending approval counts
as near due. `ExtensionLifecycleSurface.approvalMetrics()` (and
`GET /control/extensions/lifecycle/approvals/metrics`) returns
`{total, pending, approved, rejected, failed, expired, nearDue, nextDeadlineAt,
oldestPendingAt, nearDueMs}` from one clock read and one expiry-projected snapshot:
`nearDue` counts pending records with `deadlineAt - now <= nearDueMs`, `nextDeadlineAt`
and `oldestPendingAt` are `null` when nothing is pending. Every approval returned by the
surface and the control API — the pending gate outcome, decisions, list, detail, remind,
escalate and sweep records — is an `ExtensionApprovalView` carrying the derived
`deadlineAt`. Workbench observations expose the same metrics as `approvalMetrics`
(`null` without a lifecycle surface) and as summary fields `nearDueApprovals`,
`nextApprovalDeadlineAt` and `oldestPendingApprovalAt`; the summary line prints
`(expired N, near due N)` and a pending label appends ` [due soon]` (with the
`.approval-due-soon` style) when its remaining time is positive and at most `nearDueMs`.
Metrics are computed on demand from the process-local ledger; no alarm is pushed
anywhere.

Approval deadline metrics and Workbench countdown (D-N6j) surface when each approval's
policy window closes. `ExtensionApprovalLedger.deadlineAt(record)` answers
`(escalatedAt ?? requestedAt) + (ttlMs ?? ledger default TTL)` — the same instant the
ledger expires pending records, so the `expiredAt` a record settles to always equals
the deadline it reported. A record TTL from the request policy, the escalation
template policy or a D-N6i `levels[].ttlMs` override wins over the ledger default, and
each escalation restarts the window from `escalatedAt`, so the deadline moves with
every level. `ExtensionLifecycleSurface.approvalDeadline(approvalId)` returns that
instant or `null` for an unknown id. The Workbench observation now carries
`deadlineAt: number` on every approval (pending, decided or expired) in
`GET /workbench/extensions`, the slot detail and the approvals route, and a pending
approval label appends ` [due in <Ns|Nm|Nh|Nd>]` computed at render time from
`max(0, deadlineAt - Date.now())` (rounded up seconds under 60, then the largest whole
unit below a day; a past deadline floors at `0s`). Control API routes keep their
existing record shape, and the ledger schema stays 6 with no migration.

Per-level approval TTL and quorum overrides (D-N6i) let each escalation level also set its
own expiry window and signature quorum. `levels` entries additionally accept optional
`ttlMs` (integer in `[1000, 604800000]`) and `requiredApprovals` (integer in `[1, 5]`); any
one of the five fields (`intervalMs`, `maxAttempts`, `escalateAfterMs`, `ttlMs`,
`requiredApprovals`) satisfies an entry, and each field is validated with its own indexed
`ConfigError` path (for example
`extensionLifecycle.approvals.reminder.levels[0].requiredApprovals`).
`ExtensionApprovalLedger.markEscalated(approvalId, escalatedAt, template, policy, level?,
override?)` accepts the level's override as an optional sixth argument: `ttlMs` replaces the
template policy's window for that level and counts from `escalatedAt`; `requiredApprovals`
raises or leaves the target for that level, and the written quorum is the maximum of the
quorum already in force and that target, so a lower override never discards collected
signatures. Omitted fields fall back to the template policy, a call without an override
keeps the previous behaviour, and a legacy call without a `level` applies the override to
level one. Both `ExtensionApprovalReminder.escalateDueNow()` and
`ExtensionLifecycleSurface.escalateApproval()` (and therefore
`POST /control/extensions/lifecycle/approvals/{approvalId}/escalate`) pass
`levels[nextLevel - 1]`, so automatic and manual hand-offs behave identically; Workbench
observation already reports the resulting `requiredApprovals` and `escalationCount`. The
ledger schema stays 6.

Per-level approval reminder cadence and conditional escalation (D-N6h) let each
escalation level pace itself and gate the next hand-off on the request's age.
`reminder.levels` is an optional positional array of 1 to chain-length
`{intervalMs?, maxAttempts?, escalateAfterMs?, ttlMs?, requiredApprovals?}` entries aligned with
`escalationChain` (or the single `escalateTo` template): configuring it without an
escalation chain answers `ConfigError` at
`extensionLifecycle.approvals.reminder.levels` (`requires escalateTo or
escalationChain`), while non-arrays, empty or oversize lists, non-object entries,
unknown keys, entries with no configured field, `intervalMs` outside
`[100, 86400000]`, `maxAttempts` outside `[1, 10]`, `escalateAfterMs` outside
`[0, 604800000]`, `ttlMs` outside `[1000, 604800000]` and `requiredApprovals` outside
`[1, 5]` answer `ConfigError` with indexed paths (for example
`extensionLifecycle.approvals.reminder.levels[0].maxAttempts`). Entries are frozen
and only carry the fields they set. `ExtensionApprovalReminderOptions` accepts
`levels` through the same parser (`extensionApprovalReminder.levels` paths) and
exposes a frozen `levels` getter that is empty when nothing was configured. Level 0
keeps the global `intervalMs` and `maxAttempts`; escalation level `i` (one-based,
template `chain[i - 1]`) adopts `levels[i - 1]` and inherits any omitted field from
the globals. Reminder budgets are cumulative across the active stages: the base grants
`maxAttempts`, each entered level grants its own attempts again — including the final
template, which now receives its own budget (the stage cap is `min(level, chainLength)
+ 1`, so a one-level `escalateTo` chain reminds after its hand-off again) — and both
reminders and automatic escalation use the active level's `intervalMs` measured from
the latest reminder, escalation or request. `escalateAfterMs` on the target level
delays automatic escalation until `now - requestedAt` reaches that bound; it never
grants or consumes reminders, and manual `escalateApproval` /
`POST /control/extensions/lifecycle/approvals/{approvalId}/escalate` still bypass the
cadence and the age gate. The reminder timer ticks at the smallest of the global and
configured level intervals so faster levels are not held back by a slower base
cadence. The ledger schema stayed 6 at this step (raised to 7 by D-N6ca, to 8 by D-N6cb and to 9 by D-N6cc).

Multi-level approval escalation chains (D-N6g) let one escalation budget hand a
request through several templates. `reminder.escalationChain` is an ordered
duplicate-free array of 1 to 8 defined template names, mutually exclusive with
`escalateTo` and refusing the same `gate.escalate` requirement; non-arrays, empty or
oversize lists, invalid or repeated names and unknown templates answer `ConfigError`
under `extensionLifecycle.approvals.reminder.escalationChain` (indexed for list
entries). Each level grants `maxAttempts` reminders again and auto-escalation waits
one `intervalMs` since the latest reminder, escalation or request; a pending record
at level L advances to `chain[L]` once `reminders >= (L + 1) * maxAttempts`, carrying
`{approvalId, template, level: L + 1, attempt, requestedAt, escalatedAt}` to the gate
`escalate` port. Failed hand-offs keep the current level for the next pass, and an
exhausted chain neither escalates nor reminds past its final level's budget. Manual
`ExtensionLifecycleSurface.escalateApproval(approvalId)` and
`POST /control/extensions/lifecycle/approvals/{approvalId}/escalate` advance the same
chain one level per call and answer `409 E_EXTENSION_APPROVAL_STATE` with
`context.state: "escalated"` once the last template is active. Records are rewritten
as schema 7 on the next mutation (schema 6 when D-N6g shipped) and store optional `escalationCount` (1 to 8)
together with `escalatedAt` and `escalatedTemplate`; schema 5 escalation stamps load
as level one, schema 1 through 4 reject escalation fields, and a missing or malformed
field rejects the whole record as corrupt. `ExtensionApprovalLedger.markEscalated`
accepts an optional fifth `level` argument that must equal the next level; without it
the historical single-escalation conflict still applies, and an optional sixth `override`
argument applies that level's `ttlMs` and monotonic `requiredApprovals` (see D-N6i). `reminder.escalateTo` and the
`escalationChain` getter return the first template of the chain. Workbench approvals
project `escalationCount` and labels append ` #N` to ` [escalated <template>]` only
when the count exceeds one.

Approval role inheritance, conditional routing and automatic escalation (D-N6f)
top the same gate with organisation-scale policies. `roles` maps up to 16 role names
(matching the group-name pattern) to closed `{inherits?, members?}` objects: `inherits`
is a non-empty duplicate-free list of at most 16 role names and `members` a non-empty
duplicate-free list of at most 64 actor names or `@group` references to defined
approver groups (at least one of the two must be present); a role name colliding with
an approver group, an unknown role, a cycle (named with its `<roles>.<name>` path) or
an expansion past 64 actors answers `ConfigError`. Roles expand transitively through
their inheritance chains and merge with `approverGroups`, so `@name` resolves either
kind wherever an approver list is accepted (`approvers`, `policies`, `templates`).
`routing` is an array of at most 32 closed `{when, template}` rules (`[]` is valid):
`when` carries at least one of `slotId` (the closed seven slot ids), `action` (one of
the eight gated actions in `actions`), `version` (matching the extension version
pattern) or `requestedBy` (1 to 128 characters), and `template` names a defined
template. `resolveExtensionApprovalPolicy(settings, action, slotId?, context?)` now
prefers an explicit `context.template` (set from an escalated record), then the first
`routing` rule whose conditions all match `{version, requestedBy}`, then the slot
binding, then the global policy and defaults. `reminder.escalateTo` names a defined
template and requires the gate to expose `escalate(request, escalation)` with
`{approvalId, template, level, attempt, requestedAt, escalatedAt}`, else parsing answers
`ConfigError('extensionLifecycle.approvals.reminder', 'requires a gate with an
escalate function')`; `createWebhookExtensionGate.escalate` POSTs the same request
JSON with `x-nova-approval-id` and `x-nova-approval-escalation: <template>` headers,
the same bearer token and timeout, ignores the body and fails on non-2xx.
`ExtensionApprovalLedger.markEscalated(approvalId, escalatedAt, template, policy)`
requires a pending record that was not escalated (`409 E_EXTENSION_APPROVAL_STATE`,
`context.state: "escalated"` on a repeat), `escalatedAt` at or after the last reminder
(or request), a template name and a policy within bounds, keeps the quorum at least
the old value (`max(current, policy.requiredApprovals)`), adopts the template's
`ttlMs` and restarts expiry from `escalatedAt`. Once a pending record has spent all
`maxAttempts` reminders and another `intervalMs` passed since the last reminder (or
request), `ExtensionApprovalReminder.escalateDueNow()` sends one escalation through
the gate; only successful deliveries count and a failure waits for the next tick, and
the timer runs reminders before escalations. Records are rewritten as schema 5 on the
next mutation (optional `escalatedAt` and `escalatedTemplate` must be present together
and valid, else the record is corrupt); schema 1 through 4 documents still load.
`ExtensionLifecycleSurface.escalateApproval(approvalId)` and
`POST /control/extensions/lifecycle/approvals/{approvalId}/escalate` expose the manual
route: a successful call advances the chain one level and returns the updated record
with the template's quorum, TTL and escalated fields.

| Route | Behavior |
|---|---|
| `GET /control/extensions/lifecycle/approvals` | No query keys. Returns `{approvals}` oldest first with `{id, slotId, action, version, nodeId, details, state, requestedAt, requestReason?, requestedBy?, requiredApprovals, ttlMs?, signatures, decidedAt?, decidedBy?, reason?, executedAt?, failureCode?, expiredAt?, reminders?, lastRemindedAt?, escalatedAt?, escalatedTemplate?, escalationCount?, deadlineAt}`; `state` is `pending`, `approved`, `rejected`, `failed` or `expired` |
| `GET /control/extensions/lifecycle/approvals/metrics` | No query keys. Returns `{metrics}` with `{total, pending, approved, rejected, failed, expired, nearDue, nextDeadlineAt, oldestPendingAt, nearDueMs}` computed from one clock read and one expiry-projected snapshot; `nearDue` counts pending records with `deadlineAt - now <= nearDueMs`, and `nextDeadlineAt`/`oldestPendingAt` are `null` when nothing is pending; answers `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE` without lifecycle settings |
| `GET /control/extensions/lifecycle/approvals/{approvalId}` | No query keys. Returns `{approval}`; unknown ids answer `404 E_NOT_FOUND` with `context.approvalId` |
| `POST /control/extensions/lifecycle/approvals/{approvalId}/approve` | Closed optional body `{decidedBy?, reason?}` (`decidedBy` at most 128 characters, `reason` at most 1024). Signs the request as the authenticated actor (or `decidedBy` when governance keys are absent). When the quorum is reached it executes the deferred action through the same body validation and returns `{approval, snapshot}` or `{approval, rollout}`; the record becomes `approved` with `executedAt`, or `failed` with `executedAt` and `failureCode` when execution refuses (the refusal is returned unchanged). Below quorum it returns `{approval}` and executes nothing. A repeated actor answers `409 E_EXTENSION_APPROVAL_DUPLICATE`; an unlisted or self-approving actor answers `403 E_EXTENSION_APPROVAL_FORBIDDEN`; a non-pending id answers `409 E_EXTENSION_APPROVAL_STATE` |
| `POST /control/extensions/lifecycle/approvals/{approvalId}/reject` | Closed optional body `{decidedBy?, reason?}`. Vetoes the request, stores `rejected`, `decidedAt`, `decidedBy` and `reason` and returns `{approval}` without executing anything; a non-pending id answers `409 E_EXTENSION_APPROVAL_STATE` and the same actor policy answers `403`/`400` as above |
| `POST /control/extensions/lifecycle/approvals/{approvalId}/remind` | No query keys and no body. Sends one reminder for a pending approval through the configured gate `remind` port and returns `{approval}` with the incremented `reminders` and fresh `lastRemindedAt`; an unknown id answers `404 E_NOT_FOUND`, a non-pending record answers `409 E_EXTENSION_APPROVAL_STATE`, and a missing or failing `remind` answers `502 E_EXTENSION_APPROVAL_GATE_FAILED` with `context.gateError` while leaving the record unchanged |
| `POST /control/extensions/lifecycle/approvals/{approvalId}/escalate` | No query keys and no body. Escalates a pending approval to the next template of `reminder.escalationChain` (or the single `reminder.escalateTo`) through the configured gate `escalate` port and returns `{approval}` with the template `escalatedTemplate`, incremented `escalationCount`, renewed `ttlMs`, monotonic `requiredApprovals` and fresh `escalatedAt`; an unknown id answers `404 E_NOT_FOUND`, a non-pending record or a record whose chain is exhausted answers `409 E_EXTENSION_APPROVAL_STATE` (`context.state: "escalated"`), and a missing or failing `escalate` answers `502 E_EXTENSION_APPROVAL_GATE_FAILED` with `context.gateError` while leaving the record unchanged |
| `POST /control/extensions/lifecycle/approvals/sweep` | No query keys. Durably settles every pending approval past `ttlMs` as `expired` with `expiredAt = requestedAt + ttlMs`, writes the document only when at least one record changed, and returns `{swept, approvals}` where `swept` is the number of records that changed in this call and `approvals` lists every record oldest first; an already-settled ledger answers `swept: 0` with the unchanged document |
| `GET /control/extensions/lifecycle/approvals/alarms/quiet` | No query keys. Returns `{windows, active}` where `windows` lists the configured recurring quiet windows (each `{slot?, days, startMinute, endMinute}` in UTC, at most 16) and `active` lists those active at the current instant in configuration order; both are empty arrays when no quiet windows are configured; answers `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE` without lifecycle settings |
| `GET /control/extensions/lifecycle/approvals/alarms/outbox` | No query keys. Returns `{entries, stats}` where `entries` lists the durable alarm outbox oldest first with `{id, approvalId, kind, deadlineAt, state, attempts, enqueuedAt, nextAttemptAt, lastAttemptAt?, settledAt?}` and `stats` carries `{queued, delivered, dead, cancelled}`; an empty snapshot and zero counts when no outbox is configured; answers `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE` without lifecycle settings |
| `GET /control/extensions/lifecycle/approvals/alarms/stream` | Query keys `maxEvents` (default 100, 1-1000), `timeoutMs` (default 30000, 1-120000) and `heartbeatMs` (default 15000, 50-60000); answers `text/event-stream` with `id:`-stamped `alarm` frames carrying the event JSON, `: heartbeat` comments, and a final id-less `closed` frame with `{reason: "max_events" | "timeout"}`. Without `Last-Event-ID` it streams live from the current sequence; a valid non-negative `Last-Event-ID` not ahead of the stream replays events above it before live traffic, and any other value answers `409 E_RESUME_UNAVAILABLE` before headers are written |
| `GET /control/extensions/lifecycle/approvals/alarms/replay` | Query keys `after` (default 0, non-negative safe integer) and `limit` (default 100, 1-1000). Returns `{events, count, after, nextAfter, earliestSeq, latestSeq, more}` for retained alarm events strictly above `after`, oldest first, at most `limit`; `nextAfter` is the last returned sequence or `after` for an empty page, `more` reports whether retained events above `nextAfter` were left out, and `earliestSeq` is `null` without retained events. Journaled streams restore the window and sequence across restarts; unknown query keys or invalid values answer `400 E_VALIDATION_FAILED` and a missing lifecycle surface answers `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE` |
| `GET /control/extensions/lifecycle/approvals/alarms/export` | Query keys `format` (`csv` default or `ndjson`), `since` and `until` (optional inclusive non-negative safe integer epoch ms, `since <= until`). Syncs the journal, filters the retained window by event timestamp and answers `text/csv; charset=utf-8` (header `seq,at,type,approvalId,kind,deadlineAt,attempts,retryAt,snoozedUntil,actor`) or `application/x-ndjson; charset=utf-8` with `content-disposition: attachment; filename="extension-approval-alarms.<format>"` and `x-nova-applied`. Invalid values answer `400 E_VALIDATION_FAILED`. |
| `GET /control/extensions/lifecycle/approvals/alarms/replication` | No query keys. Returns `{sequenceLedger, replicator, stream}` where `sequenceLedger` is `{file, next, allocations}` from the shared cross-node sequence ledger (or `null` when none is configured), `replicator` is `{sources, cursors, mode, connections, lastReport}` (or `null` when replication is not configured) with `mode` `'poll'`/`'stream'`, per-source `connections` `{sourceId, connected, reconnects, lastEventAt, lastError}` (empty in poll mode), persisted cursors and the last per-source report, and `stream` is `{journalFile, followMode, watching, watchError}` for the local alarm stream; answers `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE` without lifecycle settings |
| `GET /control/extensions/lifecycle/approvals/alarms/archive` | No query keys. Returns `{directory, retentionMs, compression, encryption, segments, events, bytes, maintenance}` where `compression` is the segment encoding new writes use (`'none'` or `'gzip'`, `null` without an archive), `encryption` is the protection new writes use (`'none'` or `'aes-256-gcm'`, `null` without an archive), `segments` lists readable archive segments `{file, events, firstSeq, lastSeq, oldestAt, newestAt, bytes, compressed, encrypted, digest}`, totals aggregate them, `maintenance` is `{intervalMs, jitterRatio, backoffMaxMs, consecutiveFailures, nextRunAt, lastReport}`, and every archive field is `null`/empty when no archive directory is configured |
| `GET /control/extensions/lifecycle/approvals/alarms/archive/events` | Query keys `since`, `until` (optional inclusive epoch ms bounds), `after` (exclusive sequence cursor, default 0) and `limit` (1-1000, default 100). Returns `{events, count, more}` over archived segments; empty when no archive is configured |
| `POST /control/extensions/lifecycle/approvals/alarms/archive/run` | No query keys or body. Runs one maintenance pass (archive reclaimed journal events, prune the journal, remove expired archive segments) and returns `{report}` with `{at, archived, pruned, removedSegments, error?}`; answers `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE` when the archive is not configured or lifecycle settings are absent |
| `POST /control/extensions/lifecycle/approvals/alarms/archive/rehydrate` | Query keys `since`, `until` (optional inclusive epoch ms bounds), `after` (exclusive sequence cursor, default 0) and `limit` (1-1000, default 100). Reads one archived page and merges its events into the active alarm stream idempotently, persisting newly ingested events to the journal and notifying live subscribers; returns `{scanned, rehydrated, more}` and answers `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE` when the archive is not configured or lifecycle settings are absent |
| `POST /control/extensions/lifecycle/approvals/alarms` | No query keys and no body. Runs one alarm pass through the configured `ExtensionApprovalAlarmNotifier` and returns `{delivered}` where `delivered` is the number of alarms whose gate call succeeded in this pass; answers `{delivered: 0}` when `extensionLifecycle.approvals.alarms` is not configured, and `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE` without lifecycle settings |

The approval routes require `extensionLifecycle` settings and answer `503
E_EXTENSION_LIFECYCLE_UNAVAILABLE` without them; with settings but no configured gate
the list is empty and single ids answer `404 E_NOT_FOUND`. On a server the ledger is
persisted to `<dataDir>/extension-approvals.json`, so pending requests and decisions
survive a restart; an embedded `ExtensionLifecycleSurface` without
`ExtensionLifecycleSurfaceOptions.approvalFile` keeps records in memory. The gate
covers all eight actions; actions outside a configured `actions` list bypass it.

Extension observability on the Workbench (D-N6bk) exposes extension lifecycle,
approval, rollout, lease and release-watcher state through four read-only Workbench
routes. The composition root projects whichever extension surfaces the node configured
(`extensionLifecycle` and/or `extensionUpgrades`) into the neutral observation the
Workbench routes serve; the Workbench extension itself never imports the node package.
Approval `details` (package name, registry, entry and rollout node list) are never
projected, so the Workbench shows the decision record without package internals. With
neither surface configured every route answers `available: false` with empty
collections instead of failing.

| Route | Behavior |
|---|---|
| `GET /workbench/extensions` | Closed query key `limit` in `[1, 200]` (default 50). Returns `{available, summary, approvalMetrics, slots, rollouts, events, approvals, leases, releases, audits}`: `summary` carries `available`, `nodeId`, `slots` (`total`, `busy`, `stateCounts`), `approvals`, `pendingApprovals`, `expiredApprovals`, `rollouts`, `readyRollouts`, `events`, `leases`, `releaseRunning`, `releaseTargets`, `releaseDrift`, `audits`, `failedAudits`, `nearDueApprovals`, `nextApprovalDeadlineAt` and `oldestPendingApprovalAt`; `approvalMetrics` carries `{total, pending, approved, rejected, failed, expired, nearDue, nextDeadlineAt, oldestPendingAt, nearDueMs}` for the live lifecycle surface or `null` without one; `slots` lists all seven closed slot ids with `{slotId, state, version, activeVersion, standbyVersion, installedVersions, busy, resources, restored}` (untouched slots are `absent` and answer `restored: false`; slots restored from the lifecycle checkpoint answer `restored: true` until this process mutates them); `events` and `approvals` are the newest `limit` records oldest first (each approval also carries `deadlineAt`, `requestedBy`, `requiredApprovals`, `signatures`, `reminders`, `lastRemindedAt`, `escalatedAt`, `escalatedTemplate` and `escalationCount`); `leases` lists the seven upgrade leases, each carrying its `history` (same `{version, outcome, since, until}` entries as the control route, empty when none); `releases` is the release-watcher state or `null`, carrying `manifest`, `running`, `events`, `manifestBody` (manifest text bounded to 4096 characters, or `null` when unreadable), `manifestTruncated` (`boolean`), `targets` (declared slot targets sorted by slot id with `slotId`, `version`, resolved `entry` and active `currentVersion` or `null`) and `targetsValid` (`boolean`) |
| `GET /workbench/extensions/slots/{slotId}` | Closed query key `limit`. Returns `{available, slot, events, approvals, lease, rollout, audits}` for one slot, narrowing events, approvals and audits to that slot and reporting its last recorded rollout; an unknown slot id answers `404 E_NOT_FOUND` with `context.slotId` |
| `GET /workbench/extensions/approvals` | Closed query keys `state` (`pending`, `approved`, `rejected`, `failed`, `expired`) and `limit`. Returns `{available, approvals}` newest `limit` matching records oldest first; an unknown `state` answers `422 E_VIEW_BAD_INPUT` |
| `GET /workbench/extensions/events` | Closed query key `limit`. Returns `{available, events}` newest `limit` lifecycle events oldest first |
| `GET /workbench/extensions/audits` | Closed query keys `limit` `[1, 200]` (default 50), optional non-empty `slotId`, optional `since`/`until` inclusive epoch bounds and exclusive `before` (positive safe integer) / `after` (non-negative safe integer) cursors with `after < before`. Returns `{available, audits, page}`: `audits` is one ascending-by-`seq` page (when `after` is absent it returns the newest entries with optional `before` bound; with `after` it pages forward up to optional `before`) and `page` carries `{limit, total, before, after, hasOlder, hasNewer, olderCursor, newerCursor}` where `total` counts slot- and window-matching entries before paging and edge cursors are present only when a further page exists. The node injects its durable audit page reader so the route traverses full history and falls back to the bounded observation window when no source answers; an empty `slotId`, malformed/unsafe cursor or inverted range answers `422 E_VIEW_BAD_INPUT`, an unknown slot answers an empty page, and unknown query keys answer `400 E_VALIDATION_FAILED` |
| `GET /workbench/extensions/histogram` | Closed query keys `bucketMs` (integer in `[1, 86400000]`, default 60000), optional epoch bounds `since`/`until` (non-negative safe integers with `since <= until`) and optional non-empty `slotId`. Returns `{available, bucketMs, since, until, buckets, total}` where `since`/`until` echo the requested bounds or `null` when omitted and `buckets` are epoch-aligned contiguous buckets from `floor(resolvedSince / bucketMs) * bucketMs` to `floor(resolvedUntil / bucketMs) * bucketMs` (resolved bounds are the requested bounds when present, otherwise the earliest and latest selected timestamp, zero-filled between them) each carrying `{start, end, events, audits, failedAudits, approvals, releaseEvents, total}`; events count on `timestamp`, audits on `timestamp` (with failed audits counted separately), approvals on `requestedAt` and release-watcher events across all targets or the selected `slotId`, and the inclusive window selects sources first. An empty selection answers `buckets: []` and `total: 0` keeping the echoed bounds; without an observation surface the route answers `available: false` with `buckets: []`, `total: 0` and the requested or default bounds. Malformed or out-of-range numbers, an empty `slotId`, `since > until` and a window spanning more than 240 buckets answer `422 E_VIEW_BAD_INPUT`; unknown query keys answer `400 E_VALIDATION_FAILED` |

Unknown query keys on any of these routes answer `400 E_VALIDATION_FAILED`; a
non-integer or out-of-range `limit` answers `422 E_VIEW_BAD_INPUT`. The reference page
at `/workbench/ui/` shows an Extensions panel that loads `/workbench/extensions` when
opened and on **Refresh extensions**: it prints the summary line, a five-column slot
table (slot, state, version, installed versions, busy) and the pending-approval list; the state cell appends ` (restored)` for a slot restored from the lifecycle checkpoint (D-N6d).
The panel can approve or reject pending approvals directly and stream live updates
(see D-N6bl below); the `/control/extensions/lifecycle/approvals` routes remain
available. Observation state stays process-local and is read from the live surfaces on
every request.

Workbench AWS connector observability (D-N14z) adds a view of the AWS
connector plane next to the extension panel. The composition root projects the live
connector registry and push-approval ledger through
`WorkbenchGatewayOptions.awsConnectorPlane`; the Workbench extension never imports the
AWS extension package, and stored push payloads stay private (approvals expose
`itemCount` only). Without a configured AWS gateway both routes answer `available:
false` with empty collections.

| Route | Behavior |
|---|---|
| `GET /workbench/aws/connectors` | No query parameters (any key answers `400 E_VALIDATION_FAILED`). Returns `{available, connectors}` where each connector carries `{id, kind, location, credentialsRef, priority, approval, capabilities}` sorted by kind, priority descending then id |
| `GET /workbench/aws/push-approvals` | Closed query keys `state` (`pending`, `approved`, `completed`, `failed`, `rejected`), `connectorId` (non-empty, at most 64 characters) and `limit` (`1`-`128`, default `50`); unknown keys answer `400 E_VALIDATION_FAILED` and bad values `422 E_VIEW_BAD_INPUT`. Returns `{available, approvals, counts}` where `approvals` is the newest matching projection (`approvalId`, `connectorId`, `connectorKind`, `state`, `requestedBy`, `requestedAt`, `reason`, `decisionReason`, `itemCount`, `decidedBy`, `decidedAt`, `result`, `error`) and `counts` counts every state plus `total` across the connector scope, ignoring the `state` filter |

The reference page at `/workbench/ui/` adds an **AWS connectors** panel that loads both
routes when opened and on **Refresh AWS connectors**, lists registered connectors with
their approval policy and capabilities, renders push approvals with a state filter and
outcome column, and draws a per-state distribution bar; changing **Approval state**
reloads the approval list from the server.

Inline AWS push approval decisions (D-N15a) let an operator approve or reject a pending
push from the same panel without leaving the page. The Workbench extension still never
imports the AWS extension package: the composition root injects
`WorkbenchGatewayOptions.awsPushApprovalControl`, an `approve`/`reject` port backed by
the live AWS gateway, and optionally `awsPushApprovalRoles` to gate both routes. Each
decision forwards the request principal as the deciding actor, so self-approval remains
forbidden and the AWS ledger keeps its single execution, conflict and settlement rules.

| Route | Behavior |
|---|---|
| `POST /workbench/aws/push-approvals/{approvalId}/approve` | No query keys (any key answers `400 E_VALIDATION_FAILED`). Optional closed body `{reason?}` (a trimmed string of at most 512 characters; extra keys or bad values answer `422 E_VIEW_BAD_INPUT`). Requires one of `awsPushApprovalRoles` when configured (`403 E_VIEW_FORBIDDEN` otherwise) and a configured host control (`503 E_VIEW_BACKEND_UNAVAILABLE` otherwise). Approves through the AWS gateway, executes the stored items once and returns `{approval}`; AWS ledger errors keep their status (`403` self-approval, `404` unknown id, `409` state conflict, `502` driver failure) |
| `POST /workbench/aws/push-approvals/{approvalId}/reject` | Same query, body and role rules; rejects through the AWS gateway without calling the driver and returns `{approval}` |

The panel's **Push approvals** table gains an **Actions** column with **Approve** and
**Reject** buttons on `pending` rows only, plus a shared **Decision note (optional)**
input sent as `reason`; the note clears after a successful decision and the panel
reloads so counts, summary and distribution reflect the settled state.

Push approval expiry, decision timeline and live observation (D-N15b) close the
"pending forever, no history, polling panel" gaps left by D-N15a. Every pending push
approval now carries an `expiresAt` timestamp computed from `aws.pushApprovalTtlMs`
(`1000`-`2592000000` ms, default `86400000` = 24 hours). On any read or transition the
ledger settles due pending records as `expired` (terminal, `decidedAt` equal to
`expiresAt`, no deciding actor), persists the settlement and appends an `expired` step
to the record's history; expired records become evictable at ledger capacity.
Approving or rejecting an expired approval answers `410 E_AWS_APPROVAL_EXPIRED`.

Every approval projection now includes `expiresAt` and `history`: a non-empty list of
`{event, at, actor, reason}` steps (`requested`, `approved`, `rejected`, `completed`,
`failed`, `expired`), where a `failed` step carries its error code as `reason`. The
persisted snapshot moves to schema 2; loading a schema 1 snapshot derives `expiresAt`
from `requestedAt + 24 hours`, rebuilds the history from the stored fields, and still
settles approvals interrupted between claim and completion as `failed` with the
matching timeline steps. History is bounded to the latest 8 steps.

| Route | Behavior |
|---|---|
| `GET /aws/push-approvals` | `state` accepts the six states including `expired`; reads expire due approvals and persist the transition before answering |
| `POST /aws/push-approvals/{approvalId}/approve` / `/reject` | An expired target answers `410 E_AWS_APPROVAL_EXPIRED`; pending targets keep every D-N14y/D-N15a rule |
| `GET /workbench/aws/push-approvals` | Projects `expiresAt`, `history` and a six-key `counts` object (including `expired`); `state=expired` filters expired approvals |
| `GET /workbench/aws/connectors/stream` | Closed query keys `intervalMs` `[50, 60000]` (default 1000), `timeoutMs` `[1, 120000]` (default 30000), `maxEvents` `[1, 100]` (default 10) and `heartbeatMs` `[50, 60000]` (default 15000); unknown keys answer `400 E_VALIDATION_FAILED`, out-of-range values `422 E_VIEW_BAD_INPUT`, and a node without AWS observation answers `503 E_VIEW_BACKEND_UNAVAILABLE`. SSE: the first frame is `id: <digest>` with `event: ready` and `data: {digest}`; every poll (`intervalMs`) or host-published change signal whose 16-hex SHA-256 digest of the connector-plane projection differs emits `event: change` with the new digest as id and in `data` (see D-N15i: the node watches the shared connector files, so a write committed by another process wakes the stream immediately and the projection reads the durable files); idle heartbeats are `: heartbeat` comments every `heartbeatMs`; the stream ends with `event: closed` and `{reason}` in `max_events`, `timeout` or `source_error`. A request header `last-event-id` that is not a 16-hex snapshot digest answers `409 E_RESUME_UNAVAILABLE`; a valid marker resumes from the host journal (see D-N15g): missed frames replay as `event: replay` with `data: {event, digest, at}`, then a fresh `event: ready` carries `{digest, replayed}`; an unknown or evicted marker answers `event: resync` with `data: {digest, reason}` in `unknown_event` or `journal_unavailable` |
| `POST /workbench/aws/push-approvals/{approvalId}/approve` / `/reject` | Same body, query and role rules as D-N15a; an expired target answers `410 E_AWS_APPROVAL_EXPIRED` |

The Workbench **AWS connectors** panel opens the live stream on load and shows a
`Live`/`Connecting`/`Reconnecting`/`Live unavailable` badge (`#aws-live-state`);
`change` frames refresh the tables and summary silently, so the last action's status
line is not overwritten. The **Approval state** filter adds `expired`, the approvals
table adds **Expires at** and **History** columns (history renders each step as
`event <ISO time> <actor|system> (<reason>)` joined by ` | `) and the distribution adds
an `expired` row. Manual refresh and filter changes still report their own status.
When AWS is disabled the badge shows `Live unavailable` and manual loading reports that
the connector plane is not configured.

Push approval quorum and approver allowlists (D-N15c) let operators require several
distinct approvers and constrain who may decide. `aws.pushApprovalQuorum` (`1`-`5`,
default `1`) is captured on each request as its `quorum`; `aws.pushApprovers` (at most
64 unique principals of at most 256 characters, default `[]`) restricts approvals and
rejections to listed principals, who answer `403 E_AWS_APPROVAL_FORBIDDEN` otherwise.
With a quorum above one, a grant from a different principal records
`{actor, at, reason}` in the approval's `approvals` list and appends an `approved`
history step while the approval stays `pending`; the grant that brings the number of
distinct grants to `quorum` sets `decidedBy` to that principal, makes the last
`approved` step decisive and lets the gateway execute the stored items once. A repeated
grant from the same principal answers `409 E_AWS_APPROVAL_CONFLICT`; an allowed
rejection settles the approval as `rejected` even after partial grants, and expiry
preserves partial grants for audit. The persisted snapshot moves to schema 3 with
strict `quorum` and `approvals` validation; schema 1 and 2 snapshots load with
`quorum: 1` and grants derived from `decidedBy`, `decidedAt` and `decisionReason`.
Every approval projection adds `quorum` and `approvals`; the Workbench **Push
approvals** table gains an **Approvals** column rendered as
`n/quorum: actor (reason), ...` (or `0/quorum` before the first grant).

| Route | Behavior |
|---|---|
| `POST /aws/push-approvals/{approvalId}/approve` | Approvers outside `aws.pushApprovers` answer `403 E_AWS_APPROVAL_FORBIDDEN`; a grant below the quorum answers `200` with a still-`pending` approval whose `approvals` lists the grants and does not call the driver; the grant that reaches the quorum executes the push once and returns the settled approval |
| `POST /aws/push-approvals/{approvalId}/reject` | Approvers outside the allowlist answer `403 E_AWS_APPROVAL_FORBIDDEN`; an allowed rejection settles the approval as `rejected` |
| `POST /workbench/aws/push-approvals/{approvalId}/approve` / `/reject` | Same quorum and allowlist behavior through the Workbench decision routes |

Push approval audit chain and history export (D-N15d) close the "approval audit export
and tamper-evident chain" gap. Every ledger transition appends a frozen
`{seq, at, approvalId, connectorId, connectorKind, event, state, actor, reason, prev, digest}`
entry: `seq` starts at 1 (or continues after the persisted anchor), `prev` is the
previous entry's digest or 64 zeros at genesis, and `digest` is the lowercase hex
SHA-256 of the JSON array
`[prev, seq, at, approvalId, connectorId, connectorKind, event, state, actor, reason]`.
Events are `requested`, `approved`, `rejected`, `completed`, `failed` and `expired`; a
grant below the quorum records `approved` with state `pending`, settlement records the
history reason or the error code, and expiry uses `expiresAt` as `at`. The ledger keeps
at most 512 entries and trims the oldest into a prefix anchor `{seq, digest}` that the
next entry chains to. The persisted snapshot moves to schema 4
(`{schema, nextSeq, approvals, audit: {anchor, entries, intact}}`); schema 1, 2 and 3
snapshots load with a verified audit chain synthesized from their approval histories,
while a missing or malformed audit log sets `intact` to false and makes verification
answer `valid: false` without blocking further appends. The Workbench
`GET /workbench/aws/connectors` response adds
`audit: {entries, head, anchor, valid}` (`entries: 0` and `valid: true` when AWS is
disabled) and the panel renders
`Audit: <n> entries | head #<seq> <12 hex> | chain verified` or `chain broken` on its
`#aws-audit` line (`Audit: unavailable` when AWS is disabled).

| Route | Behavior |
|---|---|
| `GET /aws/push-approvals/audit` | Closed query keys `approvalId`, `event` (one of the six events), `after` (`0`-`9999999999`), `limit` (`1`-`200`, default `100`) and `format` (`json`, `jsonl` or `csv`, default `json`); any other key or bad value answers `422 E_AWS_BAD_APPROVAL`. Answers `{audit: {entries, nextAfter, matched, head, anchor, intact}}` as JSON, or the page's entries as `application/x-ndjson` or `text/csv` with a `content-disposition: attachment; filename="aws-push-approval-audit.<jsonl|csv>"` header and the applied sequence header |
| `GET /aws/push-approvals/audit/verify` | No query keys (any key answers `422 E_AWS_BAD_APPROVAL`); answers `{verification: {valid, checked, head, anchor, brokenAt, reason}}`, where `brokenAt` is the offending entry's `seq` and `reason` is `audit sequence gap`, `previous digest mismatch`, `digest mismatch` or `audit log was missing or malformed in the stored snapshot` |

Per-connector push approval policies (D-N15e) let each registered connector override the
node-wide push approval quorum, allowlist and TTL. `POST /admin/connectors` accepts three
optional fields beside the existing `approval: "required"`: `approvalQuorum` (integer
`1`-`5`), `approvalApprovers` (array of `1`-`64` unique non-empty principals of at most
256 characters) and `approvalTtlMs` (integer `1000`-`2592000000`). The fields are only
allowed when `approval` is `required` (otherwise `422 E_AWS_BAD_CONNECTORS`), and
`approvalQuorum` may not exceed the number of `approvalApprovers` when both are set.
Omitted fields stay `null`, meaning the node settings apply, and
`GET /admin/connectors` echoes all three on every connector.

When a gated push is requested, the connector's overrides are resolved into the approval
record: `expiresAt` uses `approvalTtlMs`, the record's `quorum` uses `approvalQuorum`,
and `approvalApprovers` replaces the node allowlist for that approval (omitted keeps the
node allowlist). The ledger re-checks the resolved policy and answers
`422 E_AWS_BAD_APPROVAL` when an override is malformed, when the effective quorum
exceeds the effective allowlist size, or when a connector's quorum cannot be met under
the node allowlist. Decisions keep every D-N15a-D-N15d rule: self-approval, duplicate
grants, quorum progression, rejection, expiry and audit entries. The persisted snapshot
moves to schema 5, adding the per-record `approvers` override (`null` when inherited);
schema 1 to 4 snapshots load with `approvers: null` and keep their synthesized or stored
audit chain; schema 5 rejects an `approvers` field that is not `null` or a non-empty
array of up to 64 unique principals of at most 256 characters, and rejects records whose
`quorum` exceeds the allowlist size or whose grants name a principal outside it.

The Workbench connector projection adds `approvalQuorum`, `approvalApprovers` and
`approvalTtlMs` to every connector, and the **Registered connectors** table gains a
**Policy** column (8 columns) rendered as `-` for `approval: "none"`, `node defaults`
for `required` without overrides, or `quorum N, approvers N, ttl Nms` for the fields
that are set.

Connector registry persistence (D-N15f) moves the AWS connector registry out of process
memory on the node host. `POST /admin/connectors` now writes the full registry snapshot
`{schema: 1, connectors: [...]}` atomically to `<dataDir>/aws-connectors.json` (mode
`0600`), and the server restores that snapshot before it serves requests, so registered
connectors, their per-connector approval policies and gated push approvals requested
before a restart keep working after the restart. Registering an id that is already
restored answers `409 E_AWS_CONNECTOR_CONFLICT` just as it does within one process. The
snapshot parser skips malformed entries, duplicate ids and entries beyond the 64
connector capacity; a snapshot whose container is not `{schema: 1, connectors: [...]}`
or a file that is missing or unreadable restores an empty registry and is overwritten by
the next registration. A gateway used without host persistence (for example an
in-process test gateway) still keeps its registry in memory.

Connector stream replay journal and `Last-Event-ID` resume (D-N15g) let a reconnecting
Workbench client pick up the AWS connector stream where it left off, across
reconnects, node restarts and processes sharing one data directory. The Workbench
extension still never writes files: `WorkbenchGatewayOptions.awsStreamJournal` is a
structural port (`append(event, digest)`, `replayAfter(digest)`) that the node
composition root implements with `WorkbenchAwsStreamJournalStore`
(`packages/node/src/http/workbench-aws-stream.ts`) over
`<dataDir>/workbench-aws-stream.json`. The journal stores
`{schema: 1, entries: [{event, digest, at}]}` for the closed event set `ready`,
`change` and `resync`, keeps the newest `1`-`256` entries (default `64`), writes
atomically with mode `0600`, re-reads the file on every operation so frames appended by
another process are visible, skips an append whose digest equals the journal head, and
treats a missing, unreadable, malformed or wrongly shaped file as empty. Every
operation on the port is best-effort: a journal failure never breaks the stream.

| Request state | Frames written |
|---|---|
| No `last-event-id` header | `event: ready` (`id: <digest>`, `data: {digest}`); the frame is appended to the journal |
| `last-event-id` matches a retained frame | One `event: replay` per missed frame (`id: <frame digest>`, `data: {event, digest, at}`), then `event: ready` with `data: {digest, replayed}` |
| `last-event-id` is unknown or was evicted | `event: resync` (`id: <digest>`, `data: {digest, reason: "unknown_event"}`); appended to the journal |
| Valid `last-event-id` without a configured journal | `event: resync` with `reason: "journal_unavailable"` |
| Header is not a 16-hex digest | `409 E_RESUME_UNAVAILABLE` before the stream starts |

Each live `event: change` frame is appended to the journal as it is written. Replayed
and resynchronised frames respect `maxEvents` exactly like `ready` and `change`; a
resume that exhausts `maxEvents` during replay ends with `event: closed` and
`{reason: "max_events"}`. The Workbench browser panel remembers the `id` of the last
frame it received and sends it as `last-event-id` on every reconnect, and reloads its
connector and approval lists on `change`, `replay` and `resync` frames.

Per-kind push pre-validation (D-N15h) validates a complete push batch before the
gateway records an approval or calls the connector driver. Every default driver
implements the optional `validatePush(items, context)` hook of `AwsConnectorDriver`
alongside its `push` method; both share one parser per kind, so the full schema of
each kind (s3 `{key, body, contentType?}`; sqs `{body, delaySeconds?}`; sns
`{message, subject?}`; dynamodb `{item}`; kinesis `{partitionKey, data}`;
cloudwatch-metrics `{metricName, value, unit?, timestamp?}`; cloudwatch-logs
`{message, timestamp?}` plus a log stream in the connector location; aurora
`{sql, parameters?}`; opensearch `{document, id?}`) is checked up front. The gateway
runs `validatePush` after the generic 1-100-object shape check and maps any
non-`NovaError` thrown by an overridden driver's validator to
`502 E_AWS_CONNECTOR_FAILED`. Because the parsers validate the whole batch before
the first SDK call, a malformed later item can no longer leave earlier items
already written. An approval-required connector answers `422 E_AWS_BAD_QUERY` and
records no approval (and no audit entry) for a malformed batch; an approval already
persisted with malformed items (for example from an older release or written
directly through the ledger) still fails when approved, settling as `failed` with
`E_AWS_BAD_QUERY`. Overriding a driver without supplying `validatePush` keeps only
the generic shape check, so second-party kinds stay free to define their own item
schema.

Cross-process stream push and read-through connector observation (D-N15i) wake a
live AWS connector stream as soon as any process sharing the data directory commits a
change. The node watches `aws-connectors.json` and `aws-connector-approvals.json` in the
data directory and publishes one signal per observed change into a coalescing hub
(`WorkbenchAwsStreamSignalHub`, injected as `WorkbenchGatewayOptions.awsStreamSignals`):
a stream subscriber holds one pending slot, so signals arriving before its refresh
finishes are counted in `signal.coalesced` instead of queueing, and the next refresh of
the `GET /workbench/aws/connectors/stream` digest observes the latest state. The
`intervalMs` poll stays as the fallback when no signal arrives, a watcher that cannot
start (missing or blocked path) leaves the stream polling, and a signal never writes a
frame unless the 16-hex digest actually moved. Because another process's write is not in
the serving process's in-memory registry or ledger, the Workbench observation now reads
the durable files (`observeAwsConnectorPlaneFiles`): missing or malformed files read as
empty surfaces, a pending approval whose lifetime elapsed reads as `expired`, an approval
stored as claimed-but-unfinished stays `approved` instead of being settled as
interrupted, and the stored audit chain is verified read-only. The observation sees the
latest committed connectors, approvals and audit chain from any writer on the shared data
directory. Writes themselves remain single-process last-writer-wins; concurrent writers
are not merged.

GCP connectors, REST drivers and data-plane routes (D-N15j) give the GCP extension
the same connector-plane shape as AWS without adding a GCP SDK dependency. Connectors
register against a closed per-kind location grammar with a `gcp://<name>` credential
reference and a priority; `POST /admin/gcp/connectors/resolve` picks the winner of a
kind and answers `409 E_TIE_BROKEN` when the top priority is tied. A server started with
`NovaServerOptions.gcp` can point the drivers at an emulator or local endpoint
(`endpoint`), change the request timeout and inject a `GcpTokenSource` whose bearer
token is sent to the upstream REST API; tokens are never stored in configuration or on
disk. The drivers call BigQuery (`queries`, `insertAll`), Cloud Storage (`download`,
bucket listing, `upload/storage/v1` media upload) and Pub/Sub (`publish`,
`subscriptions/{id}:pull`) over Node's built-in `fetch`, map upstream non-2xx responses,
transport failures, timeouts and malformed payloads to retryable
`502 E_GCP_CONNECTOR_FAILED`, and expose `GET /gcp/connectors/{id}/health` as a
`200 {ok, capabilities, message}` probe. Registrations persist atomically in
`gcp-connectors.json` under the data directory; second-party extensions can wrap the
credential chain or override any kind's driver through
`defineGcpExtension({credentials, overrides})`.

The DVS connector data plane (D-N15k) turns the deterministic virtualization registry
into a callable read/write plane without adding a driver SDK. `POST
/control/connectors/{id}/health`, `pull` and `push` dispatch through a port-based driver
table; the built-in `novadb` driver talks to a peer NovaDB node over HTTP using its
`/capabilities` probe and paginated `/tables/{table}/items` reads, mapping stored items
into `key, value, version, lsn` columns with a `{groupId:'novadb', lsn}` watermark and a
SHA-256 replay digest over canonical JSON. Pull decisions are deterministic
(`dec-<16 hex>`) and observable through `GET /control/decisions[/{id}]`; `GET
/control/usage` counts pulls and refusals; connector listings redact locations and
credential references. Push on the read-only `novadb` kind answers `409
E_CAPABILITY_UNSUPPORTED`. A server started with `NovaServerOptions.virtualization` can
override drivers (`drivers`), inject a `tokenSource` that adds `Authorization: Bearer`
to peer calls, or change `requestTimeoutMs` (default 5000 ms). Peer non-2xx answers map
to retryable `502 E_PEER_REFUSED`, malformed peer payloads to retryable `502
E_PEER_PROTOCOL`, and transport/timeout/token failures to retryable `502
E_CONNECTOR_UNREACHABLE`. Registry, usage and decisions are in-memory per process;
`postgres`, `mysql`, `duckdb`, `trino`, `aws-s3` and `gcp-gcs` drivers still require
injection.

Connector lifecycle and DVS arbitration alignment (D-N15l) add update and removal to
the GCP, AWS and DVS connector registries without changing their registration grammars.
`PUT /admin/connectors/{id}`, `PUT /admin/gcp/connectors/{id}` and `PUT
/control/connectors/{id}` replace a connector under its existing id: the body carries the
full closed registration schema, its optional `id` must equal the route id, and the
registration is re-validated before the registry replaces it and fires its persistence
callback, answering `404` for an absent id (`E_AWS_CONNECTOR_NOT_FOUND`,
`E_GCP_CONNECTOR_NOT_FOUND`, `E_CONNECTOR_UNKNOWN`) and `422` for malformed bodies. The
matching `DELETE` routes remove the connector, answer `{id, removed: true}` and persist
the shortened snapshot on the node host. The DVS registry now follows the virtualization
plan: `POST /control/connectors/resolve` rejects a tied top priority with `409
E_TIE_BROKEN` instead of picking the first id, and the first successful resolve freezes
the registry so later `POST`, `PUT` or `DELETE` mutations answer `409 E_REGISTRY_FROZEN`
while reads and the data plane keep working. Updates and removals are last-write-wins and
require no approval.

Connector mutation audit chains and durable DVS state (D-N15m) make connector lifecycle
changes attributable and verify that unchanged history was not rewritten. Every accepted
`POST`/`PUT`/`DELETE` mutation on the GCP and DVS connector registries appends a
hash-chained entry to an in-memory bounded log (at most 512 entries, oldest entries
trimmed into a `{seq, hash}` head anchor) that carries `action`
(`register`/`update`/`remove`), `connectorId`, `connectorKind`, a SHA-256 canonical
digest of the stored registration and the previous entry hash. `GET
/admin/gcp/connectors/audit` and `GET /control/connectors/audit` page the chain with the
closed parameters `action`, `connectorId`, `after`, `limit` and `format`, and
`.../audit/verify` recomputes the chain and reports `{valid, checked, head, anchor,
brokenAt, reason}`; a snapshot whose audit section is missing or malformed verifies
invalid. Snapshots are forward-compatible: GCP schema 2 carries `audit` and still loads
schema-1 snapshots with `intact: false`, while the DVS registry now persists `{schema: 1,
frozen, connectors, audit}` so connectors and the freeze flag survive restarts through
`DvsConnectorRegistryStore` (`dvs-connectors.json`) and an injected
`connectorPersistence` option. Both node stores also append every newly written entry to
an immutable JSONL archive (`gcp-connector-audit.jsonl`, `dvs-connector-audit.jsonl`,
mode `0600`) and atomically write a head anchor file beside it, skipping already
archived sequence numbers on restart.

Connector mutation audit parity for AWS (D-N15n) closes the remaining gap so all three
connector registries record attributable, verifiable history. Every accepted
`POST`/`PUT`/`DELETE` on the AWS connector registry appends a hash-chained entry
(`seq`, `at`, `action`, `connectorId`, `connectorKind`, SHA-256 canonical `digest` of the
stored registration including its approval policy, `prev`, `hash`) bounded at 512 entries
with a `{seq, hash}` anchor for trimmed history. `GET /admin/connectors/audit` pages the
chain with the closed parameters `action`, `connectorId`, `after`, `limit` and `format`
(`format=jsonl` downloads `aws-connector-audit.jsonl` as `application/x-ndjson`), and
`GET /admin/connectors/audit/verify` recomputes it as `{valid, checked, head, anchor,
brokenAt, reason}`, reporting gaps, broken links, digest mismatches or a missing or
malformed stored log as invalid; unknown or malformed query values answer `422
E_AWS_BAD_CONNECTORS`. The persisted snapshot moves to schema 2 `{schema, connectors,
audit}` while schema 1 snapshots still load with `intact: false`, and
`AwsConnectorRegistryStore` appends new entries to an immutable `aws-connector-audit.jsonl`
archive with an atomically written `aws-connector-audit.anchor.json` head anchor beside
`aws-connectors.json`. Audit logs remain append-only client-side evidence rather than
signed or server-enforced WORM storage, and connector mutation still requires no approval.

DVS pull approvals (D-N15o) add a human-in-the-loop gate in front of connector pulls. A
registration with `pullApproval: 'required'` captures optional `pullApprovalQuorum`
(`1`-`5`), `pullApprovalApprovers` (`1`-`64` unique principals) and `pullApprovalTtlMs`
(`1000`-`86400000`); those three fields are rejected (`422 E_VIRTUALIZATION_BAD_REQUEST`)
unless the policy is `required`, and quorum cannot exceed the allowlist size.
`POST /control/connectors/{id}/pull` on such a connector without the
`x-novadb-dvs-pull-approval` header records a pending approval (`dvspull-<n>`) for the
requesting principal (resolved from `x-novadb-principal`, `x-nova-principal` or a Bearer
token, defaulting to `root@platform`), connector and table, accepts an optional `reason`,
and answers `202 {approval}` without touching the driver. Distinct principals approve
the record through `POST /control/pull-approvals/{approvalId}/approve` until its quorum
is reached; the requester is refused (`403 E_DVS_PULL_APPROVAL_FORBIDDEN`), as is any
principal outside the effective allowlist, while a second approval by the same principal
answers `409 E_DVS_PULL_APPROVAL_CONFLICT`, an expired record answers `410
E_DVS_PULL_APPROVAL_EXPIRED`, and a decision on a record that is no longer pending
answers `409` as well. The requester may `reject` or `withdraw`; only the requester can
redeem an approved record, and only once, for the same connector and table, through the
pull header, which returns the rows with an `approvalId` field. Approvals expire at
`expiresAt` (pending records record `decidedAt = expiresAt`), listings page newest first
with `state`, `connectorId`, `table`, `limit` and `offset`, and an approval is evicted
only when the 128-record ledger is full and a terminal record exists (`409
E_DVS_PULL_APPROVAL_LIMIT` otherwise). Every transition appends a SHA-256 hash-chained
entry (`seq`, `at`, `approvalId`, `connectorId`, `connectorKind`, `table`, `event`,
`state`, `actor`, `reason`, `prev`, `hash`) to a 512-entry bounded audit log with a
`{seq, hash}` trimmed-prefix anchor; `GET /control/pull-approvals/audit` pages it
(`approvalId`, `event`, `connectorId`, `after`, `limit`, `format=json|jsonl`) and `GET
/control/pull-approvals/audit/verify` returns `{valid, checked, head, anchor, brokenAt,
reason}`, reporting a stored log that was missing or malformed as invalid. The node host
persists approvals atomically in `dvs-pull-approvals.json` through
`DvsPullApprovalStore` and appends new audit entries to the immutable
`dvs-pull-approval-audit.jsonl` archive with a `dvs-pull-approval-audit.anchor.json`
head anchor, so pending and decided approvals survive restarts. Approvals are node-local
(no notification or external approval system), `pullApproval` is not enforced on the AWS
or GCP connector extensions, and DVS usage counters and pull decisions remain
process-local.

Workbench DVS connector and pull approval observability (D-N15p) adds a view of the DVS
connector plane next to the AWS panel. The composition root projects the durable
`dvs-connectors.json` and `dvs-pull-approvals.json` snapshots through
`WorkbenchGatewayOptions.dvsConnectorPlane`; the Workbench extension never imports the
DVS extension package, connector `location` and non-null `credentialsRef` arrive
redacted as `[redacted]` exactly like `GET /control/connectors`, and pull approvals
expose their public record only. Without a configured DVS gateway both routes answer
`available: false` with empty collections, and a pending approval whose lifetime elapsed
reads as `expired` against the observing clock.

| Route | Behavior |
|---|---|
| `GET /workbench/dvs/connectors` | No query parameters (any key answers `400 E_VALIDATION_FAILED`). Returns `{available, connectors, connectorAudit, audit}` where each connector carries `{id, kind, location, credentialsRef, priority, pullApproval, pullApprovalQuorum, pullApprovalApprovers, pullApprovalTtlMs, capabilities}` sorted by kind, priority descending then id, and both audit summaries carry `{entries, head, anchor, valid}` with `{seq, hash}` chain links (the connector mutation chain and the pull approval chain) |
| `GET /workbench/dvs/pull-approvals` | Closed query keys `state` (`pending`, `approved`, `rejected`, `withdrawn`, `consumed`, `expired`), `connectorId` (non-empty, at most 64 characters), `table` (non-empty, at most 128 characters) and `limit` (`1`-`128`, default `50`); unknown keys answer `400 E_VALIDATION_FAILED` and bad values `422 E_VIEW_BAD_INPUT`. Returns `{available, approvals, counts}` where `approvals` is the newest matching projection (`approvalId`, `connectorId`, `connectorKind`, `table`, `requestedBy`, `requestedAt`, `expiresAt`, `quorum`, `approvers`, `reason`, `decisionReason`, `state`, `approvals`, `decidedBy`, `decidedAt`, `consumedAt`, `history`) and `counts` counts every state plus `total` across the connector and table scope, ignoring the `state` filter |

Inline DVS pull approval decisions use the same host-control pattern as AWS push
approvals: the composition root injects `WorkbenchGatewayOptions.dvsPullApprovalControl`,
backed by the live pull approval ledger, and optionally `dvsPullApprovalRoles` to gate
both routes.

| Route | Behavior |
|---|---|
| `POST /workbench/dvs/pull-approvals/{approvalId}/approve` | No query keys (any key answers `400 E_VALIDATION_FAILED`). Optional closed body `{reason?}` (a trimmed string of at most 512 characters; extra keys or bad values answer `422 E_VIEW_BAD_INPUT`). Requires one of `dvsPullApprovalRoles` when configured (`403 E_VIEW_FORBIDDEN` otherwise) and a configured host control (`503 E_VIEW_BACKEND_UNAVAILABLE` otherwise). Approves through the pull approval ledger with the request principal as the deciding actor and returns `{approval}`; ledger errors keep their status (`403` self-approval or allowlist refusal, `404` unknown id, `409` state conflict, `410` expired) |
| `POST /workbench/dvs/pull-approvals/{approvalId}/reject` | Same query, body and role rules; rejects through the ledger and returns `{approval}` |

The reference page at `/workbench/ui/` adds a **DVS connectors** panel that loads both
routes when opened, on **Refresh DVS connectors**, on filter changes and every five
seconds while the page is open. It lists registered connectors with their pull approval
policy and capabilities, renders pull approvals with a state filter, outcome and
history column, draws a per-state distribution bar, shows both audit chains
(`Pull approval audit: ...` and `Connector audit: ...`), and adds **Approve** and
**Reject** buttons on `pending` rows with a shared **Decision note (optional)** input.
The panel has no push stream and relies on the periodic refresh.

Workbench GCP connector observability (D-N15q) adds a third connector panel next to the
AWS and DVS panels. The composition root projects the durable `gcp-connectors.json`
snapshot through `WorkbenchGatewayOptions.gcpConnectorPlane`; the Workbench extension
never imports the GCP extension package, connector `location` and `credentialsRef`
arrive redacted as `[redacted]`, and retained connector mutation entries expose
`{seq, at, action, connectorId, connectorKind, digest, hash}` without the chain `prev`
link. Without the GCP extension both routes answer `available: false` with empty
collections, and a snapshot whose audit log is missing or malformed still projects its
connectors with `valid: false`.

| Route | Behavior |
|---|---|
| `GET /workbench/gcp/connectors` | No query parameters (any key answers `400 E_VALIDATION_FAILED`). Returns `{available, connectors, connectorAudit}` where each connector carries `{id, kind, location, credentialsRef, priority, capabilities}` sorted by kind, priority descending then id, and `connectorAudit` carries `{entries, head, anchor, valid}` with `{seq, hash}` chain links |
| `GET /workbench/gcp/connector-audit` | Closed query keys `action` (`register`, `update`, `remove`), `connectorId` (GCP connector id grammar, at most 64 characters), `after` (non-negative integer cursor; only entries strictly newer than it) and `limit` (`1`-`128`, default `50`); unknown keys answer `400 E_VALIDATION_FAILED` and bad values `422 E_VIEW_BAD_INPUT`. Returns `{available, entries, matched, nextAfter}` where `entries` are ascending `{seq, at, action, connectorId, connectorKind, digest, hash}` records, `matched` counts matches past the cursor and `nextAfter` is the last returned sequence while more matches remain |

The reference page at `/workbench/ui/` adds a **GCP connectors** panel that loads both
routes when opened, on **Refresh GCP connectors**, on action filter changes and every
five seconds while the page is open. It lists registered connectors with capabilities,
renders connector change history newest first with an action filter and a digest prefix,
and shows the connector audit chain summary (`Connector audit: ...`). The panel has no
push stream, health probe or connector mutation control; connector changes still go
through `POST`, `PUT` and `DELETE /admin/gcp/connectors*`.

Workbench AWS and DVS connector change history (D-N15r) closes the D-N15q gap where only
the GCP panel had connector change history entries: the AWS and DVS panels now page the
same hash-chained connector mutation history through two analogous routes. Both routes
share GCP's closed query surface and answer `{available, entries, matched, nextAfter}`
with ascending `{seq, at, action, connectorId, connectorKind, digest, hash}` records that
drop the chain `prev` link; the AWS connector listing additionally exposes
`connectorAudit` (`{entries, head, anchor, valid}` with `{seq, hash}` links) beside its
existing push-approval `audit` summary, and the DVS connector listing keeps its existing
`connectorAudit` summary. Without the matching extension both routes answer
`available: false` with an empty page.

| Route | Behavior |
|---|---|
| `GET /workbench/aws/connector-audit` | Closed query keys `action` (`register`, `update`, `remove`), `connectorId` (non-empty, at most 64 characters), `after` (non-negative integer cursor; only entries strictly newer than it) and `limit` (`1`-`128`, default `50`); unknown keys answer `400 E_VALIDATION_FAILED` and bad values `422 E_VIEW_BAD_INPUT`. Returns `{available, entries, matched, nextAfter}` where `matched` counts matches past the cursor and `nextAfter` is the last returned sequence while more matches remain |
| `GET /workbench/dvs/connector-audit` | Identical closed query surface and response shape for the DVS connector registry audit chain; entries are the retained `register`, `update` and `remove` mutations in ascending sequence order without the chain `prev` link |

The reference page at `/workbench/ui/` now renders connector change history on all three
connector panels: the **AWS connectors** and **DVS connectors** panels gain an **Audit
action** select, a `Connector audit: ...` chain summary on the AWS panel, and a
newest-first **Connector change history** table with six columns (Sequence, Recorded at,
Action, Connector, Kind, Digest prefix) through the shared `renderConnectorAuditRows`
helper also used by the GCP panel. The AWS panel refreshes through its live stream and
the DVS panel every five seconds; the change history routes have no push stream, audit
export or verification route, and connector mutations still happen outside the Workbench.

Workbench GCP connector health probes and credential descriptor view (D-N15s) close the two
D-N15q gaps where the GCP panel had no health probe and no read-only credential chain view.
The GCP extension now persists the non-secret credential config through
`GcpGatewayOptions.credentialPersistence` (`gcp-credentials.json`, `0600` atomic writes) and
exposes `probeHealth(id)` on the gateway. Stored descriptors accept only the closed
`{provider, expireAfterMs}` schema; a file that is malformed or carries any secret field
falls back to the default chain. The composition root projects the descriptor through
`gcpConnectorPlane` and a health probe through `gcpConnectorHealthProbe`, so the Workbench
extension still never imports the GCP extension package.

| Route | Behavior |
|---|---|
| `GET /workbench/gcp/credentials` | No query parameters (any key answers `400 E_VALIDATION_FAILED`). Returns `{available, credentials}` where `credentials` is `{chain, provider, source, expireAfterMs, secretsInConfig}` (`source` is `default-chain` or `configured`, `secretsInConfig` is always `false`); without the GCP extension answers `{available: false, credentials: null}` |
| `GET /workbench/gcp/connectors/{id}/health` | No query parameters (any key answers `400 E_VALIDATION_FAILED`); an id outside the GCP connector id grammar answers `422 E_VIEW_BAD_INPUT`. Probes one registered connector through its live driver and returns `{id, ok, capabilities, message}`; unknown ids answer `404 E_GCP_CONNECTOR_NOT_FOUND`, and without a configured probe the route answers `503 E_VIEW_BACKEND_UNAVAILABLE` |

The reference page's **GCP connectors** panel now shows a read-only `Credentials: ...` line
and a seventh **Health** column with a **Probe** button per connector. Probing calls the
health route on demand and reports `Healthy` or `Unhealthy: <message>` in the row; the last
result per connector stays visible across periodic refreshes while the page is open.

DVS data-plane usage and decision persistence and Workbench observability (D-N15t) close the
remaining DVS gap where usage counters and pull decisions lived only in process memory and
were invisible in the Workbench. `createConnectorDataPlane` now accepts `snapshot` and
`onChange`, restores a schema-1 `{schema, usage, decisions}` snapshot through
`parseDvsDataPlaneSnapshot`, saves after every accepted state change (pull counters,
decision records and refusals) and exposes `snapshot()`. Usage stays sorted by connector id
and bounded at `MAX_DVS_USAGE_CONNECTORS` (256); decisions stay newest-first and bounded at
`MAX_DVS_DECISIONS` (500). Malformed containers read as empty state and malformed entries
are skipped individually. The DVS gateway forwards a `dataPlanePersistence` port, and the
node composition root persists it in `dvs-data-plane.json` (atomic `0600` writes) through
`DvsDataPlaneStore` unless the caller injects its own port.

| Route | Behavior |
|---|---|
| `GET /workbench/dvs/usage` | No query parameters (any key answers `400 E_VALIDATION_FAILED`). Returns `{available, usage}` where each entry is `{connectorId, pull, refusals, lastDecisionId}` sorted by connector id and bounded at 64; without the DVS extension answers `{available: false, usage: []}` |
| `GET /workbench/dvs/decisions` | Closed query keys `connectorId` (non-empty, up to 64 characters) and `limit` (`1..128`, default 50); unknown keys answer `400 E_VALIDATION_FAILED` and malformed values `422 E_VIEW_BAD_INPUT`. Returns `{available, decisions, matched}` where decisions are newest-first `{decisionId, operation, connectorId, kind, table, priority}` and `matched` counts every matching decision before the limit; without the DVS extension answers `{available: false, decisions: [], matched: 0}` |

The reference page's **DVS connectors** panel now shows a `Data plane: <pulls> pulls,
<refusals> refusals across <connectors> connectors | <shown> of <matched> decisions shown`
summary, a four-column **Data-plane usage** table (`Connector`, `Pulls`, `Refusals`, `Last
decision`) and a five-column **Recent pull decisions** table (`Decision`, `Connector`,
`Kind`, `Table`, `Priority`), both refreshed with the panel's five-second poll.

AWS push-approval audit archive and cross-process archive verification (D-N15u) complete the
immutable archive coverage: every connector and approval audit chain the node writes now has
an append-only JSONL archive and a head anchor. `AwsConnectorPushApprovalStore` appends each
new push approval audit entry to `aws-push-approval-audit.jsonl` (mode `0600`) and atomically
writes the `{schema: 1, seq, hash}` head anchor to `aws-push-approval-audit.anchor.json` next
to `aws-connector-approvals.json`; `archiveFilePath` and `anchorFilePath` override those
paths and either may be `null` to disable the archive. Archived lines are the complete audit
entries (`seq`, `at`, `approvalId`, `connectorId`, `connectorKind`, `event`, `state`,
`actor`, `reason`, `prev`, `digest`), entries already archived are never rewritten and a
snapshot write that fails never advances the archive. `ConnectorAuditArchive` now takes a
mandatory `digestOf` accessor so chains whose digest field is named `digest` reuse the same
archive implementation.

`novadb verify-audit --data-dir <path>` (or `NOVADB_DATA_DIR`) verifies all five archives
from a separate process without starting a server and prints one JSON report to stdout.
Exit code `0` means every archive verified, `1` means at least one archive is invalid and
`2` reports a usage error on stderr.

| Chain | Archive and anchor files | Entry digest rule |
|---|---|---|
| `aws-connector-audit` | `aws-connector-audit.jsonl`, `aws-connector-audit.anchor.json` | `hash` over the canonical JSON of the entry without `hash` |
| `gcp-connector-audit` | `gcp-connector-audit.jsonl`, `gcp-connector-audit.anchor.json` | same rule recomputed by the GCP extension hash |
| `dvs-connector-audit` | `dvs-connector-audit.jsonl`, `dvs-connector-audit.anchor.json` | same rule recomputed by the DVS extension hash |
| `dvs-pull-approval-audit` | `dvs-pull-approval-audit.jsonl`, `dvs-pull-approval-audit.anchor.json` | same rule recomputed by the DVS pull approval hash |
| `aws-push-approval-audit` | `aws-push-approval-audit.jsonl`, `aws-push-approval-audit.anchor.json` | `digest` over the fixed ten-field JSON array of the entry |

Each archive is verified independently from the genesis digest (64 zeros): sequence numbers
must start at 1 and stay contiguous, every `prev` must equal the previous recomputed digest,
every stored digest must equal the recomputed digest and the archive head must equal the
stored anchor. The report shape is:

```json
{
  "dataDir": "/var/lib/novadb",
  "ok": true,
  "verified": 5,
  "invalid": 0,
  "archives": [
    {
      "chain": "aws-push-approval-audit",
      "archiveFile": "aws-push-approval-audit.jsonl",
      "anchorFile": "aws-push-approval-audit.anchor.json",
      "present": true,
      "valid": true,
      "checked": 6,
      "head": { "seq": 6, "hash": "..." },
      "anchor": { "seq": 6, "hash": "..." },
      "brokenAt": null,
      "reason": null
    }
  ]
}
```

`checked` counts the entries whose chain verified before any break and `brokenAt` names the
first sequence that failed when it is known. `reason` is one of `malformed archive entry at
line <n>`, `archive sequence gap`, `previous digest mismatch`, `digest mismatch`, `anchor
file is malformed`, `anchor is missing`, `anchor sequence mismatch`, `anchor digest
mismatch`, `anchor present without archive entry` or `archive is unreadable`. An absent
archive with an absent anchor verifies trivially (`present: false`, `valid: true`), while an
anchor without any archived entry, an empty archive with an anchor, or an archive path that
cannot be read is invalid. The verifier only reads files: it never appends, repairs or
rewrites an archive, and no HTTP route exposes it.

Push approval groups (D-N15v) let operators name reusable approver sets instead of
repeating principals on every connector or approval. `aws.pushApprovalGroups` registers up
to 16 named groups at startup: each entry is exactly `{name, members}` where `name`
matches `^[a-z][a-z0-9-]{0,31}$` and is unique and `members` holds `1`-`64` unique
non-empty principals of at most 256 characters; any other field or shape answers a
configuration error. A group is a policy binding, not a credential: an approval that names
it accepts any member of the group (or of any other named group) as a deciding principal.

`POST /admin/connectors` accepts an optional `approvalGroups` field beside `approval`,
`approvalQuorum`, `approvalApprovers` and `approvalTtlMs`: an array of `1`-`16` unique
registered group names, allowed only when `approval` is `required` (otherwise
`422 E_AWS_BAD_CONNECTORS`). Omitting it keeps `null`, meaning the approval names no
groups, and `GET /admin/connectors` echoes it on every connector. The connector snapshot
moves to schema 3; schema 1 and 2 snapshots load with `approvalGroups: null`.

When a gated push is requested, the connector's `approvalGroups` are stored on the
approval record. The effective allowlist of an approval is the explicit approvers followed
by the deduplicated members of every named group: the explicit base is the connector's
`approvalApprovers` when it overrides the node allowlist, otherwise `aws.pushApprovers`,
and `aws.pushApprovers` is itself the base when the approval carries no overrides. A group
name that is not registered answers `422 E_AWS_BAD_APPROVAL` with the offending name in
`context.group`, a quorum larger than the merged allowlist size is rejected the same way
(with `422` at request time when a malformed override is detected), an empty merged
allowlist keeps the "any principal" behavior, a principal listed both explicitly and
through a group is counted once towards the quorum, and self-approval stays forbidden. A
group deleted from the registry after an approval was requested contributes zero members on
restart while the rest of the approval stays intact. The approval ledger snapshot moves to
schema 6, adding the record `groups` field (`null` when the approval names no groups);
schema 1 to 5 snapshots load with `groups: null`, and schema 6 skips a record whose
`groups` is neither `null` nor a non-empty array of valid group names.

The Workbench connector projection adds `approvalGroups` (`null` or the group names) to
every connector and `groups` to every push approval; the **Registered connectors** table's
**Policy** text appends `groups <name>, ...` after the approver count, and the **Push
approvals** table gains a **Groups** column (14 columns) rendering the group names or `-`.

| Route | Behavior |
|---|---|
| `POST /aws/push-approvals/{approvalId}/approve` | A member of any group named by the approval (or an explicit allowlisted principal) may approve; principals in neither answer `403 E_AWS_APPROVAL_FORBIDDEN`; quorum counts distinct effective approvers |
| `POST /aws/push-approvals/{approvalId}/reject` | Same effective allowlist; a member of a named group may reject the approval |
| `POST /admin/connectors` | Optional `approvalGroups` (registered group names, `approval: "required"` only); unknown or malformed names answer `422 E_AWS_BAD_CONNECTORS` |

GCP health probe history and credential binding views (D-N15w) make GCP connector health
observable over time and show how connectors bind to credential references. Every
successful or failed `/gcp/connectors/{id}/health` probe (and every Workbench health
probe, which calls the same gateway method) records `{at, connectorId, connectorKind, ok,
latencyMs, message}`; the node host writes `<dataDir>/gcp-health-probes.json` (schema 1,
mode `0600`) through `GcpGatewayOptions.healthHistoryPersistence`. The history keeps at
most 64 probes, stamps `at` at completion, measures `latencyMs` with the gateway clock
(`GcpGatewayOptions.now`, default wall clock), clamps failure messages to 512 characters
and drops the oldest record first. Stored snapshots are untrusted input: records that are
not a complete probe (unknown connector kind, malformed id, negative or out-of-range
latency, message longer than 512 characters) are skipped and anything that is not a
schema 1 `{schema, probes}` document restores an empty history.

`GET /admin/gcp/connectors/health-history` pages that history newest first with closed
query parameters `connectorId` (connector id grammar) and `limit` (`1`-`200`, default
`20`); unknown keys or malformed values answer `422 E_GCP_BAD_CONNECTORS`, and the answer
is `{history: {probes, matched}}` where `matched` counts every retained matching probe.

The Workbench adds two read-only views beside the existing GCP panels.
`GET /workbench/gcp/credentials` keeps its descriptor answer and adds `bindings`, one row
per credential reference grouping the connectors that share it; references stay redacted,
so the Workbench labels the default reference `default` and any other reference
`named-<n>` in lexicographic order, and every row carries the provider and source of the
node credential descriptor. `GET /workbench/gcp/connector-health-history` returns the
projected probes newest first with closed query keys `connectorId` and `limit`
(`1`-`128`, default `20`; unknown keys answer `400 E_VALIDATION_FAILED`, bad values `422
E_VIEW_BAD_INPUT`) and answers `{available: false, probes: [], matched: 0}` when the GCP
extension is disabled. The reference page adds a five-column **Credential bindings**
table (`Binding`, `Kind`, `Connectors`, `Provider`, `Source`) and a six-column **Health
probe history** table (`Probed at`, `Connector`, `Kind`, `Result`, `Latency (ms)`,
`Message`) that refreshes after each on-demand probe and on the existing five-second
poll.

| Route | Behavior |
|---|---|
| `GET /admin/gcp/connectors/health-history` | Closed query keys `connectorId` and `limit` (`1`-`200`, default `20`); unknown keys or malformed values answer `422 E_GCP_BAD_CONNECTORS`; answers `{history: {probes, matched}}` newest first |
| `GET /gcp/connectors/{id}/health` | Probes the connector driver and appends one probe record (including failures, which still answer `200` with `ok: false`) |
| `GET /workbench/gcp/credentials` | Adds `bindings` (redacted `default` / `named-<n>` groups with provider and source) to the credential descriptor answer |
| `GET /workbench/gcp/connector-health-history` | Closed query keys `connectorId` and `limit` (`1`-`128`, default `20`); answers `{available, probes, matched}` newest first, or `{available: false, probes: [], matched: 0}` without the GCP extension |

Audit archive verification views (D-N15x) make the offline `novadb verify-audit` report
available to Workbench operators without node-shell access. `GET /workbench/audit-archives`
re-runs the same verification on every request over the node data directory and answers
`{available, ok, verified, invalid, archives}`; each archive entry carries `{chain,
archiveFile, anchorFile, present, valid, checked, head, anchor, brokenAt, reason}`. The
absolute data directory path is never returned, the route accepts no query parameters (any
query key answers `400 E_VALIDATION_FAILED`), and without a host reader the route answers
`{available: false, ok: false, verified: 0, invalid: 0, archives: []}`. The reference page
adds an **Audit archives** section with a **Refresh audit archives** button, an eight-column
table (**Chain**, **Archive**, **State**, **Checked**, **Head**, **Anchor**, **Broken at**,
**Reason**) whose state reads `Verified`, `Absent` or `Invalid`, and a ten-second background
poll; nothing in the view modifies archive files.

| Route | Behavior |
|---|---|
| `GET /workbench/audit-archives` | Accepts no query parameters (`400 E_VALIDATION_FAILED`); verifies all five audit archives on each read and answers `{available, ok, verified, invalid, archives}` with `head`/`anchor` as `{seq, hash}` and `brokenAt`/`reason` for the first failing entry |

DVS connector tenant scopes and the pull approval policy matrix (D-N15y) close the two
virtualization gaps where every tenant could list, resolve, pull and mutate every connector
and where pull approval could only be set per connector. Connector registrations gain the
closed optional `tenant` field (`*` default, or a tenant name); the registry filters
`list` and `resolve` by the request tenant, resolution of a kind that exists only for
another tenant answers `403 E_DVS_TENANT_FORBIDDEN`, and the gateway enforces the same
scope on health, pull, push, update, remove and policy reads before touching any driver.
The schema-1 registry snapshot keeps its shape: a stored registration without `tenant`
restores as `*`. `createVirtualizationGateway` accepts `policyMatrix`, validated at
creation (`422 E_VIRTUALIZATION_BAD_REQUEST`): at most 64 rules with the closed fields
`tenant` and `kind` (`*` wildcard or a tenant name / connector kind) plus the pull
approval policy fields. Matching prefers `(tenant, kind)` over `(tenant, *)` over
`(*, kind)` over `(*, *)`, so a tenant rule can shadow a broader kind rule. Policy layers
only tighten: `pullApproval: 'required'` from the connector or the matched rule is kept,
the effective quorum is the larger value, the lifetime the shorter value and the allowlist
the intersection; disjoint allowlists or an effective quorum that exceeds the effective
allowlist answer `409 E_DVS_POLICY_CONFLICT` instead of silently selecting one layer. The
pull route drives the approval flow from that effective policy, and
`GET /control/policy-matrix` and `GET /control/connectors/{id}/policy` expose the matrix
and the resolved policy without query parameters. Honest remaining: the Workbench DVS
panel does not yet display tenant scopes or policy rules, the matrix is node
configuration rather than a persisted audited resource, and the full tenancy vocabulary of
the virtualization plan (roles, conditions, masking, suspended tenants) is still not wired.

Workbench extension controls and live observation stream (D-N6bl) close the two
D-N6bk gaps: operators can decide approvals from the Workbench panel and receive pushed
observation snapshots. The Workbench extension still never imports the node package:
the composition root injects `WorkbenchGatewayOptions.extensionControl`, an
`approve`/`reject` port backed by the node lifecycle surface. Without a lifecycle
surface both routes answer `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE`.

| Route | Behavior |
|---|---|
| `POST /workbench/extensions/approvals/{approvalId}/approve` | Closed body `{decidedBy?, reason?}` (`decidedBy` non-empty string up to 128 characters, `reason` up to 1024; extra keys or bad values answer `400 E_VALIDATION_FAILED`). Replays the pending action through the lifecycle surface with the request principal as the deciding actor and returns `{approval, snapshot}`, `{approval, rollout}` or `{approval}` alone when a multi-approval quorum is not yet met; unknown ids answer `404 E_NOT_FOUND`, a repeated actor answers `409 E_EXTENSION_APPROVAL_DUPLICATE`, an unlisted or self-approving actor answers `403 E_EXTENSION_APPROVAL_FORBIDDEN` and a second decision on the same approval answers `409 E_EXTENSION_APPROVAL_STATE`. Requires `novadb.table:write` |
| `POST /workbench/extensions/approvals/{approvalId}/reject` | Same closed body; marks the approval `rejected` and returns `{approval}` with the request principal as deciding actor and the same `403`/`400` policy. Requires `novadb.table:write` |
| `GET /workbench/extensions/stream` | Closed query keys `limit` `[1, 200]` (default 50), `intervalMs` `[50, 60000]` (default 1000), `timeoutMs` `[1, 120000]` (default 30000) and `maxEvents` `[1, 100]` (default 10); unknown keys answer `400 E_VALIDATION_FAILED` and out-of-range numbers `422 E_VIEW_BAD_INPUT`. An SSE stream: the first frame is `id: 1` with `event: snapshot` and `data: {digest, overview}` (the same `overview` payload as `GET /workbench/extensions`); another snapshot is written only when the SHA-256 digest of the canonical observation changes; the stream ends with `event: closed` and `{reason}` in `max_events`, `timeout` or `source_error`. Stays on `novadb.view:read` |

The reference page at `/workbench/ui/` adds **Approve** and **Reject** buttons to every
pending approval (posting `{decidedBy: "workbench"}` and reloading the panel) and a
**Live updates** toggle (`aria-pressed`) that consumes the stream with streaming
`fetch` and re-renders on every pushed snapshot. The summary line shows pending and
expired approval counts plus the near-due count as `(expired N, near due N)` (D-N6k), a multi-approval record's label prints `[n/m approvals]`
so the progress towards its quorum is visible before the last approval executes it,
a record reminded at least once appends ` [reminded Nx]` (D-N6e), a record escalated to a template appends ` [escalated <template>]` (D-N6f), and once `escalationCount` exceeds one the suffix becomes ` [escalated <template> #N]` (D-N6g), and every pending label appends ` [due in <Ns|Nm|Nh|Nd>]` computed from `deadlineAt` at render time (D-N6j), and a pending label whose remaining time is positive and at most `approvalMetrics.nearDueMs` appends ` [due soon]` with the `.approval-due-soon` class (D-N6k, a pending label whose `nearDueAlarmDeadlineAt` equals its `deadlineAt` appends ` [alarmed]` after ` [due soon]` (D-N6ca), a pending label whose `nearDueAlarmRetryAt` is a number appends ` [alarm retry <attempts>]` after ` [alarmed]` (D-N6cb), a pending label whose `nearDueAlarmSnoozedUntil` is a number appends ` [alarm snoozed]` after that (D-N6cc), and a pending label whose `nearDueAlarmAcknowledgedAt` is a number appends ` [alarm ack]` after that (D-N6cc).
Approval decisions persist to `<dataDir>/extension-approvals.json`
on a server (D-N6bm), the ledger is shared across processes and durably swept by
`POST /control/extensions/lifecycle/approvals/sweep` or the background sweeper
(D-N6by), pending approvals expire after `ttlMs` and are no longer decidable, the
request principal decides through the same governance policy as the control routes
(D-N6bn), and the stream still polls the in-process observation source without a push
bus or `Last-Event-ID` resume.

Durable lifecycle checkpoint display (D-N6d) extends the Workbench extension panel to
restored lifecycle state. After a restart the panel's slot table shows
`<state> (restored)` for every slot restored from `<dataDir>/extension-lifecycle.json`
(and the summary's `events` count includes the restored trail), so an operator sees
that the row is last-known state rather than live process state; the first lifecycle
action on the slot clears the suffix. The overview's `slots` entries carry the
`restored` boolean alongside the existing fields, and `GET /workbench/extensions/slots/{slotId}`
projects the same slot. Restored lifecycle events also feed the activity timeline and
the server histogram without further changes.

Approval reminder display (D-N6e) adds the reminder count to the Workbench approval
trace: `GET /workbench/extensions` and the slot detail project `reminders` and
`lastRemindedAt` on every approval, and a pending approval label appends
` [reminded Nx]` only when at least one reminder was delivered.

Approval escalation display (D-N6f) adds the escalation target to the Workbench
approval trace: `GET /workbench/extensions` and the slot detail project `escalatedAt`
and `escalatedTemplate` on every approval, and an escalated record appends
` [escalated <template>]` to its label between the reminder suffix and the id.

Approval escalation chain display (D-N6g) extends that trace with the level count:
every approval observation now carries `escalationCount` (zero when never escalated,
one after the first escalation), and an approval label appends ` #N` inside
` [escalated <template> #N]` only when the count exceeds one, so single-level
escalations keep the plain suffix.

Workbench extension lease timeline Gantt with activation and retirement timestamps
(D-N6bw) adds a **Lease timeline** section under the Upgrade leases table. Each slot
with a known active or retiring lease renders one row: blue active bars span from
`activeSince` to the render time and amber retiring bars span from `retiringSince` to
it, each carrying a tooltip with the ISO start, slot, version and state. The SVG has an
`Extension lease timeline: N bars across M slots` label, the axis prints the earliest
start and the current end in ISO form, and a live status line reads
`Lease timeline: N bars across M slots.` (singular/plural aware); without timestamps
the section shows `Lease timeline: no lease history.` and `No lease history.`. The bars
were originally a snapshot of current leases only; D-N6c below adds grey history bars
for versions that left the active/retiring pair plus zoom and pan controls.

Lease history, interactive lease and activity timelines and server activity
histograms (D-N6c) make the Workbench timelines interactive and complete the lease
checkpoint record. The lease checkpoint schema is 3: each slot now stores a bounded
`history` of `{version, outcome, since, until}` entries for versions that left the
active/retiring pair (`replaced` on upgrade, rollback and release passes, `retired`
on `retire`), newest 32 kept, `since` taken from the version's observation time or
`null` and `until` from the mutation time. A rollback swap and a retirement that
only drains the retiring version record nothing; history survives reloads, restarts
and later mutations, and schema-1/schema-2 checkpoints still load with an empty
history. The Lease timeline draws grey bars for history entries
(`lease-bar-history lease-bar-<outcome>`) beside blue active and amber retiring
bars, clipped to the window, and gains **Zoom in**, **Zoom out**, **Reset window**,
**Pan left** and **Pan right** controls (zoom levels 1 to 8, pan steps a quarter of
the window, reset returns to the full domain) with a live status line
`Window: <start ISO> to <end ISO> showing N of M bars` (or `Window: no lease bars`).
The activity timeline keeps its zoom controls and adds **Pan left** and **Pan right**
plus a centred zoom window. `GET /workbench/extensions/histogram` serves
epoch-aligned activity buckets (`bucketMs` default 60000, `since`/`until` inclusive,
optional `slotId`, at most 240 buckets) and the panel renders them as an SVG
histogram (`rect.histogram-bar` with tooltips and a status line
`Histogram: N buckets, M entries.`, `Histogram: no activity` or
`No activity histogram.`); a stale response token prevents out-of-order updates and
a failed request shows `Histogram: unavailable`.

Workbench extension audit cursor pagination and durable history browsing (D-N6bv)
replace the single audit tail with bidirectional sequence pages. The durable log
`ExtensionUpgradeAuditLog.page(slotId | null, query)` orders entries by `seq`,
applies slot and inclusive `since`/`until` filters, then walks either backward
from the newest (default, or `before` upper bound) or forward from `after` (with
optional `before` upper bound), returning `total`, `hasOlder`, `hasNewer` and
edge cursors; a page from the control route `GET /control/extensions/{slotId}/audit`
keeps its `audit` shape and adds `page`. `GET /workbench/extensions/audits`
accepts closed `before`/`after` keys beside `limit`, `slotId`, `since` and
`until`, answers `{available, audits, page}`, rejects malformed, unsafe or
inverted cursors with `422 E_VIEW_BAD_INPUT`, and serves the node's durable
page reader when one is injected (falling back to the bounded observation
window). The reference page adds **Newer audits** and **Older audits** buttons
and a `Showing N of M audits (seq A-B).` status line under the Upgrade audit
table: each page holds five entries, slot filtering re-queries the server with
`slotId`, boundary buttons disable from `hasOlder`/`hasNewer`, and live updates
refresh the latest page when the newest observed audit changes without
disturbing a page the operator paged back to.

Workbench extension activity timeline time window and zoom controls (D-N6bu)
narrow timestamped observation collections and make the Activity timeline
interactive. `GET /workbench/extensions`, `/workbench/extensions/events`,
`/workbench/extensions/approvals` and `/workbench/extensions/audits` accept two
more closed query keys, `since` and `until`, each a non-negative safe-integer
epoch millisecond; either may be omitted, both bounds are inclusive, and a
zero-width window selects entries stamped at exactly that instant. A non-numeric,
negative, exponent or unsafe value and `since > until` answer `422
E_VIEW_BAD_INPUT`; unknown query keys still answer `400 E_VALIDATION_FAILED`.
Events are windowed on `timestamp`, approvals on `requestedAt`, and audits on
`timestamp`, after the existing `state`/`slotId` filter and before `limit` keeps
the newest entries. `summary`, `slots`, `rollouts`, `leases` and `releases` are
not narrowed. The Activity timeline heading now has a control group: **Zoom in**,
**Zoom out** and **Reset window** buttons and a live status line reading
`Window: <start ISO> to <end ISO> showing N of M markers` (or `Window: no
activity`). Zoom levels step 1, 2, 4 and 8 around the marker mid-range; only
markers inside the window are drawn, the axis and its time labels show the
window bounds, an empty window draws `No markers in window.`, and the SVG
`aria-label` reports the visible markers across visible lanes. Zoom in disables
at 8, while Zoom out and Reset window disable at zoom 1, when all markers share
one timestamp or when there are no markers; the active zoom survives refresh
and live updates. D-N6c below adds **Pan left** and **Pan right** buttons that
shift the zoomed window by a quarter of its width.

Workbench extension release targets and drift views (D-N6bt) surface the parsed
declarative manifest in the panel. `GET /workbench/extensions` keeps its shape,
and a configured `releases` object now carries `targets` (sorted by slot id:
`{slotId, version, entry, currentVersion}`, where `entry` is resolved against
the manifest directory and `currentVersion` is the active lease version or
`null`) and `targetsValid` (`true` only when the manifest was readable, within
the 65536-character parse limit and accepted by the release watcher's parser;
`false` for unreadable, oversized or invalid manifests, with `targets: []`).
The observation summary adds `releaseTargets` and `releaseDrift` (declared
targets that are not `satisfied`). The reference page renders a Release targets
table under the Release watcher (`Slot`, `Target`, `Current`, `State`, `Entry`)
with states `in sync` (`currentVersion == version`), `pending` (an active
version differs) and `not installed` (`currentVersion` is `null`); it prints
`No release targets.` when no manifest is configured or none are declared and
`Release manifest is not a valid slot declaration.` when `targetsValid` is
`false`.

Workbench extension stream heartbeat, replay buffer and Last-Event-ID delta replay (D-N6bs) harden the same stream. `GET /workbench/extensions/stream` accepts one more closed query key, `heartbeatMs` in `[50, 60000]` (default 15000); unknown keys still answer `400 E_VALIDATION_FAILED` and out-of-range values `422 E_VIEW_BAD_INPUT`. The response carries `x-accel-buffering: no` and, while no frame has been written for `heartbeatMs`, writes `: heartbeat` SSE comment frames that change neither the digest nor the `maxEvents` count and stop when the stream closes or the client disconnects. Each gateway keeps a bounded in-process replay log of sampled observations (16 by default, 64 maximum). When `delta=true` and `Last-Event-ID` names a digest still in that log, the stream first replays the retained changes as chained `delta` frames (each `from` equals the digest the client last rendered, skipping changes that fall outside the visible `limit` slices, counting toward `maxEvents`) before continuing live; an unknown or evicted digest, or `delta=false`, still receives a full `snapshot`. A hidden change outside the visible slices no longer advances the emitted delta baseline, so the next visible delta remains applicable to the digest the client holds instead of forcing a reload.

Workbench extension activity timeline and release manifest body (D-N6br) add a
shared time view and a manifest text preview. `GET /workbench/extensions` keeps
its shape; a configured `releases` object now carries `manifestBody` (`string
| null`) and `manifestTruncated` (`boolean`) read from the manifest path bounded
to 4096 characters, and audit entries are projected in monotonic `seq` order so
`audits` is a stable oldest-to-newest append order. The reference page adds an
Activity timeline chart above the Upgrade audit table (one SVG lane per slot
plus a `node` lane for release events without a slot; lifecycle events,
successful/failed audits and release events use distinct marker classes; the
axis prints ISO start/end labels; empty observations render `No activity
timeline.`) and a Release manifest body `<pre>` preview below the Release
watcher summary (`No manifest body available.` when unreadable or unconfigured,
and a `... (truncated)` suffix when the manifest exceeds the window). Both views
refresh with **Refresh extensions** and live delta merges; the timeline is
decorative summary markup with `role="img"`, while the tables and lists keep
the same facts as text.

Workbench extension upgrade audit, release watcher and rollout progress views (D-N6bq)
make the durable upgrade history and release status visible in the same panel.
`GET /workbench/extensions/audits` accepts a closed `{limit, slotId}` query set
(`limit` defaults to 50 and stays in `[1, 200]`; an empty `slotId` answers
`422 E_VIEW_BAD_INPUT`; an unknown slot answers an empty list), and
`GET /workbench/extensions/slots/{slotId}` now also returns that slot's audit
entries. Each audit entry carries `seq`, `slotId`, `action`, `timestamp`, `ok`,
`errorCode` and the recorded event list (`type`, `timestamp`, `version`), and
the observation summary adds `audits` and `failedAudits`; the observation keeps
at most 20 entries per slot. The reference page adds a Rollout progress list
with confirmed, failed and missing segments and counts, an Upgrade audit table
(`Seq`, `Slot`, `Action`, `Time`, `Result`, `Events`) with a working slot
filter, and a Release watcher summary plus event list with explicit empty
states (`No rollout progress.`, `No upgrade audit entries.`, `No release manifest
configured.`, `No release events.`). Because `audits` is a top-level overview
field, `delta=true` streams carry it like any other field.

Workbench extension observation stream resume and field deltas (D-N6bp) extend the
same route and panel. Event ids are content-addressed SHA-256 digests of the canonical
observation: a `Last-Event-ID` matching the current digest suppresses the first frame
and emits only subsequent changes, a stale valid digest receives a fresh full
`snapshot`, and a malformed marker answers `409 E_RESUME_UNAVAILABLE` before the stream
opens. With `delta=true` each later change is an `event: delta` frame with
`{from, digest, changed, patch}` where `patch` carries only the changed top-level
fields; `selected` arrays such as slots, events or leases are replaced whole rather
than merged element by element, and a change outside the requested `limit` slice
advances the digest without emitting a frame. The stream calls `flushHeaders` after
`writeHead`, so a resume that suppresses its first frame still completes its response
headers immediately. The reference page now renders Rollouts (slot, version, policy,
phase, confirmed, ready, reason), Upgrade leases (slot, active, retiring, revoked) and
a Recent events list (`ISO | slotId | type | version | nodeId`) with explicit empty
rows (`No slots.`, `No rollouts.`, `No upgrade leases.`, `No recent events.`) and
keyboard-focusable table regions. Its **Live updates** mode requests `delta=true`,
applies a delta only when `payload.from` matches the digest it last rendered (otherwise
it reloads the panel through `GET /workbench/extensions`), reconnects in a loop with
`last-event-id` when a stream ends while still enabled, and shows a JSON error
envelope as `code: detail`. The underlying source is still polled in-process at
`intervalMs`, with no push bus, heartbeat comments or cross-tab sharing.

Workbench lifecycle action routes and panel form (D-N6bo) let the panel originate
every extension lifecycle action under the same approval gate and ledger as the
control routes. The Workbench extension still never imports the node package: the
composition root injects `WorkbenchGatewayOptions.extensionLifecycleControl`, a
neutral `act(slotId, action, body, actor?)` port whose action set is the closed
`WORKBENCH_EXTENSION_LIFECYCLE_ACTIONS` tuple. Without an injected control every
route below answers `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE`.

| Route | Behavior |
|---|---|
| `POST /workbench/extensions/slots/{slotId}/install` | Closed body forwarded to the lifecycle surface (at least `version`, optionally `packageName`, `registry`, `entry`); returns `202 {approval}` with the approval record when the gate holds the request or `200 {snapshot}` with the downloaded slot state when it completes. Requires `novadb.table:write` |
| `POST /workbench/extensions/slots/{slotId}/load` | Closed body `{version}`; loads an installed version and returns `202 {approval}` or `200 {snapshot}`. Requires `novadb.table:write` |
| `POST /workbench/extensions/slots/{slotId}/start` | Closed body `{version}`; starts an installed version and returns `202 {approval}` or `200 {snapshot}`. Requires `novadb.table:write` |
| `POST /workbench/extensions/slots/{slotId}/stop` | Closed body `{version}`; stops an active version and returns `202 {approval}` or `200 {snapshot}`. Requires `novadb.table:write` |
| `POST /workbench/extensions/slots/{slotId}/unload` | Closed body `{version}`; unloads an installed version and returns `202 {approval}` or `200 {snapshot}`. Requires `novadb.table:write` |
| `POST /workbench/extensions/slots/{slotId}/restart` | Closed body `{version?}`; restarts the named or current version and returns `202 {approval}` or `200 {snapshot}`. Requires `novadb.table:write` |
| `POST /workbench/extensions/slots/{slotId}/uninstall` | Closed body `{version}`; uninstalls an installed version and returns `202 {approval}` or `200 {snapshot}`. Requires `novadb.table:write` |
| `POST /workbench/extensions/slots/{slotId}/rolling-update` | Closed body `{version, nodes, policy?, packageName?, registry?, entry?}`; runs the rolling upgrade and returns `202 {approval}` or `200 {rollout}`. Requires `novadb.table:write` |

Every action route uses the closed no-query-key rule (unknown query keys answer `400
E_VALIDATION_FAILED`), forwards the authenticated principal as the actor, and
returns the lifecycle surface's own validation, approval, ledger and error responses
verbatim: a pending request creates no registry request until approved, and the
approval can be decided through the Workbench decision routes or the control routes.
Unknown actions and wrong methods do not match the action routes (unknown paths keep
`novadb.view:read`/`404`).

The reference page at `/workbench/ui/` adds a **Run lifecycle action** form under the
Extensions panel: `select#extensions-action-slot` for the seven slot ids,
`select#extensions-action-name` for the eight actions, `input#extensions-action-version`
and `input#extensions-action-nodes` (comma-separated rollout nodes, sent only for
`rolling-update`), committed with **Run action**. A non-empty version is sent as
`version`; an empty version sends `{}` (or only `nodes` for `rolling-update`). On a
`202` the panel reloads and prints `Approval requested: <approval id>.`; on a `200` it
prints `Action <action> on <slot> completed.`; on a refusal it prints `Extensions
action failed.` and shows the error code and detail inline without clearing the form.
The form does not expose `packageName`, `registry`, `entry` or rollout `policy`, so
those fields still require the control routes.

### 9.1 Multi-Raft single-cluster runtime

The cluster profile is delivered by `@agentix-e/novadb-cluster` (`novadb-cluster` CLI for a
single cluster) and exposes a separate HTTP surface plus a deterministic replicated key-value
state machine per consensus group (`1..1024`). Each group runs on the npm-installed
`@agentix-e/db-cluster@3.3.0` base consensus runtime (`RaftGroup`/`RaftAdapter`), durable
per-group `SqliteStorage` (SQLite WAL, `synchronous = FULL`), base chunked snapshot transfer
and base fencing token admission; NovaDB adds the deterministic KV state machine and outcome
ledger, command validation, election NOOP barrier, group routing and the HTTP surface.
A federation extension is attached by
`@agentix-e/novadb-federation` through a factory passed as `ClusterNodeConfig.federation`
(`createFederationExtension(config)`):

| Route | Behavior |
|---|---|
| `GET /capabilities` | Cluster profile capabilities: `cluster`, `multi-raft`, `read-index`, `lease-read`, `snapshots`, `fencing`, `idempotency`, `kv`, plus `mtls` when consensus TLS is configured, `mtls-crl` when that TLS carries a revocation list `federation` when a federation block is configured and `rolling-upgrade` when `upgrade` ports are configured |
| `GET /cluster?include=...` | `groups`, `topology`, `liveness`, `federation`, `capacity` or `all`; `include=federation` echoes `{allow, timeoutMs, quotaPerMinute, remoteKnowsLocalWatermark: false}` from the `federation` block without ever echoing `authToken` |
| `POST /cluster` | `READ_BARRIER` (`201`, optional `consistencyLevel`, `groupId`), `SHUTDOWN` (`204`), `CROSS_GROUP_TX` (`409 E_CROSS_GROUP_ATOMIC_DISABLED`) |
| `POST /barriers` | Read barrier with optional `{consistencyLevel, groupId}`; returns `201` with `barrierId`, `readBarrier: "READ_INDEX"`, `consistencyLevel`, `lsn`, `epoch`, `mode` |
| `GET /control/cluster/groups` | Per-group role, term, leader, replica count and commit index |
| `GET /control/cluster/groups/{groupId}` | Group status, replication cursors and partitioned peer ids |
| `GET /control/cluster/groups/{groupId}/leader` | Leader id, leader Raft port, term and whether this node is partitioned from a majority |
| `GET /control/cluster/replicas` | Local node identity, ports, `transport` (`tcp` or `mtls`), and for TLS nodes `tlsReloads` and `revocation` (`none` or `crl`), plus per-group role summary |
| `POST /control/cluster/checkpoint` | Compact a group's applied prefix into a snapshot; body `{"groupId":"1"}` |
| `POST /control/cluster/partitions` | Inject or clear a bidirectional partition: `{"groupId":"1","nodeIds":["node-2"],"on":true}` |
| `DELETE /control/cluster/partitions/{partitionId}` | Remove one partition record (`{groupId}-{nodeId}`) |
| `POST /control/upgrades` | Validate and start a rolling upgrade plan; returns `{upgrade}`; answers `400 E_VALIDATION_FAILED`, `409 E_UPGRADE_IN_PROGRESS` or `503 E_UPGRADE_UNAVAILABLE` |
| `GET /control/upgrades` | Durable upgrade plans from the cluster upgrade journal: `{upgrades: [{planId, targetVersion, phase, startedAt, recordedAt, eventCount}]}` in first-seen order; empty when the journal is disabled; `503 E_UPGRADE_UNAVAILABLE` without ports |
| `GET /control/upgrades/{planId}` | Live plan status, batches and events, falling back to the durable journal snapshot after a restart; `404 E_NOT_FOUND` for an unknown plan |
| `POST /control/upgrades/{planId}/pause` | Pause at the next batch boundary; returns `{upgrade}` |
| `POST /control/upgrades/{planId}/resume` | Resume a paused plan; returns `{upgrade}` |
| `POST /control/upgrades/{planId}/rollback` | Request rollback of completed batches or revert a finished `manual_only` plan; returns `{upgrade}` |
| `POST /kv/{groupId}` | Apply `SET`, `DELETE` or `CAS` (`expected` string or `null`, `value`); optional `fencingToken` `<term>:<index>`; `Idempotency-Key` header replays the first result (`duplicate: true`) |
| `GET /kv/{groupId}/{key}` | Read with `consistency=lease\|readindex\|auto` (default `auto`); returns `key`, `value`, `proof` and `checks.readBarrier: "READ_INDEX"` |
| `GET /kv/{groupId}` | Local applied KV dump with role, term, applied/commit indexes, digest and KV map |

A successful `POST /kv/{groupId}` returns `ok`, `key`, `value`, `previous`, `applied`,
`term`, `fencingToken` and `duplicate`. Followers forward writes and reads to their known
leader; forwarding preserves the idempotency key and fencing token. A write whose fencing
token term differs from the leader's current term is refused with `409
E_STORAGE_EPOCH_FENCED`, and malformed tokens are refused with `400 E_VALIDATION_FAILED`.
If no leader is known or a quorum cannot be reached, writes answer `503 E_NO_QUORUM` and
`readindex`/unconfirmed-lease reads answer `503 E_QUORUM_UNCONFIRMED`. Partitions are
injected per `(groupId, nodeId)` in both directions; a node that cannot reach a majority
marks its group status `partitioned`. Group term/vote/log/snapshot state is stored in a
per-group SQLite database under `<dataDir>/cluster-raft/group-<groupId>.sqlite` (WAL mode,
`synchronous = FULL`): SQLite fsyncs the WAL at each commit, an explicit WAL fsync barrier
replaces the base storage's per-write truncating checkpoint so heartbeats stay within the
election timeout, and WAL compaction runs through SQLite autocheckpoint and the checkpoint
on close. The TCP frame protocol uses a 4-byte big-endian length prefix, the frozen 30-byte
`SCDB` header (`magic`, `layout`, `shardId`, `u64 index`, `u64 term`, CRC32) and a versioned
JSON envelope with a 16 MiB payload cap; base Raft wire messages are carried inside those
frames with binary snapshot chunks preserved. The base runtime transfers snapshots in chunks
(256 KiB) with offset validation, and NovaDB snapshot payloads carry a format version,
boundary index, KV state and state digest recomputed and validated on restore. This profile
is one cluster: cross-group atomic coordination is not enabled, and cluster groups do not yet
replace the single-node table/job/tenancy data plane. When a federation extension is
attached, the node adds the federation capability and control routes described in section
9.2, and a node configured with `federation.acceptLocalWrites: false` refuses local writes
with `409 E_FEDERATION_READ_ONLY`.

Rolling upgrade control (D-N6bb) is optional and configured through
`ClusterNodeConfig.upgrade` (`upgrade` in the library API): `reportedVersion` is the only
required port, alongside optional `requestUpgrade`, `rollback`, `drainNode`, `forceStop`,
`isAlive`, `sleep`, `healthChecks`, `hooks` and integer `minBakeMs` in `[0, 600000]`.
Host callbacks are functions (the two tables map names to functions; names must be
non-empty and `quorum` is reserved), the object is frozen after validation, and a node
without `upgrade` omits the `rolling-upgrade` capability and answers `503
E_UPGRADE_UNAVAILABLE` on all six `/control/upgrades` routes. Membership for rollout
ordering is this node plus configured peers: a node that leads any group is upgraded last
and every other node is a follower, with `zone` set to the host. The reserved `quorum`
health check requires a voter majority and a live leader; by default a peer named in any
injected partition record counts as unreachable, and `upgrade.isAlive` can override
liveness. `POST /control/upgrades` accepts a closed plan body: `id` and optional `name`,
`targetVersion`, 1..256 unique `nodes` that must be current members, `batchStrategy`
(`fixed_size`/`percentage`/`one_by_one`/`all_at_once`; `batchSize` is required for
`fixed_size` and capped at 100 for `percentage`, 1024 otherwise), `rollbackTrigger`
(`on_first_failure`/`on_batch_threshold`/`on_canary_failure`/`on_degradation`/`manual_only`),
optional `batchFailureThreshold` in `(0, 1]`, optional `canary` (`fraction` in `(0, 1]`,
`bakeTimeMs` in `[minBakeMs, 3600000]` with registered `requiredChecks`, optional
`maxCanaryNodes` in `[1, 256]`), optional `drain` over `{timeoutMs, waitForInflight,
connectionDrainMs}` defaulting to `{30000, true, 5000}`, optional `preScript`/`postScript`
naming registered hooks, optional `allowInfeasible`, optional `healthCheckNames`
defaulting to `["quorum"]`, and optional `maxDurationMs`, `upgradeTimeoutMs`,
`upgradePollIntervalMs` within their bounds. Unknown fields, out-of-domain values,
non-member or duplicate nodes and unregistered hooks or health checks answer `400
E_VALIDATION_FAILED`. Only one plan runs per node: a concurrent start answers `409
E_UPGRADE_IN_PROGRESS`; unknown plan ids answer `404 E_NOT_FOUND`. A node is considered
upgraded only after `reportedVersion` reports `targetVersion`; failed verification rolls
back completed batches, and a `manual_only` plan can be reverted after completion. Rollout
control is per node (plans are not broadcast), and the host supplies restart, drain and
rollback mechanics through the ports. Plans and status snapshots are journaled to
`<dataDir>/cluster-upgrade-journal.jsonl` (`ClusterNodeConfig.upgradeJournalFile` overrides
the path, `null` disables the journal); `GET /control/upgrades` lists durable plans and
`GET /control/upgrades/{planId}` falls back to the latest durable snapshot after a restart,
while pause, resume and rollback require a live plan. Storage is bounded (D-N6bh):
`ClusterNodeConfig.upgradeJournal` (library: `ClusterUpgradeSurfaceOptions.journalSettings`)
accepts a closed `{maxPlans?, compactBytes?, fsync?}` object where `maxPlans` is an integer
in `[1, 1000]` (default `100`), `compactBytes` is an integer in `[128, 16777216]` (default
one MiB) and `fsync` is a boolean (default `false`). Once an append leaves the journal
above `compactBytes` or holding more than `maxPlans` plans, the file is rewritten
atomically to one `plan` record plus the latest `status` snapshot per retained plan: the
newest `maxPlans` plans stay listed, older plans and superseded snapshots disappear from
`GET /control/upgrades` and `GET /control/upgrades/{planId}`, and sequence numbers keep
increasing (restarting from the highest retained record). A failed rewrite, for example a
directory occupying `<file>.tmp`, leaves the appended line in place and retries on the next
append; `fsync` syncs every append and both the replacement file and its directory around
a compaction, a failed sync is swallowed, live execution state is not reconstructed after
a restart, and a failed journal write never blocks a rollout.

Consensus transport mutual TLS is configured through `ClusterNodeConfig.tls:
{cert, key, ca, crl?}` (inline PEM strings) or the `novadb-cluster` / `novadb-federation`
CLI flags `--tls-cert <pem>`, `--tls-key <pem>`, `--tls-ca <pem>` and optional
`--tls-crl <pem>` (the first three always together; the
federation CLI keeps `--federation-tls-*` for its federation peer transport). The
certificate common name must equal the node id, the private key must match the
certificate, and the CA must parse as X.509. An optional `crl` must parse as a PEM X.509
revocation list and is enforced on both handshake directions. With TLS configured, both
ends require TLS 1.3
mutual authentication against that CA: a client certificate whose common name is not a
configured peer node id is rejected, a server certificate whose common name differs from
the dialled peer id is rejected, a certificate serial listed in the configured CRL is
rejected in either direction, and an inbound frame whose `from` field differs from the
authenticated certificate identity is answered with `E_UNAUTHORIZED` without calling the
handler. `GET /capabilities` then advertises `mtls` (and `mtls-crl` when a revocation list
is configured), `GET /control/cluster/replicas` reports `transport: "mtls"` with
`tlsReloads` and `revocation`, and the HTTP surface still enforces its own bearer-token
authentication.

Credentials rotate without restarting: send `SIGHUP` to a `novadb-cluster` or
`novadb-federation` process after replacing the certificate, key, CA or CRL files on disk.
The process re-reads the same paths, validates the new material and calls
`ClusterNode.reloadTls`, which swaps both the listener secure context and dial material,
drops existing connections so every peer re-authenticates, fails pending calls with
`E_CLOSED` and increments `tlsReloads`; an invalid file set logs `TLS reload failed: ...`
and keeps the previous credentials serving. Library embeddings call `reloadTls` directly
with `{cert, key, ca, crl?}` and get `ClusterConfigError` for closed nodes, non-TLS nodes
or invalid material.

The cluster HTTP gateway can serve TLS 1.3 as well (D-N11d) through `ClusterNodeConfig.
httpTls: {cert, key, ca?, crl?}` or the `novadb-cluster` / `novadb-federation` CLI flags
`--http-tls-cert <pem>` and `--http-tls-key <pem>` with optional `--http-tls-ca <pem>` and
`--http-tls-crl <pem>` (`crl` requires `ca`). The certificate common name must equal the
node id and the key must match the certificate. Without `ca` the gateway is server-
authenticated HTTPS only; with `ca` it requires a client certificate signed by that CA
(and enforces the optional CRL). The bearer-token gate remains active in every mode. The
node then advertises `https` (plus `http-mtls` and, with a revocation list, `http-mtls-crl`),
`GET /control/cluster/replicas` reports `httpTransport: "https"` with `httpTlsReloads` and
`httpClientAuth`, and the CLI listening line uses `https://`. Library embeddings call
`ClusterNode.reloadHttpTls({cert, key, ca?, crl?})`; the secure context is swapped in place
so new connections use the replacement material, invalid material throws
`ClusterConfigError` and keeps the old context serving, and a `SIGHUP` to a CLI process
re-reads the `--http-tls-*` files independently of the consensus TLS reload (logging
`reloaded HTTP TLS credentials` or `HTTP TLS reload failed: ...`).

### 9.2 Multi-cluster federation runtime

A `federation` configuration block (`clusterId`, bearer `authToken`, `topology:
"active-active" | "primary-standby"` defaulting to `primary-standby`, `acceptLocalWrites`
defaulting to `true`, optional outbound `peers`, `allow`, `timeoutMs`, `quotaPerMinute`,
`maxAttempts`, `dispatchIntervalMs`, `antiEntropyIntervalMs`, `buckets`, `batchSize`,
optional numeric `transportNodeId` and optional `tls` material `{cert, key, ca, host?,
port}`) links clusters over HTTP, or over mutual TLS when `tls` is present. `active-active`
requires `acceptLocalWrites: true`; a read-only
`primary-standby` standby sets `acceptLocalWrites: false`, needs a non-empty `allow` list and
may declare `peers` as watermark subscription targets; `allow` defaults to the configured
peer cluster ids and a writable node requires at least one peer. Every writable node records
locally committed entries as immutable HLC-stamped envelopes in a durable per-peer outbox,
restores its HLC clock and inbox ledger from disk, and admits envelopes only from
allow-listed origins; read-only nodes dispatch nothing and run no anti-entropy. The federation
routes below are registered only when federation is configured, authenticate with the
federation bearer token and require `x-novadb-federation: 1`; an unconfigured node still
authenticates its normal HTTP routes and answers `404 E_NOT_FOUND` for these paths once the
node token is accepted.

| Route | Behavior |
|---|---|
| `GET /federation/status` | Local cluster id, `topology`, `acceptLocalWrites`, `transport` (`"http"` or `"mtls"`), bucket count, allow list, timeout, quota, per-peer outbox counters (`pending`, `deadLetters`, `delivered`, `duplicates`, `repaired`, `rounds`, `lastError`), inbox counters (`applied`, `duplicates`, `stale`), `cdc: {tracked}` and read-only `subscriptions[]` (`clusterId`, `url`, `rounds`, `remoteApplied`, `localApplied`, `lag`, `lastError`); read-only nodes report `peers: []` |
| `GET /federation/cdc` | Returns `{origin, tracked, watermarks[]}` where each watermark is `{dc, uri, watermark, digest}` for the persisted `(dc, uri, watermark)` CDC ledger sorted by origin and object URI; authenticated like the other federation control routes |
| `POST /federation/sync` | Empty-object body; drains every pending outbox batch, then runs one Merkle digest comparison and repair round per peer; returns dispatch/repair counters and `converged` |
| `POST /federation/retry` | Body `{"peer":"<clusterId>"}`; moves that peer's dead letters back to the head of the outbox and returns `{peer, requeued}` (`404 E_NOT_FOUND` for an unknown peer) |
| `POST /federation/envelopes` | Body `{origin, envelopes}` (`1..256` envelopes); admits origin, enforces quota, checks conflicts, applies `SET`/`DELETE`/`NOOP` or repair envelopes idempotently and returns per-envelope outcomes `applied`, `duplicate` or `stale` |
| `POST /federation/digest` | Body `{origin, groups?}`; returns per-group commit/applied indexes, bucket count, overall digest and per-bucket digests |
| `POST /federation/bucket-keys` | Body `{origin, groupId, buckets}`; returns key and value digests for the selected buckets of one group |
| `POST /federation/watermark` | Body `{origin}`; returns `{origin, clock, groups}` where `groups[]` carries `{groupId, appliedIndex, commitIndex, term, role, exportedIndex}` and `clock` is the persisted inbox HLC clock; `exportedIndex` is the highest applied index minted by this node and published to outbox peers; used by read-only standby subscribers under the same auth, allowlist and quota admission |

Envelopes carry `protocol: 1`, `kind` (`entry` or `repair`), `origin`, `groupId`, `version`,
`term`, an HLC `stamp` (`wallTime:logical:nodeId` in canonical `hlcToKey` form),
`fencingToken` `<term>:<version>`, `op` (`SET`, `DELETE` or `NOOP`; repairs cannot be
`NOOP`), `key`, optional `value` for `SET`, and a SHA-256 `digest` over the canonical body
including `stamp`. An entry envelope must be stamped by its `origin`; a repair envelope may
be stamped by the repairing node. Admission validates shape, stamp and digest
(`422 E_FEDERATION_ENVELOPE_INVALID`), advances the local HLC clock, rejects a reused
identity or an entry log-entry position with another digest
(`409 E_FEDERATION_ENVELOPE_CONFLICT`) before CDC deduplication, treats replays of an
applied envelope or entry position as duplicates, and compares each key against its HLC
watermark: HLC stamp first, then on equal stamps value digest with tombstones (`null`)
ordered first. Older orders are `stale`, newer orders apply and replace the watermark, and
equal orders are idempotent duplicates, so concurrent active-active writes converge to the
same winner. Each `SET`/`DELETE` also updates a persisted CDC ledger keyed by `(dc, uri)`
with the object URI `novadb://<groupId>/<encodeURIComponent(key)>`, a canonical HLC stamp
watermark and a SHA-256 change digest: a stamp older than the recorded watermark is
`stale`; an equal stamp with an identical digest is a duplicate or re-applies a repair whose
value drifted; an equal-stamp `entry` envelope with another digest returns
`409 E_FEDERATION_CDC_CONFLICT`, while equal-stamp `repair` envelopes keep the value-digest
and tombstone tie-break so the winning repair replaces the digest. `GET /federation/cdc`
returns the tracked ledger and `GET /federation/status` reports `cdc.tracked`. Entries
ingested with a `fed:`/`fed-ae:` request id are not re-broadcast. Quota exhaustion returns
`429 E_FEDERATION_QUOTA_EXCEEDED` with `Retry-After`. A node with `acceptLocalWrites: false`
rejects `POST /kv/{groupId}` with `409 E_FEDERATION_READ_ONLY`. Anti-entropy compares
per-bucket Merkle digests, fetches key digests only for differing buckets, pushes minimal
repair envelopes stamped with each key's HLC stamp (or a deterministic genesis stamp when
no local stamp exists, without advancing the local clock) and reports
`409 E_FEDERATION_BUCKET_MISMATCH` when bucket counts disagree.

A read-only standby (`acceptLocalWrites: false`) that declares `peers` treats them as
watermark subscription targets. Its `start()` polls `POST /federation/watermark` on each
target every `dispatchIntervalMs` (and once on `POST /federation/sync`), validates the
reply shape, that `origin` matches the peer cluster id and that every `groupId` is
configured, and updates `subscriptions[]`: `remoteApplied` is the maximum peer
`exportedIndex`, `localApplied` is the highest `(origin, group, lsn)` inbox position ingested
from that origin, `lag = max(0, remoteApplied - localApplied)`, and failed rounds keep the
last good readings while recording the named error. Because entries applied from a foreign
origin are never re-broadcast, they do not advance the peer's `exportedIndex`; the standby
receives that state through Merkle anti-entropy repair while subscription lag tracks the
peer-originated export stream. A writable node returns `subscriptions: []` and never polls;
a read-only node returns `peers: []`. `POST /federation/sync` on a read-only node refreshes
its subscriptions and returns them in `subscriptions`.

With `federation.tls` configured (`cert`, `key`, `ca` PEM strings, listen `port`, optional
`host` defaulting to `127.0.0.1`, and optional `transportNodeId` on the node and on peers),
peer traffic switches to the `TcpSecureTransport` from `@agentix-e/db-federation/transport`
(TLS 1.3; the peer certificate must be signed by the configured CA and carry CN
`raft-node-<n>`). Each node needs a unique numeric wire id: the explicit `transportNodeId`
or the first decimal run of its `clusterId` in `[1, 2147483647]`. Every peer URL must use
`https` and carry no path. The mTLS listener binds during cluster start; peer calls send
JSON RPC frames (`{protocol: 1, kind, id, path, authorization, header, body}` with the same
federation bearer and `x-novadb-federation: 1` header) for `/federation/envelopes`,
`/federation/digest`, `/federation/bucket-keys` and `/federation/watermark`, time out per
call and map remote failures to the named federation error codes. In mTLS mode those four
HTTP peer routes answer `403 E_FEDERATION_FORBIDDEN`; `GET /federation/status`,
`GET /federation/cdc`, `POST /federation/sync` and `POST /federation/retry` remain HTTP
control routes.

Federation peer TLS credentials rotate without restarting (D-N11c). Library embeddings
call `ClusterNode.reloadFederationTls({cert, key, ca})`; the certificate, key and CA are
validated with the same closed key set and X.509/private-key checks as configuration, the
transport builds the replacement listener before stopping the previous one (a rejected
replacement keeps the old material serving), pending RPCs fail with
`E_FEDERATION_UNAVAILABLE` and are retried by the durable outbox, the listener rebinds the
same address and every peer channel re-arms. `GET /federation/status` reports `tlsReloads`
(the number of successful rotations, `0` before any rotation or without TLS). The
`novadb-federation` CLI re-reads `--federation-tls-cert`, `--federation-tls-key` and
`--federation-tls-ca` from the same paths on `SIGHUP` and reloads the peer transport
independently of the consensus TLS reload, printing `reloaded federation TLS credentials`
or `federation TLS reload failed: ...` and keeping the previous material on failure. A
non-TLS federation answers `FederationConfigError('federation is not configured with
tls')`, and a node without a federation extension answers
`ClusterConfigError('cluster node has no federation extension')`. `federation.tls` accepts
only `cert`, `key`, `ca`, `host` and `port`; other keys (for example `verify` or `crl`)
are rejected as unsupported fields.

### 9.3 Single-node implementation limits

The `GET /capabilities` list advertises 23 capabilities with every switch at its default:
fifteen base names (`tables`, `items`, `batch-write`, `range-scan`, `idempotency`,
`persistent-wal`, `jobs`, `views`, `transactions`, `read-barrier`, `cluster`, `runtime`,
`queries`, `manifests`, `tenancy`), `ontology` when `ontology.projection.enabled` is true,
and the seven extension names `workbench`, `ai`, `monitor`, `aws`, `gcp`, `mqs` and
`virtualization` when the matching `extensions.*` switch is true. `extension-upgrade` is
advertised in addition only when `NovaServerOptions.extensionUpgrades` ports are
configured; it is a server-option capability rather than a configuration-file switch.
Table creation
and table policy changes seal a content-addressed table manifest; the query surface evaluates
the SQL, Cypher, SPARQL (including allowlisted `SERVICE` federation) and runtime `assess`
profiles described in section 7.2, local vector `nearest` search and durable
`ONTOLOGY_LOAD`, resolves variable `SERVICE` endpoints through bounded deterministic
discovery, and refuses online or frozen OWL 2 DL profiles and unsupported syntax with named
errors. Tenant administration covers all 17 methods
listed in section 7.4 with governance epochs, dual audit chains and WAL replay. The
single-node data plane enforces the tenant key space, membership and per-route RBAC
operations, the tenant root quota (`rows`, `bytes`, `concurrency`) and the per-caller request
rate limit; quota and rate refusals answer `429` with `Retry-After`.

Authentication has two modes. With `auth.mode = "none"` every caller is `root@platform`
unless the non-standard `X-Nova-Principal` header names another principal (development
convenience). With `auth.mode = "bearer"` each configured token entry is either a plain
platform token or `principal:secret`, which binds the bearer secret to that principal.

The current single-node build implements the following job kinds durably:
`CREATE_TABLE`, `CREATE_INDEX`, `DROP_INDEX`, `ANALYTICS_BACKFILL` and `ONTOLOGY_LOAD`.
`ONTOLOGY_LOAD` accepts `ruleSetId`, optional `shapeId`, `encodingTag: "nt"`, "`ttl`",
`"trig"` or `"rdfxml"` and non-empty `content`; `nt` parses N-Triples (including blank-node
subjects and objects), `ttl` parses Turtle 1.1 (IRIs, prefixed names with full local escapes and percent
encoding, string escapes, language tags, typed, numeric and boolean literals, `@prefix`/`@base`
and case-insensitive `PREFIX`/`BASE` directives, predicate and object lists, comments,
`_:label` blank nodes, `[...]` property lists and `(...)` RDF collections), `trig` parses
TriG datasets whose default-graph triples are stored as the rule set and whose named graphs
are persisted alongside it (`namedGraphs` on the immutable ontology record), and `rdfxml`
parses RDF/XML (`rdf:RDF` with `rdf:Description` and typed node elements, `rdf:about`,
`rdf:ID`, `rdf:nodeID`, `rdf:resource`, `rdf:datatype`, `xml:base`/`xml:lang` scoping,
`rdf:parseType="Resource"`/"Collection", property attributes, nested node elements and
CDATA; `rdf:parseType="Literal"` is refused with `422 E_SEMANTIC_UNSUPPORTED` and feature
`RDF_XML_LITERAL`). Absolute IRIs in Turtle and RDF/XML are preserved verbatim while
relative references resolve against `@base`, `xml:base` or the document base. It validates and
parses the document, stores an immutable ontology record with a monotonic `closureEpoch`, a
deterministic `sha256:` content digest and the normalized triple list via a WAL mutation that
is replayed on restart, and returns `ruleSetId`, `shapeId`, `closureEpoch`, `digest`,
`tripleCount` (default plus named graph triples) and, when named graphs are present,
`namedGraphCount` in the job result. Named graphs are merged per tenant (or taken from the
selected `ruleSetId`) for SPARQL `GRAPH` and `FROM [NAMED]` evaluation. Ontology graphs are tenant-scoped: a query on
`ruleSetId` that does not exist returns `404 E_NOT_FOUND`, while a query without `ruleSetId`
merges all rule sets of the caller's tenant. All other kinds in the public vocabulary
(`ARCHIVE_UNIT`, `COMPACT`, `RESHARD`, `PURGE`,
`CLOSURE_REBUILD`, `READ_BARRIER`, `CROSS_GROUP_TX`, `SHUTDOWN`) are refused with `422
E_SEMANTIC_UNSUPPORTED` rather than silently accepted. Single-node jobs commit to a terminal
state inside the accepting request, so `DELETE /jobs/{jobId}` answers `409 E_JOB_TERMINAL`
with the terminal state in `context`; in-flight cancellation arrives with the clustered
runtime. Views are validated per language (`sql` requires a non-empty `columns` type map;
`cypher` requires typed `nodes` and optional `edges` that connect declared labels;
`ontology` requires `ruleSetId` and optional `imports`; `shape` requires `targetClass` and
typed `constraints`; `rules` requires non-empty `rules` and a `closurePolicy` of `NONE`,
`RDFS` or `OWL_RL`).

### 9.4 PostgreSQL wire read-only surface

When `pg.enabled` is true the server opens a separate TCP port alongside HTTPS in the same
process. Each `pg.users` entry has a `name`, optional `tenant` (default `default`), a
`password`, optional `salt` (16 bytes, standard base64) and optional `iterations` (default
4096). Passwords are converted at startup to SCRAM-SHA-256 verifiers; the parsed
configuration contains only `{name, tenant, scram}` and never the plaintext password.

`pg.tls` is `null` or `{key, cert, ca}` with PEM strings for the server key, server
certificate and an optional CA certificate. Configuration parsing verifies that `key`
matches `cert` and that `cert`/`ca` parse as X.509. `pg.requireTls` (default `false`)
requires `pg.tls` and refuses plaintext sessions with `42501` before any database or user
check.

`pg.hba` is an ordered list of rules `type database user address method [key=value ...]`:
`type` is `host`, `hostssl` or `hostnossl`; database and user accept comma lists and `!`
negation; address accepts `all`, `!all`, or IPv4/IPv6 CIDR; matching is first-match with no
fall-through, so a missing match refuses the connection. The only supported option is
`channel_binding=disable|prefer|require` (default `prefer`); unknown, duplicate or malformed
options are rejected at configuration parse time. `trust`, `scram-sha-256`, `cert` and
`reject` are implemented; other method names are refused with `42501`.

Implemented protocol behavior:

- **Startup and TLS.** Protocol 196608 only; `database` must be `novadb` (a missing
  database falls back to the user name and is refused with `3D000` when it is not
  `novadb`); `application_name` is reflected in `ParameterStatus`. `SSLRequest` is answered
  with `S` when `pg.tls` is configured and the connection is still plaintext: the socket is
  upgraded in place to TLS 1.3 with ALPN `postgresql` (lower TLS versions fail the
  handshake), and bytes pipelined behind `SSLRequest` are refused with `08P01`. When no TLS
  material is configured or the session is already encrypted the answer is `N`.
  `GSSENCRequest` receives `N`. A client certificate presented during the handshake must be
  issued by `pg.tls.ca`, verify against the CA key and be within its validity window;
  otherwise the session is refused with `42501` (`client certificate is not trusted`).
- **Authentication.** `trust` completes immediately after `pg_hba` admission.
  `scram-sha-256` runs the RFC 5802/7677 exchange over SASL. Over TLS with channel binding
  not disabled the server advertises `['SCRAM-SHA-256-PLUS', 'SCRAM-SHA-256']`; otherwise it
  advertises `SCRAM-SHA-256` only. `SCRAM-SHA-256-PLUS` requires a GS2 `p=` header naming a
  binding available on the connection: `tls-server-end-point` (RFC 5929: hash of the server
  certificate DER using the certificate signature hash, with MD5/SHA-1 mapped to SHA-256;
  Ed25519/Ed448 expose no endpoint hash) or `tls-exporter` (RFC 9266: 32-byte exported
  keying material with label `EXPORTER-Channel-Binding`). The client-final `c=` value must
  equal the GS2 header followed by the binding data. A `y` GS2 flag is refused when
  `-PLUS` is advertised (downgrade detection), and `p=` is refused for plain SCRAM.
  `channel_binding=require` refuses connections without TLS upgrade and refuses a client
  that selects plain `SCRAM-SHA-256`. As PostgreSQL does, the empty client-first `n=`
  username sent by libpq is accepted because the startup user is authoritative; a
  conflicting non-empty username, malformed client-first, nonce mismatch, wrong proof length
  and wrong proof all answer `42501`; malformed SASL framing answers `08P01` and closes the
  connection.
- **Certificate authentication.** `cert` requires a TLS session carrying a verified client
  certificate whose subject CN equals the startup user; a plaintext session, a missing
  certificate or a different CN answers `42501`.
- **Simple query (`Q`).** Statements run one per message. Empty input returns
  `EmptyQueryResponse`; `SET`/`RESET` update whitelisted session variables; every message
  ends with `ReadyForQuery` carrying the transaction status byte: `I` while idle, `T`
  inside an active transaction block and `E` after an error inside a transaction block.
  Errors answer `ErrorResponse` followed by `ReadyForQuery` with that status and the
  connection stays usable.
- **Extended query (`P`/`B`/`D`/`E`/`S`/`H`/`C`/`X`).** `Parse`, `Bind`, `Describe`,
  `Execute`, `Close`, `Flush`, `Sync` and `Terminate` are supported with named prepared
  statements and portals. `Execute` accepts a row limit and returns `PortalSuspended` when
  rows remain. After an error, messages are discarded until `Sync`, which answers
  `ReadyForQuery`. Binary parameter or result formats are downgraded to text and reported
  with a `0A000` warning notice.
- **Session variables and hints.** The whitelist is `novadb.freshness` (`strong`,
  `bounded_stale`, `as_of`), `novadb.as_of` (manifest id string; numeric LSN is refused with
  `0A000`), `novadb.manifest_id`, `novadb.max_stale_ms` (non-negative integer),
  `novadb.requested_watermark` (positive integer; values above the applied LSN answer
  `40001`), `novadb.scope` (`GROUP`, `ALL_GROUPS`; `FEDERATED` answers `0A000`),
  `novadb.tenant` (read-only projection; a different value answers `42501` with
  `E_TENANT_BOUND`), `novadb.table` and `novadb.api`. Leading `/*+ name=value, ... */`
  hints apply only to the next statement without changing the session. Unknown variables in
  `SET` or hints produce a warning notice (`0A000`) and are ignored.
- **Read-only closure.** `SELECT ... FROM <table>` is accepted and translated to the same
  `POST /queries` request (including `$1`/`$N` positional parameters). `INSERT`, `UPDATE`,
  `DELETE`, `MERGE`, `CREATE`, `ALTER`, `DROP`, `TRUNCATE`, `GRANT`, `REVOKE` and `CALL`
  answer `25006`; `WITH`, `LISTEN`, `NOTIFY`, `EXPLAIN`, `PREPARE`, `VALUES` and
  other unsupported forms answer `0A000`; unknown statements answer `42601`.
- **COPY out.** `COPY (query) TO STDOUT [WITH] (options...)` and
  `COPY <table> [(column, ...)] TO STDOUT [WITH] (options...)` stream a read-only result in
  the simple query protocol with real `CopyOutResponse`/`CopyData`/`CopyDone` frames, a
  `COPY n` command tag and the usual envelope notice; the table form translates to a
  read-only SELECT after validating the table and column identifiers against the SQL subset
  (quoted or qualified names answer `0A000`). Formats are `text` (default tab delimiter,
  `\N` null, backslash escapes), `csv` (default comma, `"` quote, empty null, RFC 4180
  quoting) and `binary` (`PGCOPY\n\377\r\n\0` signature, zero flags and header-extension
  length, per-tuple field counts, network-order field lengths with `-1` for NULL, and a `-1`
  trailer); `CopyOutResponse` announces the overall and per-column format codes and binary
  columns announce OIDs inferred across all row values (bool 16, int8 20 for safe integers,
  float8 701, text 25, json 114, text for mixed columns). `HEADER`, `DELIMITER`, `NULL`,
  `QUOTE` and `ESCAPE` are supported in text/CSV mode with CSV-only restrictions and refused
  in binary mode (`0A000`); duplicate/unknown options are refused (`42601`) and conflicting
  or malformed values are refused (`22023`/`0A000`). Results paginate through the query
  engine to the final cursor rather than truncating at the default page size. `COPY ... FROM`
  answers `25006`, and extended-protocol `Parse` of `COPY` answers `0A000`.
- **Read-only transactions.** `BEGIN`/`START TRANSACTION` open a block and
  `COMMIT`/`END`/`ROLLBACK`/`ABORT` close it in both simple and extended protocols, with
  `CommandComplete` tags `BEGIN`, `START TRANSACTION`, `COMMIT` and `ROLLBACK`. Modes
  `READ ONLY`, `ISOLATION LEVEL READ COMMITTED`, `[NOT] DEFERRABLE` and their comma- or
  space-separated combinations are accepted; other isolation levels answer `0A000` and
  `READ WRITE` answers `25006`. A nested `BEGIN` warns `25001` and keeps the block open;
  `COMMIT` or `ROLLBACK` outside a block warns `25P01` and reports its own tag. Any error
  inside a block moves it to the failed state (`E`): subsequent statements answer `25P02`
  until `ROLLBACK` closes the block or `COMMIT` rolls it back with tag `ROLLBACK`. In the
  extended protocol transaction control is prepared, bound and executed like a statement
  and takes effect at `Execute`; errors inside a block make `Sync` answer `E`.
- **Savepoints and transaction modes.** Inside a block `SAVEPOINT name` pushes a savepoint,
  `ROLLBACK TO [SAVEPOINT] name` rolls back to it (keeping the savepoint, dropping later
  ones and returning a failed block to `T` with tag `ROLLBACK`), and
  `RELEASE [SAVEPOINT] name` removes it and every later savepoint (tag `RELEASE`). Quoted
  identifiers keep their case; unquoted names fold to lower case. Unknown names answer
  `3B001`; `SAVEPOINT`, `RELEASE` and `ROLLBACK TO` outside a block answer `25P01`.
  `SET TRANSACTION` accepts the same modes as `BEGIN` (warning `25001` outside a block,
  `25001` when changing `ISOLATION LEVEL` after a query; `READ ONLY` is accepted after a
  query), `SET SESSION CHARACTERISTICS AS TRANSACTION` validates the same modes, and
  `SET TRANSACTION SNAPSHOT` answers `0A000`. Savepoints work through extended-protocol
  `Parse`/`Bind`/`Execute` as well, including recovery from a failed block.
- **Envelope and cancellation.** Each successful result row set is followed by a
  `NoticeResponse` with severity `NOTICE`, SQLSTATE `00000`, message `novadb.envelope` and
  detail containing the five-key envelope JSON (`results`, `applied`, `degraded`, `checks`,
  `explain`), then `CommandComplete` with `SELECT n`. `BackendKeyData` supplies `(pid,
  secret)` for `CancelRequest`; a matching cancel makes the next statement or execution
  answer `57014`. Cancel state is checked at statement boundaries, not mid-execution.

Not implemented yet: `OAUTHBEARER`, `password`/`md5` and the delegated
`gss`/`sspi`/`ident`/`peer`/`ldap`/`radius`/`pam`/`bsd` authentication methods, `pg_hba`
options `clientcert`/`map`/`include`, direct TLS negotiation without `SSLRequest`,
`COPY ... FROM` and `SET TRANSACTION SNAPSHOT`. Those inputs receive an explicit refusal
rather than silent degradation.

## 10. Compatibility notes

- Tenancy responses use the governance epoch for `applied`; data-plane responses use the
  committed log sequence number.
- Views are immutable: register a new name to change semantics.
- Snapshots and manifests are immutable; restoring creates a new position.
- Unknown fields in configuration parsing and unknown tier combinations are refused by name,
  never ignored.
- The PostgreSQL wire surface is read-only and shares the query kernel with `POST /queries`;
  it has no write path, and `engineWriteDelta` stays `0` on every refusal.
- The single-node package depends on `@agentix-e/db-node@3.3.0` from the npm registry; the
  exact version and lockfile integrity digest are pinned in `upstream.lock.json`, and no
  upstream source is vendored or linked from a local checkout.

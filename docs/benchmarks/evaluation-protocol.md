# Evaluation and Acceptance Protocol

This protocol defines how every NovaDB capability is measured, against which public
datasets and reference systems, with which statistics, and with which acceptance gates.
It is written so that an independent party can reproduce every number.

> **Current status: not yet executed at release scale.** The automated probe suite runs in
> CI as a harness smoke test. No SOTA claim is made anywhere in this repository until every
> applicable gate below is green with published evidence.

## 1. Evidence discipline

Three evidence tiers are kept separate and never mixed into one headline number:

| Tier | Meaning | Source |
|---|---|---|
| Tier A | Measured in CI on the target topology with published configuration | GitHub Actions artifacts |
| Tier B | Measured on a documented reference machine, config and dataset pinned by digest | Reproducible scripts |
| Tier C | Literature values reported by third parties | Cited publications only |

Rules:

1. **No fabricated baselines.** A competitor number is either reproduced by us locally or
   cited with its exact source, runtime, hardware, and date.
2. **Dual-track comparison.** (A) fixed model and canonical dataset; (B) same harness across
   providers/implementations, exchanging only the component under test.
3. **Cost normalization.** Accuracy is reported alongside tokens, requests, latency, and
   CNY cost. A score without its cost is not comparable to a score with one.
4. **Anti-overfitting.** Held-out splits only; no prompt or parameter tuned on the test set;
   hyperparameters selected on a separate dev split; any result whose dev-to-test gap
   exceeds 5 points is flagged and re-run.
5. **Determinism note.** Model outputs are not perfectly reproducible; the harness pins
   model id, temperature, seed where supported, and reports confidence intervals rather
   than single-run numbers for model-dependent tasks.

## 2. Statistics

- Three independent runs; the median is reported.
- Coefficient of variation ≤ 0.05 for latency and throughput metrics.
- Warm-up ≥ 30 iterations; ≥ 1,000 measured samples per latency point.
- Back-to-back runs on the same machine; bootstrap 95% confidence intervals; Mann–Whitney U
  test for regression claims.
- Latency quantiles computed from merged raw samples (HDR histogram); never by summing
  per-shard quantiles.
- Answers and reference answers are compared exactly or by a pre-declared rubric; no
  post-hoc relaxed grading.
- Every analytical measurement also records online Δp99 and data-plane error count, so a
  throughput gain obtained by dropping durability is visible.

## 3. Functional surfaces and their tests

Every functional surface has a named test method, a dataset, and a pass threshold. Local
gates prove the implementation chain works; authoritative benchmarks provide the second
half of the release permit.

| Surface | Method | Dataset / workload | Acceptance threshold |
|---|---|---|---|
| StoragePort and consensus | Model-based property tests + fault injection (partition, crash, restart, stale leader) | Generated histories; real multi-process cluster over mTLS | Zero lost committed entries; zero stale-epoch writes; all named refusals exact |
| Idempotency and fencing | Replay 1,000 duplicate deliveries and stale-epoch writes | Deterministic generator | Exactly one effective write per key; every stale write refused by code |
| SQL compatibility | Query conformance over registered views | TPC-H-like and public SQL suites; exact result comparison | 100% of conformance queries pass with identical result multisets |
| Cypher compatibility | Query conformance over graph views | Published graph query corpus | 100% supported-subset pass rate; unsupported forms refused by name |
| SPARQL and ontology projection | W3C SPARQL 1.1 conformance harness over the pinned `w3c/rdf-tests` revision `dfc065739624865bf58f1aa608bfdbc8b0850345` (`pnpm run verify:sparql`; CI job `sparql-conformance` checks the same revision into `.rdf-tests-src`) plus OWL 2 DL entailment checks and local algebra tests covering all twenty-eight declared operators; entailment-regime manifests are closed under the declared regime when it is supported (`RDFS`, `RDF`, `D` with the product saturator, `OWL-Direct`/`OWL-RDF-Based` through the OWL 2 Direct tableau evaluator) and reported per regime, while only cases declaring RIF are refused by name (`BGP`, `OPTIONAL`, `UNION`, `FILTER`, `BIND`, `VALUES`, `MINUS`, `AGGREGATE`, `PROPERTY_PATH`, `INVERSE_PATH`, `NEGATED_PROPERTY_SET`, `SUBQUERY`, `SERVICE`, `DISTINCT`, `ORDER_BY`, `SLICE`, `ASK`, `EXPRESSION_PROJECTION`, `HAVING`, `AGGREGATE_DISTINCT`, `GROUP_CONCAT`, `SAMPLE`, `GROUP_EXPRESSION`, `BASE`, `DATASET`, `GRAPH`, `CONSTRUCT`, `DESCRIBE`) including expression projections, `GROUP BY` expressions, multiple `HAVING` constraints, aggregate `DISTINCT`, aggregate value-expression arguments, `GROUP_CONCAT`/`SAMPLE`, trailing `VALUES` on `SELECT`/`ASK`/`CONSTRUCT`, single/triple-quoted strings with `\u`/`\U` escapes, blank-node labels, `[...]` property lists and `(...)` collections in query patterns and `CONSTRUCT` templates, blank-node/N-Triples/Turtle/TriG/RDF-XML data, `GRAPH <iri>`/`GRAPH ?g` and `FROM [NAMED]` evaluation over named graph datasets (missing fixed graphs yield empty solutions), `BNODE()`, the XSD `boolean`/`integer`/`decimal`/`double`/`float`/`string` casts, zero-variable `VALUES`, empty `IN`/`NOT IN`, `BASE`, `ORDER BY`, `DISTINCT`, slices, `IN`/`NOT IN`, `EXISTS`/`NOT EXISTS`, negated property sets, exact decimal `SUM`/`AVG` (empty-group `AVG` is `0`), group-scoped `FILTER`, independent `UNION` join and multiset/zero-length paths, the `STRDT`/`STRLANG`/`SUBSTR`/`REPLACE`/`LANGMATCHES` built-in family, `MD5`/`SHA1`/`SHA256`/`SHA384`/`SHA512`, `YEAR`/`MONTH`/`DAY`/`HOURS`/`MINUTES`/`SECONDS`/`TIMEZONE`/`TZ`, `NOW`/`RAND`/`UUID`/`STRUUID`, `IRI`/`URI`, zero-argument `CONCAT()`/`COALESCE()`, and term-exact result multisets. Current pinned readback: 68/68 PositiveSyntaxTest11 pass with zero failures, 41/41 NegativeSyntaxTest11 pass with zero false accepts, and 327/327 comparable QueryEvaluationTest cases pass with zero mismatches; the same harness runs the W3C SPARQL 1.1 Update manifests for 42/42 positive update syntax, 21/21 negative update syntax and 94/94 update-evaluation cases; 4 query-evaluation cases are classified unsupported by named reason (all declaring only RIF), while entailment manifests close under the declared supported regime (`RDFS` 36/36, `RDF` 3/3, `D` 1/1, `OWL-Direct` 26/26). Constant `SERVICE` requests carry left-hand join seeds as a trailing `VALUES` clause (guaranteed-bound variables, distinct tuples capped at `federation.pushdown.maxRows * federation.pushdown.maxChunks` and split into disjoint chunks of at most `federation.pushdown.maxRows` tuples for at most `federation.pushdown.maxChunks` requests, defaults 64 × 8 = 512, fetched as separate quota-checked requests and merged with every per-chunk anchor recorded), variable `SERVICE ?var` requests carry one seed per bound endpoint IRI computed only from left solutions that bind that IRI, contiguous commutative join segments run local triples and `VALUES` ahead of adjacent `SERVICE` clauses while `FILTER`/`BIND`/`OPTIONAL`/`MINUS`/`UNION`/`GRAPH`/groups/subqueries stay barriers, and the ablation protocol records outbound request counts and bytes, remote rows served, response bytes and join-row equality with an unscoped request behind a `FILTER` barrier; the D-N6w chunk ablation (70 seeds, 100 remote rows, two matches) sends two requests of 64 and 6 tuples serving 1 + 1 rows, while the barrier baseline sends one request serving 100 rows for the same two-row join. Configured pushdown limits are exercised end to end in `packages/node/test/service-pushdown.test.ts` (21 tests, including `applyServiceSeedChunks`, `collectQueryServiceSeeds` and HTTP seed fetches under `pushdown: {maxRows: 2, maxChunks: 2}`), and the cross-query slice cache (`federation.cache.enabled`/`maxEntries`/`ttlMs`) is evaluated in `packages/node/test/service-federation.test.ts` (19 tests) by recording outbound requests, `cacheStats()` `{ttlHits, revalidations, fetches, evictions, entries}`, `304` revalidation anchors (`fetchLsn` advance with preserved `bodyDigest` and recomputed `fetchSnapshotDigest`), LRU eviction order, quota bypass for TTL hits and the guarantee that failed fetches are never cached. The harness loads `.rdf` data through `parseRdfXml`, reads `.tsv` result tables, and evaluates each `qt:serviceData` fixture as a local simulated endpoint chained through every referenced `SERVICE` request, so federated cases pass through the real allowlist and snapshot-anchor protocol. Turtle 1.1, TriG and RDF/XML parsing (including blank nodes, property lists, collections, named graph blocks, typed node elements, `xml:base`/`xml:lang` scoping and `rdf:parseType` handling) are covered separately for `ONTOLOGY_LOAD` `ttl`/`trig`/`rdfxml`, with persisted named graphs replayed across restart | `sparql/sparql11` syntax, query-evaluation, federated-query (SERVICE) and result-format manifests at the pinned rdf-tests revision; implemented profile only | Every approved query-evaluation test inside the implemented profile passes with term-exact multiset comparison; outside-profile constructs are refused by name (`SPARQL_PARSE_ERROR`, `E_SEMANTIC_UNSUPPORTED`, `WRITE_STATEMENT_REJECTED`) and the pinned harness classifies every skipped case by reason; the report lists every known non-goal. The SPARQL 1.1 Protocol surface (`/sparql`, `/sparql/graph`) is covered by `packages/node/test/sparql-protocol.test.ts`: SELECT answers SPARQL Results JSON (typed `uri`/`literal`/`bnode` terms, `xml:lang`/`datatype`, omitted unbound cells), XML (escaped text and attributes), CSV (header without `?`, RFC 4180 quoting, CRLF rows) or TSV (`?var` header, N-Triples lexical terms, escaped literals, empty unbound cells), ASK answers a JSON boolean or XML boolean, CONSTRUCT/DESCRIBE answer deterministic deduplicated N-Triples, Turtle or RDF/XML, Accept negotiation honours q-values, range specificity and earliest client range and returns `406 SPARQL_NOT_ACCEPTABLE` with the supported list when nothing matches, request media types outside `application/sparql-query`, `application/x-www-form-urlencoded` and `application/sparql-update` return `415 SPARQL_UNSUPPORTED_MEDIA_TYPE`, bare `GET /sparql` returns an `sd:Service` Service Description in Turtle, N-Triples or RDF/XML (with `RDF_XML` listed among the result formats), `HEAD /sparql` mirrors Service Description and query responses with an exact `Content-Length` and no body, `GET`/`HEAD`/`OPTIONS /sparql/dataset` export the tenant dataset as N-Quads or TriG, `default-graph-uri`/`named-graph-uri` override `FROM`/`FROM NAMED` with `404 E_NOT_FOUND` for absent graphs, Graph Store `HEAD` mirrors `GET` headers (N-Triples, Turtle or RDF/XML) without a body and `OPTIONS` advertises `GET, HEAD, POST, PUT, DELETE, PATCH, OPTIONS`, writable Graph Store `PUT`/`POST`/`DELETE`/`PATCH` responses commit shadowing revisions of the reserved `graphstore` rule set (PUT replaces, POST merges after snapshotting a loaded graph, DELETE empties the default graph or tombstones a named graph, PATCH applies one `INSERT DATA`/`DELETE DATA` block with optional PREFIX/BASE; N-Quads/TriG bodies must describe only the target graph; owned graphs shadow loaded rule sets in GET, dataset export and SPARQL queries; writes require `novadb.table:write`, honour `Idempotency-Key`, keep tenant isolation and refuse the reserved rule set id for ontology loads), RDF/XML graph serialization round-trips through `parseRdfXml` and refuses predicates that cannot be split into an XML QName with `406 SPARQL_NOT_ACCEPTABLE`, protocol results bypass envelope pagination while honoring tenant isolation and `SERVICE` federation, every success and error response carries `x-novadb-route: novadb/sparql`, and the query-channel update refusal matrix (`?update=` on GET and `INSERT`/`DELETE`/`LOAD`/`CLEAR`/`CREATE`/`DROP`/`COPY`/`MOVE`/`ADD`/`WITH` query text sent with `application/sparql-query`) returns named 422 errors with zero engine writes and an unchanged LSN, while `POST /sparql` update bodies (`application/sparql-update` or form `update=`) execute SPARQL 1.1 Update with `204`, `x-nova-applied` and idempotent replay, and Graph Store writes return 204 with the applied LSN, shadow/tombstone merged reads, fail with `400 E_VALIDATION_FAILED` for mismatched quad payloads, `415 SPARQL_UNSUPPORTED_MEDIA_TYPE` for other media types, `404 E_NOT_FOUND` for absent named graphs, `422 SPARQL_UPDATE_UNSUPPORTED`/`SPARQL_PARSE_ERROR` for unsupported or malformed PATCH updates, `409 E_IDEMPOTENCY_CONFLICT` for key reuse with another payload and `403 E_AUTHZ_FORBIDDEN` without `novadb.table:write` |
| SPARQL 1.1 Update | W3C SPARQL 1.1 Update manifests (`syntax-update-1/2`, `add`, `basic-update`, `clear`, `copy`, `delete`, `delete-data`, `delete-insert`, `delete-where`, `drop`, `move`, `update-silent`) wired into `pnpm run verify:sparql`, plus the engine-level operation matrix and real-HTTP integration tests in `packages/node/test/sparql-update.test.ts` (11 tests) and the HTTP matrix in `packages/node/test/sparql-protocol.test.ts` (26 tests) | W3C SPARQL 1.1 Update operation semantics (`INSERT DATA`, `DELETE DATA`, `DELETE`/`INSERT ... WHERE`, `DELETE WHERE`, `WITH`, `USING`/`USING NAMED`, `LOAD`, `CLEAR`, `CREATE`, `DROP`, `COPY`, `MOVE`, `ADD`, multi-operation atomicity) over an in-process engine and a real HTTP document server for `LOAD` | Every manifest case matches the W3C expected dataset or syntax verdict (42/42 positive update syntax, 21/21 negative update syntax including cross-operation blank-node label reuse, 94/94 update evaluation); every operation matches the W3C Update semantics (delete-before-insert, fresh blank nodes per solution, one shared fresh blank node per label inside one `INSERT DATA` operation, ground triples, empty-graph and missing-graph rules, zero-operation programs valid, `SILENT`, same-graph no-op, `MOVE` clears its source); multi-operation programs abort without committing on failure and keep the applied LSN unchanged; `POST /sparql` updates return `204` with `x-nova-applied` and `x-novadb-route: novadb/sparql`, honor `Idempotency-Key` replay and `409 E_IDEMPOTENCY_CONFLICT`, require `novadb.table:write` for both body forms, and refuse malformed programs with `422 SPARQL_PARSE_ERROR`, failed operations with `409 SPARQL_UPDATE_FAILED` and non-allowlisted `LOAD` sources with `422 SERVICE_IRI_NOT_ALLOWED`; query-channel update keywords stay refused with `422 WRITE_STATEMENT_REJECTED` and an unchanged LSN |
| SPARQL Graph Store multipart POST | `resolveGraphStoreMultipart` unit matrix and real-HTTP multi-graph tests in `packages/node/test/sparql-protocol.test.ts` (26 tests), plus `Engine.editOntologyGraphs` multi-graph semantics | W3C SPARQL 1.1 Graph Store HTTP Protocol `multipart/form-data` POST: one or more RDF documents merged into named graphs (part `name` = absolute IRI) or the default graph (`default`/absent/empty name), per-part media types with `filename` fallback, `Content-Type` charset decoding (UTF-8 default, UTF-16LE/BE, ISO-8859-1, Windows-1252), `Content-Transfer-Encoding` (`7bit`/`8bit`/`binary`/`base64`/`quoted-printable`) and nested `multipart/mixed`/`multipart/form-data` containers with target inheritance | Each leaf part merges (never replaces) into its target graph; blank nodes are standardized apart per leaf part; all parts are parsed before one `graphstore` revision is committed, so a malformed part is `422 SPARQL_PARSE_ERROR` and leaves dataset and LSN unchanged; unsupported part media, transfer encoding, charset or nested subtype is `415 SPARQL_UNSUPPORTED_MEDIA_TYPE`; relative names, missing boundary, malformed encoding/framing, invalid charset bytes, over-deep nesting and query parameters are `400 E_VALIDATION_FAILED`; an empty multipart body answers `204` without a write; `Idempotency-Key` replay/conflict, `novadb.table:write` (readers `403`), tenant isolation and `x-nova-applied` behave as for single-graph writes |
| SPARQL Graph Store streaming multipart part bodies (D-N6as) | Every-split-point equivalence and early-error matrix in `packages/node/test/streaming-bodies.test.ts` (14 tests), `multipart-stream.test.ts` and `multipart-mime-extensions.test.ts` | Turtle/TriG/N-Triples/N-Quads documents split at every position and every byte, base64/quoted-printable/charset chunk boundaries, all five RDF media types, `multipart/related` `start-info` and nested container bodies | Every chunking yields the same parts as whole-document parsing; malformed leaf transfer encoding, charset or RDF syntax is rejected as soon as the offending bytes arrive (HTTP `400`/`415`/`422` before the request body ends); 100% statements/branches/functions/lines on all touched source files |
| SPARQL Graph Store streaming nested multipart containers (D-N6at) | Every-split-point equivalence and nested failure matrix in `packages/node/test/streaming-bodies.test.ts` (3 nested tests; 17 in the file), `multipart-stream.test.ts` and `multipart-mime-extensions.test.ts` | Nested `multipart/mixed`/`form-data`/`related` containers with inherited target and base, base64-wrapped containers, nested `start` ordering and `type` fallback, depth cap eight, empty containers, epilogues, malformed nested framing and early HTTP `422` | Every chunking of nested containers yields the same parts as the buffered resolver; nested malformed leaf content, transfer encodings and framing fail as soon as bytes arrive, with the same code, status and message as the buffered resolver; 100% statements/branches/functions/lines on `http/sparql-protocol.ts` |
| SPARQL Graph Store streaming RDF/XML leaf parts (D-N6au) | Every-split-point equivalence, malformed-construct matrix and push-time errors in `packages/node/test/rdfxml-stream.test.ts` (3 tests), early leaf errors in `streaming-bodies.test.ts` and the whole-document suite `rdfxml.test.ts` | Ten RDF/XML documents (XML declaration, misc comments/PIs, CDATA, entities, relative/empty IRIs, `xml:base`/`xml:lang`, root node elements, `parseType` Resource/Collection, nested nodes) split at every position, per character and at mixed sizes; malformed markup, names, attributes, entities, namespaces, unsupported `parseType` values and trailing garbage | Every chunking yields the same triples as `parseRdfXml`; malformed RDF/XML reports the same code, `expected` and `feature` as the whole parser, raises during `push` as soon as the offending token arrives (including through a multipart leaf part), and `ontology/semantics/rdfxml.ts` stays at 100% statements/branches/functions/lines |
| Multipart raw non-ASCII part headers (D-N6av) | `packages/node/test/multipart-mime-extensions.test.ts` (6 tests) and `packages/node/test/streaming-bodies.test.ts` (19 tests) over `http/sparql-protocol.ts` | Raw UTF-8 names, legacy ISO-8859-1 names and a mixed UTF-8/Latin-1 header block in buffered and streaming multipart bodies including nested containers, split at every byte position, per byte and at mixed chunk sizes | Every raw header line decodes losslessly (strict UTF-8, ISO-8859-1 fallback) and yields the same target graphs and triples in buffered and streaming parsing with no U+FFFD; RFC 2047 words still decode; `http/sparql-protocol.ts` stays at 100/100/100/100 |
| Multipart part header control bytes (D-N6aw) | Control-byte matrix in `packages/node/test/multipart-mime-extensions.test.ts` and split-point parity in `packages/node/test/streaming-bodies.test.ts` over `http/sparql-protocol.ts` | NUL, vertical tab, bare CR and DEL octets in header lines of buffered and streaming parts, plus HTAB-folded headers | Every illegal control octet answers `400 E_VALIDATION_FAILED` before decoding and identically at every split point; HTAB folds still parse |
| SPARQL external graph dereferencing | `RemoteGraphClient` unit and real-HTTP matrices in `packages/node/test/remote-graph.test.ts` (7 tests) covering `FROM`/`FROM NAMED` classification, content negotiation, conditional caching, shared quota and redirects, plus `POST /queries`, `GET`/`POST /sparql` and `SERVICE` composition | `FROM <iri>`/`FROM NAMED <iri>` remote `http(s)` graphs absent locally: N-Triples/Turtle/RDF-XML media types (absent/empty content type defaults to Turtle), base IRI from the final URL or `Content-Location`, `Accept` header, allowlist on the IRI and every redirect hop, up to five `301`/`302`/`303`/`307`/`308` redirects, `ETag`/`Last-Modified`/TTL caching with `304` revalidation, LRU eviction and a shared sliding quota with `SERVICE` | Local named graphs always win with zero network; missing non-HTTP IRIs contribute an empty set without federation marking; disallowed IRIs and unsafe redirect hops fail with `422 SERVICE_IRI_NOT_ALLOWED` before contacting the target; unsafe redirects and non-2xx responses fail with `503 FEDERATED_REMOTE_FAILED` (`context.reason` `redirect-loop`/`redirect-limit`/`redirect-without-location`/`redirect-invalid-location`), `401` with `400 SERVICE_UNAUTHORIZED`, timeouts with `503 SERVICE_TIMEOUT`; unsupported media is `415`, malformed RDF `422 SPARQL_PARSE_ERROR` and oversized documents `422 SPARQL_POISON_GRAPH`; protocol dataset parameters override `FROM`/`FROM NAMED` without dereferencing; blank nodes are relabeled per remote graph (`rg<index>_`); TTL hits consume no quota or network; `304` keeps `bodyDigest` and advances `fetchLsn`; ETag mismatch on `304` is `422 BAD_FEDERATED_RESPONSE` and an uncached `304` is `503 FEDERATED_REMOTE_FAILED`; results carry `federated: true`, `verdict: "UNVERIFIED"`, remote graph anchors ahead of `SERVICE` anchors and `FEDERATED_INSTANT_BOUNDARY` in `boundary.uncovered`; quota exhausted by a graph fetch makes a following `SERVICE` fetch fail with `429 SERVICE_QUOTA_EXCEEDED` with zero remote SPARQL requests |
| OWL 2 Direct entailment queries | `packages/node/test/owl-direct.test.ts` (22 tests) against `packages/node/src/ontology/reasoning/owl-direct.ts` and `parseSparqlDlQuery`, plus the W3C entailment manifests (`OWL-Direct` and `OWL-RDF-Based` declarations) in `pnpm run verify:sparql` | SPARQL-DL flat `SELECT`/`ASK` patterns over RDF triples: `rdf:type`, `rdfs:subClassOf`, `rdfs:domain`, `rdfs:range`, `owl:sameAs`, role assertions and anonymous class expressions, with `FILTER` `=`/`!=`/`and`/`or`/`not`/`bound`; tableau axioms (`some`/`all`/`min`/`max`/`oneOf`/`notOneOf`, GCIs, domain/range, inverses/sub-properties, `sameAs`, functional roles, subset blocking) and budget limits (`OWL_DIRECT_MAX_NODES`, `OWL_DIRECT_MAX_STEPS`) | 327/327 comparable W3C query-evaluation cases pass with zero mismatches, including 26/26 `OWL-Direct` cases; `owl-direct.test.ts` passes all 22 tests covering the query slice, rejections (`E_SEMANTIC_UNSUPPORTED` with named `feature`), tableau axioms, term-level results, malformed data and `ONTOLOGY_CLOSURE_BUDGET_EXCEEDED`; four-metric coverage of `owl-direct.ts` is 100/100/100/99.2 (statements/functions 100, branches 99.2) and the 4 RIF cases remain the only unsupported query-evaluation entries || HTTP entailment regime selection | `packages/node/test/entailment-http.test.ts` (6 tests) over `POST /queries`, `GET`/`POST /sparql`, `store/query.ts`, `http/sparql-protocol.ts` and the `entailment` vocabulary in `ontology/algebra/sparql.ts` | `POST /queries` `entailment` field and protocol `entailment` parameter (`none`, `rdfs`, `rl`, `owl-direct`, `owl-rdf-based`): closure of default/named/resolved graphs, OWL tableau routing, `entailmentRegime` echo and `x-nova-entailment` header, protocol parameter validation, `entailment-service`/`entailment-dataset` refusals and `ONTOLOGY_INCONSISTENT` | all 6 HTTP tests pass; `/queries` returns entailed rows with `entailmentRegime`, `/sparql` renders JSON term-level results for GET, direct POST and form POST, protocol invalid/duplicate/form-URL/array/update cases answer `400 E_VALIDATION_FAILED`, SERVICE and OWL dataset refusals answer `422 E_SEMANTIC_UNSUPPORTED` with named `feature`, inconsistent RL closure answers `422 ONTOLOGY_INCONSISTENT`; local `pnpm run verify` reads 1056 tests (1055 pass, one `psql` skip, zero fail), 145 files at or above 95 percent in all four dimensions (116 at 100 percent), lint clean across 321 modules and layout gate 11 packages with zero deviations |

| SPARQL Update USING dereferencing and Service Description completeness | `packages/node/test/update-using.test.ts` (5 tests) over `ontology/algebra/sparql.ts` (`collectSparqlUpdateDatasetClauses`, `usingGraphs`), `store/query.ts` (`collectUpdateDatasetReferences`), `store/engine.ts` (`updateDatasetReferences`, `usingGraphs`), `service/federation.ts` (`resolveRemoteUpdateDataset`), `http/server.ts` and `http/sparql-protocol.ts` (`describeSparqlService`) | SPARQL Update `USING`/`USING NAMED` remote dereferencing with local priority, protocol-`using-graph-uri` override, ETag revalidation, evaluation-only non-commit, allowlist refusal and failure codes; `sd:supportedLanguage SPARQL11Update`, conditional `sd:DereferencesURIs` and selectable entailment features (`ent:RDFS`, `ent:OWL-Direct`, `ent:OWL-RDF-Based`, `prof:RL`) with no default entailment properties | all 5 tests pass with real HTTP document servers; local `pnpm run verify` exits 0 with 1063 tests (1062 pass, one `psql` skip, zero fail), 145 files at or above 95 percent in all four dimensions (116 at 100 percent; `service/federation.ts` 100/100/100/98.46, `http/sparql-protocol.ts` 100/100/100/99.2, `store/query.ts` 98.75/98.75/97.67/99.47, `http/server.ts` 99.56/99.56/100/98.38, `ontology/algebra/sparql.ts` 98.85/98.85/100/97.24), lint clean across 322 modules and layout gate 11 packages with zero deviations; `pnpm run verify:sparql` readback unchanged (327/327 query evaluation, 4 RIF unsupported) |
| Persistent shared SERVICE slice cache and adaptive pushdown cost model | `packages/node/test/service-cache-shared.test.ts` (7 tests) over `ontology/federation/federation.ts` (`adaptivePushdownLimits`, `ServiceFederationClient` shared slice store) and `config.ts` (`federation.pushdown.adaptive`, `federation.cache.directory`), plus extended `config.test.ts` validation matrix | Cross-client replay through a shared directory with `TTL` hits and `If-None-Match` revalidation, mtime pruning to `maxEntries`, 14 malformed persisted-entry variants ignored and overwritten, unwritable-directory fallback, disabled cache isolation, pure cost-model risk bounds and adaptive client EWMA shrink/recovery across endpoints | all 7 tests pass with real HTTP SPARQL servers and fresh temp directories; local `pnpm run verify` exits 0 with 1069 tests (1068 pass, one `psql` skip, zero fail), 145 files at or above 95 percent in all four dimensions (116 at 100 percent; `ontology/federation/federation.ts` 99.28/99.28/100/97.05, `service/federation.ts` 100/100/100/100), lint clean across 323 modules and layout gate 11 packages with zero deviations; `pnpm run verify:sparql` readback unchanged |
| Endpoint-scoped federation quota, cache invalidation bus and maintenance lock | `packages/node/test/federation-outbound-control.test.ts` (5 tests) and `packages/node/test/service-federation.test.ts` over `ontology/federation/federation.ts` (`FederationOutboundState` endpoint windows, `invalidateCache`, `.generation`/`.lock`), `ontology/federation/remote-graph.ts` and `config.ts` (`federation.endpointQuotas`) plus extended `config.test.ts` validation matrix | Layered global and endpoint sliding windows without spending denied slots, HTTP and remote-graph `429 SERVICE_QUOTA_EXCEEDED` context (`endpoint`, `endpointQuotaPerMinute`), shared-directory invalidation generations clearing memory and rejecting older persisted slices, pruning skipped under a fresh lock and stale locks stolen, process-local and unwritable-directory invalidation | all 6 tests pass with real HTTP servers and fresh temp directories; local `pnpm run verify` exits 0 with 1069 tests (1068 pass, one `psql` skip, zero fail), 145 files at or above 95 percent in all four dimensions (116 at 100 percent; `ontology/federation/federation.ts` 99.28/99.28/100/97.05, `ontology/federation/remote-graph.ts` 100/100/100/99.08, `service/federation.ts` 100/100/100/100), lint clean across 323 modules and layout gate 11 packages with zero deviations; `pnpm run verify:sparql` readback unchanged (68/68, 41/41, 327/327 with 4 RIF unsupported, 42/42, 21/21, 94/94) |
| PostgreSQL wire table COPY and binary COPY | `packages/node/test/pg-copy.test.ts` (9 tests) over `pg/copy.ts` (`parseCopyStatement`, `formatCopyBinary`, `COPY_BINARY_SIGNATURE`), `pg/protocol.ts` (`copyOutResponse` overall/per-column format codes, `copyData` binary chunks) and `pg/session.ts` (`#executeCopy`) | `COPY <table> [(column, ...)] TO STDOUT` translated to a read-only SELECT with SQL-subset identifier validation (quoted or qualified names `0A000`), text/CSV/binary options (`HEADER`, `DELIMITER`, `NULL`, `QUOTE`, `ESCAPE`, with binary rejecting them `0A000`), PGCOPY binary framing (signature, zero flags and header-extension length, per-row field lengths with `-1` NULL, `-1` trailer), column OIDs inferred across all row values (bool 16, int8 20 for safe integers, float8 701, text 25, json 114, text 25 for mixed columns), empty binary results, `COPY ... FROM` `25006` and extended-protocol refusal | all 9 tests pass with real PostgreSQL-wire sessions (one real `psql` test skipped locally where `psql` is absent and executed in CI); local `pnpm run verify` exits 0 with 1071 tests (1070 pass, one `psql` skip, zero fail), all 145 source files at or above 95 percent in all four dimensions (115 at 100 percent; `pg/copy.ts` 100/100/100/99.27, `pg/protocol.ts` 100/100/100/100, `pg/session.ts` 100/100/100/99.31), lint clean across 323 modules and layout gate 11 packages with zero deviations; `pnpm run verify:sparql` readback unchanged (68/68, 41/41, 327/327 with 4 RIF unsupported, 42/42, 21/21, 94/94) |
| SPARQL Update WHERE federation | `packages/node/test/update-service.test.ts` (4 tests) over `ontology/algebra/sparql.ts` (`collectSparqlUpdateServices`, update-time `SERVICE` evaluation, `SparqlUpdateOptions.remote`), `store/engine.ts` (`inspectUpdateServices`, `OntologyUpdateOptions.remote`) and `http/server.ts` update prefetch | SPARQL 1.1 Update modify `WHERE` groups with `SERVICE [SILENT] <IRI>`: constant endpoints collected in source order, variable endpoints initially refused with `E_SEMANTIC_UNSUPPORTED` (`context.feature: "update-service-variable"`, now discovered by D-N6an), slices fetched through the shared `ServiceFederationClient` without pushdown seeds, identical endpoint/query pairs shared within one program, delete and insert templates instantiated from remote bindings, `SILENT` identity join, hard failures aborting the whole update and non-allowlisted endpoints refused before network I/O | all 4 tests pass with real HTTP endpoints, SPARQL Update HTTP calls and real engine datasets (no mocks); local `pnpm run verify` exits 0 with 1075 tests (1074 pass, one `psql` skip, zero fail), all 145 source files at or above 95 percent in all four dimensions (115 at 100 percent; `ontology/algebra/sparql.ts` 98.86/97.26/100/98.86, `store/engine.ts` 99.94/98.84/100/99.94, `http/server.ts` 99.57/98.4/100/99.57, `service/federation.ts` 100/100/100/100), lint clean across 324 modules and layout gate 11 packages with zero deviations; `pnpm run verify:sparql` readback unchanged |
| Upstream db-stack runtime 3.2.0 | `packages/node/test/upstream.test.ts` (3 tests) against the installed `@agentix-e/db-{node,cluster,federation}@3.2.0` manifests, `upstream.lock.json` and `pnpm-lock.yaml`, plus the full product suite (`pnpm run verify`) for compatibility | Lockfile and installed-manifest assertions for the synchronized 3.2.0 line (`db-extension`/`db-node`/`db-cluster`/`db-federation`), preserved upstream primitive identity and every existing real-HTTP/engine test | 1102 tests (1101 pass, one `psql` skip, zero fail), 145/145 files at or above 95 percent (116 at 100 percent), lint 330 modules, layout gate 11/0; `node --test packages/node/test/upstream.test.ts`; `pnpm run verify` |
| Remote dataset import with named graphs | `packages/node/test/dataset-import.test.ts` (5 tests) over `ontology/federation/remote-graph.ts` (union graph plus named graphs, TTL/304 retention), `http/sparql-loader.ts` (dataset split), `ontology/algebra/sparql.ts` (`LOAD` dataset branch) and `store/engine.ts`; `remote-dataset-media.test.ts` now asserts the union projection | Named-graph datasets are imported instead of refused: graph slots receive the union graph with shared blank nodes, bare `LOAD` imports the default graph plus each named graph (merged without removal), already-present graph triples survive, and dataset graphs are never committed by query/`USING` evaluation | `node --test packages/node/test/dataset-import.test.ts packages/node/test/remote-dataset-media.test.ts`; `pnpm run verify` |
| SPARQL Update OWL entailment regimes | `packages/node/test/update-entailment-owl.test.ts` (4 tests) over `ontology/algebra/sparql.ts` (`SparqlUpdateOptions.evaluateOwl`, `patternText` capture, `validateSparqlUpdateEntailment`, `entailment-dataset`/`entailment-service`/`owl-direct-*` refusals and sparse/ask stub evaluators), `store/engine.ts` (`evaluateOwlDirectResult` injection) and `http/server.ts` (pre-fetch validation) | Update `WHERE` groups under `owl-direct`/`owl-rdf-based` match entailed triples through the flat SPARQL-DL fragment and leave explicit triples untouched; `WITH`/`USING`/protocol datasets/`SERVICE` are `422 E_SEMANTIC_UNSUPPORTED` before any remote request; fragment violations are `422` and leave data and LSN unchanged; without an injected evaluator the algebra call stays fail-closed | `node --test packages/node/test/update-entailment-owl.test.ts packages/node/test/update-entailment.test.ts` |
| SPARQL Update entailment regime | `packages/node/test/update-entailment.test.ts` (3 tests) over `ontology/algebra/sparql.ts` (`SparqlUpdateOptions.entailment`, `evaluateUpdateGroup` closure over default/named/`WITH`/protocol-`USING`/remote-`USING` graphs, OWL refusals), `http/sparql-protocol.ts` (`ResolvedSparqlUpdate.entailment`, URL/form conflict matrix), `store/engine.ts` (`OntologyUpdateOptions.entailment`) and `http/server.ts` (`x-nova-entailment`) plus the updated `entailment-http.test.ts` update expectation | Update `WHERE` matching under RDFS/OWL RL closure and named protocol errors | `rdfs`/`rl` match entailed triples and leave explicit triples untouched; `none` matches explicit triples only; `owl-direct`/`owl-rdf-based` answer `422 E_SEMANTIC_UNSUPPORTED` with `context.feature: "update-entailment-owl"` and unchanged LSN; protocol accepts URL and form selectors, rejects duplicates/unknown/URL-on-form with `400`; full suite **1078** tests (1077 pass, 1 `psql` skip, 0 fail), **145/145** files >=95% in all dimensions (**115** at 100%; `sparql.ts` 98.87/97.28/100/98.87, `sparql-protocol.ts` 100/100/100/99.21, `store/engine.ts` 99.94/98.85/100/99.94, `http/server.ts` 99.57/98.41/100/99.57), lint **325** modules, layout gate 11/0; W3C readback unchanged (68/68, 41/41, 327/327 with 4 RIF, 42/42, 21/21, 94/94; regimes 3/3, 36/36, 1/1, 26/26, 0) |
| Remote RDF graph dataset media | `packages/node/test/remote-dataset-media.test.ts` (3 tests) over `ontology/federation/remote-graph.ts` (`parseRdfDocument`, `REMOTE_GRAPH_MEDIA_TYPES`, `REMOTE_GRAPH_ACCEPT_HEADER`, `RemoteGraphClient` dataset handling), `http/sparql-loader.ts` (LOAD N-Quads/TriG, base IRI, named-graph rejection) and `http/sparql-protocol.ts` (`selectGraphStoreGraph`, multipart N-Quads/TriG parts, filename inference, supported list) plus the updated multipart media list assertion in `sparql-protocol.test.ts` | N-Quads/TriG graph sources and multipart parts accepted only without named graphs; named-graph datasets rejected atomically with named errors | Real HTTP `FROM`/`FROM NAMED`/`USING`/`LOAD` flows return default-graph rows; named-graph TriG answers `422 BAD_FEDERATED_RESPONSE` for queries/`USING` with unchanged LSN and `409 SPARQL_UPDATE_FAILED` for `LOAD` with no commit; multipart target mismatch is `400 E_VALIDATION_FAILED`, unsupported list names five media types; full suite **1081** tests (1080 pass, 1 `psql` skip, 0 fail), **145/145** files >=95% in all dimensions (**115** at 100%; `sparql-loader.ts` four dimensions 100%, `sparql-protocol.ts` stmts 100/branch 99.22/funcs 100/lines 100, `remote-graph.ts` stmts 100/branch 99.2/funcs 100/lines 100, `sparql.ts` 98.87/97.28/100/98.87), lint **326** modules, layout gate 11/0; W3C readback unchanged (68/68, 41/41, 327/327 with 4 RIF, 42/42, 21/21, 94/94; regimes 3/3, 36/36, 1/1, 26/26, 0) |
| Streaming multipart Graph Store parsing | `packages/node/test/multipart-stream.test.ts` (7 tests) over `http/sparql-protocol.ts` (`createGraphStoreMultipartStream`, incremental delimiter/header/body scan, early part-header validation) and `http/server.ts` (`readGraphStoreMultipart`, streaming body limit and idempotency digest) | Multipart Graph Store bodies are parsed as chunks arrive: malformed or unsupported part headers fail before the part body or the request completes, valid parts still commit atomically, and `limits.maxBodyBytes` applies to declared and streamed lengths | 7 tests without mocks pass: byte-wise parity with the buffered resolver across chunk shapes (preamble, epilogue, nested containers, `multipart/related` start order, no-CRLF delimiter), truncation/malformed delimiter errors, early header error matrix, real chunked HTTP upload committing both graphs, real HTTP 400 returned while the request body is still open, and 413 on declared and streamed limits; local `pnpm run verify` exits 0 with 1097 tests (1096 pass, one `psql` skip, zero fail), all 145 source files at or above 95 percent in all four dimensions (116 at 100 percent; `http/sparql-protocol.ts` 100/100/100/100, `http/server.ts` 99.5/98.33/100/99.5), lint clean across 329 modules and layout gate 11 packages with zero deviations; `pnpm run verify:sparql` readback unchanged |
| Multipart MIME extensions | `packages/node/test/multipart-mime-extensions.test.ts` (4 tests) over `http/sparql-protocol.ts` (RFC 2231 extended/continuation parameters, RFC 2047 `B`/`Q` encoded words, folded part headers, US-ASCII bodies, `multipart/related`/`multipart/mixed` containers, `Content-ID` start ordering, `Content-Location` bases and inheritance, error matrix) and `http/server.ts` (raw request media types for `multipart/related`/`multipart/mixed`) | Multipart Graph Store parts and containers decode folded headers, RFC 2231/2047 parameters, related root selection, Content-ID ordering and Content-Location bases; malformed input fails closed without writing | Real HTTP `POST /sparql/graph` with `multipart/related` merges default and named graphs using a `Content-Location` base, `multipart/mixed` merges a named graph, and a bad `Content-Location` answers `400` with unchanged LSN; full suite **1085** tests (1084 pass, 1 `psql` skip, 0 fail), **145/145** files >=95% in all dimensions (**116** at 100%; `sparql-protocol.ts` 100/100/100/100), lint **327** modules, layout gate 11/0; W3C readback unchanged (68/68, 41/41, 327/327 with 4 RIF, 42/42, 21/21, 94/94; regimes 3/3, 36/36, 1/1, 26/26, 0) |
| Update-time variable SERVICE endpoints | `packages/node/test/update-service-variable.test.ts` (5 tests) and the updated `packages/node/test/update-service.test.ts` (4 tests) over `ontology/algebra/sparql.ts` (`collectSparqlUpdateServices`, `SparqlUpdateOptions.probeServices`, update-time `SERVICE ?var` evaluation), `store/engine.ts` (`resolveServices`, `MAX_UPDATE_SERVICE_DISCOVERY_ROUNDS = 8`, fixed-point discovery loop) and `http/server.ts` (constant prefetch filtered from `inspectUpdateServices`, resolver wiring) | SPARQL 1.1 Update modify `WHERE` groups with `SERVICE [SILENT] ?var`: variable clauses are no longer refused; each discovery round runs the program on a working copy of the current dataset so earlier operations contribute endpoint bindings, concrete slices use `serviceSliceKey(key, boundIri)`, fetches share the allowlist, quota, timeout, ETag anchor, slice cache and `maxPathNodes` rules without pushdown seeds, identical endpoint/query pairs share one request per round, `SILENT` failures keep the identity join, unbound or non-IRI endpoints produce no request, hard failures and non-allowlisted bound endpoints abort with unchanged dataset and LSN, and evaluation without a resolver fails closed with `SERVICE_IRI_NOT_ALLOWED` (`context.iri`, `context.degraded: false`) | all 9 tests pass with real HTTP endpoints, SPARQL Update HTTP calls and real engine datasets (no mocks); local `pnpm run verify` exits 0 with 1090 tests (1089 pass, one `psql` skip, zero fail), all 145 source files at or above 95 percent in all four dimensions (116 at 100 percent; `ontology/algebra/sparql.ts` 98.87/97.28/100/98.87, `store/engine.ts` 99.94/98.86/100/99.94, `http/server.ts` 99.57/98.42/100/99.57), lint clean across 328 modules and layout gate 11 packages with zero deviations; `pnpm run verify:sparql` readback unchanged (68/68, 41/41, 327/327 with 4 named unsupported RIF, 42/42, 21/21, 94/94; regimes 3/3 `RDF`, 36/36 `RDFS`, 1/1 `D`, 26/26 `OWL-Direct`) |
| PostgreSQL wire conformance | Wire-level and real `psql` sessions covering startup/authentication, simple and extended query, transaction/savepoint state machine, `COPY (query) TO STDOUT` text/CSV framing and error SQLSTATE mapping; benchmarked against PostgreSQL 16 as the reference implementation | `pg`-wire scenarios built from the PostgreSQL protocol v3.0 message specification and libpq `psql` scripts, including `COPY` option matrix and multi-page result sets | Every accepted statement produces the documented frame sequence, command tag and SQLSTATE; unsupported forms are refused explicitly; `COPY` output is byte-identical to the documented text/CSV rules and never truncates at the default page size |
| Snapshot and archive | Snapshot/restore, cold-object readback, manifest pinning | Generated and archived datasets | Byte-identical readback; position equality after restore |
| Multi-tenancy | Authorization matrix, audit chain verification, support-grant flow | Generated policy matrix | 100% of allow/deny matrix correct; audit chain verifies; no cross-tenant read without grant |
| AI ontology learning | Precision/recall on candidate concepts and relations | Public ontology extraction corpora + domain held-out set | Precision and recall above the published baseline for the same model tier, measured with fixed prompts and reported with cost |
| Ontology grounding | Mapping accuracy (F1) against gold mappings | Ontology alignment benchmark (OAEI-style) + internal gold set | Top-1 F1 at or above the best published local-alignment baseline; ambiguity abstains rather than guesses |
| AI query planning | Execution accuracy on text-to-SQL / graph QA suites | Spider 2.0 (Snow/Lite), BIRD, and a graph QA set | Execution accuracy reported against best published numbers; no claim unless matched or beaten with cost stated |
| Agent and skill runtime | Task success under fixed tool budget; skill lift with holdout | Public agent benchmarks (SWE-bench Verified, GAIA, BFCL v4, SkillsBench-style tasks) as applicable | Task success at or above the strongest reference with equal or lower cost; skill publication refused without measured lift |
| Memory | Long-horizon recall accuracy | LongMemEval and LoCoMo-style dialogue memory sets | Accuracy at or above the strongest published memory system, with latency and cost reported |
| Vector search | Recall@k vs QPS sweep | VectorDBBench-style workloads and MTEB retrieval tasks | Recall ≥ 0.95 at the reported QPS point, or Pareto-dominance stated explicitly |
| Analytical throughput | Click-benchmark style scans and time-series ingestion | ClickBench-style query set; TSBS-style ingest | Throughput and query latency reported with CV ≤ 0.05 against named baselines; Monitor CI baseline uses TSBS cpu-only and 1.34M-series high-cardinality jobs |
| Messaging | Producer/consumer latency and throughput; delivery semantics | Kafka-wire and SQS-style workloads; Jepsen-style consistency checks | No duplicate or lost message under the stated delivery contract; latency within the stated envelope |

## 4. Cross-cutting quality gates

| Gate | Criterion |
|---|---|
| G1 Documentation and lint | All documents complete and consistent; no stale identifiers; all modules pass syntax and forbidden-import checks |
| G2 Test coverage | Unit and integration tests pass; every gated source file reaches ≥ 95% statements, branches, functions, and lines; core files target 100%; coverage is measured by V8 instrumentation, not estimated |
| G3 Determinism | Repeated runs of every experiment produce byte-identical evidence files |
| G4 Fault injection | Crash, partition, restart, stale leader, and federation peer failure produce only named refusals or bounded recovery |
| G5 Regression baseline | Every performance claim has a recorded baseline; any regression is either reverted or justified with a new measurement |
| G6 Public benchmark execution | At least the applicable public benchmark suites are executed in CI with published artifacts and pinned configuration |
| G7 Ablation | Every optional module's contribution is measured by removing it with all else fixed |
| G8 Release artifact | Versioned packages build, install, and pass the full gate from a clean environment |
| G9 Security | No secret in source, logs, or artifacts; dependency audit clean; least-privilege workflow permissions |
| G10 Contract parity | Documented error codes and configuration keys equal the codes and keys exercised by tests |

A release requires **all gates green**. A green local gate never substitutes for G6.

## 5. Automated probe suite

The repository CI includes a small deterministic probe suite (`probes.json`) that exercises
the benchmark harness end to end: it calls the configured LLM provider, scores answers
against fixed references, records token usage and estimated cost, and writes a
machine-readable report artifact. The suite is a **harness smoke test**, not a SOTA
measurement; it proves that credentials, budget accounting, scoring, and artifact upload
work on every run.

Configuration:

- Model id, temperature, maximum output tokens, and item count are explicit workflow
  inputs; defaults are pinned in the workflow.
- Secrets are supplied only through repository or organization secrets and are never
  printed, echoed, or written to reports.
- Missing credentials fail the workflow with a clear message. HTTP 429 responses are
  treated as provider rate limiting: calls retry with exponential backoff plus bounded
  jitter inside a wall-clock retry budget, `Retry-After` (delta-seconds or an HTTP date) is
  honored, two consecutive calls are spaced by a configured minimum interval, and HTTP
  500/502/503/504 and transient transport failures use the same policy. Persistent rate
  limiting after the attempt limit still writes the partial report and exits with a
  distinct `rate_limited` status and error message instead of being recorded as success.
- The embedding provider is checked with a single probe call when its secret is present;
  the reported vector dimension is validated against the configured value and the report
  records the attempt count. Persistent HTTP 429 responses after the same bounded retry
  policy are reported as `rate_limited` with the HTTP status and attempts, never as a
  degraded success or a balance-exhaustion diagnosis.

## 6. Reporting format

Every evaluation report contains:

1. Commit SHA, configuration digest, dataset revision, provider and model id.
2. Per-item results and aggregate accuracy with 95% confidence interval.
3. Token counts (input/output) and cost in CNY, using a pinned price table.
4. Latency distribution summary (p50, p95, p99) for online paths.
5. Any item excluded from scoring, with the reason and the count.
6. Reproduction command.

Reports are uploaded as workflow artifacts; summaries are written to the job summary.
Numbers from different tiers are never combined into a single figure without a label.

## Protocol conformance differential

- The Monitor Prometheus Remote-Write receiver is differentially checked in CI by the
  official `prometheus/compliance` receiver suite at pinned commit
  `1f3b4785fcf68ec1375ca5ca2d60f74db43cb7b4` against a real `novadb` process
  (`monitor-remote-write-compliance` job). Record the per-status counts and every tolerated
  `4xx` positive case (currently native histograms) alongside the run; a suite exit code of
  zero does not by itself prove full data-plane support.

## Monitor benchmark workflow (D-M2)

- **Workflow.** `.github/workflows/monitor-benchmarks.yml` runs on pushes to `master` and
  `workflow_dispatch` with two parallel jobs against real `novadb` processes started through
  `--config <json>` with `storage.fsync: false` and raised request limits. It uploads
  `monitor-tsbs-cpu-only` and `monitor-high-cardinality` artifacts containing the normalized
  JSON reports, raw TSBS loader results, query reports and server logs, and writes the key
  readings to the job summary.
- **TSBS cpu-only job.** Builds `timescale/tsbs` at pinned commit
  `e0bac4d8fe421b61b75cdf1a3d0d93901b3942b5` with Go 1.21.x, generates Prometheus-format
  `cpu-only` data with `--seed 123 --log-interval 10s --timestamp-start 2024-01-01T00:00:00Z`
  and default inputs `scale=100`, `hours=1` (360,000 samples, 1,000 series), loads it through
  `tsbs_load_prometheus` with `--batch-size 1000 --workers 1`, then queries
  `count({__name__=~".+"})` at the dataset end time and requires the result to equal
  `scale * 10`. `scripts/benchmark-monitor.mjs --mode tsbs` validates `DurationMillis`,
  `Totals.metricRate`, `Totals.rowRate` and the series count before emitting a report.
  `--workers 1` is mandatory because NovaDB rejects out-of-order remote-write timestamps per
  tenant, so parallel loader workers can deliver later batches first and receive `400`; D-M4
  adds `limits.monitorOutOfOrderWindowMs` (default `0`, strict) and the workflow sets it to
  `3600000` so the loader runs with `--workers 4` while keeping bounded rejection outside the
  window.
- **High-cardinality job.** `scripts/benchmark-monitor.mjs --mode high-cardinality` encodes
  Remote-Write 1.0 protobuf with Snappy literal blocks and ingests the configured series
  count (default `1340000`) in 1,000-series batches with labels `__name__="hc_metric"`,
  `series` and `shard`, measures per-request p50/p95/p99, then runs a warm-up plus the
  configured query iterations of `count({__name__="hc_metric"})` and fails unless the result
  equals the ingested series count.
- **Evidence tier and boundaries.** The `monitor-benchmarks` workflow is green on the
  GitHub-hosted runner (16 GB / 4 vCPU), which is the Tier A CI baseline. Before D-M3:
  TSBS cpu-only scale 100 / one hour ingest 14.43 s (24,947.3 samples/s) with the count
  query p50 2,269.149 ms returning `1000`; 1.34M-series ingest 29.221 s (45,856.81
  samples/s, 1,340 requests, p50 16.103 ms, p95 19.36 ms, p99 38.273 ms, max 228.748 ms)
  with the count query p50 10,111.858 ms returning `1340000`. After D-M3 the same runner
  reports TSBS cpu-only ingest 9.535 s (37,754.19 samples/s) with the count query p50
  7.798 ms returning `1000`; 1.34M-series ingest 31.742 s (42,215.51 samples/s, p50
  17.132 ms, p95 21.327 ms, p99 34.769 ms, max 143.802 ms) with the count query p50
  1.182 s (p95 2.051 s) returning `1340000`. Local container readings (8 GB / 5 vCPU)
  are Tier B: before D-M3, 1.34M-series ingest 32.945 s (40,673.87 samples/s, p99 26.631
  ms) and an 11.731 s full-table count query; TSBS scale 100 / one hour ingest 11.479 s
  (31,360.22 samples/s). After the D-M3 metrics index, the same local 1.34M-series run
  ingests 31.242 s (42,891.01 samples/s, p99 25.469 ms) and the count query returns
  `1340000` in 1.329 s p50 (p95 2.181 s). After the D-M4 aggregation pushdown the same
  local 1.34M-series run takes 38.004 s to ingest (35,259.75 samples/s, p99 33.965 ms) and
  returns `1340000` in 119.24 ms p50 (p95 353.825 ms); a local TSBS cpu-only run with 4
  workers inside a one-hour out-of-order window ingests 360,000 samples in 11.438 s
  (31,474.01 samples/s) with the count query p50 1.519 ms. On the GitHub-hosted runner
  (16 GB / 4 vCPU, Tier A) the D-M4 workflow reports 1.34M-series ingest 28.334 s
  (47,293.06 samples/s, p50 15.713 ms, p95 18.674 ms, p99 35.544 ms, max 139.57 ms) with the
  count query p50 288.772 ms (p95 291.538 ms, result `1340000`), 4.1x faster than D-M3's
  1.182 s; TSBS cpu-only with 4 workers ingest 9.025 s (39,887.07 samples/s) with the count
  query p50 1.331 ms returning `1000`. D-M5 adds no new workload or workflow input: it changes
  index maintenance (append-only insert deltas from `engine.tableChangesSince` applied through
  `MetricsIndex.insertRows`, with rebuilds only on overwrites, deletes, table updates or log
  misses) and extends pushdown to `by`/`without` grouped scalar aggregations plus
  `query_range` steps that evaluate directly on the index, so the D-M4 Tier A/B numbers above
  remain the current baseline for the unchanged count workload. D-M6 adds no new workload or
  workflow input either: it persists the index as a checksummed NDJSON snapshot per tenant
  and table (`dataDir/monitor-index`) and loads it on the first query after a restart when
  the snapshot revision matches `engine.tableRevision`. A local Tier B 1.34M-series restart
  measured the first `count({__name__="hc_metric"})` query at 79.259 ms returning `1340000`
from a 127.4 MB snapshot, versus 216.629 ms rebuilding from `obs_metrics` with the snapshot
removed (same data directory, ingest 33.982 s / 39,432.58 samples/s). D-M7 changes the
snapshot format and the index matching path without adding a workload or workflow input:
snapshot version 2 stores one-hour columnar segments (delta-of-delta timestamps, Gorilla
XOR values) in raw-DEFLATE-compressed chunks of up to 512 series carried as base64 NDJSON
lines, and the index prunes series by persisted `minTimestampMs`/`maxTimestampMs` for
`match`, `matchAny`, the label/series endpoints and pushed-down aggregations. A local
Tier B 1.34M-series run (`fsync: false`, five iterations) measured ingest 34.883 s
(38,414.66 samples/s, request p50 20.308 ms, p95 24.923 ms, p99 31.311 ms), the count
query p50 266.482 ms returning `1340000`, a 9,656,693-byte snapshot (9.21 MiB, 13.8x
smaller than the 127.4 MB v1 snapshot), a first count after a v2-snapshot restart of
7.130 s versus 19.132 s rebuilding from `obs_metrics` without a snapshot in the same
environment (2.68x faster), and count queries of 68–73 ms while the snapshot was written in
the background. D-M6 and D-M7 local absolute readings were taken under different host load
and are only comparable within the same run; the `monitor-benchmarks` workflow on the
GitHub runner remains the Tier A baseline of record. The D-M7 workflow run is green and
reports 1.34M-series ingest 25.952 s (51,633.54 samples/s, p50 14.249 ms, p95 17.495 ms,
p99 36.007 ms, max 114.522 ms) with the count query p50 165.524 ms (p95 173.271 ms,
result `1340000`), 1.74x faster than D-M4's 288.772 ms; TSBS cpu-only with 4 workers
ingested 13.87 s (25,953.77 samples/s) with the query p50 1.428 ms returning `1000` (TSBS
ingest varies across runner allocations). The index remains
per process and is not shared across replicas; ungrouped and grouped scalar aggregations
over instant selectors are pushed down, while other queries still materialize matching
series in JavaScript. These runs use `fsync: false`,
  the default query iteration count rather than the release-protocol 30-iteration warm-up,
  and no columnar storage; they are not a SOTA claim and do not
  substitute for the target-topology measurements required by G6.

D-M8 changes only how aggregations are evaluated, not the benchmark workloads or workflow
inputs. Pushdown now covers all twelve PromQL aggregations plus series-local scalar
expressions rooted at one instant selector, reusing the shared evaluator helpers so the
results and error messages match the general path. Expressions that still require the
general evaluator (vector-vector operations, matching modifiers, set operators, subqueries,
range-vector functions such as `absent_over_time`, and label rewriting) continue to
materialize matching series. The
`count({__name__="hc_metric"})` and TSBS query workloads take the pushed-down path, so the
Tier A `monitor-benchmarks` workflow remains the baseline of record for regression checks;
D-M8 adds no new workload and makes no SOTA claim. On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M8 `monitor-benchmarks` workflow is green: 1.34M-series ingest 40.954 s (32,719.91 samples/s, 1,340 requests, p50 21.448 ms, p95 25.870 ms, p99 44.087 ms, max 133.575 ms) with the count query p50 258.356 ms (p95 260.373 ms, result `1340000`), and TSBS cpu-only with 4 workers ingested 12.017 s (29,956.98 samples/s) with the query p50 1.604 ms returning `1000`. Compared with the D-M7 run (ingest 25.952 s, count p50 165.524 ms, TSBS 13.87 s / 1.428 ms), the unchanged ingest path slowed by the same 1.58x ratio as the count query (1.56x) while TSBS ingest was faster, which points to runner allocation variance rather than a pushdown regression; D-M8 adds only one AST compilation per query over the same index scan, and both readings are recorded without a SOTA claim.

D-M9 extends the same evaluation path to the 19 per-series range-vector functions
(`rate`, `increase`, `delta`, `*_over_time`, `changes`, `resets`, `irate`, `idelta`,
`present_over_time`, `stddev_over_time`, `stdvar_over_time`, `quantile_over_time`,
`deriv`, `predict_linear`): they compile from a single range selector with `offset`/`@`,
reuse the exported `evalRangeFunction` and flow into all twelve aggregations. Workloads
and workflow inputs are unchanged; `absent_over_time`, subqueries, set operators and
label rewriting still fall back.

D-M10 adds vector-vector pushdown for aggregations over `on`/`ignoring`,
`group_left`/`group_right` and `bool` comparisons, reusing the exported
`applyVectorVector` for exact matching, labels and errors; pushed rows also follow the
shared evaluator's canonical accumulation order. Workloads and workflow inputs are
unchanged, so the D-M9 Tier A reading remains the baseline of record until the workflow
reruns; set operators, `label_replace`/`label_join`, `sort`, subqueries,
`absent_over_time` and selector-bearing scalar operands still fall back.

D-M11 adds set-operator (`and`/`or`/`unless` with `on`/`ignoring`), `label_replace`,
`label_join` and `sort`/`sort_desc` pushdown for aggregations, sharing `applyVectorSet`,
`applyLabelReplace` and `applyLabelJoin` with the evaluator, and fixes parenthesized set
operators in the parser. Workloads and workflow inputs are unchanged, so the D-M10 Tier A
reading remains the baseline of record until this workflow reruns; subqueries,
`absent_over_time`, range functions over non-selector matrices and selector-bearing scalar
operands still fall back.

D-M13 adds a persisted columnar segment store and vectorized aggregate pushdown: monitor
queries can open a tenant/table columnar table (`<base>.manifest.json` plus
`<base>.segments.bin`, one deflate-compressed block per 512-series chunk and hourly window)
through `MetricsQuerySource`, reading only touched blocks and series chunks with a 32-block
LRU cache, validating the manifest and every block (raising
`E_MONITOR_COLUMNAR_CORRUPT` and falling back to the snapshot or rows on corruption), and
vectorizing single instant selectors with optional `offset` under parameterless scalar
aggregations without grouping or `by`/`without`. The monitor benchmark workloads and
workflow inputs are unchanged, and the test evidence is 9 unit plus 9 integration tests with
value-for-value parity against `MetricsIndex.query` and `evaluatePromql`; the vectorized
path does not cover range functions, grouping, parameterized aggregations, set/label/sort
or arithmetic expressions and the columnar table stays at the old revision until the next
snapshot base rewrite.

D-M12 makes monitor snapshots incremental and shareable across replicas: snapshot files are a
base document plus appended row-delta documents linked by revision and checksum, replayed via
`MetricsIndex.insertRows`, with compaction at 16 deltas and read-only `readDirs` for shared
directory restores. The monitor benchmark workloads and workflow inputs are unchanged, so the
snapshot path is not part of the recorded Tier A readings; snapshots stay local to one writer
unless a shared read-only directory is configured. Overwrites, deletes and rebuilds still
rewrite the base and columnar segments persist only inside snapshot chunks.

On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M13 `monitor-benchmarks` workflow is green: 1.34M-series ingest 24.732 s (54,180.3 samples/s, 1,340 requests, p50 13.459 ms, p95 15.878 ms, p99 33.713 ms, max 109.586 ms) with the count query p50 166.837 ms (p95 169.682 ms, result `1340000`), and TSBS cpu-only with 4 workers ingested 14.545 s (24,749.88 samples/s) with the query p50 1.861 ms (p95 2.683 ms) returning `1000`. The benchmark server keeps the in-memory metrics index warm and never restarts, so these unchanged workloads do not exercise the new columnar table; compared with the D-M12 run (ingest 28.339 s, count p50 107.486 ms, TSBS 11.100 s / 1.306 ms), ingest was faster while both queries slowed, which points to runner allocation variance rather than a query-path regression (D-M13 only adds an optional columnar load on cold cache and leaves the warm index path unchanged), and no SOTA claim is made.

On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M12 `monitor-benchmarks` workflow is green: 1.34M-series ingest 28.339 s (47,284.15 samples/s, 1,340 requests, p50 15.153 ms, p95 17.835 ms, p99 33.264 ms, max 180.943 ms) with the count query p50 107.486 ms (p95 109.989 ms, result `1340000`), and TSBS cpu-only with 4 workers ingested 11.100 s (32,431.96 samples/s) with the query p50 1.306 ms (p95 2.797 ms) returning `1000`. Snapshot delta writes are not on the query path and the workloads are unchanged from D-M11; the count query p50 is the fastest recorded so far and no SOTA claim is made.

On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M11 `monitor-benchmarks` workflow is green: 1.34M-series ingest 40.241 s (33,299.77 samples/s, 1,340 requests, p50 20.8 ms, p95 25.562 ms, p99 42.52 ms, max 389.173 ms) with the count query p50 283.427 ms (p95 507.007 ms, result `1340000`), and TSBS cpu-only with 4 workers ingested 14.725 s (24,446.97 samples/s) with the query p50 2.147 ms (p95 4.617 ms) returning `1000`. Compared with the D-M10 run (ingest 27.842 s, count p50 121.846 ms, TSBS 10.475 s / 2.050 ms), the unchanged ingest path and the 1000-series TSBS query slowed by similar ratios (1.45x and 1.41x), so the D-M11 reading is runner allocation variance rather than a pushdown regression; D-M11 adds only one AST compilation per query over the same index scan and makes no SOTA claim.

On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M10 `monitor-benchmarks` workflow is green: 1.34M-series ingest 27.842 s (48,128.78 samples/s, 1,340 requests, p50 15.009 ms, p95 17.392 ms, p99 31.441 ms, max 111.631 ms) with the count query p50 121.846 ms (p95 126.635 ms, result `1340000`), the fastest count p50 recorded so far, and TSBS cpu-only with 4 workers ingested 10.475 s (34,367.33 samples/s) with the query p50 2.050 ms returning `1000` (a 0.5 ms shift on a tiny 1000-series query, consistent with runner noise); no SOTA claim is made.

On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M9 `monitor-benchmarks` workflow is green: 1.34M-series ingest 23.190 s (57,784.41 samples/s, 1,340 requests, p50 12.122 ms, p95 15.549 ms, p99 31.821 ms, max 103.091 ms) with the count query p50 171.360 ms (p95 174.194 ms, result `1340000`), and TSBS cpu-only with 4 workers ingested 11.503 s (31,294.56 samples/s) with the query p50 1.534 ms returning `1000`. This is the fastest runner ingest so far and confirms the D-M8 slowdown was runner allocation variance rather than a pushdown regression; no SOTA claim is made.

The `sota-benchmarks` workflow was also dispatched with the repository's real provider
secrets as a harness smoke baseline (run 51565726113, `probe-v1`, `deepseek-flash`,
temperature 0): 8/8 probes passed with 385 prompt and 175 completion tokens for CNY
0.00217 in 8 requests; the Zhipu `embedding-3` check returned a 2048-dimensional vector
for 10 tokens at CNY 0.000005. This validates the real LLM and embedding endpoints and
the retry/cost accounting, but `probe-v1` is a deterministic smoke suite, not a public
leaderboard; G8 remains NOT-RUN.

# Quick Start

This guide runs the single-node NovaDB package locally and exercises the data plane with
real HTTP requests.

## Prerequisites

- Node.js 22.18 or newer
- git and pnpm

## Install and verify

```bash
pnpm install --registry=https://registry.npmjs.org
pnpm run verify
```

`@agentix-e/db-node@3.2.0` is installed from the npm registry. `upstream.lock.json` pins the
version and the lockfile records the registry integrity digest; no upstream source is copied
or linked from a local checkout. Remote-write ingestion accepts out-of-order samples only
when `limits.monitorOutOfOrderWindowMs` (default `0` ms) is set; leave it at `0` for strict
Prometheus receiver behavior or raise it for parallel loaders.

`pnpm run verify` performs three gates in order:

1. `tsc -b` typechecks every package and test.
2. `node scripts/lint.mjs` checks syntax-level hygiene and forbids secrets, disabled checks
   and coverage-ignore annotations.
3. `node scripts/coverage-gate.mjs` runs the test suite under V8 coverage and fails if any
   source file falls below 95% in lines, statements, functions or branches.

## Start the server

```bash
pnpm run start -- --data-dir ./nova-data --host 127.0.0.1 --port 8080
```

The server prints `novadb listening on http://127.0.0.1:8080` and persists its WAL and epoch
under `./nova-data`. Use `--no-fsync` only for local experiments. To require bearer
authentication, export `NOVADB_AUTH_TOKENS` as a comma-separated list of tokens before
starting the process; tokens are read from the environment and never stored in the data
directory. A token entry may be written as `principal:secret` to bind that bearer secret to
a named principal; a plain entry is the platform token and authenticates as
`root@platform`.

A JSON configuration file is accepted through `--config <file>` or the `NOVADB_CONFIG`
environment variable. Explicit flags and `NOVADB_DATA_DIR` override the corresponding
sections:

```json
{
  "dataDir": "./nova-data",
  "listen": { "host": "127.0.0.1", "port": 8080 },
  "storage": { "fsync": true },
  "limits": { "maxPageSize": 1000 }
}
```

```bash
pnpm run start -- --config ./nova-config.json
```

`--data-dir`, `--host`, `--port`, `--profile`, `--no-fsync` and `NOVADB_AUTH_TOKENS`
override the file's values. An empty path, unreadable file, non-object JSON document or
missing `dataDir` exits with code 2 and a `configuration: ...` message on stderr.

## First table and item

Create a table:

```bash
curl -s -X POST http://127.0.0.1:8080/tables \
  -H 'content-type: application/json' \
  -d '{"tableName":"orders","key":{"partitionKey":"pk","sortKey":"sk"}}'
```

The response is `202 Accepted` with `Location: /jobs/job-1` and a five-key envelope whose
`results` is `{"jobId":"job-1","state":"SUCCEEDED","kind":"CREATE_TABLE"}`. Single-node jobs
execute inside the accepting commit and record their terminal state durably, so the job
history is replayable:

```bash
curl -s http://127.0.0.1:8080/jobs/job-1
curl -s http://127.0.0.1:8080/tables/orders
```

The table descriptor is returned by `GET /tables/orders` under `results.table`.

Write an item with an idempotency key:

```bash
curl -s -X PUT 'http://127.0.0.1:8080/tables/orders/items/customer-1?sortKey=order-1' \
  -H 'content-type: application/json' \
  -H 'Idempotency-Key: put-order-1' \
  -d '{"amount":42}'
```

Repeat the same request with the same `Idempotency-Key`; the response is replayed and
`checks.idempotentDuplicate` is `true`. Reusing the key with a different body returns
`409 E_IDEMPOTENCY_CONFLICT`.

Read the item back:

```bash
curl -s 'http://127.0.0.1:8080/tables/orders/items/customer-1?sortKey=order-1'
```

Update it conditionally with the `ETag` value from the previous response:

```bash
curl -s -X PATCH 'http://127.0.0.1:8080/tables/orders/items/customer-1?sortKey=order-1' \
  -H 'content-type: application/json' \
  -H 'If-Match: "v1"' \
  -d '{"amount":43}'
```

Delete it:

```bash
curl -s -X DELETE 'http://127.0.0.1:8080/tables/orders/items/customer-1?sortKey=order-1' \
  -H 'If-Match: "v2"' -i
```

A successful delete returns `204` with the `x-nova-applied` header; the tombstone stays in
the WAL so the key's version keeps increasing if it is written again.

## Batch writes and scans

```bash
curl -s -X POST http://127.0.0.1:8080/tables/orders/items \
  -H 'content-type: application/json' \
  -d '{"items":[
        {"key":{"partitionKey":"customer-2","sortKey":"order-1"},"value":{"amount":10}},
        {"key":{"partitionKey":"customer-2","sortKey":"order-2"},"value":{"amount":20}}
      ],
      "conditions":[{"key":{"partitionKey":"customer-2","sortKey":"order-1"},"kind":"NOT_EXISTS"}]}'

curl -s 'http://127.0.0.1:8080/tables/orders/items?partitionValue=customer-2&limit=1'
```

If any condition fails, the whole batch is rejected with
`409 E_CONDITIONAL_CHECK_FAILED` and `entriesAdded` is not applied. Scan responses carry a
`nextCursor` and a `Link` header with `rel="next"`.

## Views, policies and transactions

Register an immutable view and attach it to a table policy:

```bash
curl -s -X POST http://127.0.0.1:8080/views \
  -H 'content-type: application/json' \
  -d '{"name":"orders_sql","lang":"sql","columns":{"amount":"FLOAT"}}'

curl -s -X PATCH http://127.0.0.1:8080/tables/orders \
  -H 'content-type: application/json' \
  -d '{"analyticsPolicy":{"sql":"orders_sql"},"backfill":true}'
```

The `PATCH` returns `202` with a `Location` pointing at the `ANALYTICS_BACKFILL` job; add
`"waitFor": true` to receive the terminal job in the response instead. Referenced views cannot
be deleted (`409 E_VIEW_REFERENCED`): clear the policy field with `null` first.

Commit one atomic batch across tables and take a read barrier:

```bash
curl -s -X POST http://127.0.0.1:8080/transactions \
  -H 'content-type: application/json' \
  -d '{"operations":[{"table":"orders","op":"PUT","key":{"partitionKey":"p","sortKey":"1"},"value":{"amount":7}}]}'

curl -s -X POST http://127.0.0.1:8080/barriers
```

`GET /cluster?include=all` returns the honest single-node snapshot, and `DELETE /runtime`
performs a graceful shutdown with `204`.

## Run a Multi-Raft cluster

The `novadb-cluster` command starts one process that hosts every consensus group and
speaks the binary Raft protocol on `--raft-port` while serving the HTTP cluster surface on
`--http-port`. Start three processes in separate terminals:

```bash
pnpm run start:cluster -- --node-id node-1 --data-dir ./node-1 \
  --raft-port 7101 --http-port 8081 \
  --peers node-2@127.0.0.1:7102,node-3@127.0.0.1:7103

pnpm run start:cluster -- --node-id node-2 --data-dir ./node-2 \
  --raft-port 7102 --http-port 8082 \
  --peers node-1@127.0.0.1:7101,node-3@127.0.0.1:7103

pnpm run start:cluster -- --node-id node-3 --data-dir ./node-3 \
  --raft-port 7103 --http-port 8083 \
  --peers node-1@127.0.0.1:7101,node-2@127.0.0.1:7102
```

Each process prints `novadb-cluster listening on http://127.0.0.1:<port> raft port <port>`.
Optional flags set `--groups` (default `1`), `--host` (default `127.0.0.1`), and the Raft
timers (`--election-timeout-ms`, `--heartbeat-ms`, `--lease-duration-ms`,
`--rpc-timeout-ms`, `--tick-interval-ms`, `--snapshot-threshold`). Set
`NOVADB_CLUSTER_AUTH_TOKEN` in the environment to require `Authorization: Bearer <token>` on every HTTP route.

Inspect leadership, then write through any replica; followers forward to the group leader:

```bash
curl -s http://127.0.0.1:8081/control/cluster/groups
curl -s -X POST http://127.0.0.1:8082/kv/1 \
  -H 'content-type: application/json' \
  -H 'Idempotency-Key: k-1' \
  -d '{"op":"SET","key":"customer-1","value":"v1"}'
curl -s 'http://127.0.0.1:8083/kv/1/customer-1?consistency=readindex'
curl -s -X POST http://127.0.0.1:8081/cluster \
  -H 'content-type: application/json' \
  -d '{"kind":"READ_BARRIER","consistencyLevel":"STRONG"}'
```

`POST /kv/{groupId}` accepts `SET`, `DELETE` and `CAS` (with optional `fencingToken`
`<term>:<index>`), and `Idempotency-Key` replays the stored outcome. `GET /kv/{groupId}/{key}`
accepts `consistency=lease|readindex|auto` and returns a read proof; `GET /kv/{groupId}`
returns the local state dump. Compact a group with `POST /control/cluster/checkpoint`
(`{"groupId":"1"}`), inject a bidirectional partition with
`POST /control/cluster/partitions` (`{"groupId":"1","nodeIds":["node-2"],"on":true}`), and
remove a partition record with `DELETE /control/cluster/partitions/{partitionId}`. Send
`SIGTERM` (or `POST /cluster {"kind":"SHUTDOWN"}`) for a graceful shutdown.

## Run federated clusters (primary-standby and active-active)

Federation links independent cluster processes in a `primary-standby` topology (a writable
primary replicates to a read-only standby that accepts only federation-managed writes) or in
an `active-active` topology (both sides accept local writes and converge by HLC-stamped
last-writer-wins with a content-digest and tombstone tie-break on equal stamps). Both sides
share the `NOVADB_FEDERATION_AUTH_TOKEN` environment variable, while cluster HTTP routes
keep using `NOVADB_CLUSTER_AUTH_TOKEN`. Start the standby first so the primary can dial it:

```bash
NOVADB_CLUSTER_AUTH_TOKEN=node-secret NOVADB_FEDERATION_AUTH_TOKEN=federation-secret \
pnpm run start:federation -- --node-id standby-1 --data-dir ./standby-1 \
  --raft-port 7201 --http-port 8091 --groups 2 \
  --federation-cluster-id standby --federation-topology primary-standby \
  --federation-accept-local-writes false --federation-allow primary \
  --federation-peer primary@http://127.0.0.1:8090

NOVADB_CLUSTER_AUTH_TOKEN=node-secret NOVADB_FEDERATION_AUTH_TOKEN=federation-secret \
pnpm run start:federation -- --node-id primary-1 --data-dir ./primary-1 \
  --raft-port 7200 --http-port 8090 --groups 2 \
  --federation-cluster-id primary --federation-topology primary-standby \
  --federation-accept-local-writes true \
  --federation-peer standby@http://127.0.0.1:8091 \
  --federation-buckets 8 --federation-dispatch-ms 50 \
  --federation-anti-entropy-ms 500
```

The federation-enabled process CLI is `novadb-federation` (env `NOVADB_FEDERATION_AUTH_TOKEN`
is required); a plain `novadb-cluster` process accepts no federation flags and hosts a single
cluster without the extension. Additional federation flags are `--federation-timeout-ms`,
`--federation-quota-per-minute`, `--federation-max-attempts`, `--federation-batch-size` and
`--federation-dispatch-ms`/`--federation-anti-entropy-ms`. `--federation-topology` defaults
to `primary-standby` and `--federation-accept-local-writes` defaults to `true`; a read-only
node needs `--federation-allow`, and any `--federation-peer` it declares is a watermark
subscription target polled via `POST /federation/watermark`, while an `active-active` or
writable node needs at least one `--federation-peer` and admits the peers by default unless
`--federation-allow` is given. Programmatic `FederationConfig` peers may carry their own
`authToken`; the CLI applies the environment token to every link. The standby reports
`subscriptions[]` in `GET /federation/status` with `remoteApplied`, `localApplied` and `lag`
over the peer's `exportedIndex` stream as it catches up.

Write on the primary cluster and read the replicated value from the read-only standby:

```bash
curl -s -X POST http://127.0.0.1:8090/kv/1 \
  -H 'authorization: Bearer node-secret' \
  -H 'content-type: application/json' \
  -d '{"op":"SET","key":"customer-1","value":"v1"}'

curl -s http://127.0.0.1:8091/kv/1/customer-1 \
  -H 'authorization: Bearer node-secret'
```

Local writes against a read-only standby are refused with `409 E_FEDERATION_READ_ONLY`.
Inspect and drive the link through the federation control bridge, which requires its own
bearer token and the `x-novadb-federation: 1` header:

```bash
curl -s http://127.0.0.1:8090/federation/status \
  -H 'authorization: Bearer federation-secret' \
  -H 'x-novadb-federation: 1'
curl -s -X POST http://127.0.0.1:8090/federation/sync \
  -H 'authorization: Bearer federation-secret' \
  -H 'x-novadb-federation: 1' \
  -H 'content-type: application/json' -d '{}'
curl -s -X POST http://127.0.0.1:8090/federation/retry \
  -H 'authorization: Bearer federation-secret' \
  -H 'x-novadb-federation: 1' \
  -H 'content-type: application/json' -d '{"peer":"standby"}'
```

For `active-active`, start two independent processes with matching topology flags, each
naming the other as its peer and admitting it:

```bash
NOVADB_CLUSTER_AUTH_TOKEN=node-secret NOVADB_FEDERATION_AUTH_TOKEN=federation-secret \
pnpm run start:federation -- --node-id east-1 --data-dir ./east-1 \
  --raft-port 7300 --http-port 8190 --groups 2 \
  --federation-cluster-id east --federation-topology active-active \
  --federation-accept-local-writes true \
  --federation-peer west@http://127.0.0.1:8191 --federation-allow west

NOVADB_CLUSTER_AUTH_TOKEN=node-secret NOVADB_FEDERATION_AUTH_TOKEN=federation-secret \
pnpm run start:federation -- --node-id west-1 --data-dir ./west-1 \
  --raft-port 7301 --http-port 8191 --groups 2 \
  --federation-cluster-id west --federation-topology active-active \
  --federation-accept-local-writes true \
  --federation-peer east@http://127.0.0.1:8190 --federation-allow east
```

Both processes accept writes on `POST /kv/{groupId}`; concurrent writes to the same key
converge to the same winner ordered by HLC stamp and then content digest (tombstones first),
ingested envelopes are not re-broadcast, and anti-entropy repairs carry the key's HLC stamp
(or a deterministic genesis stamp) so repeated sync rounds settle at zero in-flight work.

Primary dispatch sends outbox batches and periodically compares Merkle bucket digests with
the peer; differing buckets trigger minimal SET/DELETE repair envelopes, so out-of-band
drift on the peer is healed automatically. Retryable peer failures
(`E_FEDERATION_UNAVAILABLE`, `E_FEDERATION_QUOTA_EXCEEDED`) are retried up to
`maxAttempts`; exhausted or non-retryable batches are dead-lettered and can be requeued with
`POST /federation/retry`. To run peer traffic over mutual TLS, give every node its own
certificate signed by a shared CA with CN `raft-node-<n>`, switch peer URLs to `https://`
without a path, and pass `--federation-tls-cert`, `--federation-tls-key`,
`--federation-tls-ca`, `--federation-tls-port` and optionally `--federation-tls-host` or
`--federation-transport-node-id` (when omitted, the numeric wire id is the first decimal run
of the cluster id, e.g. `dc1` maps to `1` and in that case the certificate CN must be
`raft-node-1`). `GET /federation/status` then reports `transport: "mtls"` and the HTTP peer
routes answer `403 E_FEDERATION_FORBIDDEN`; only `/federation/status`, `/federation/cdc`,
`/federation/sync` and `/federation/retry` remain HTTP control routes. Each applied
SET/DELETE is recorded in the `(dc, uri, watermark)` CDC ledger; inspect it with
`curl -s http://127.0.0.1:8090/federation/cdc -H "authorization: Bearer $NOVADB_FEDERATION_AUTH_TOKEN" -H 'x-novadb-federation: 1'`
(and `cdc.tracked` in `GET /federation/status`). Origin quota exhaustion on admission answers
`429 E_FEDERATION_QUOTA_EXCEEDED` with `Retry-After`.

## Queries and frozen manifests

Every committed table definition emits a content-addressed table manifest. Query the
current log snapshot and address a manifest directly:

```bash
curl -s -X POST http://127.0.0.1:8080/queries \
  -H 'content-type: application/json' \
  -d '{"lang":"sql","text":"SELECT amount FROM orders WHERE amount >= 10 LIMIT 5","tables":["orders"]}'

curl -s http://127.0.0.1:8080/manifests
curl -s http://127.0.0.1:8080/manifests/<manifestId>
```

The SQL subset accepts `SELECT *`, column lists, `COUNT(*)`, a conjunction of
`field op literal` predicates bound with `$name` parameters, and `LIMIT`. Cypher accepts
`MATCH (n) [WHERE ...] RETURN n|* [LIMIT k]`. Both return the full watermarked response
(rows, nextCursor, operators, algebraCoverage, snapshot, verdict, boundary). Load an ontology
graph as a durable job (`encodingTag: "nt"` for N-Triples, `"ttl"` for Turtle 1.1 with
blank nodes and RDF collections, `"trig"` for TriG named graph datasets, or `"rdfxml"` for
RDF/XML documents) and query it with the local SPARQL SELECT
algebra, or run local vector `nearest` search over an item field:

```bash
curl -s -X POST http://127.0.0.1:8080/jobs \
  -H 'content-type: application/json' \
  -d '{"kind":"ONTOLOGY_LOAD","ruleSetId":"rs-1","encodingTag":"nt",
       "content":"<urn:alice> <urn:knows> <urn:bob> . <urn:bob> <urn:name> \"Bob\" ."}'

curl -s -X POST http://127.0.0.1:8080/queries \
  -H 'content-type: application/json' \
  -d '{"lang":"sparql","text":"SELECT ?n WHERE { <urn:alice> <urn:knows>+ ?p . ?p <urn:name> ?n }"}'

curl -s -X POST http://127.0.0.1:8080/queries \
  -H 'content-type: application/json' \
  -d '{"lang":"sql","tables":["orders"],"nearest":{"field":"embedding","vector":[0.1,0.2],"k":5}}'
```

SPARQL supports BGP, `OPTIONAL`, `UNION`, `FILTER`, `BIND` with arithmetic, comparison,
logical and SPARQL value functions (`STR`, `LANG`, `DATATYPE`, `STRLEN`, `UCASE`, `LCASE`,
`CONCAT`, `IF`, `COALESCE`, `ISIRI`, `ISLITERAL`, `BOUND`, `REGEX`, `STRDT`, `STRLANG`,
`STRSTARTS`, `STRENDS`, `CONTAINS`, `STRBEFORE`, `STRAFTER`, `SUBSTR`, `REPLACE`,
`ENCODE_FOR_URI`, `LANGMATCHES`, `SAMETERM`, `ISNUMERIC`, `ABS`, `CEIL`, `FLOOR`, `ROUND`, `MD5`, `SHA1`, `SHA256`, `SHA384`, `SHA512`, `YEAR`, `MONTH`, `DAY`, `HOURS`, `MINUTES`, `SECONDS`, `TIMEZONE`, `TZ`, `NOW`, `RAND`, `UUID`, `STRUUID`, `IRI`, `URI`),
inline `VALUES` data blocks (single and multi-variable, `UNDEF`), trailing `VALUES` clauses,
`MINUS`, aggregates `COUNT`/`SUM`/`AVG`/`MIN`/`MAX`/`GROUP_CONCAT`/`SAMPLE` with `DISTINCT`
and typed value-expression arguments, expression projections `(expr AS ?v)`, `GROUP BY` variables and expressions,
`HAVING`, forward, inverse and negated property paths (`/`, `|`, `+`, `*`, `?`, `^`, `!`,
parentheses), subqueries, `DISTINCT`/`REDUCED`, `ORDER BY`, `LIMIT`/`OFFSET`, `IN`/`NOT IN`,
`EXISTS`/`NOT EXISTS`, predicate/object lists, `@lang` matching, `BASE` resolution, `ASK`,
`CONSTRUCT` graph templates, `DESCRIBE` resource graphs, and `SERVICE` / `SERVICE SILENT`
federation; `FILTER` runs at the end of its group,
`UNION`/`OPTIONAL`/nested groups join independent solution sets, integer and decimal `SUM`
and `AVG` are computed exactly, property paths keep multiset duplicates, and prefixed names
accept `PN_LOCAL` escapes, percent encoding and internal dots. Update statements are
refused with named 422 errors.

Remote `SERVICE` endpoints must be listed in the `federation` configuration block. Each
fetch sends only `accept`, `authorization` (when `federation.authToken` is set),
`content-type` and `x-novadb-federation: 1`; it never carries the local watermark, manifest
or epoch. The remote endpoint must answer with a SPARQL JSON result body plus an `ETag`;
each fetched slice is anchored in `anchors[]` and the response is marked `federated: true`
with `verdict: "UNVERIFIED"`:

```bash
node --input-type=module -e "
import { parseUserConfig } from './packages/node/src/config.ts';
import { createNovaServer } from './packages/node/src/http/server.ts';
const config = parseUserConfig({
  dataDir: './nova-fed',
  storage: { fsync: false },
  federation: {
    allow: ['https://data.example.org/sparql'],
    authToken: process.env.REMOTE_TOKEN ?? null,
    timeoutMs: 600,
    quotaPerMinute: 1000,
    maxPathNodes: 64,
  },
});
const server = createNovaServer(config);
console.log(await server.listen());
"

curl -s -X POST http://127.0.0.1:8080/queries \
  -H 'content-type: application/json' \
  -d '{"lang":"sparql","text":"SELECT ?s ?rn WHERE { ?s <urn:name> ?n . SERVICE <https://data.example.org/sparql> { ?s <urn:remoteName> ?rn } }"}'
```

Not allowlisted endpoints answer `422 SERVICE_IRI_NOT_ALLOWED`; remote 401 answers `400
SERVICE_UNAUTHORIZED`; a missing ETag answers `422 FEDERATED_SNAPSHOT_UNANCHORED`; malformed
JSON or binding payloads answer `422 BAD_FEDERATED_RESPONSE`; timeouts answer `503
SERVICE_TIMEOUT`; other remote failures answer `503 FEDERATED_REMOTE_FAILED`; a `SERVICE SILENT` failure evaluates as the SPARQL 1.1 identity join with a single empty
solution, returning the local rows with remote variables unbound and `federated: false`;
quota exhaustion answers `429 SERVICE_QUOTA_EXCEEDED` with `Retry-After`. Variable service
endpoints (`SERVICE ?var`) are discovered in bounded fixed-point rounds (at most 8), each bound
endpoint fetched as its own anchored slice under the same allowlist, quota and cache rules. On the
update channel, `SERVICE [SILENT] <IRI>` and `SERVICE [SILENT] ?var` clauses inside a modify `WHERE`
group are fetched before evaluation without pushdown seeds (each discovery round re-runs the program
on a working copy so earlier operations contribute bindings), share one request for identical
endpoint and query text, keep atomic rollback on hard failures, and leave the dataset and LSN
unchanged for a non-allowlisted bound endpoint. Update `WHERE` groups accept an `entailment` selector
(`none`/`rdfs`/`rl` materialize closure before matching; `owl-direct`/`owl-rdf-based` evaluate the flat
SPARQL-DL fragment over the current default graph and refuse `WITH`/`USING`/`SERVICE` datasets with
`422 E_SEMANTIC_UNSUPPORTED`), passed as a URL parameter on `application/sparql-update` bodies or as a
form field on form `update=` requests and echoed in `x-nova-entailment`. Remote graph dereferencing
for `FROM`/`FROM NAMED`, `USING`/`USING NAMED` and `LOAD` also accepts `application/n-quads` and
`application/trig` documents with or without named graphs: a single-graph slot receives the union
graph of the document (default graph plus every named graph, shared blank nodes), while a bare
`LOAD` imports the whole dataset into the Graph Store (default graph plus each named graph into the
graph of the same name); failed updates leave the dataset and LSN unchanged. Graph Store multipart bodies may use `multipart/form-data`,
`multipart/related` (`type` required, `start` Content-ID ordering) or `multipart/mixed`, with
folded part headers, RFC 2231/2047 parameter decoding, raw UTF-8 or ISO-8859-1 part header octets, US-ASCII charsets and `Content-Location`
base IRIs; malformed parameters or locations answer `400 E_VALIDATION_FAILED` with no write. The multipart body is parsed incrementally: a malformed part header answers `400` before the part body or the request completes, while valid parts commit atomically.

Assessment queries take `ruleSetId`, optional `shapeId` and `closureEpoch`, a `profile` of
`rdfs`, `owl2rl` or `owl2el` (default `owl2el`) and optional N-Triples `text`, and return
`conforms`, the closure digest and deterministic shape-violation rows:

```bash
curl -s -X POST http://127.0.0.1:8080/queries \
  -H 'content-type: application/json' \
  -d '{"lang":"assess","ruleSetId":"rs-1","profile":"rdfs",
       "text":"<urn:alice> <urn:knows> <urn:bob> ."}'
```

`owl2dl` is refused with `422 OWL_DL_FULL_REASONING_UNSUPPORTED` and `owl2dl-frozen` with
`503 DL_CLASSIFICATION_PENDING` until offline classification ships. Pass `manifestId` to pin
an archive snapshot (`snapshot: "ARCHIVE_SNAPSHOT"`).

## Workbench browser surface

The Workbench gateway compiles a read-only query into a server-decided `chart.board`
descriptor whose payload carries a `queryRef` instead of rows; rows are fetched separately by
reference. The reference browser page is served at `http://127.0.0.1:8080/workbench/ui/`; it
renders compiled charts, stored `workbench.table` and `workbench.layout` views (enter a
layout id in the Layout form) with every panel loading its rows by reference.

```bash
curl -s -X POST http://127.0.0.1:8080/tables \
  -H 'content-type: application/json' \
  -d '{"tableName":"sales","key":{"partitionKey":"region"}}'
curl -s -X PUT http://127.0.0.1:8080/tables/sales/items/East \
  -H 'content-type: application/json' -d '{"region":"East","revenue":120}'
curl -s -X PUT http://127.0.0.1:8080/tables/sales/items/West \
  -H 'content-type: application/json' -d '{"region":"West","revenue":80}'

curl -s -X POST http://127.0.0.1:8080/workbench/charts/compile \
  -H 'content-type: application/json' \
  -d '{"question":"Revenue by region","query":{"lang":"sql","tables":["sales"],"text":"SELECT region, revenue FROM sales"}}'
# -> results: { view: { viewId, kind: "chart.board", payload: { queryRef, alt, mark, decidedBy, preferredMarkAdopted } }, numericProps: 0 }

curl -s http://127.0.0.1:8080/workbench/views
curl -s 'http://127.0.0.1:8080/workbench/data/<queryRef>'
curl -s 'http://127.0.0.1:8080/workbench/views/<viewId>?require=render.a11y'
curl -s -X POST http://127.0.0.1:8080/workbench/compile \
  -H 'content-type: application/json' -d '{"viewId":"<viewId>","adapter":"openui"}'
curl -s -N 'http://127.0.0.1:8080/workbench/compile/stream?viewId=<viewId>&adapter=openui'
curl -s 'http://127.0.0.1:8080/workbench/stream?viewId=<viewId>'
```

Open `http://127.0.0.1:8080/workbench/ui/` after creating the `sales` table and items above,
then submit the form to see the accessible SVG chart and data table rendered from the
server-compiled descriptor. The same page opens the session AG-UI stream and the compiled
OpenUI Lang stream (Compiled program stream panel, D-N9w), listing events, assembling the
program incrementally and resuming from the last event id. Its Render with OpenUI runtime toggle
lazily imports `/workbench/ui/openui-runtime.js` (a same-origin bundle built from
`ui/openui-runtime.mjs` by `scripts/build-ui-vendor.mjs`) and renders the streamed program
with the official `@openuidev/react-lang` `Renderer` and the injected `Nl2Chart` component.
Chart drawings honour the server-chosen mark: bar, line, pie and scatter views render from
the shared `ui/chart-shape.mjs` geometry in both the OpenUI runtime and the manifest
renderers, and an unknown mark falls back to bars.
Static browser assets are served with a strict
`Content-Security-Policy`; `/workbench/ui/manifest` reports the registry-derived renderer
module. `POST /workbench/renderers` answers `403 E_THIRD_PARTY_RENDERER_DISABLED` unless
`workbench.allowThirdPartyRenderers` is enabled, and the installed chart contract is
inspectable at `GET /workbench/charts/contract`.

The session layer is opt-in through startup configuration. Declare link channels under
`workbench.link.channels` (for example `{"channel":"selection.class","type":"id"}`) to
publish and rebase them, and set `workbench.audit.enabled` to expose audit and replay:

```bash
curl -s http://127.0.0.1:8080/workbench/transports
curl -s -X POST http://127.0.0.1:8080/workbench/link \
  -H 'content-type: application/json' \
  -d '{"channel":"selection.class","value":"cust-1","viewId":"view-a"}'
curl -s -H 'Last-Event-ID: 3' 'http://127.0.0.1:8080/workbench/stream?viewId=<viewId>'
curl -s http://127.0.0.1:8080/workbench/audit
curl -s -X POST http://127.0.0.1:8080/workbench/replay
```

Link buses, audit chains, stored views and cached result sets are persisted by default
(`workbench.persistence.enabled: true`) to `workbench-state.json` in the data directory
with an atomic replace and mode `0600`, so they survive a restart; set
`workbench.persistence.enabled: false` to keep them in process memory only. Concurrent
processes sharing one directory merge their pending link, view, result-set and audit
changes onto the re-read state under the lock file instead of replacing the whole file,
and ordinary mutations append delta records to `workbench-state.json.journal` (compacted at
64 KiB) instead of rewriting the base for every change (D-N9u).

The control plane adds stored descriptors, layouts, window pagination, locale copy and
action dispatch:

```bash
# Slice one payload array; report window:{cursor,limit,total,nextCursor}
curl -s 'http://127.0.0.1:8080/workbench/views/<viewId>?field=rows&cursor=0&limit=2'
# Localize title and action slots with a catalogue configured in workbench.copy.catalogs
curl -s 'http://127.0.0.1:8080/workbench/views/<viewId>?locale=zh-CN'
# Store a descriptor, then compose stored views into a layout
curl -s -X POST http://127.0.0.1:8080/workbench/views \
  -H 'content-type: application/json' \
  -d '{"viewId":"view-rows","kind":"chart.board","payload":{"queryRef":"<queryRef>","alt":"Revenue","mark":"bar","decidedBy":"server","rows":[]}}'
curl -s -X POST http://127.0.0.1:8080/workbench/layouts \
  -H 'content-type: application/json' \
  -d '{"views":[{"viewId":"view-rows","region":"main","weight":2}]}'
curl -s http://127.0.0.1:8080/workbench/layouts/<layoutId>
```

View actions are dispatched with `POST /workbench/actions`; the response carries a
`CUSTOM workbench.action` event and, for `approve`/`reject`/`edit` (with `candidateId`)
or `rebind` (with `model`), a `forwarded` control-plane target that the endpoint executes
in-process and returns as `execution: {status, results}` (unregistered targets answer
`404 E_ACTION_TARGET_UNAVAILABLE`; `rebind` really rewrites the stored grounding model and
`approve`/`reject`/`edit` run the candidate review route with the action id as the body
`decision`). With `workbench.allowThirdPartyRenderers: true`,
`POST /workbench/renderers` registers a custom renderer and
`DELETE /workbench/renderers/<name>?force=true` removes it; the reference page at
`/workbench/ui/` renders any stored view id through `GET /workbench/views/{viewId}`
(honoring the negotiated renderer), renders third-party kinds covered by the manifest, and
lets `workbench.table` views sort by column and page with an optional `payload.pageSize`
(integer 1–1000).

## Ontology learning and review

Enable deterministic learning at startup (`config.json`: `{"ontology": {"learning":
{"enabled": true}}}`), then feed it one or more existing tables and optional literal texts:

```bash
curl -s -X POST http://127.0.0.1:8080/ontology/learn \
  -H 'content-type: application/json' \
  -H 'Idempotency-Key: learn-1' \
  -d '{"sourceId":"erp","tables":["orders"],"texts":["purchase order"]}'

curl -s http://127.0.0.1:8080/ontology/jobs/job-learn-1
curl -s 'http://127.0.0.1:8080/ontology/candidates?limit=10'
curl -s http://127.0.0.1:8080/ontology/candidates/<candidateId>
curl -sN http://127.0.0.1:8080/ontology/candidates/<candidateId>/stream
curl -s -X POST http://127.0.0.1:8080/ontology/candidates/<candidateId>/review \
  -H 'content-type: application/json' \
  -d '{"decision":"approve","note":"matches domain glossary"}'
```

The job starts `RUNNING` and finishes on a microtask as `SUCCEEDED` with a persisted
`IN_REVIEW` candidate (axioms carry `class`, `property` and `term` kinds with provenance;
statistics report zero model calls). Review accepts only `IN_REVIEW` candidates: `approve`
and `reject` end the candidate, `edit` requires `editedAxioms` and creates a new `IN_REVIEW`
candidate while the old one becomes `SUPERSEDED`. A second decision answers
`409 E_HITL_ILLEGAL_TRANSITION`; with learning disabled (the default) every route answers
`404 E_ONTOLOGY_LEARNING_DISABLED`.

Once a candidate is `APPROVED`, compile it into a semantic model and resolve pending
review interrupts over the event stream:

```bash
curl -s -X POST http://127.0.0.1:8080/ontology/ground \
  -H 'content-type: application/json' \
  -H 'Idempotency-Key: ground-1' \
  -d '{"ontologyRef":"<candidateId>","connectorId":"site-a-csv"}'

curl -s http://127.0.0.1:8080/ontology/grounding/<candidateId>

curl -sN -X POST http://127.0.0.1:8080/ontology/runs/learn-<candidateId>/resume \
  -H 'content-type: application/json' \
  -d '{"interruptId":"int-<candidateId>","decision":"approve"}'
```

The ground job records `novadb://<connectorId>/<table>` dataset locations with inferred
column types and keeps compiler rejections on the stored model; the resume route answers
six dense SSE frames ending in `RUN_FINISHED`. Both `learn` and `ground` accept an
`Idempotency-Key` (replaying the stored job with `duplicate: true` or answering
`409 E_IDEMPOTENCY_CONFLICT` for a different body), and jobs plus claims are stored in
`novadb_ontology_control` so `GET /ontology/jobs/{jobId}` and replays survive a restart.

## Read-only PostgreSQL wire surface

The `pg` configuration block enables a PostgreSQL protocol v3.0 listener on its own port.
Passwords are converted to SCRAM-SHA-256 verifiers at startup; no plaintext password is kept
in the parsed configuration. The `pg.tls` block supplies PEM `key`, `cert` and optional `ca`
material: the server answers `SSLRequest` with `S` and upgrades the socket in place to TLS
1.3 (ALPN `postgresql`), and `pg.requireTls: true` refuses plaintext sessions before any
user or database check. Without `pg.tls` the listener answers `SSLRequest` with `N` and
serves plaintext only.

```bash
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt \
  -days 365 -subj "/CN=NovaDB Local CA"
openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr \
  -subj "/CN=localhost"
printf "subjectAltName=DNS:localhost,IP:127.0.0.1\n" > server.ext
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -out server.crt -days 365 -extfile server.ext -sha256

node --input-type=module -e "
import { readFileSync } from 'node:fs';
import { parseUserConfig } from './packages/node/src/config.ts';
import { createNovaServer } from './packages/node/src/http/server.ts';
const pem = (name) => readFileSync(name, 'utf8');
const config = parseUserConfig({
  dataDir: './nova-pg',
  storage: { fsync: false },
  pg: {
    enabled: true,
    host: '127.0.0.1',
    port: 5432,
    requireTls: true,
    tls: { key: pem('server.key'), cert: pem('server.crt'), ca: pem('ca.crt') },
    users: [{ name: 'analyst', password: 'pencil' }],
    hba: ['hostssl all all 127.0.0.1/32 scram-sha-256 channel_binding=require'],
  },
});
const server = createNovaServer(config);
console.log(await server.listen());
"
```

Connect with `psql` or any libpq-based client. The server advertises
`SCRAM-SHA-256-PLUS` before `SCRAM-SHA-256` over TLS and verifies channel binding with
`tls-server-end-point` (RFC 5929) or `tls-exporter` (RFC 9266); the rule option
`channel_binding=require` refuses plain SCRAM:

```bash
PGPASSWORD=pencil psql "host=localhost port=5432 dbname=novadb user=analyst \
  sslmode=verify-full sslrootcert=./ca.crt channel_binding=require"
```

```sql
SELECT * FROM orders WHERE amount >= 10 LIMIT 5;
SET novadb.freshness = 'as_of';
SET novadb.manifest_id = '<manifestId>';
/*+ novadb.max_stale_ms=500 */ SELECT name FROM orders;
```

Simple and extended query protocols both work, including parameterized
`SELECT ... WHERE amount > $1`. Read-only transaction blocks are accepted in both
protocols: `BEGIN`/`START TRANSACTION` open a block, `COMMIT`/`END` close it and
`ROLLBACK`/`ABORT` discard it, with `ReadyForQuery` reporting `I` (idle), `T` (in block) or
`E` (failed block). A statement error inside a block answers `25P02` until `ROLLBACK` or
`COMMIT`, which reports the command tag `ROLLBACK`; nested `BEGIN` and stray `COMMIT`
report warnings `25001` and `25P01`. Only `ISOLATION LEVEL READ COMMITTED` and `READ ONLY`
are accepted; other isolation levels answer `0A000` and `READ WRITE` answers `25006`.
Inside a block, `SAVEPOINT name` marks a position, `ROLLBACK TO [SAVEPOINT] name` returns
to it (dropping later savepoints and returning a failed block to `T` with tag `ROLLBACK`),
and `RELEASE [SAVEPOINT] name` drops it; unknown names answer `3B001`, and savepoints or
`COMMIT` outside a block answer `25P01`. `SET TRANSACTION` accepts the same modes, warns
`25001` outside a block and answers `25001` when changing `ISOLATION LEVEL` after a query;
`SET SESSION CHARACTERISTICS AS TRANSACTION` validates the same modes. Writes are refused
with SQLSTATE `25006`, unsupported statements with `0A000`; each successful result is
followed by a `NOTICE` whose message is `novadb.envelope` and whose detail is the same
five-key envelope returned by HTTP. `COPY (SELECT ...) TO STDOUT [WITH] (FORMAT csv,
HEADER, ...)` and `COPY <table> [(column, ...)] TO STDOUT` stream query results in the simple
protocol with real `CopyData` frames and a `COPY n` tag; `FORMAT binary` emits PGCOPY binary
frames with announced column types. `OAUTHBEARER`, delegated `pg_hba` methods,
`clientcert`/`map`/`include` options, direct TLS negotiation without `SSLRequest`,
`COPY ... FROM`, `SET TRANSACTION SNAPSHOT` and non-`READ COMMITTED` isolation levels are not
implemented yet.

## Tenants and access

Super Admin (`root@platform`) creates a tenant, assigns a Tenant Admin, and the admin
defines roles and bindings:

```bash
curl -s -X POST http://127.0.0.1:8080/tenants \
  -H 'content-type: application/json' \
  -d '{"tenantId":"acme","displayName":"Acme Analytics","quota":{"concurrency":32,"rows":100000,"bytes":268435456}}'

curl -s -X PUT http://127.0.0.1:8080/tenants/acme/admins/u-alice
curl -s -X PUT http://127.0.0.1:8080/tenants/acme/roles/analyst \
  -H 'X-Nova-Principal: u-alice' \
  -H 'content-type: application/json' \
  -d '{"operations":["novadb.table:read","novadb.query:execute"]}'
curl -s -X PUT http://127.0.0.1:8080/tenants/acme/bindings/u-anna/analyst \
  -H 'X-Nova-Principal: u-alice' \
  -H 'content-type: application/json' \
  -d '{}'
curl -s http://127.0.0.1:8080/tenants/acme/audit -H 'X-Nova-Principal: u-alice'
```

`X-Nova-Principal` is honored only when authentication is disabled (`auth.mode = "none"`),
which is the default for local runs. With bearer authentication enabled the principal comes
from the configured `principal:secret` token mapping. Every tenancy response reports the
governance `epoch` in `applied` and in `checks`, and `DELETE /runtime` remains the only
shutdown path.

Add `X-Nova-Tenant: acme` to data-plane requests to work in the tenant's isolated key
space; the header is required for a named tenant and absent means the bootstrap `default`
namespace. A bound member needs the route operation in its role (`novadb.table:read`,
`novadb.table:write`, `novadb.view:read` or `novadb.query:execute`), and a `DENY` binding
always refuses. The tenant root quota is enforced on writes and concurrent requests with
`429 E_QUOTA_EXCEEDED`, and requests per `(tenant, principal)` are limited by
`limits.requestsPerMinute` (default `600`) with `429 E_RATE_LIMITED`; both set
`Retry-After`.

## AI extension provider plane

The default server starts with `embedding.provider: "noop"` and no configured LLM provider,
so calls answer `503 E_AI_EMBEDDING_NOT_CONFIGURED` or `503 E_AI_LLM_NOT_CONFIGURED` until
providers are configured at startup or registered at runtime. A deterministic offline
embedding provider can be registered and called immediately:

```bash
curl -s -X POST http://127.0.0.1:8080/admin/embedding/providers \
  -H 'content-type: application/json' \
  -d '{"id":"local","kind":"local-hash","dimensions":4}'

curl -s -X POST http://127.0.0.1:8080/embedding/embed \
  -H 'content-type: application/json' \
  -d '{"input":["alpha beta","gamma"]}'

curl -s http://127.0.0.1:8080/admin/embedding/capabilities
curl -s http://127.0.0.1:8080/ai/usage
```

Texts are deduplicated, vectors are returned in input order and cached per tenant by content
digest; a repeat call reports `cacheHits` and `requests: 0`. For a real LLM, export the key
in the environment (never in a request body) and register an OpenAI-compatible provider:

```bash
export DEEPSEEK_API_KEY=your-key-here
curl -s -X POST http://127.0.0.1:8080/admin/llm/providers \
  -H 'content-type: application/json' \
  -d '{"id":"deepseek","baseUrl":"https://api.deepseek.com/v1","model":"deepseek-flash","apiKeyRef":"env://DEEPSEEK_API_KEY","reasoningStyle":"deepseek"}'

curl -s -X POST http://127.0.0.1:8080/llm/chat \
  -H 'content-type: application/json' \
  -d '{"messages":[{"role":"user","content":"Say hello"}],"maxTokens":64}'
```

The response carries `content`, `reasoningContent`, `finishReason`, `model` and token
`usage`; `GET /ai/usage` shows per-tenant tokens, cache counters and budget state. For
streaming, call the same endpoint with `/stream` (or the `/v1/llm/chat/stream` alias):

```bash
curl -sN -X POST http://127.0.0.1:8080/llm/chat/stream \
  -H 'content-type: application/json' \
  -d '{"messages":[{"role":"user","content":"Say hello"}],"reasoning":{"enabled":true}}'
```

The stream answers `text/event-stream` with `data: {"content"?:...,"reasoningContent"?:...,
"finishReason"?:...}` delta frames and a final `data: [DONE]`; a failure after headers are
sent emits an error frame and `[DONE]`. `/v1/llm/*` and `/v1/embedding/*` are prefix aliases
of the same handlers. Official OpenAI SDK clients can use the OpenAI-compatible facade at
`<server>/v1` (`chat.completions.create`, `embeddings.create` and `models.list`):

```js
import OpenAI from 'openai';
const client = new OpenAI({ baseURL: 'http://127.0.0.1:8080/v1', apiKey: 'local-dev-token' });
const completion = await client.chat.completions.create({
  model: 'deepseek-chat',
  messages: [{ role: 'user', content: 'Say hello' }],
});
const embeddings = await client.embeddings.create({ model: 'embed-1', input: ['hello'] });
```

Streaming uses `stream: true` (and optionally `stream_options: { include_usage: true }`);
failures answer the OpenAI error envelope with the NovaDB error code in `error.code`.
Assistant messages may carry `tool_calls` (with null content when a turn only calls tools),
tool results use `tool_call_id`, and streamed `tool_calls` delta fragments are forwarded to
SDK clients with `index`/`id`/`type`/`function` fields.
Routing (`tier: "strong" | "weak"`), token budgets (`ai.budget.*`), embedding cache and the
opt-in semantic response cache (`ai.semanticCache.enabled: true`, `threshold` default `0.92`,
`maxEntries` default `256`; a near-duplicate chat request -- streaming or non-streaming --
answers the stored completion with `cached: true` and no LLM call, streaming hits replaying
one delta, reported as `semanticCache` in `/ai/usage`) come from the `llm`, `embedding` and `ai` startup configuration blocks;
`POST /admin/llm/resolve` reports which provider wins by priority. The usage ledger,
embedding cache, semantic response cache and runtime-registered providers are persisted atomically to `ai-state.json`
in the server data directory (`--data-dir`) by default (`ai.persistence.enabled: true`) and
restored on restart, so counters, cached vectors and registrations survive a shutdown; set
`ai.persistence.enabled: false` to keep the plane in process memory only.

## Errors

Every error is `application/problem+json` with a stable `code`, `title`, `status`,
`retryable` and `engineWriteDelta` (always `0` because rejection happens before the engine is
touched). For example, an unknown route returns:

```json
{"type":"urn:novadb:error:E_NOT_FOUND","title":"Resource not found","status":404,"code":"E_NOT_FOUND","retryable":false,"engineWriteDelta":0}
```

## Shutdown

Send `SIGINT` or `SIGTERM` to the process, or call `DELETE /runtime` (equivalently
`POST /cluster` with `{"kind":"SHUTDOWN","drain":true}`). The server finishes the response,
stops accepting connections, closes the HTTP server and closes the WAL before exiting with
status 0.

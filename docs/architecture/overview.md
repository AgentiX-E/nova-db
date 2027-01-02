# NovaDB — High-Level Architecture

## 1. Problem statement

A modern application needs relational queries, graph traversal, vector similarity,
semantic reasoning over an ontology, and AI-assisted modeling — usually assembled from five
separate systems, each with its own commit log, its own consistency story, and its own
backup. NovaDB exists to provide all of these views over **one committed log** with a
single write authority, so that "the graph says X but the table says not-X" becomes a class
of bug that cannot be represented.

## 2. Design laws

The architecture is governed by the following laws. Each law is testable and is the basis
for the acceptance gates in the evaluation protocol.

| Law | Statement |
|---|---|
| Truth source | The consensus log is the only source of truth. No external queue, key-value store, object pointer, or graph file may hold a second commit decision. |
| Orthogonal units | A table is the resource/policy unit; a consensus group is the consensus/fault-domain unit. They are orthogonal. |
| Single writer | One writer per resource; resident process count is bounded by `max`, not linear in resource count; no cross-resource atomic transaction. |
| Barrier before ack | An acknowledgement is never earlier than log visibility; the acknowledgement point strictly precedes any analytical projection visibility point. |
| Fixed gate order | Token → barrier → conservation → coverage. The order is fixed. |
| Conservative defaults | Every new capability is opt-in at startup. With nothing injected, behavior is byte-for-byte identical to the baseline. |
| Immutable views | A view name is bound to its content. Changing semantics requires registering a new name. |
| Read-only projections | Analytical surfaces consume only committed-log projections and immutable cold objects. They never vote, persist, or hold a write handle. |
| Watermarks are explicit | Every result carries a watermark tag. An unmet watermark is a named refusal, never an empty result, a stale answer, or an unbounded wait. |
| Tenancy as a unit | Tenant is the single owner of authorization, quota, audit, and key space. An access context is a lease on `(principal, tenant, epoch)`; governance changes advance the epoch and invalidate old contexts by name. |
| Platform cannot read tenant data | Cross-tenant reads exist only through tenant-approved, time-limited support access. There is no second path. |

## 3. Layers

```
+----------------------------------------------------------------------+
| Clients, SDKs, protocol gateways (SQL wire, Cypher, SPARQL, S3-like, |
| Kafka wire, OTLP, Workbench)                                         |
+----------------------------------------------------------------------+
| Protocol boundary mapping (thin envelope <-> protocol-native forms)  |
+----------------------------------------------------------------------+
| Control plane (tables, views, jobs, tenants, admin)                  |
| Data plane    (items, batches, conditional writes, reads)            |
+----------------------------------------------------------------------+
| Unified command pipeline: authz -> watermark -> idempotency -> error |
+----------------------------------------------------------------------+
| Single commit chain: leader append -> replicated consensus log       |
+-----------------------------+----------------------------------------+
| Embedded KV environment /   | Read-only projections: SQL, Cypher,    |
| Multi-Raft groups (quorum,  | SPARQL/ontology, vector index,         |
| fencing, snapshots)         | monitoring, AI feature stores          |
+-----------------------------+----------------------------------------+
| Cold objects (immutable archives, frozen manifests, snapshots)       |
+----------------------------------------------------------------------+
```

### 3.1 Commit path

A write request is authenticated and authorized, checked against the table's watermark and
idempotency key, and encoded as an immutable internal command. The leader appends it to the
group log. A quorum acknowledgement makes it visible; only then can a projection observe
it. Fencing tokens ensure a deposed leader cannot commit; an epoch fence rejects writes
carrying a stale epoch with `E_STORAGE_EPOCH_FENCED`.

### 3.2 Projection path

Projections are derived state. They can be discarded and rebuilt from the log; rebuilding a
projection must produce a byte-identical digest. Each projection advances independently, so
a slow analytical projection never blocks online writes. A query that requires a watermark
not yet reached is refused with `WATERMARK_NOT_REACHED` and a `fallback` action, rather
than returning partial data.

### 3.3 Consistency model

| Guarantee | Mechanism |
|---|---|
| Linearizable writes | Single leader per group, quorum acknowledgement, fencing tokens |
| Read-your-writes | Optional `freshness=READ_YOUR_WRITES`, which may wait on a watermark or refuse |
| Snapshot reads | Frozen manifests (`manifestId`) bound to a specific log position |
| Cross-group reads | `scope=ALL_GROUPS` with per-group watermarks and an explicit non-global disclaimer |
| Idempotency | `Idempotency-Key` on writes, jobs, and queries; duplicate delivery folds to the first result |

### 3.4 Single-cluster Multi-Raft runtime

The cluster runtime realizes one cluster as a set of consensus groups. It is delivered by
`@agentix-e/novadb-cluster` in `packages/cluster` over the npm-installed
`@agentix-e/db-cluster@3.3.0`; the package boundary, the one-way dependency chain and the wire
CRC32 helper from the base package are in place (D-N8b), and D-N8c replaces the self-authored
consensus, storage, transport-bridge, snapshot and fencing primitives with the base runtime:
each group is driven by the base `RaftGroup`/`RaftAdapter` over a base `SqliteStorage`, base
`FencingTokenGuard`/`mintFencingToken`, base read barriers and base chunked snapshot
capture/install, while `ClusterRaftTransport` carries base Raft wire messages inside the
NovaDB SCDB frames. NovaDB retains the deterministic KV state machine (`KvReplica`), the
idempotent request ledger, command and fencing validation, the per-term election NOOP
barrier, group routing and HTTP surface. Each group replica also carries the single-node
engine data plane (D-N8h): `KvReplica` embeds `Engine.openReplica`, engine records travel
through the same Raft log, version-2 snapshot and replica digest as KV commands, and
`RaftGroup.executeResource` stages typed table/item/view/job/tenancy operations on a
leader-side `Engine.openStaging` planner and commits the captured records through the shared
log. The cluster HTTP gateway exposes the engine data plane under `/engine/<groupId>/...`
(D-N8i, extended by D-N8j): every route names its group and covers tables (create job,
patch, list, detail with diagnostics), items (batch write, scan, conditional
put/patch/delete with `ETag`, `If-Match`, `If-None-Match` and `Idempotency-Key`), views,
jobs (create, list, get, cancel), manifests, queries, read barriers, transactions and full
tenancy administration (tenants, admins, roles, bindings, quotas, audit and support
grants). A leader serves reads after a lease/read-index proof and writes through the
staging planner and shared group log; followers forward both over the typed
`forwardEngine` message, catalog error codes survive the hop, and tenancy responses keep
the single-node `via: tenancy` envelope with tenant epoch, authorizing principal and audit
chain checks. Requests pass the single-node tenant data-plane authorization and concurrency
gate. Cross-group atomic coordination, OWL 2 DL classification and the remaining PostgreSQL
wire and extension surfaces remain open P1 items recorded in
[design-conformance.md](design-conformance.md). A group is identified by a numeric id
(`1..1024`); applications map keys to groups deterministically with the exported FNV-1a
helper, while every cluster HTTP route names its group explicitly. Each process hosts every
group and connects the same peers over a real TCP transport.

- **Wire protocol.** Frames start with a 4-byte big-endian length prefix covering the
  30-byte header and payload, followed by the frozen header `magic 'SCDB' (4) | layout u16 |
  shardId u32 | index u64 | term u64 | CRC32 u32` and the UTF-8 JSON envelope
  `{version: 1, from, rpcId, message}` with a 16 MiB payload maximum. Validation runs in
  the order length, magic, layout, shard, CRC32; the header term is preserved and not
  interpreted by the frame parser, and a shard id that disagrees with the envelope group id
  is rejected. Requests are multiplexed per peer by `rpcId`; malformed frames destroy the
  offending connection and fail pending calls with a named transport code.
- **Durability and determinism.** Each group stores term, vote, committed log and snapshots
  in its own SQLite database (`<dataDir>/cluster-raft/group-<groupId>.sqlite`, WAL mode,
  `synchronous = FULL`): SQLite fsyncs the WAL on every commit, NovaDB keeps an explicit WAL
  fsync barrier in place of the base storage's per-write `wal_checkpoint(TRUNCATE)` plus
  main-file fsync (which blocked the event loop past the heartbeat and election budget in
  three-node tests), and WAL compaction runs through SQLite autocheckpoint and the checkpoint
  on `close()`. The state machine applies `SET`, `DELETE`, `CAS` and `NOOP` commands purely
  from the log prefix, records idempotent outcomes by request id, and produces a canonical
  state digest used to verify replica convergence.
- **Consensus and fencing.** Elections and replication run in the base Raft runtime (pre-vote,
  quorum commit, check-quorum leader confirmation); a leader commits only entries of its
  current term once a quorum has acknowledged them and treats conflicting suffixes as
  replaceable. Every committed outcome carries a fencing token `<term>:<index>` minted and
  admitted through the base `mintFencingToken`/`FencingTokenGuard` primitives; a write
  presenting a token from another term or below the admitted coordinate is refused with
  `E_STORAGE_EPOCH_FENCED`.
- **Reads.** `readIndex` commits a NOOP barrier through the base runtime and waits until it
  is applied locally, returning a proof bound to the confirmed index and term; `leaseRead`
  asks the base runtime for its quorum-backed read barrier within the configured lease window.
  `auto` prefers the lease and falls back to `readIndex`. A leader commits one election NOOP
  entry per term so every term boundary is applied by the state machine and observed by
  federation consumers.
- **Snapshots.** Applied prefixes are captured through the base runtime's snapshot path; a
  lagging follower receives the base chunked snapshot transfer (256 KiB chunks, offset
  validation, one in-flight transfer per peer). The NovaDB snapshot payload is a versioned
  object carrying its boundary index, KV state and state digest, and a restore recomputes the
  digest and rejects malformed payloads.
- **Transport bridge.** `ClusterRaftTransport` maps cluster node ids to the base runtime's
  numeric member ids, embeds base Raft wire messages in SCDB `raftFrame` messages, preserves
  binary snapshot buffers across JSON framing, and applies the node's per-(group, peer)
  partition filter before sending or delivering a frame.
- **Transport security (D-N11a).** `ClusterNodeConfig.tls` and `ClusterTransportOptions.tls`
  accept inline `cert`, `key` and `ca` PEM strings. Configuration parsing rejects malformed
  objects, unknown keys, unparsable PEM blocks, a private key that does not match the
  certificate and a certificate whose common name differs from the node id; the cluster and
  federation CLIs read the same material through `--tls-cert`, `--tls-key` and `--tls-ca`.
  When configured, the consensus listener and every outbound dial require TLS 1.3 mutual
  authentication against the configured CA: the server accepts only a client certificate
  whose common name is a configured peer node id, the client verifies that the server
  certificate common name equals the dialled peer id, and an inbound frame whose `from`
  field differs from the authenticated certificate identity is answered with `E_UNAUTHORIZED`
  without invoking the handler. The node advertises the `mtls` capability bit and reports
  `transport: "mtls"` (otherwise `"tcp"`) in `GET /control/cluster/replicas`; the HTTP
  surface keeps its own bearer-token gate, optionally wrapped in TLS (D-N11d). `tls.crl` (D-N11b) carries an optional PEM
  X.509 revocation list validated with `createSecureContext` and enforced on both
  handshake directions. Credentials rotate at runtime through `ClusterTransport.updateTls`
  and `ClusterNode.reloadTls`: the replacement passes the same validation, the listener
  secure context is swapped atomically, existing and in-flight sockets are dropped and
  pending calls fail with `E_CLOSED`, and a secure-context failure leaves the old
  credentials serving. A node with active TLS advertises `mtls-crl` when a revocation list
  is configured, and replica summaries add `tlsReloads` and `revocation: "none"|"crl"`.
  Both CLIs accept `--tls-crl` and on `SIGHUP` re-read cert, key, CA and CRL files and call
  `reloadTls`, keeping the old context and logging a named failure if the new files are
  invalid.
- **HTTP gateway TLS (D-N11d).** `ClusterNodeConfig.httpTls` accepts `{cert, key, ca?, crl?}`
  with the same closed-key, PEM, private-key-match and `CN === nodeId` validation as the
  consensus transport, plus a CA X.509 parse check and `httpTls.crl requires httpTls.ca`.
  With `httpTls` configured the gateway listener is created as an HTTPS server requiring
  TLS 1.3; when `ca` is present it additionally requires a CA-verified client certificate
  (and enforces `crl` when supplied), while the bearer-token gate stays active in every
  mode. The node advertises `https`, `http-mtls` and `http-mtls-crl` capability bits and
  replica summaries add `httpTransport: "http"|"https"`, `httpTlsReloads` and
  `httpClientAuth: "none"|"mtls"`. `ClusterNode.reloadHttpTls` validates replacement
  material and swaps the listener secure context in place (before start it only stores the
  new material; invalid material leaves the active context serving; closed or non-HTTP-TLS
  nodes are rejected). Both CLIs accept `--http-tls-cert`/`--http-tls-key` with optional
  `--http-tls-ca`/`--http-tls-crl` (a `crl` requires `ca`), print `https://` in their
  listening line, and reload the HTTP TLS files independently on `SIGHUP` alongside the
  consensus TLS reload.

- **Federation credential rotation (D-N11c).** `FederationTlsCredentials` (`cert`, `key`,
  `ca`) is validated by `parseFederationTlsCredentials`, which rejects any key outside the
  closed set (`federation.tls.<key> is not a supported field`), unparsable X.509 PEMs and a
  key that does not match the certificate; `parseFederationConfig` applies the same closed
  key set to `federation.tls` (plus `host` and `port`). `FederationSecureTransport.reloadTls`
  constructs the replacement transport (same transport node id, listener address and peer
  wire ids) before touching live state, so an invalid replacement leaves the running
  listener serving; it then fails pending RPCs with `E_FEDERATION_UNAVAILABLE`, stops the
  previous listener, binds the new material on the same address and re-arms every peer
  channel so the durable outbox retries over the new credentials. `FederationRuntime`
  exposes `reloadTransportTls(credentials)` and reports the successful rotation count as
  `tlsReloads` in `GET /federation/status`; the layered extension rejects non-TLS
  federations with `FederationConfigError`, and `ClusterNode.reloadFederationTls` rejects
  closed nodes and nodes without a federation extension before forwarding. `novadb-federation`
  reloads `--federation-tls-cert`, `--federation-tls-key` and `--federation-tls-ca` on
  `SIGHUP` (independently of the consensus TLS reload) and logs named failures while keeping
  the previous material.
- **Partitions and forwarding.** A follower forwards writes and reads to its known leader.
  Injected partitions block both outbound and inbound traffic for named peers; without a
  reachable majority, writes fail with `E_NO_QUORUM` and linearizable reads fail with
  `E_QUORUM_UNCONFIRMED`. Cross-group atomic coordination remains unavailable and answers
  `E_CROSS_GROUP_ATOMIC_DISABLED`.

### 3.5 Multi-cluster federation runtime

A second federation layer links independent single-cluster runtimes. It is delivered by
`@agentix-e/novadb-federation` in `packages/federation` over the npm-installed
`@agentix-e/db-federation@3.3.0`; the federation package injects its runtime factory into the
cluster through the cluster-owned extension port, so the cluster never imports upward. The
target topology is per-DC independent Raft groups exchanging immutable object references with
dual deduplication on `(origin, lsn)` and `(dc, uri, watermark)`. The current runtime
implements symmetric `active-active` and `primary-standby` topologies with HLC-stamped
last-writer-wins convergence (D-N8d), read-only standby watermark subscriptions and explicit
`FANOUT_SUM_REJECTED` refusal of cross-DC fan-out `SUM` aggregates (D-N8e), mutual-TLS
peer transport (D-N8f), and a persisted `(dc, uri, watermark)` CDC watermark ledger together
with independent per-DC three-replica Raft group-set and multi-process fault-recovery
evidence (D-N8g). The remaining open conformance items are recorded in
[design-conformance.md](design-conformance.md): unifying cluster groups with the single-node
commit chain. A cluster declares a
`federation` block with a `clusterId`, a dedicated bearer
`authToken`, a `topology` (`active-active` or `primary-standby`, default
`primary-standby`), `acceptLocalWrites` (default `true`; `active-active` requires `true`,
and a read-only `primary-standby` standby sets `false`), optional outbound `peers`, an
`allow` list of admitted origins (defaulting to the peer cluster ids), a request `timeoutMs`,
a per-origin sliding-window `quotaPerMinute`, `maxAttempts`, dispatch and anti-entropy
intervals, a Merkle `buckets` count, a dispatch `batchSize`, an optional numeric
`transportNodeId` and an optional `tls` block (`cert`, `key`, `ca`, `port`, optional `host`
defaulting to `127.0.0.1`; peers may carry `transportNodeId`). A writable node requires at
least one outbound peer; a read-only node requires a non-empty `allow` list and may declare
`peers` as watermark subscription targets. The `novadb-federation` CLI wires it via
`createFederationExtension` while `novadb-cluster` hosts a plain single cluster; omitting
`--federation-allow` defaults `allow` to the peer cluster ids.

- **HLC-stamped immutable reference envelopes.** Each runtime persists an HLC clock from the
  `db-federation` primitives, restores it from the inbox ledger and advances it with
  `observe` on every ingested batch. Every committed log entry becomes a content-addressed
  envelope `{protocol: 1, kind, origin, groupId, version, term, stamp, fencingToken, op, key,
  value?, digest}` where `stamp` is the canonical `hlcToKey` form of the issuing node's HLC
  timestamp (`wallTime:logical:nodeId`), `digest` is the SHA-256 of the canonical body
  including `stamp`, and `fencingToken` is `<term>:<version>`. Entry envelopes are stamped
  by the origin node; repair envelopes may be stamped by the repairing node. Envelope
  identity is stable across retries: `entry:<origin>:<group>:<version>` or a
  digest-qualified repair id. `SET`, `DELETE`, successful `CAS` (as `SET`) and `NOOP`
  entries are mirrored; failed `CAS` becomes `NOOP`.
- **Durable outbox and idempotent inbox v2.** A writable node appends local envelopes per
  peer in a cursor-tracked outbox persisted atomically; dispatch sends bounded batches,
  totals applied/duplicate outcomes, and retries only classified retryable failures until
  `maxAttempts`, after which batches become dead letters that an explicit retry route can
  requeue. A node with `acceptLocalWrites: false` neither dispatches nor records local
  writes; entries ingested with a `fed:`/`fed-ae:` request id are never re-broadcast, which
  suppresses relay loops in active-active topologies. The inbox ledger is persisted at
  version 2 and records applied envelope ids and digests, log-entry positions keyed by
  `(origin, groupId, version)`, per-key watermarks `{stamp, origin, version, valueDigest}`
  keyed by `[groupId, key]`, per-object CDC watermarks keyed by `(dc, uri)`, and the node
  HLC clock. Replays of an applied envelope are duplicates; a conflicting digest for an
  existing identity or recorded log position fails with
  `E_FEDERATION_ENVELOPE_CONFLICT` before CDC deduplication runs.
- **LWW convergence with digest tie-break.** Each incoming envelope is compared against the
  key watermark in a total order: HLC stamp comparison first, then on equal stamps the
  content digest with tombstones (null value digests) ordered first and remaining digests
  in lexicographic order. An older order is `stale`; a newer order wins and replaces the
  watermark; an equal order is an idempotent duplicate. Both active-active sides therefore
  converge on the same winner for concurrent writes without last-arrival dependence.
- **CDC watermark ledger `(dc, uri, watermark)`.** Every applied SET/DELETE derives the
  object URI `novadb://<groupId>/<encodeURIComponent(key)>` and a SHA-256 change digest
  over canonical `{dc, uri, watermark, op, value}` where `watermark` is the canonical HLC
  `stamp`. The inbox persists the highest watermark applied per `(origin, uri)` with its
  digest; a lower stamp is `stale`, an equal stamp with an identical digest is a duplicate
  or a reapplying repair when state drifted, an equal-stamp `entry` envelope with another
  digest fails with `409 E_FEDERATION_CDC_CONFLICT`, and equal-stamp `repair` envelopes
  keep the LWW value-digest/tombstone tie-break so the winning repair replaces the digest.
  `GET /federation/status` reports `cdc.tracked` and the federation-authenticated
  `GET /federation/cdc` returns `{origin, tracked, watermarks[]}` sorted by origin and URI.
- **Independent per-DC Raft group sets and fault recovery.** Each data center runs its own
  majority-replicated `ClusterNode` group set (three replicas per DC in the regression
  test) and only its gateway node carries the federation extension, so group elections,
  terms and leader loss remain local to a DC while gateways federate committed writes
  across DCs. The suite also exercises two independent active-active OS processes losing a
  peer, exhausting `maxAttempts` into dead letters with `E_FEDERATION_UNAVAILABLE`, being
  restarted on the same port/data directory, requeued with `POST /federation/retry`, and
  converging offline writes with reciprocal CDC ledger entries.
- **Merkle bucket anti-entropy.** Each group digest partitions keys into deterministic
  FNV-1a buckets and hashes canonical `[key, value]` pairs per bucket and the bucket list.
  Reconciliation snapshots local state and per-key stamps for each group, compares bucket
  digests with the peer, fetches key digests only for differing buckets and pushes the
  minimal SET/DELETE repair envelopes stamped with the key's stamp (or a deterministic
  genesis stamp when no local stamp exists, deliberately not advancing the local clock, so
  active-active peers cannot mint ever-newer repair stamps that overwrite each other). A
  repair re-applies only when the peer state has drifted again and is a duplicate otherwise.
- **Watermark subscriptions.** `POST /federation/watermark` replies `{origin, clock,
  groups}` where each group carries `{groupId, appliedIndex, commitIndex, term, role,
  exportedIndex}`; `exportedIndex` is the highest applied index minted by that node and
  published to outbox peers (entries applied for a foreign origin are not re-broadcast).
  Read-only standby nodes poll their subscription targets and report `remoteApplied` over
  the peer's `exportedIndex` stream, `localApplied` from ingested origin positions,
  `lag = max(0, remoteApplied - localApplied)` and `lastError`; foreign-origin state reaches
  a standby through anti-entropy repair rather than the origin export stream.
- **mTLS transport.** When `federation.tls` is present the runtime binds a
  `TcpSecureTransport` from `@agentix-e/db-federation/transport` (TLS 1.3, CA-verified peer
  certificates with CN `raft-node-<transportNodeId>`; numeric wire ids come from explicit
  `transportNodeId` or the first decimal run in the cluster id and must be unique, and every
  peer URL must be `https` without a path). The cluster extension `start()` may return a
  promise and `ClusterNode.start()` awaits it so the mTLS listener is bound before the
  outbound timers run. Peer calls exchange JSON RPC request/reply frames
  (`{protocol: 1, kind, id, path, authorization, header, body}`) for
  `/federation/envelopes`, `/federation/digest`, `/federation/bucket-keys` and
  `/federation/watermark`, applying per-call timeouts and mapping remote handler failures
  to the named federation error catalog. `GET /federation/status` reports `transport:
  "http" | "mtls"`. In mTLS mode the HTTP peer routes answer `403 E_FEDERATION_FORBIDDEN`
  while `/federation/status`, `/federation/cdc`, `/federation/sync` and `/federation/retry`
  stay on HTTP.
- **Control bridge and admission.** `/federation/*` routes authenticate with the federation
  bearer token and require `x-novadb-federation: 1`, independent of the node bearer token.
  Unknown origins fail with `E_FEDERATION_FORBIDDEN`, malformed bodies with
  `E_FEDERATION_PROTOCOL`, invalid envelope digests or stamps with
  `E_FEDERATION_ENVELOPE_INVALID`, quota exhaustion with `429 E_FEDERATION_QUOTA_EXCEEDED`
  and `Retry-After`, same-stamp entry conflicts with the CDC ledger with
  `E_FEDERATION_CDC_CONFLICT`, and peer or gateway faults with named
  `E_FEDERATION_UNAVAILABLE` or `E_FEDERATION_BAD_RESPONSE` codes. A node with
  `acceptLocalWrites: false` refuses local writes on `POST /kv/{groupId}` with
  `E_FEDERATION_READ_ONLY`. `GET /federation/status` reports `topology`,
  `acceptLocalWrites`, `transport`, `subscriptions` and `cdc.tracked`; `GET /federation/cdc`
  serves the persisted ledger; the configured federation capability is advertised as
  `federation`, and `GET /cluster?include=federation` reports allow list, timeout and
  quota.

### 3.6 PostgreSQL wire read-only surface

A dedicated TCP listener in the same process and event loop as HTTPS exposes a read-only
PostgreSQL protocol v3.0 surface. It is an encoding layer, not a second execution path:
accepted SQL is normalized into the same `engine.query` request body used by `POST /queries`,
and every statement is classified before execution. Writes answer SQLSTATE `25006`
(`read_only_sql_transaction`); unsupported statements answer `0A000`
(`feature_not_supported`); malformed protocol input answers `08P01` and closes the
connection after the fatal response. Every rejection reports `engineWriteDelta = 0`.

- **Startup and TLS.** Startup packets accept protocol 196608 with `user`,
  `database` (must be `novadb`) and `application_name`. `SSLRequest` is answered with `S`
  and the raw socket is upgraded in place to a TLS 1.3 server socket from `pg.tls` with
  ALPN `postgresql` and `requestCert`; bytes pipelined behind `SSLRequest` are refused with
  `08P01`, and connections that are already encrypted or run without TLS material receive
  `N`. `GSSENCRequest` is answered `N`. `pg.requireTls` refuses plaintext sessions with
  `42501` before any database or user check, and a session that presents a client
  certificate not verified by `pg.tls.ca` is refused.
- **Authentication.** `pg_hba` rules are evaluated first-match over
  `host`/`hostssl`/`hostnossl`, database and user lists with `!` negation, IPv4/IPv6 CIDR
  masks, and per-rule `channel_binding=disable|prefer|require` options. Implemented methods
  are `trust`, `reject`, `scram-sha-256` and `cert`; other method names are refused with
  `42501`. Configured passwords are converted to RFC 5802/7677 SCRAM verifiers at startup
  and never retained in configuration objects. Over TLS with channel binding enabled the
  server advertises `SCRAM-SHA-256-PLUS` before `SCRAM-SHA-256`; binding data is the
  RFC 5929 `tls-server-end-point` hash of the server certificate and the RFC 9266
  `tls-exporter` value (label `EXPORTER-Channel-Binding`, 32 bytes). Ed25519/Ed448
  certificates expose only `tls-exporter`; wrong binding data, GS2 `y` downgrade attempts,
  `p=` without `-PLUS`, `-PLUS` without binding data and non-`-PLUS` selection under
  `channel_binding=require` all answer `42501`. `cert` requires a verified client
  certificate whose subject CN equals the startup user.
- **Query framing.** Simple query (`Q`) and extended query (`P`/`B`/`D`/`E`/`S`/`H`/`C`/`X`)
  are both supported. A simple query cycle always ends with `ReadyForQuery` carrying `I`
  (idle), `T` (active transaction block) or `E` (failed transaction block); an extended
  query error discards messages until `Sync`, which answers `ReadyForQuery` with the
  current status byte. Binary result or parameter format requests are downgraded to text
  with a `0A000` warning notice.
- **Read-only transactions.** `BEGIN`/`START TRANSACTION`, `COMMIT`/`END` and
  `ROLLBACK`/`ABORT` open and close read-only transaction blocks in both protocols without
  adding a write path: every statement still reuses the same read-only query kernel.
  Accepted modes are `READ ONLY`, `ISOLATION LEVEL READ COMMITTED` and `[NOT] DEFERRABLE`;
  other isolation levels answer `0A000` and `READ WRITE` answers `25006`. Nested `BEGIN`
  warns `25001`, stray `COMMIT`/`ROLLBACK` warns `25P01`, and an error inside a block turns
  it into the failed state where every statement except `COMMIT`/`ROLLBACK` answers
  `25P02`; `COMMIT` in that state rolls back and reports tag `ROLLBACK`. Savepoints
  (`SAVEPOINT`, `RELEASE`, `ROLLBACK TO`, `3B001`, `25P01`) and `SET TRANSACTION`/
  `SET SESSION CHARACTERISTICS AS TRANSACTION` follow the same state machine: a rollback
  to a savepoint restores a failed block to `T`, and `SET TRANSACTION ISOLATION LEVEL`
  after a query answers `25001`. `COPY (query) TO STDOUT` and
  `COPY <table> [(column, ...)] TO STDOUT` stream the full paginated result set as
  `CopyOutResponse`/`CopyData`/`CopyDone` in text, CSV or binary format with `HEADER`,
  `DELIMITER`, `NULL`, `QUOTE` and `ESCAPE` options in text/CSV mode; binary output carries
  the PGCOPY header, inferred per-column OIDs and a trailer, while `HEADER` and delimiter
  options are refused in binary mode and `COPY ... FROM` is refused explicitly.
- **Session state.** `SET`/`RESET` and leading `/*+ ... */` hints map whitelisted
  `novadb.*` variables (freshness, as_of/manifest_id, max_stale_ms, requested_watermark,
  scope, tenant, table, api) to request fields; unknown variables produce a warning notice
  and are ignored; tenant rebinding is refused with `42501`.
- **Envelope projection.** Results are returned as protocol-native `RowDescription` and
  `DataRow` frames, followed by a `NoticeResponse` with `M=novadb.envelope` whose `D` field
  is the full five-key envelope, then `CommandComplete`. The envelope never replaces the
  protocol-native rows.
- **Cancellation and limits.** `BackendKeyData` registers a per-connection `(pid, secret)`
  for `CancelRequest`; cancellation is observed before the next statement or execution.
  `OAUTHBEARER`, the delegated `pg_hba` methods (`gss`, `sspi`, `ident`, `peer`, `ldap`,
  `radius`, `pam`, `bsd`), the `clientcert`/`map`/`include` options, direct TLS negotiation
  without `SSLRequest`, `COPY ... FROM`, `SET TRANSACTION SNAPSHOT` and non-`READ COMMITTED`
  isolation levels remain unimplemented and are refused explicitly.

### 3.7 Workbench rendering path

Workbench is a read-only presentation projection over the same query kernel, not a second
write path. The surface lives in the separate `@agentix-e/novadb-extension-workbench` package
under `packages/extensions/workbench` (D-N8m): the backend, gateway and browser assets under
`ui/` are served through `./ui` exports and the single `bin/workbench-gateway.mjs` entry. The
node HTTP composition root injects the extension gateway only when
`extensions.workbench` is true (the default); disabling it removes the routes, static assets
and the `workbench` capability bit from `/capabilities`. The extension never imports the node
package and owns its own catalogued error class, structurally recognised across the package
boundary. `POST /workbench/charts/compile` accepts exactly one of a read-only `query`
request or a cached `rowsRef`, refuses statement-shaped input keys before execution, and
compiles rows through the npm-installed `@agentix-e/nl2charts-openui` kernel so the mark is
decided by the server. The resulting `chart.board` view descriptor carries only a `queryRef`,
an alt text, the chosen mark, the decision authority and whether a preferred mark was
adopted; rows live in a bounded per-tenant LRU cache served by
`GET /workbench/data/{queryRef}` and are never embedded in a descriptor. Data reads
accept an optional `sort` column and `order` (`asc`/`desc`, default `asc`) that return a
deterministically ordered copy of the cached rows without mutating the cache: numbers
compare numerically, other values by textual form, missing values always sort last and
ties keep their original relative order. The resolved ordering is echoed beside the rows,
malformed requests answer `E_DATA_SORT_MALFORMED` and columns absent from the result set
answer `E_DATA_SORT_UNKNOWN_COLUMN`.

Session state is deliberately kept out of descriptors. Cross-view linking is a
per-tenant `LinkBus` whose channels are declared at startup with one of four closed types;
values are validated and normalised without coercion, deliveries follow subscription order
with dense publish sequence numbers, publishers skip their own publish unless they opt in,
and cascaded replies carry their lineage so cycles (`E_LINK_CYCLE`) and hop-budget overruns
(`E_LINK_CASCADE_LIMIT`) are named rather than silently truncated. Rebasing the epoch clears
published values while keeping `seq` continuous, and stale or future epochs are fenced.
With `workbench.persistence.enabled` (the default) per-tenant link buses, hash-chained
audit logs, stored view descriptors and cached result sets are persisted to an atomic
`workbench-state.json` file under the data directory (mode `0600`, schema version 2 with
version 1 files still accepted) and restored with strict validation at startup, so views,
layouts, data-by-reference results and audit replay survive a restart (D-N7g, D-N9c).

Transports are negotiated like renderers. The catalog declares honest capabilities and
resume markers for `sse` (`seq`), `long-poll` (`cursor`) and `websocket` (`none`); the
deployment's offered set and capability floor merge with client `accept`, `require`,
`prefer` and `mode`, and unknown, unacceptable and capability-unsatisfied outcomes each
have their own code. Stream frames carry SSE `id:` lines so `Last-Event-ID` either yields
the exact suffix or is refused with a resend-snapshot hint. Event classification separates
core events, `Namespace.VERB` extensions with counted dropping, unknown core-shaped names
and malformed names. When audit is enabled, every stream appends a hash-chained digest
entry (result digests and logical ticks only, never payload copies); replay verifies the
chain before recomputing anything and names the first diverging sequence.

`GET /workbench/stream` also accepts `follow=true` (D-N9i) with bounded `maxEvents`
(1-100, default 10) and `timeoutMs` (1-120000, default 30000). A follow stream first
writes the seven open-snapshot events (optionally resumed after `Last-Event-ID`) and then
stays open, pushing one `CUSTOM workbench.link` event per matching-tenant link publish
(`{kind: "publish", channel, value, linkSeq, delivered, skipped, errors}`) or epoch
rebase (`{kind: "rebase", from, epoch, cleared, linkSeq}`). Reaching `maxEvents`, the
timeout, deletion of the view or an explicit close writes `RUN_FINISHED` and ends the SSE
response, while a client disconnect silently drops the subscriber; closing is idempotent
and tenant-scoped. Malformed `follow`/limit parameters answer 422 `E_VIEW_BAD_INPUT`, and
missing views, non-SSE negotiation and invalid resume markers fail before response
headers are written as 404/409 problem+json. Every subscription appends a
`view.subscribe` audit entry carrying the digest of the open snapshot, which replay
recomputes.

Descriptors use a closed key set, JSON-only payloads that reject backend field names at any
depth, content-derived view ids, and an optional ACL that is applied on read and removed from
the response. Rendering is negotiated through a deterministic `RendererRegistry`:
candidates are filtered by kind, contract major, required payload keys and capability
requirements (`require`, `prefer`, `strict` or `degrade`), and refusals name the exact
mismatch. A view read produces a full descriptor with redaction counts; a stream read emits
dense-sequence AG-UI protocol-1.0 events over Server-Sent Events with no wall-clock
fields, so identical views serialise byte-identically. Text fragments use
`TEXT_MESSAGE_CONTENT.delta`, run completion carries `RUN_FINISHED.usage` as a
`TokenUsage[]` array, and `STATE_DELTA` operations are validated against the JSON Patch op
set (`add`/`remove`/`replace`/`move`/`copy`/`test`, with required `value` for
`add`/`replace`/`test` and absolute `from` for `move`/`copy`); the event shapes pass the
official `@ag-ui/core@1.0.6` schema and a real HTTP stream is consumed end-to-end by the
official `@ag-ui/client@1.0.6` client pipeline (`HttpAgent` state/messages application, the
raw transform plus verifier, and raw SSE parsing with `Last-Event-ID` resume). The control plane keeps descriptors in a per-tenant store (`POST /workbench/views`) and
composes existing views into `workbench.layout` descriptors whose panels are ordered
deterministically by region and registry order, with nesting refused; ACL redaction recurses
into layout panels while row scoping applies to the outer payload. View reads accept window
parameters (`field`, `cursor`, `limit`) that slice one payload array without reordering and
report next-cursor metadata, and a `locale` that resolves through configured copy catalogues
with counted untranslated slots and direction metadata, leaving payload and ACL untouched.
View actions dispatch as a single `CUSTOM` event and, for whitelisted ontology actions,
execute the forwarding target in-process through the host router (path-addressing fields
removed from the body) and return its reply as `execution`; unregistered targets fail
closed with `404 E_ACTION_TARGET_UNAVAILABLE`, so a refused action leaves no accepted audit
entry. Successful dispatches join the same hash-chained audit log with the action id
recorded as the entry subject. Third-party
renderers are registered and removed at runtime only when the deployment enables the opt-in
switch, and contract majors are bounded by configuration. The browser asset surface is a
registry-derived manifest plus static modules under `/workbench/ui/` delivered with a strict
CSP; manifest entries carry `requiredPayload` and `acceptsMajors` alongside modules and
exports, so the reference page resolves renderers from the manifest without branching on
kind. A server-negotiated renderer returned by `GET /workbench/views/{viewId}` is
authoritative and a negotiated renderer without a browser module fails closed with
`E_UI_NO_MODULE`; fallback selection filters payload keys and contract majors in registry
priority order. The page renders an SVG figure and accessible data table for `chart.board`,
sortable and optionally paged captioned tables for `workbench.table`, recursively composed
regions for `workbench.layout` through a generic runtime context, stored views of any
registered kind (including third-party kinds whose module is a served same-origin asset),
and a layout form backed by `GET /workbench/layouts/{layoutId}`. A table view may declare
`payload.columnWidths` (integer pixel widths per listed column, rendered as a fixed-layout
`colgroup`); each width column carries an accessible vertical separator that resizes the
column by pointer drag or `ArrowLeft`/`ArrowRight` and reports the width through
`data-width` and `aria-valuenow`, while malformed widths fail with
`E_UI_BAD_COLUMN_WIDTHS`. With `payload.serverSort` set, header clicks stop re-sorting in
the browser and instead request `GET /workbench/data/{queryRef}?sort=<column>&order=<asc|desc>`
through the runtime's row loader, render the returned rows, reset to the first page and
report failures in a `role="alert"` inline message while keeping the previous ordering. The same page embeds an
AG-UI 1.0 SSE client (D-N9d): an Event stream form opens `GET /workbench/stream?viewId=...`
with the tenant header, parses `id:`/`event:`/`data:` frames, lists each event type with a
summary, concatenates `TEXT_MESSAGE_CONTENT.delta` fragments into a transcript line,
resumes with `Last-Event-ID` from the last seen event id, and shows protocol errors in an
inline alert; interrupted requests are retried automatically up to three attempts with bounded
backoff, replaying `Last-Event-ID` when an event id was already seen. The server exports a
deterministic Markdown transcript at `GET /workbench/transcript?viewId=...` (event table with
pipe-escaped summaries plus concatenated text deltas, audited as `view.transcript` and replayed),
delivered as an attachment whose filename is sanitized, and the reference page downloads it through
an Export transcript button. Views and cached result sets can be deleted through
`DELETE /workbench/views/{viewId}` and `DELETE /workbench/data/{queryRef}` (D-N9e): deleting a view
evicts cached rows only when no remaining view or layout panel still references that `queryRef`,
and state writes are serialized across processes by an exclusive lock file with
stale-lock reclamation. Since D-N9p each write also merges instead of replacing the file:
`WorkbenchStateStore.save(state, merge?)` re-reads and validates the persisted document
under the lock and hands it to the service's merge callback, which replays only the
pending link publishes/rebases, view and result-set sets/deletes and audit appends
recorded since the last successful write onto the on-disk tenant state (audit entries
re-chained onto the persisted head, views and result sets re-bounded by
`maxViewsPerTenant`, `maxCachedResultsPerTenant` and `maxCachedRowsPerTenant`), writes the
merged document and adopts it back into memory; deletions stay deleted, concurrent
processes converge without clobbering each other, and corrupt on-disk tenant state fails
the merge with `E_WORKBENCH_STATE_CORRUPT` without overwriting the file. Long-lived
incremental subscriptions are served by `GET /workbench/stream?follow=true`. The `openui`
adapter emits a `root = Nl2Chart(...)` statement so the official OpenUI Lang parser resolves
the chart as the root element (D-N9q); a real headless Chromium host loads
`@openuidev/lang-core` through an import map, parses the compiled program and renders the
`Nl2Chart` component from the cached result set. `GET /workbench/compile/stream` (D-N9s)
delivers the same text adapter program incrementally as an AG-UI SSE stream: the program is
sliced into deterministic chunks of at most 24 characters that prefer token edges after
whitespace or punctuation outside string literals (D-N9v), so identifiers, numbers and
string literals stay whole whenever a boundary fits the window, and emitted as one
`TEXT_MESSAGE_CONTENT` delta per chunk between message bounds (`RUN_STARTED`,
`STEP_STARTED compile`, `TEXT_MESSAGE_START`, deltas, `TEXT_MESSAGE_END`,
`STEP_FINISHED`, `RUN_FINISHED`) so a host can assemble and render progressively; the
stream honors the SSE `Last-Event-ID` request header (D-N9v): the deterministic event
sequence is replayed and only the events after the marker are sent (original sequence
numbers preserved, an up-to-date marker yields an empty 200 stream), while malformed or
absent markers fail before any headers with `409 E_RESUME_UNAVAILABLE` and `hint:
resend-snapshot`; the reference page's Compiled program stream panel consumes this endpoint
(D-N9w): it opens the stream for a view id and adapter, appends each text delta to a
program pane, lists the AG-UI events, resumes from the last event id and retries
transient failures at most 3 times; a real
headless Chromium host bundles the official `@openuidev/react-lang` `Renderer` with React,
feeds it streamed deltas while `isStreaming` is true and renders the injected `Nl2Chart`
component from cached rows. Since D-N9x the reference page itself ships that host as a
same-origin asset: `scripts/build-ui-vendor.mjs` bundles `ui/openui-runtime.mjs` with
React, react-dom, `@openuidev/react-lang` and zod into `/workbench/ui/openui-runtime.js`,
the page imports the bundle on demand behind the Render with OpenUI runtime toggle, reads
the compile stream incrementally and feeds every delta into the official `Renderer`
(`isStreaming` true until the stream completes), renders the injected `Nl2Chart` chart and
table from `GET /workbench/data/{queryRef}` and exposes parse and streaming state through
`data-openui-*` attributes. Since D-N9y `ui/chart-shape.mjs` is the single geometry source
for both renderers: it turns the server-chosen mark (`bar`, `line`, `pie` or `scatter`, with
an unknown mark falling back to bars) and the rows into an SVG shape list, the manifest
renderer and the React `Nl2Chart` component both map that list into elements, and the page
reads `payload.mark` from the stored view descriptor before streaming so
`mountOpenUiHost` can switch marks through `setMark(mark)` and publish `data-openui-mark`
without refetching rows. Stored views keep the framework-free manifest renderers.
`@openuidev/*` and React remain devDependencies of the repository: server sources never
import them, and the committed bundle is a generated static asset rather than a runtime
dependency.

### 3.8 AI extension provider plane

The product-facing AI plane is a set of adapter subsystems over
the same HTTP gateway and tenancy gate, not a second data path. It lives in the separate
`@agentix-e/novadb-extension-ai` package under `packages/extensions/ai` (D-N8m) with five
capability bits, four export entry points, no bin and an empty runtime dependency closure.
The node HTTP composition root injects its gateway only when `extensions.ai` is true (the
default); disabling it removes all AI routes, the OpenAI facade and the `ai` capability bit
from `/capabilities`. Calls never write to the
commit log; the per-tenant usage counters, the LRU embedding cache, the semantic response
cache and runtime provider registrations are held in process memory and persisted to an
atomic `ai-state.json` state file under the data directory when `ai.persistence.enabled`
is true (the default), with validated restoration on restart and delta merge under an
exclusive lock file across processes (D-N9r).

- **Transport.** `transport.ts` POSTs JSON over HTTP, retrying 429 and 5xx up to the
  configured attempt count and retry wall-clock budget, honoring `Retry-After` (seconds or
  HTTP date) or a capped exponential backoff, enforcing per-attempt timeouts and
  classifying failures into timeout, transport, HTTP status, quota and bad-response kinds
  with error bodies truncated to 200 characters. A streaming POST variant shares the retry
  ladder and requires a successful `text/event-stream` response body.
- **Registry.** `registry.ts` stores providers under canonical tokens (`novadb.ai.llm`,
  `novadb.ai.embedding`) with legacy aliases, sorts by priority, refuses duplicate ids and
  equal top-priority ties, and exposes deterministic resolution and candidate listings.
- **Providers.** `llm.ts` implements an OpenAI-compatible chat provider that translates
  `generic` and DeepSeek `deepseek` reasoning styles, strips `temperature` while reasoning
  is enabled, validates response choices, usage and assistant `tool_calls` (accepting a
  null content when calls are present), resolves API key references at call time, and
  streams upstream SSE chunks (`stream: true`, `stream_options.include_usage`,
  incremental chunk validation, per-index tool-call delta aggregation and a strict
  `[DONE]` sentinel) through `sse.ts`. A provider
  without a `stream` method falls back to one completion frame. `embedding.ts` implements a
  deterministic offline `local-hash` provider and an HTTP embedding provider with batched
  requests and dimension validation, plus a content-addressed tenant-scoped LRU cache keyed
  by tenant, effective model, width and text.
- **Semantic response cache (D-N9n, streaming D-N9o).** `semantic-cache.ts` adds an
  embedding-backed, tenant-scoped LRU cache of LLM completions shared by streaming and
  non-streaming chat requests. `ai.semanticCache` is a closed
  block defaulting to `{enabled: false, scope: 'tenant', threshold: 0.92, maxEntries: 256}`
  (threshold in `(0, 1]`, entries in `1..100000`, scope frozen to `tenant`). When enabled,
  with a registered embedding provider, and for `POST /llm/chat` and `POST /llm/chat/stream`
  requests that carry no `tools` or `toolChoice`, the service embeds the last user message through the existing
  embedding cache and provider (its tokens are recorded in the ledger), looks up only the
  bucket that matches model, reasoning style, sampling fields, response format, reasoning
  flags, embedding model and width by cosine similarity over unit-normalised vectors, and
  on the closest entry at or above the threshold returns the stored completion with
  `cached: true` without calling the LLM (streaming hits replay one synthetic delta with
  `cached: true`). Misses call the provider and store the completion under the
  tenant/bucket/text hash (streaming misses store the validated terminal completion when
  the stream ends); the global LRU is bounded by `maxEntries`, hits refresh
  recency and accumulate `savedTokens`, and requests without a user message or with a
  missing/failing embedding provider fail open. The cache is persisted under the optional
  `semanticCache` key of `ai-state.json` (older files without the key restore empty) and
  reported through the `semanticCache` block of `GET /ai/usage`.
- **Multi-process state merge (D-N9r).** `state.ts` serializes `ai-state.json` writers
  with an exclusive `ai-state.json.lock` file (holder pid and timestamp, stale locks older
  than 30 s reclaimed, lock wait timeout answers 409 `E_AI_STATE_LOCKED`) and runs a merge
  callback under the lock after re-reading and validating the persisted document. The
  ledger, embedding cache and semantic response cache accumulate pending deltas since the
  last successful persist (additive token/cost counters, LRU entry sets with touch order,
  hit/miss/saved-token counters); `service.ts` merges those deltas onto the on-disk state
  under the lock, re-bounds cache entries, deduplicates runtime provider registrations by
  id (last definition wins), writes the merged document atomically, adopts it back into
  memory and clears pending deltas only after success. Failed persists retain pending
  deltas for the next write, merged budgets observe other processes' usage after adoption,
  and corrupt concurrent state fails with `E_AI_STATE_CORRUPT` without overwriting the file.
- **State refresh on external change (D-N9t).** `state.ts` (AI and Workbench) records the
  signature (`dev:ino:size:mtimeMs`) of the file it last read or wrote and exposes
  `snapshot()`, which re-parses `ai-state.json` / `workbench-state.json` only when the
  on-disk signature differs. `AiPlane` refreshes before `chat`, `chatStream`, `embed`,
  `usage`, capability, resolution and model-listing calls, merging pending deltas onto the
  loaded state and adopting it into memory, so cross-process budgets, semantic/embedding
  cache hits and runtime provider registrations become visible on the read path. `WorkbenchService`
  refreshes before view, data, link, audit, stream, follow, transcript, action and compile
  calls, so views, cached result sets, link state and audit chains from another process are
  served and stale link rebases fail with `E_LINK_STALE_EPOCH`; pending merges still
  re-bound caches and reject malformed base tenants. `save()` updates the observed
  signature after its atomic rename, and read-only calls never rewrite the file.
- **Delta journal for state writes (D-N9u).** `state.ts` (AI and Workbench) stores a
  `journal: {id, seq}` lineage in the base snapshot and adds `append(delta)`, which under the
  exclusive lock appends one `{seq, id, delta}` JSON line (mode `0600`) to
  `ai-state.json.journal` / `workbench-state.json.journal` instead of rewriting the base, so
  frequent ledger, cache, view and result-set updates no longer incur whole-file write
  amplification. Reads materialize the base plus contiguous records of the matching lineage
  above its sequence through the delta applier. The journal is compacted into a fresh base
  (temporary file and atomic rename) and removed once it reaches `journalCompactBytes`
  (default 64 KiB); a failed compaction leaves the durable record in the journal and the
  next write retries. An unterminated tail record is discarded and rewritten cleanly, a
  foreign lineage is ignored and cleaned, an orphan journal is dropped, a legacy base is
  upgraded on first append, and `save()` keeps writing an atomic base snapshot without
  journal metadata. `snapshot()` signatures combine base and journal stat signatures, and
  the AI plane and Workbench service validate closed-key delta records (malformed records
  fail with `E_AI_STATE_CORRUPT` / `E_WORKBENCH_STATE_CORRUPT`).
- **Budget and routing.** `budget.ts` accumulates per-tenant LLM/embedding tokens, run
  tokens, saved cache tokens and CNY micro costs, enforcing tenant and run caps before each
  call. `service.ts` validates closed request bodies, selects models by tier and reasoning
  style when routing is enabled, deduplicates and batches embedding texts, records usage
  and exposes capabilities, resolution, provider registration and usage snapshots through
  ten HTTP routes (`/llm/chat`, `/llm/chat/stream`, `/embedding/embed`, `/ai/usage`,
  `/admin/llm/*`, `/admin/embedding/*`) guarded by `novadb.extension.llm:invoke` and
  `novadb.extension.embedding:query`, with `/v1/llm/*` and `/v1/embedding/*` prefix
  aliases. Providers and the credential resolver can be replaced through the server's
  injected `ai` options; keys are only ever resolved from environment references.
- **OpenAI-compatible client facade.** `openai.ts` parses the supported OpenAI Chat
  Completions and Embeddings request subsets and formats OpenAI responses, SSE chunks,
  model lists and error envelopes for `POST /v1/chat/completions`, `POST /v1/embeddings`
  and `GET /v1/models`, translating them onto the same plan, budgets, cache and RBAC
  operations so official OpenAI SDK clients interoperate without duplicating provider
  logic. Assistant `tool_calls`, tool results with `tool_call_id` and streamed
  `tool_calls` delta fragments round-trip through the same facade.

### 3.9 Kernel ontology projection

The ontology projection is a node-local module under `packages/node/src/ontology`, owned by
`@agentix-e/novadb-node` (D-N8l), so the deterministic evaluation domain and the federation
I/O domain can still be spawned as independent processes. The module contains the semantics
layer (Turtle 1.1 and N-Triples parsing, canonical ontology terms), the algebra layer (SPARQL
1.1 parsing and evaluation), the reasoning layer (RDFS/OWL-RL/OWL-EL closure and assessment),
SHACL-style closed shapes, shared RDF indexing, the `SERVICE` federation client and the
`register` closed capability set. Errors use the single node catalogue in `src/errors.ts`.

Two JSON-Lines stdio workers are exported from `packages/node/bin` alongside the `novadb` CLI.
`bin/ontology-worker.mjs` is spawned for the closed capability `ontology` and serves
deterministic evaluation (`ping`, `parse-turtle`, `evaluate-sparql` with a default 1024-step
path budget, `evaluate-assessment`); it never imports `src/ontology/federation/`.
`bin/federated-worker.mjs` is spawned for `federatedService` and serves federation I/O
(`ping`, `normalize-service-endpoint`, `fetch-sparql` through a real
`ServiceFederationClient`); it never imports `src/ontology/algebra/` or
`src/ontology/semantics/`. `planOntologySpawns` validates the closed capability set, rejects
unknown capabilities with `E_VALIDATION_FAILED` and returns `{capability, worker, entry}`
records. The node gateway keeps thin adapters over the module and re-exports the federation
client types. Ontology modules only import inside `src/ontology` or `src/errors.ts`, the two
worker import graphs are asserted disjoint by tests, and `scripts/layout-gate.mjs` enforces
the module directories, the three node bins, the extension package manifests and import
isolation, and the absence of a separate `packages/core` package.

### 3.10 Extension packages added by D-N8n

Five dependency-free extension packages fill the frozen package layout and are injected by the
node HTTP composition root only when their capability switch is enabled:

- **Monitor (`packages/extensions/monitor`, `@agentix-e/novadb-extension-monitor`).** Registers
  seven ingest routes: five OTLP-shaped ones (`POST /ingestion/logs`, `/ingestion/metrics`,
  `/ingestion/otlp`, `/ingestion/traces`, `/ingestion/alarms`) that adapt nested payloads or
  plain arrays into `MonitorBatch` items for `obs_logs`, `obs_metrics`, `obs_spans` and
  `obs_alarms`, plus Prometheus protocol routes (`POST /ingestion/prometheus/remote-write`,
  `POST /ingestion/prometheus/text`, D-N10a). `wire.ts` implements a pure TypeScript raw
  Snappy block decoder (literal tags and copy tags 1/2/4, overlapping copies, 16 MiB
  declared-length cap, framed Snappy rejected as the protocol mandates block format),
  protobuf primitives (`readVarint`, `readKey`, `readDelimited`, `skipField`) and
  Content-Type parameter parsing (`proto`, `mode`); `series.ts` holds the label
  canonicalisation shared by all Prometheus formats (sorted attributes, deterministic
  `obs_metrics:` SHA-256 ids, non-finite values preserved as tagged strings, within-batch
  de-duplication).
  `prometheus.ts` decodes the protobuf `prometheus.WriteRequest` (`TimeSeries`/`Label`/
  `Sample`, unknown fields skipped, negative int64 timestamps rejected) and parses the
  Prometheus text/OpenMetrics exposition (label escapes, optional millisecond timestamps,
  comments, `# EOF` terminal and required for OpenMetrics). The text route accepts
  `text/plain` or `application/openmetrics-text`. Remote-Write 1.0 requires
  `Content-Encoding: snappy`, `Content-Type: application/x-protobuf` (optionally
  `proto=prometheus.WriteRequest`) and `X-Prometheus-Remote-Write-Version: 0.1.0` when
  supplied (a missing header is accepted for older senders; any other value is rejected
  with `400`), answers `204` with that version header, and maps malformed payloads to `400
  E_MONITOR_BAD_PROMETHEUS` and unsupported media or headers to `415
  E_MONITOR_UNSUPPORTED_MEDIA`; the node HTTP reader returns raw buffers for protobuf and
  text media types, and extension error codes are registered in the node catalogue so their
  status survives the package boundary. All routes derive deterministic SHA-256 item ids,
  reject unsupported query parameters, create the observation table on first use and commit
  through `engine.batchWrite` with the request idempotency key and content digest, so replays
  set `duplicate` and surface `checks.idempotentDuplicate`. The package exports seven
  capability bits, six read view names for the observation tables and a pure-probe health
  descriptor. D-N10b adds a Prometheus-compatible query API: `GET`/`POST /api/v1/query`,
  `/api/v1/query_range` (at most 11,000 steps), `/api/v1/labels`,
  `/api/v1/label/{name}/values` and `/api/v1/series` answer raw Prometheus JSON
  (`{status, data}` or `{status: "error", errorType: "bad_data", error}` with `400`) instead
  of the NovaDB envelope. `promql.ts` parses a documented PromQL subset (label matchers with
  anchored regexes and the non-empty-matcher rule, range vectors, `offset`, arithmetic,
  comparisons with `bool`, aggregations with `by`/`without`, and nine range functions), while
  `promql-eval.ts` evaluates it over `obs_metrics` rows with Prometheus lookback and
  extrapolated counter-rate semantics; `query.ts` validates parameters, reads rows through a
  paginated host reader and formats results. Query routes authorize as `novadb.table:read`
  and expose the `monitor.query.promql` capability bit. D-N10c adds the Remote-Write 2.0
  receiver on the same endpoint: `remote-write.ts` selects the schema strictly from the
  `Content-Type` `proto` parameter (`io.prometheus.write.v2.Request` selects 2.0; absent or
  `prometheus.WriteRequest` selects 1.0; the `X-Prometheus-Remote-Write-Version` header is
  informational for 2.0 and must be absent or `0.1.0` when no proto parameter is sent so a
  2.0 payload can never be mis-decoded), while `remote-write-v2.ts` decodes the interned
  `symbols` table (index 0 must be the empty string, strict UTF-8), packed or unpacked
  `labels_refs` and exemplar references (even length, uint32 range, symbol bounds), samples
  with `start_timestamp` validation, per-series metadata (`type`, `help_ref`, `unit_ref`) and
  exemplars, skips unknown fields and requires at least one sample or exemplar per series.
  Accepted modes are `none`, `stateless` and `stateless-st`; unsupported modes, proto names
  or encodings return `415`. Requests must use Snappy blocks, native histograms are rejected
  explicitly with `400 E_MONITOR_BAD_PROMETHEUS` instead of being silently dropped, and
  exemplars and metadata are validated but not persisted. The `204` response reports
  `X-Prometheus-Remote-Write-Samples-Written` (admitted samples),
  `X-Prometheus-Remote-Write-Histograms-Written: 0`,
  `X-Prometheus-Remote-Write-Exemplars-Written` (validated exemplars) and
  `Accept-Encoding: snappy`; Remote-Write 1.0 keeps its prior headers and error mappings. Honest limits: framed Snappy stays rejected
  (the specification mandates block format), native histograms, exemplars and metadata have
  no storage, no string functions beyond `label_replace`/`label_join` or bitwise
  operators in the PromQL subset, classic
  metric/label regexes, and one JSON row per sample in `obs_metrics` scanned per query.
  D-M2 adds the reproducible benchmark harness and the fixes it exposed: `novadb` accepts a
  JSON configuration file through `--config <file>` or `NOVADB_CONFIG` with flag/environment
  overrides and named `configuration: ...` failures (exit code 2), `engine.batchWrite` uses a
  lazy per-batch planned map instead of copying `state.entries` on every commit, a new
  `engine.readAll(table, tenant)` returns all live rows in key order in one pass for the
  monitor gateway (replacing the paginated `scan()` loop with a full sort per page), and
  `rowsToPromqlSeries` sorts each row's label pairs once with a serialized-pair bucket key.
  `scripts/benchmark-monitor.mjs` encodes Remote-Write 1.0 protobuf/Snappy literals and runs
  `high-cardinality`, `query`, `tsbs` and `merge` benchmark modes; the
  `monitor-benchmarks` workflow runs `tsbs-cpu-only` (pinned TSBS `e0bac4d8`, Go 1.21.x,
  cpu-only Prometheus format, default scale 100 / one hour / 10-second interval) and
  `high-cardinality` (1.34M series) jobs against real `novadb` processes started through
  `--config`, uploads JSON artifacts, and is green on the GitHub-hosted runner with Tier A
  readings of 24,947.3 samples/s for TSBS cpu-only and 45,856.81 samples/s (p99 38.273 ms)
  for 1.34M series, plus 10,111.858 ms p50 for the 1.34M-row count query; local Tier B
  reference readings are 40,673.87 samples/s ingest (p99 26.631 ms) and an 11.731 s
  full-table count query. Repeated mTLS
  cluster runs exposed an upstream Raft liveness bug (a timed-out candidate skipped
  pre-vote and could block election with a stale log, tracked in AgentiX-E/db-stack#27);
  a temporary `installCandidatePreVoteGuard` was removed in D-M4 once
  `@agentix-e/db-cluster@3.1.0` shipped the candidate-timeout pre-vote fix itself. D-M3 adds the
  Monitor metrics index: `metrics-index.ts` groups `obs_metrics` rows into canonical
  series once, keeps label-value postings for equality/regex and missing-label selectors,
  and unions selectors found in a PromQL AST; `query.ts` accepts an optional index loader
  with a row-conversion fallback; `engine.tableRevision` bumps on every table mutation so
  the node server caches one index per tenant/table and rebuilds it after writes or
  restart. Tier A runner 1.34M-series count query p50 fell from 10.112 s to 1.182 s
  (TSBS count query 2,269.149 ms to 7.798 ms); local Tier B fell from 11.731 s to
  1.329 s. D-M4 pushes ungrouped scalar aggregations (`count`, `sum`, `avg`, `min`, `max`,
  `group`, `stddev`, `stdvar`) over a plain instant selector into `MetricsIndex`
  (`query(expr, evalTimeMs, bounds)`), using equality postings, a single-sample fast path
  and the shared evaluator for every other expression; local Tier B 1.34M-series count p50
  dropped from 1.329 s to 119.24 ms. D-M4 also adds `limits.monitorOutOfOrderWindowMs`
  (default `0`, range `0..86400000`) so parallel remote-write loaders can deliver samples
  within the window behind a series watermark; the TSBS benchmark now uses `--workers 4`
  inside a one-hour window (local Tier B 31,474.01 samples/s, query p50 1.519 ms; runner Tier A
  39,887.07 samples/s, query p50 1.331 ms; runner 1.34M-series count query p50 288.772 ms
  from 1.182 s). D-M5 makes the metrics index incrementally maintainable: the engine keeps a
  bounded per-table change log (insert entries carry the row value, overwrites and deletes
  are invalidations) and `tableChangesSince` returns the delta or `null` when a rebuild is
  required; the node cache appends insert-only deltas through `MetricsIndex.insertRows` and
  rebuilds on invalidations, while `MetricsIndex` also pushes `by`/`without` grouped
  aggregations down and `query_range` evaluates pushdown-eligible expressions directly from
  the index. D-M6 persists the index as a checksummed NDJSON snapshot per tenant and table
  under `dataDir/monitor-index` (format version, table revision, series/sample counts,
  FNV-1a trailer, explicit `NaN`/`±Inf` encoding, atomic chunked asynchronous writes after a
  two-second idle debounce, flushed on `close()`); the first query after a restart loads it
  only when its revision matches `engine.tableRevision`, otherwise it rebuilds and
  reschedules, and locally a 1.34M-series restart served the first count query in 79.259 ms
  from a 127.4 MB snapshot versus 216.629 ms rebuilding without one. D-M7 replaces that v1
JSON snapshot with compressed columnar segments and persists time-range metadata. Each
series keeps one-hour segments of parallel `Float64Array` timestamps and values: zigzag
varint first timestamp, varint short delta, zigzag delta-of-delta timestamps and Gorilla XOR
values with an 8-byte big-endian fast path for single samples; decoders reject malformed
counts, overflows, negative deltas, out-of-hour timestamps, unsafe integers, invalid XOR
windows and trailing bytes. Snapshot version 2 stores a
`{v, revision, series, samples, segments, chunks}` header, up to 512 series per binary chunk
compressed with raw DEFLATE and carried as base64 NDJSON lines, and a FNV-1a checksum
trailer, validating every count, structure and decoded segment on load. `IndexedSeries`
records `minTimestampMs`/`maxTimestampMs`, so `match`/`matchAny` prune by an optional time
range, the label, label-values and series endpoints forward their parsed bounds, and
pushed-down aggregations skip series that do not overlap the window. The snapshot writer
yields to the event loop every 16 lines (`MONITOR_INDEX_SNAPSHOT_YIELD_LINES`). Locally on
Tier B, the 1.34M-series v2 snapshot is 9,656,693 bytes (9.21 MiB, 13.8x smaller than the
127.4 MB v1 file) and a restart served the first count query in 7.130 s versus 19.132 s
rebuilding without a snapshot (2.68x faster in the same environment), while count queries
stayed at 68–73 ms during background snapshot writes. On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the
`monitor-benchmarks` workflow reports 1.34M-series ingest 25.952 s (51,633.54 samples/s,
p50 14.249 ms, p95 17.495 ms, p99 36.007 ms) and a count query p50 165.524 ms returning
`1340000` (1.74x faster than D-M4's 288.772 ms), plus TSBS cpu-only ingest 13.87 s
(25,953.77 samples/s) with the query p50 1.428 ms. Honest limits:
  Strict out-of-order rejection remains the default, snapshots are per process and not
  shared across replicas, overwrites/deletes still rebuild the index (and rewrite its
  snapshot), grouping pushdown covers only the eight scalar aggregations, columnar segments
  exist in memory and snapshots rather than as an on-disk storage engine, time-range pruning
  applies to index matching and pushed-down aggregations while other PromQL expressions
  still materialize matching series in JavaScript, and local container numbers are not a
  SOTA claim. D-M8 extends pushed-down aggregations from the eight scalar operators to all
  twelve PromQL aggregations (`quantile`, `topk`, `bottomk` and `count_values` included)
  and compiles series-local scalar expressions rooted at one instant selector into a
  per-sample transform: unary `+`/`-`, vector-scalar arithmetic and comparisons with
  optional `bool`, `round`, `clamp`/`clamp_min`/`clamp_max`, every unary math and date
  function, `timestamp` and nesting. Selector-free operands are evaluated once through the
  shared evaluator, and the index reproduces comparison, clamping, `topk` limit, sorting
  order, `count_values` label formatting, `quantile` interpolation and grouping-name
  semantics exactly, reusing helpers exported from `promql-eval.ts`. Expressions with
  vector-vector operations, matching modifiers, set operators, subqueries or label
  rewriting still fall back to the shared evaluator.
  On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M8 `monitor-benchmarks` workflow is green: 1.34M-series ingest 40.954 s (32,719.91 samples/s, 1,340 requests, p50 21.448 ms, p95 25.870 ms, p99 44.087 ms, max 133.575 ms) with the count query p50 258.356 ms (p95 260.373 ms, result `1340000`), and TSBS cpu-only with 4 workers ingested 12.017 s (29,956.98 samples/s) with the query p50 1.604 ms returning `1000`. Compared with the D-M7 run (ingest 25.952 s, count p50 165.524 ms, TSBS 13.87 s / 1.428 ms), the unchanged ingest path slowed by the same 1.58x ratio as the count query (1.56x) while TSBS ingest was faster, which points to runner allocation variance rather than a pushdown regression; D-M8 adds only one AST compilation per query over the same index scan, and both readings are recorded without a SOTA claim.
  D-M9 adds range-vector function pushdown: the 19 per-series range functions (`rate`,
  `increase`, `delta`, `*_over_time`, `changes`, `resets`, `irate`, `idelta`,
  `present_over_time`, `stddev_over_time`, `stdvar_over_time`, `quantile_over_time`,
  `deriv`, `predict_linear`) compile from one range selector (with `offset`/`@`) and reuse
  `evalRangeFunction` exported from `promql-eval.ts`, with binary-searched half-open
  windows and span pruning; `absent_over_time`, subquery matrices, set operators and
  label rewriting still fall back.
  D-M10 adds vector-vector pushdown: `PushdownPlan` (`series`/`binary`/`map`) compiles
  vector-vector binaries with `on`/`ignoring`, `group_left`/`group_right` include lists and
  `bool` comparisons under any aggregation, delegating matching, labels and duplicate
  errors to `applyVectorVector` exported from `promql-eval.ts`, and composes range-function
  operands, `offset`/`@` per side and scalar wrappers (`round`/`clamp*`/math/date/`timestamp`).
  Rows now follow the shared evaluator's exact order through `#sourceIndices` and
  `sortedByFinal`, including mixed-metric-name selectors after `__name__` is dropped;
  set operators, `label_replace`/`label_join`, `sort`, subqueries, `absent_over_time` and
  scalar operands containing selectors still fall back.
  On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M10 `monitor-benchmarks` workflow is green: 1.34M-series ingest 27.842 s (48,128.78 samples/s, 1,340 requests, p50 15.009 ms, p95 17.392 ms, p99 31.441 ms, max 111.631 ms) with the count query p50 121.846 ms (p95 126.635 ms, result `1340000`), the fastest count p50 recorded so far, and TSBS cpu-only with 4 workers ingested 10.475 s (34,367.33 samples/s) with the query p50 2.050 ms returning `1000` (a 0.5 ms shift on a tiny 1000-series query, consistent with runner noise); no SOTA claim is made.
  D-M11 adds set-operator, label-rewrite and sort pushdown: `and`/`or`/`unless` (with
  `on`/`ignoring`), `label_replace`, `label_join` and `sort`/`sort_desc` compile into `set`,
  `label` and `sort` plan nodes under any aggregation, reusing the exported `applyVectorSet`,
  `applyLabelReplace` and `applyLabelJoin` so matching semantics, duplicate-labelset errors and
  output order match the shared evaluator. The parser now parses parenthesized subexpressions
  with the full expression grammar, so parenthesized set operators work inside aggregates and
  binary expressions (`sum((a or b) * 2)`). Subqueries, `absent_over_time`, range functions
  over non-selector matrices and selector-bearing scalar operands still fall back.
  D-M12 makes monitor snapshots incremental and shareable across replicas. A snapshot file is a
  base document followed by appended delta documents: `metricsIndexSnapshotDelta` encodes rows
  inserted since the previous published revision in compressed chunks under a `kind: "delta"`
  header linked by revision and checksum, and `parseMetricsIndexSnapshotChain` replays them
  through `MetricsIndex.insertRows` while verifying the header series and sample counts. The
  snapshot store appends deltas for insert-only refreshes, merges pending rows across the
  debounce window, compacts at 16 deltas or whenever a rebuild, overwrite or delete invalidates
  the chain, and accepts read-only `readDirs` so a replica restores a shared snapshot first
  after local lookup. Subqueries, `absent_over_time`, range functions over non-selector
  matrices and selector-bearing scalar operands still fall back; shared directories are
  read-only for the restoring replica and columnar segments persist only inside snapshot chunks.
  D-M13 adds a persisted columnar segment store and vectorized aggregate pushdown for the
  monitor extension. `columnar-store.ts` builds per tenant/table `<base>.manifest.json` and
  `<base>.segments.bin` files: one deflate-compressed block per (512-series chunk, hourly
  window) produced by `encodeMetricSeriesChunk`, with a manifest that records revision,
  series/sample/block counts, a validated block directory (chunk, hour, min/max timestamp,
  offset, length, series/sample counts) and compressed series-metadata chunks. Opening
  validates every manifest field, the chunk count, block order, offset continuity and
  metadata payloads, checks the segment file size, and returns `null` on any mismatch so the
  caller rebuilds from the snapshot or rows. `ColumnarMetricsTable` implements the
  `MetricsQuerySource` read interface (`query`, `matchAny`, `candidates`,
  `canEvaluateDirectly`), opens blocks lazily through an LRU cache of 32 blocks, reads only
  the hourly blocks and series chunks a query touches, and raises
  `E_MONITOR_COLUMNAR_CORRUPT` (500, retryable) while marking the table corrupt on any
  block-level failure; it compiles single instant selectors (with optional `offset`) under
  parameterless scalar aggregations (`count`, `sum`, `avg`, `min`, `max`, `group`, `stddev`,
  `stdvar`) with no grouping or `by`/`without` into `Float64Array` vector passes that match
  `MetricsIndex.query` and `evaluatePromql` value for value, while every other shape falls
  back to the shared evaluator. `promql-eval.ts` and `metrics-index.ts` export their shared
  aggregation and selector helpers; `query.ts` and `gateway.ts` read through
  `MetricsQuerySource`. `MonitorIndexSnapshotStore` writes the columnar files atomically
  after every base rewrite (best effort, with `.tmp` cleanup), `loadColumnar` checks the local
  `monitor-columnar` directory before siblings of `readDirs`, and `columnar: false` keeps the
  snapshot-only path; `server.ts` caches index or columnar sources by revision, repairs a
  corrupt columnar table by scheduling a base rewrite after falling back to the snapshot, and
  rebuilds from rows when neither is usable. Honest limits: the columnar table is derived
  from the snapshot base, so it stays at the old revision while deltas append until the next
  base rewrite; native histograms, exemplars and metadata are still not persisted; the
  vectorized path covers single-selector parameterless scalar aggregations only; the block
  cache is per open table instance.
  On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M13 `monitor-benchmarks` workflow is green: 1.34M-series ingest 24.732 s (54,180.3 samples/s, 1,340 requests, p50 13.459 ms, p95 15.878 ms, p99 33.713 ms, max 109.586 ms) with the count query p50 166.837 ms (p95 169.682 ms, result `1340000`), and TSBS cpu-only with 4 workers ingested 14.545 s (24,749.88 samples/s) with the query p50 1.861 ms (p95 2.683 ms) returning `1000`. The benchmark server keeps the in-memory metrics index warm and never restarts, so these unchanged workloads do not exercise the new columnar table; compared with the D-M12 run (ingest 28.339 s, count p50 107.486 ms, TSBS 11.100 s / 1.306 ms), ingest was faster while both queries slowed, which points to runner allocation variance rather than a query-path regression (D-M13 only adds an optional columnar load on cold cache and leaves the warm index path unchanged), and no SOTA claim is made.
  On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M12 `monitor-benchmarks` workflow is green: 1.34M-series ingest 28.339 s (47,284.15 samples/s, 1,340 requests, p50 15.153 ms, p95 17.835 ms, p99 33.264 ms, max 180.943 ms) with the count query p50 107.486 ms (p95 109.989 ms, result `1340000`), and TSBS cpu-only with 4 workers ingested 11.100 s (32,431.96 samples/s) with the query p50 1.306 ms (p95 2.797 ms) returning `1000`. Snapshot delta writes are not on the query path and the workloads are unchanged from D-M11; the count query p50 is the fastest recorded so far and no SOTA claim is made.
  On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M11 `monitor-benchmarks` workflow is green: 1.34M-series ingest 40.241 s (33,299.77 samples/s, 1,340 requests, p50 20.8 ms, p95 25.562 ms, p99 42.52 ms, max 389.173 ms) with the count query p50 283.427 ms (p95 507.007 ms, result `1340000`), and TSBS cpu-only with 4 workers ingested 14.725 s (24,446.97 samples/s) with the query p50 2.147 ms (p95 4.617 ms) returning `1000`. Compared with the D-M10 run (ingest 27.842 s, count p50 121.846 ms, TSBS 10.475 s / 2.050 ms), the unchanged ingest path and the 1000-series TSBS query slowed by similar ratios (1.45x and 1.41x), so the D-M11 reading is runner allocation variance rather than a pushdown regression; D-M11 adds only one AST compilation per query over the same index scan and makes no SOTA claim.
  On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M9 `monitor-benchmarks` workflow is green: 1.34M-series ingest 23.190 s (57,784.41 samples/s, 1,340 requests, p50 12.122 ms, p95 15.549 ms, p99 31.821 ms, max 103.091 ms) with the count query p50 171.360 ms (p95 174.194 ms, result `1340000`), and TSBS cpu-only with 4 workers ingested 11.503 s (31,294.56 samples/s) with the query p50 1.534 ms returning `1000`. This is the fastest runner ingest so far and confirms the D-M8 slowdown was runner allocation variance rather than a pushdown regression; no SOTA claim is made.
  D-N10d extends `promql.ts`, `promql-eval.ts` and `query.ts` with set
  operators (`and`, `or`, `unless` with `on`/`ignoring`; `and`/`unless` bind tighter than
  `or`), vector matching modifiers (`on`/`ignoring` on arithmetic and comparisons,
  `group_left`/`group_right` with optional include lists), the selector `@ <seconds>` /
  `@ start()` / `@ end()` modifier with signed-64-bit millisecond bounds (range queries
  pass their start/end bounds, instant queries use the evaluation time, and `match[]`
  rejects `@`), and case-insensitive `Inf`/`NaN` literals. Matching follows Prometheus:
  default signatures ignore `__name__`; arithmetic and `bool` comparisons drop the metric
  name; filtered comparisons keep the left name unless `on(...)` filters it out and
  `group_right` keeps the right-side name; include labels come from the one side;
  duplicate one-side signatures, one-to-one duplicate matches and group result-label
  collisions are named errors. The label, duplicate and `@`/`Inf`/`NaN` cases were
  differential-tested against Prometheus 3.17.0. D-N10e adds subqueries and string
  functions: `expr[range:step]` (default 60-second step) evaluates its inner expression on
  a grid aligned to step multiples independently of the outer evaluation time, bounded to
  11,000 points, with optional `offset` and `@` modifiers after the subquery; its result
  feeds range functions such as `rate` and `*_over_time` with grid timestamps as sample
  times. `label_replace(v, dst, replacement, src, regex)` applies a fully anchored regex
  with `$n`/`${n}`/`$name`/`${name}`/`$$` expansion and `label_join(v, dst, separator,
  src...)` joins source labels (missing labels become empty strings); both preserve the
  metric name, delete the destination label when the result is empty, reject duplicate
  result label sets, and validate classic label names, argument counts/types and regexes
  (`(?P<name>...)` is accepted as an alias of `(?<name>...)`). Subquery operand type
  errors and function type errors surface at evaluation time as `400 bad_data`.
  D-N10f adds 40 more functions: math and trigonometric instant functions (`abs`,
  `ceil`, `floor`, `exp`, `ln`, `log2`, `log10`, `sqrt`, `sgn`, `deg`, `rad`, `sin`,
  `cos`, `tan`, `asin`, `acos`, `atan`, `sinh`, `cosh`, `tanh`, `asinh`, `acosh`,
  `atanh`), `round` with an optional nearest scalar, `clamp`, `clamp_min` and
  `clamp_max`, `sort` and `sort_desc`, `scalar` and `vector`, `pi()` and `time()`,
  `absent` and `absent_over_time`, plus range-vector `changes`, `resets`, `irate`,
  `idelta` and `present_over_time`. Function arguments are parsed as full expressions
  (set operators included), with parse-time signature checks emitting Prometheus
  diagnostics (`expected N argument(s) in call to ...`, `expected at most/at least`,
  `expected type instant vector in call to function ..., got scalar|range vector`).
  Math, `round` and clamp functions drop the metric name, `sort` keeps labels with
  NaNs last, `scalar` is NaN unless exactly one sample survives, `vector` yields an
  unlabeled sample, `absent` copies only unique equality matchers from a plain
  selector (ignoring `__name__`, duplicates and non-equality matchers), and `clamp`
  mirrors Go `math.Max`/`math.Min` edge behaviour (an infinity beats NaN, signed zero
  preserved). Values, label sets and errors were checked against a real Prometheus
  3.17.0 binary over the same OpenMetrics fixture (74 differential queries, zero
  mismatches); `formatPromqlValue` now renders `-0`.
  D-N10g adds 13 more functions: range-vector `stddev_over_time`,
  `stdvar_over_time`, `quantile_over_time`, `deriv` and `predict_linear`, and the UTC
  calendar functions `day_of_month`, `day_of_week`, `day_of_year`,
  `days_in_month`, `hour`, `minute`, `month` and `year` (an optional instant-vector
  argument falls back to the evaluation time, and date outputs drop the metric
  name). Variance and least-squares regression use Kahan-compensated sums;
  `quantile_over_time` sorts values with Go float ordering (NaN first) and
  interpolates ranks (`q < 0` yields `-Inf`, `q > 1` yields `+Inf`, NaN yields
  NaN); `deriv` and `predict_linear` drop series with fewer than two samples and
  anchor the intercept at the first sample or the evaluation time; the parse-time
  signatures enforce the scalar/range argument positions of `quantile_over_time`
  and `predict_linear`. Experimental Prometheus functions stay rejected. Values,
  label sets and errors were checked against a real Prometheus 3.17.0 binary
  over the same OpenMetrics fixture (140 differential queries, zero mismatches).
  D-N10h adds the remaining aggregation operators (`stddev`, `stdvar`, `topk`,
  `bottomk`, `quantile`, `count_values`, `group`; twelve in total) with `by`/`without`
  grouping and the `timestamp` function (63 functions). Parse-time validation follows
  Prometheus wording for missing, extra and mistyped parameters; `stddev`/`stdvar`
  accumulate incremental mean and squared deviations, `quantile` reuses the Go-ordered
  rank interpolation, `topk`/`bottomk` keep original labels and order (NaN last) while
  rejecting NaN or int64-overflowing k, `count_values` writes Go fixed-notation floats
  into the chosen label, and `timestamp` reports sample timestamps for direct (also
  parenthesised) selectors and the evaluation time for other vectors. Counter
  extrapolation clamps the boundary gap before the zero-point limit, matching
  Prometheus `extrapolatedRate`. Values, labels and errors were checked against the
  same binary with 141 differential queries and zero mismatches.
  D-N12b hardens the Prometheus receiver against the official `prometheus/compliance`
  Remote-Write v2 suite. `wire.ts` parses RFC 9110 `Content-Type` parameters
  (case-insensitive names, quoted and escaped values, order independence, duplicate, flag,
  unterminated and trailing-semicolon malformed detection), rejects parameters outside the
  closed `proto`/`mode` set, and every `415` error carries RFC 7694 `Accept:
  application/x-protobuf;proto=io.prometheus.write.v2.Request` and `Accept-Encoding: snappy`
  through the package error headers into `writeProblem()`. The node HTTP server reads the
  remote-write path as a raw buffer even for unknown media types so unsupported
  `Content-Type` values reach the adapter and answer `415` instead of a JSON parse `400`.
  Remote-Write 2.0 validates mode semantics (`stateless` and `stateless-st` require metadata
  type, reject metadata-only/exemplar-only series and classic histogram samples under
  `HISTOGRAM` metadata, and `stateless-st` requires `start_timestamp` on non-stale counter
  samples), allows UTF-8 metric and label names (surfacing them in items instead of relying
  on `400` rejection), preserves `NaN`/`+Inf`/`-Inf`/`StaleNaN` as tagged strings restored by
  PromQL evaluation, reports exemplar counts in `X-Prometheus-Remote-Write-Exemplars-Written`,
  and rejects out-of-order samples with `400` using per-tenant per-series high-watermarks
  loaded from `obs_metrics` and updated only after a successful commit; empty batches
  short-circuit the engine commit. Native histograms, metadata and exemplars still have no
  storage table. The official compliance receiver suite runs in CI in the
  `monitor-remote-write-compliance` job against a real `novadb` process (pinned
  `prometheus/compliance` commit `1f3b4785`). Honest limits: framed Snappy stays rejected,
  native histogram requests are still refused with `400` (the compliance suite's 4xx branch
  tolerates this, so its PASS does not imply histogram support), exemplar/metadata writes
  are counted but not persisted, and TSBS/1.34M series throughput and p99 readings remain
  open at this step (delivered in D-M2 above, which also records the TSBS `--workers 1`
  ordering constraint and the whole-table query scan limit).
- **AWS (`packages/extensions/aws`, `@agentix-e/novadb-extension-aws`).** Exposes
  `GET`/`POST /admin/aws/credentials` over a closed provider chain (`default`, `env`, `ini`,
  `instance-metadata`, `token-file`) with expiry bounds, refuses embedded access keys or
  session tokens with `422 E_AWS_BAD_CREDENTIALS`, reports whether credentials come from the
  default chain or configuration, and describes nine connectors with direction capabilities
  (streaming for `kinesis`, CDC for `dynamodb`/`opensearch`, write-only for `sns`, batch
  read/write for the rest). Since D-N14x the package also runs the connector plane: a
  bounded registry (`GET`/`POST /admin/connectors`, at most 64 connectors, duplicate ids
  and unknown kinds rejected) and a capability-gated data plane
  (`POST /connectors/{id}/pull`, `POST /connectors/{id}/push`, `GET /connectors/{id}/health`)
  whose nine default drivers call the official AWS SDK v3 clients and the OpenSearch client
  with SigV4 over HTTP/1.1, while `defineAwsExtension({credentials, overrides})` lets a
  second-party package wrap the credential chain and replace drivers. Since D-N14y a
  connector may register `approval: "required"` to gate its write path behind a
  human-in-the-loop push-approval ledger: `POST /connectors/{id}/push` records a pending
  approval and answers `202`, `GET /aws/push-approvals` lists the projected ledger,
  `/aws/push-approvals/{approvalId}/approve` requires a different principal before running
  the driver once and `/aws/push-approvals/{approvalId}/reject` withdraws or refuses the
  request; the node host persists every transition atomically to
  `aws-connector-approvals.json` in `dataDir`. Since D-N14z the Workbench page observes
  the connector plane through `GET /workbench/aws/connectors` and
  `GET /workbench/aws/push-approvals`, which the node composition root projects from the
  live registry and approval ledger without the Workbench package importing AWS code.
  Since D-N15a the panel also approves or rejects pending pushes inline through
  `POST /workbench/aws/push-approvals/:approvalId/approve` and `/reject`; the node
  composition root wires those routes to `AwsGateway.approvePush` and `rejectPush`, so the
  Workbench package still has no compile-time dependency on the AWS extension. Since D-N15b
  pending approvals carry an `expiresAt` (from `aws.pushApprovalTtlMs`, default 24 hours) and
  a bounded `history` timeline, become `expired` after their TTL (decisions answer
  `410 E_AWS_APPROVAL_EXPIRED`), and the approval store persists schema 2 while upgrading
  schema 1 snapshots; the Workbench panel subscribes to
  `GET /workbench/aws/connectors/stream` (digest-gated SSE push of connector-plane changes)
  and shows expiry, history and the six-state distribution.
  Since D-N15c `aws.pushApprovalQuorum` (`1`-`5`, default `1`) and `aws.pushApprovers`
  (optional allowlist) govern decisions: grants below the quorum keep an approval
  `pending` with recorded `approvals`, the grant that reaches the quorum executes the
  push once, allowlisted decisions answer `403 E_AWS_APPROVAL_FORBIDDEN` outside the
  list, a repeated grant answers `409 E_AWS_APPROVAL_CONFLICT`, snapshots persist
  schema 3 (upgrading schema 1 and 2 with `quorum: 1`), and the Workbench table shows
  an `Approvals` column rendered as `n/quorum`.
  Since D-N15d every ledger transition also appends a hash-chained audit entry
  (`seq`, `at`, `approvalId`, `connectorId`, `connectorKind`, `event`, `state`, `actor`,
  `reason`, `prev`, `digest`) where `digest` is the SHA-256 of the JSON array of the
  preceding ten fields and `prev` chains to the previous digest (64 zeros at genesis);
  the chain is bounded to 512 entries with a trimmed-prefix anchor, snapshots persist
  schema 4 (schema 1-3 load with a synthesized chain), `GET /aws/push-approvals/audit`
  pages and filters entries as JSON, JSONL or CSV, `GET /aws/push-approvals/audit/verify`
  recomputes the chain, and the Workbench connector plane projects `audit`
  (`{entries, head, anchor, valid}`) for an `Audit:` summary line.
  Since D-N15e `POST /admin/connectors` accepts optional `approvalQuorum` (`1`-`5`),
  `approvalApprovers` (`1`-`64` unique principals) and `approvalTtlMs`
  (`1000`-`2592000000`) when `approval` is `required`; a gated push captures those
  overrides as its record `quorum`, `approvers` and `expiresAt`, snapshots persist
  schema 5 (schema 1-4 load with `approvers: null`), and the Workbench connector
  projection and panel expose the policy in a `Policy` column.
  Since D-N15f connector registrations persist to `<dataDir>/aws-connectors.json`
  (schema 1 `{schema, connectors}`, mode `0600`, atomic replace) through the node
  composition root and `AwsGatewayOptions.connectorPersistence`; the registry is
  restored before serving requests (malformed entries, duplicate ids and overflow
  beyond 64 connectors are skipped), so connectors and pending push approvals survive
  restarts. Since D-N15n the snapshot is schema 2 `{schema, connectors, audit}` with a
  hash-chained connector mutation audit log (schema 1 snapshots still load with
  `intact: false`), described below.
  Since D-N15l `PUT /admin/connectors/{id}` replaces an existing connector (full closed
  schema and policy overrides re-validated, body id optional but must match the route id)
  and `DELETE /admin/connectors/{id}` removes it, each mutation persisted through the same
  snapshot callback and absent ids answering `404 E_AWS_CONNECTOR_NOT_FOUND`.
  Since D-N15g the Workbench AWS connector stream journals its `ready`, `change` and
  `resync` frames to `<dataDir>/workbench-aws-stream.json` through the structural
  `WorkbenchGatewayOptions.awsStreamJournal` port backed by
  `WorkbenchAwsStreamJournalStore`, and a reconnecting client's `Last-Event-ID` digest
  replays missed frames (`event: replay`) or answers `event: resync` when the marker is
  unknown or the journal is absent; the browser panel sends the last frame id on
  reconnect.
  Since D-N15h every default connector driver also exposes a side-effect-free
  `validatePush(items, context)` hook sharing its per-kind item parser with `push`;
  `POST /connectors/{id}/push` runs it after the generic 1-100-object check and
  before recording a push approval or calling the driver, so a malformed batch
  answers `422 E_AWS_BAD_QUERY` without consuming an approval, appending an audit
  entry or writing earlier items of the batch.
  Since D-N15i the node also watches the shared connector files and publishes change
  signals through `WorkbenchAwsStreamSignalHub` into the stream's
  `awsStreamSignals` port, so a write committed by another process wakes a live
  Workbench AWS stream before the poll interval, with one pending slot per
  subscriber that coalesces bursts instead of queueing; the Workbench observation
  itself reads the durable connector and approval files read-only, keeping a
  claimed-but-unfinished approval `approved` and reporting due pending approvals
  as `expired`.
- **GCP (`packages/extensions/gcp`, `@agentix-e/novadb-extension-gcp`).** Mirrors the AWS
  control-plane shape for `GET`/`POST /admin/gcp/credentials` with its own provider set
  (`default`, `environment`, `service-account`, `metadata`), refuses embedded private keys or
  client secrets with `422 E_GCP_BAD_CREDENTIALS`, and lists `pubsub`, `bigquery` and `gcs`
  connectors with their direction capabilities. Since D-N15j it owns a closed connector
  registry with per-kind location grammars (`pubsub://<project>/<topic>`,
  `bigquery://<project>/<dataset>/<table>`, `gs://<bucket>[/<prefix>]`), priority
  resolution with tie detection and a schema-1 snapshot persisted in
  `gcp-connectors.json`; since D-N15m the snapshot is schema 2 with a hash-chained
  connector mutation audit log and head anchor, described below. Zero-dependency REST
  drivers on Node `fetch` serve `GET`/`POST
  /admin/gcp/connectors`, `POST /admin/gcp/connectors/resolve` and
  `POST`/`GET /gcp/connectors/{id}/{pull,push,health}` against the configured endpoint
  (or the official GCP hosts) with an injected bearer token source, per-kind driver
  overrides and credential wrappers. These routes carry the `/admin/gcp` and `/gcp`
  prefixes so they never collide with the AWS extension's connector routes. Since
  D-N15l `PUT /admin/gcp/connectors/{id}` replaces an existing connector and `DELETE
  /admin/gcp/connectors/{id}` removes it, re-validating the closed schema and persisting
  the updated snapshot through `GcpConnectorRegistryStore`.
- **MQS (`packages/extensions/mqs`, `@agentix-e/novadb-extension-mqs`).** Keeps a shared
  tenant/project queue store for topics, named subscriptions, snapshots, quotas and
  superseded principal lists behind twelve management routes under
  `/v1/projects/{project}/...` and `/control/mqs/...`; names, numeric bounds, patch
  whitelists, quota caps and duplicate/conflict/not-found cases raise catalogued
  `E_MQS_*`/`E_RESOURCE_*` errors (`409`/`404`/`422`). Since D-N8q the package also exposes
  an AWS SQS-compatible protocol entry on `POST /` (AWS JSON 1.0 and Query/XML encodings);
  since D-N8r both faces share one queue log with filter-bearing named subscriptions,
  independent watermarks and leases, `:pull`/`:acknowledge`/`:modifyAckDeadline`/`:seek`
  custom methods, an SQS `Seek` action and atomic `mqs-state.json` persistence; since D-N8u
  a Kafka non-flexible binary listener over plaintext TCP and TLS 1.3 mTLS with SASL PLAIN
  shares that same store; since D-N8v a governance plane (resources, bindings, policies,
  super admins, decision chain) gates every Pub/Sub, SQS and Kafka request (section 3.13),
  extended since D-N8w with real combining-algorithm evaluation, cursor-paginated decision
  pages and Metadata/ListOffsets/CreateTopics authorization, since D-N8x with forward
  decision paging, true SQS long polling and per-topic Kafka Metadata error codes, and
  since D-N8y with queue resource policy upload and cross-account resource-policy
  evaluation, and since D-N8z with queue resource policy `Condition` operators and
  `NotPrincipal`/`NotAction` forms.
- **DVS / Virtualization (`packages/extensions/dvs`, `@agentix-e/novadb-extension-dvs`).**
  Provides a deterministic connector registry accepting the built-in kinds
  (`novadb`, `postgres`, `mysql`, `duckdb`, `trino`, `aws-s3`, `gcp-gcs`) and `x-*`
  third-party kinds, rejecting unknown fields, ordering listings by kind, priority and id,
  naming conflicts and unknown kinds, and exposing `GET`/`POST /control/connectors` plus
  `POST /control/connectors/resolve`. Since D-N15k it also runs a port-based connector
  data plane: the read-only `novadb` kind gets a built-in HTTP peer driver over
  `novadb://host[:port]` that paginates a peer table's stored items into a typed snapshot
  with a watermark and canonical replay digest, while embedders can inject drivers for
  other kinds and a token source. `POST /control/connectors/:id/{health,pull,push}`
  enforce direction capabilities (`novadb` refuses push), `GET /control/decisions` and
  `GET /control/decisions/:id` expose deterministic pull decisions, `GET /control/usage`
  counts pulls and refusals, and connector listings redact locations and credential
  references. Registry, usage and decisions are process-local and are not yet persisted.
  Since D-N15l the registry also exposes `PUT`/`DELETE /control/connectors/{id}` to
  replace or remove a connector before it freezes, `resolve` rejects a tied top priority
  with `409 E_TIE_BROKEN`, and the first successful resolve freezes the registry so later
  registrations, updates or removals answer `409 E_REGISTRY_FROZEN` (matching the
  virtualization plan invariant V-12). Since D-N15m connectors, the freeze flag and
  a schema-1 audit chain persist in `dvs-connectors.json` through
  `DvsConnectorRegistryStore` (injected as
  `VirtualizationGatewayOptions.connectorPersistence`) and restart with the same state.
  Since D-N15o a registration may also set `pullApproval: 'required'` (with optional
  `pullApprovalQuorum` `1`-`5`, `pullApprovalApprovers`, `pullApprovalTtlMs`) so pulls are
  gated by a human-in-the-loop approval ledger persisted in `dvs-pull-approvals.json`
  with an immutable audit archive, described below.

Connector mutation audit chains and durable DVS state (D-N15m) add attribution and
tamper evidence to those mutations. The GCP and DVS registries record every accepted
`register`, `update` and `remove` as a hash-chained entry (`seq`, `at`, `action`,
`connectorId`, `connectorKind`, `credentialsRef`, SHA-256 canonical `digest` of the
stored registration, `prev` and `hash`) bounded at 512 entries with a `{seq, hash}` head
anchor for trimmed history; `GET /admin/gcp/connectors/audit` and `GET
/control/connectors/audit` page it through the closed query set `action`, `connectorId`,
`after`, `limit` and `format` (`jsonl` exports `application/x-ndjson`), and the matching
`/audit/verify` routes return `{valid, checked, head, anchor, brokenAt, reason}`
reporting `false` for gaps, broken links, digest mismatches or a missing or malformed
stored log. GCP snapshots move to schema 2 carrying the audit log while schema-1
snapshots still load with `intact: false`; the DVS registry gains a schema-1 snapshot
`{schema, frozen, connectors, audit}` restored on start. The node stores
(`GcpConnectorRegistryStore`, `DvsConnectorRegistryStore`) append new entries to an
immutable JSONL archive and atomically write a head anchor file with mode `0600`, so the
archived history survives restarts without duplicating sequence numbers. Audit logs are
append-only client-side evidence, not signed or server-enforced WORM storage, and
mutations still require no approval.

Connector mutation audit parity for AWS (D-N15n) extends the same hash-chained history to
the AWS connector registry so `POST`/`PUT`/`DELETE /admin/connectors` record
`register`/`update`/`remove` entries (`seq`, `at`, `action`, `connectorId`,
`connectorKind`, SHA-256 canonical `digest` of the stored registration including
`approval`, `approvalQuorum`, `approvalApprovers` and `approvalTtlMs`, `prev`, `hash`) in
a bounded 512-entry log with a `{seq, hash}` anchor. `GET /admin/connectors/audit` pages
the chain with the closed query set `action`, `connectorId`, `after`, `limit` and
`format` (`jsonl` exports `application/x-ndjson` as `aws-connector-audit.jsonl`), and
`GET /admin/connectors/audit/verify` reports `{valid, checked, head, anchor, brokenAt,
reason}`; malformed query values answer `422 E_AWS_BAD_CONNECTORS`. AWS snapshots move to
schema 2 while schema 1 snapshots still load with `intact: false`, and
`AwsConnectorRegistryStore` appends new entries to an immutable `aws-connector-audit.jsonl`
archive with an atomically rewritten `aws-connector-audit.anchor.json` head anchor.

DVS pull approvals (D-N15o) gate connector pulls behind a human-in-the-loop ledger
(`packages/extensions/dvs/src/pull-approvals.ts`). Registrations accept
`pullApproval` (`none` default or `required`) plus `pullApprovalQuorum` (`1`-`5`),
`pullApprovalApprovers` (`1`-`64` unique principals) and `pullApprovalTtlMs`
(`1000`-`86400000`), which are rejected unless the policy is `required`. A pull on a
gated connector without the `x-novadb-dvs-pull-approval` header creates a pending
`dvspull-<n>` record for the requester, connector and table and answers `202 {approval}`
without calling the driver; a pull carrying the header redeems an approved record once
for the same requester, connector and table and returns `approvalId` beside the rows.
Records move through `pending`, `approved`, `rejected`, `withdrawn`, `consumed` and
`expired` under distinct-principal quorum and allowlist rules, are decided through
`POST /control/pull-approvals/:approvalId/{approve,reject,withdraw}`, are listed newest
first and expire at `expiresAt`. Every transition appends a SHA-256 hash-chained entry
(`seq`, `at`, `approvalId`, `connectorId`, `connectorKind`, `table`, `event`, `state`,
`actor`, `reason`, `prev`, `hash`) to a bounded 512-entry audit log with a `{seq, hash}`
anchor; `GET /control/pull-approvals/audit` pages it (`approvalId`, `event`,
`connectorId`, `after`, `limit`, `format`) and `GET /control/pull-approvals/audit/verify`
returns `{valid, checked, head, anchor, brokenAt, reason}`. The node host persists the
schema-1 snapshot `{schema, nextSeq, approvals, audit}` in `dvs-pull-approvals.json`
through `DvsPullApprovalStore`, appending new entries to an immutable
`dvs-pull-approval-audit.jsonl` archive with a `dvs-pull-approval-audit.anchor.json`
head anchor. Approvals are node-local with no notification or external approval system,
`pullApproval` is not enforced on the AWS or GCP connector extensions, and DVS usage
counters and decisions remain process-local.

Workbench DVS connector observability (D-N15p) surfaces the same plane in the browser:
`packages/extensions/workbench/src/dvs-connectors.ts` validates the closed query
surface and the node composition root projects the durable connector and pull approval
snapshots through `WorkbenchGatewayOptions.dvsConnectorPlane` with redacted locations
and credential references. `GET /workbench/dvs/connectors` returns connectors, the
connector mutation audit summary and the pull approval audit summary;
`GET /workbench/dvs/pull-approvals` filters by `state`, `connectorId`, `table` and
`limit` and scopes per-state counts to the connector and table; and
`POST /workbench/dvs/pull-approvals/:approvalId/{approve,reject}` forwards the request
principal to the live ledger behind optional `dvsPullApprovalRoles`. The reference
page renders a DVS panel that refreshes on demand and every five seconds. There is no
DVS push stream yet and connector mutations still happen only through the control API.

Workbench GCP connector observability (D-N15q) surfaces the GCP connector plane and its
change history in the browser: `packages/extensions/workbench/src/gcp-connectors.ts`
validates the closed query surface and the node composition root projects the durable
`gcp-connectors.json` snapshot through `WorkbenchGatewayOptions.gcpConnectorPlane` with
redacted locations and credential references. `GET /workbench/gcp/connectors` returns
connectors and the connector mutation audit summary; `GET /workbench/gcp/connector-audit`
pages the retained hash-chained mutation entries by `action`, `connectorId`, `after` and
`limit`. The reference page adds a GCP panel that refreshes on demand and every five
seconds. There is no GCP push stream, health probe or connector mutation control in the
Workbench yet.

Workbench AWS and DVS connector change history (D-N15r) brings the D-N15q GCP change
history view to the other two connector panels: `aws-connectors.ts` and
`dvs-connectors.ts` add the closed audit query parsers and deterministic paging filters,
`gateway.ts` exposes `GET /workbench/aws/connector-audit` and
`GET /workbench/dvs/connector-audit` plus the AWS connector audit summary, and the node
composition root projects retained mutation entries from the durable connector registry
snapshots with the chain `prev` link stripped. The reference page reuses one shared
change-history table renderer across the AWS, DVS and GCP panels.

Workbench GCP connector health probes and credential descriptor view (D-N15s) add the
read-only credential chain view and on-demand health probing the D-N15q panel lacked. The
GCP extension persists the non-secret credential config behind
`GcpGatewayOptions.credentialPersistence` with `parseStoredGcpCredentials` restoring only the
closed `{provider, expireAfterMs}` shape and exposes `probeHealth(id)`; the node composition
root projects the descriptor through the existing GCP connector plane and wires a
`gcpConnectorHealthProbe` control into the Workbench gateway. Two new routes serve the
Workbench: `GET /workbench/gcp/credentials` returns the sanitized descriptor and
`GET /workbench/gcp/connectors/:id/health` probes one connector through its live driver.
The reference page shows the credential descriptor and a per-row health probe column.

DVS data-plane usage and decision persistence (D-N15t) move the data plane's counters and
pull decisions out of process memory. `createConnectorDataPlane` restores a schema-1
`{schema, usage, decisions}` snapshot through `parseDvsDataPlaneSnapshot`, saves after every
accepted state change and exposes `snapshot()`; the gateway forwards
`VirtualizationGatewayOptions.dataPlanePersistence` and the node composition root defaults
it to `DvsDataPlaneStore` (`dvs-data-plane.json`). The Workbench DVS connector plane gains
`usage` and `decisions` observations read from that file, and two read-only routes
(`GET /workbench/dvs/usage` and `GET /workbench/dvs/decisions`) expose them; the reference
page renders both tables beside the connector and approval panels.

AWS push-approval audit archival and cross-process archive verification (D-N15u) give every
connector and approval audit chain the same append-only JSONL archive plus `{seq, hash}`
head anchor. `ConnectorAuditArchive` is generic over an entry type with a `digestOf`
accessor (`packages/node/src/http/connector-audit-archive.ts`), `AwsConnectorPushApprovalStore`
appends each push-approval audit transition to `aws-push-approval-audit.jsonl` and rewrites
`aws-push-approval-audit.anchor.json` after the snapshot rename succeeds, and
`packages/node/src/http/audit-archive-verify.ts` verifies every known archive from the
genesis digest with the owning extension's digest rule and the head anchor, exposed as the
`novadb verify-audit --data-dir <path>` subcommand.

AWS push-approval groups (D-N15v) add named approver sets to the push approval policy.
`aws.pushApprovalGroups` (`packages/specs` `AwsPushApprovalGroupConfig`, validated by
`packages/node/src/config.ts`) registers up to 16 `{name, members}` groups; connectors
carry an optional `approvalGroups` list (`E_AWS_BAD_CONNECTORS`, connector snapshot schema
3), and the approval ledger (`packages/extensions/aws/src/approvals.ts`) stores per-approval
`groups` (snapshot schema 6) and expands them into the effective allowlist in
`expandAllowlist`, after any explicit `approvers` base, deduplicating overlap and counting
members only once towards the quorum. Unknown group names answer `422 E_AWS_BAD_APPROVAL`
with `context.group`, a deleted group contributes zero members on restore, and self-approval
remains forbidden. The Workbench connector and approval projections add `approvalGroups`
and `groups`, the connector **Policy** text appends `groups <names>`, and the **Push
approvals** table gains a **Groups** column (14 columns).

GCP health probe history and credential bindings (D-N15w) extend the GCP extension with a
bounded probe ledger (`packages/extensions/gcp/src/health-history.ts`: schema 1 snapshot,
64 retained probes, explicit `at` timestamps, 512-character message clamp, strict restore)
persisted by `packages/node/src/http/gcp-connector-registry.ts` as `gcp-health-probes.json`.
The gateway records every probe from `probeHealth`, exposes
`GET /admin/gcp/connectors/health-history`, and the Workbench projection adds `bindings`
(redacted `default` / `named-<n>` reference groups with provider and source) and `probes`
to the GCP plane with `GET /workbench/gcp/connector-health-history`, rendered as
**Credential bindings** and **Health probe history** tables.

Audit archive verification views (D-N15x) expose the offline archive verifier through the
Workbench. `packages/extensions/workbench/src/audit-archives.ts` defines the closed
observation shape, the no-query parser and the verified/invalid summary;
`packages/node/src/http/workbench-audit-archives.ts` re-runs `verifyAuditArchives` on each
read and projects the five chains without the absolute data directory;
`GET /workbench/audit-archives` answers availability plus summary and per-chain rows, and
the reference page renders them in an **Audit archives** section that refreshes on demand
and every ten seconds.

DVS connector tenant scopes and the pull approval policy matrix (D-N15y) isolate the
virtualization connector plane between tenants and add a node-level policy layer over
pull approvals. `packages/extensions/dvs/src/registry.ts` adds the closed optional
`tenant` field to connector registrations (wildcard `*` default; legacy schema-1 snapshots
restore without it as `*`), filters `list` and `resolve` by the request tenant and answers
`E_DVS_TENANT_FORBIDDEN` (403) when a kind exists only outside that tenant.
`packages/extensions/dvs/src/policy.ts` validates the node policy matrix (at most 64
rules keyed by `tenant` and `kind` with `*` wildcards) and composes it with the connector
registration: the most specific rule wins, requirements are kept by either layer, the
quorum is the larger value, the lifetime the shorter value and the allowlist the
intersection, and unsatisfiable combinations answer `E_DVS_POLICY_CONFLICT` (409). The
gateway enforces the tenant scope on every connector route, drives the pull approval flow
from the effective policy and exposes `GET /control/policy-matrix` and
`GET /control/connectors/{id}/policy`.

Each package owns its closed error catalogue (`E_MONITOR_*`, `E_AWS_*`, `E_GCP_*`, `E_MQS_*`,
`E_RESOURCE_*`, `E_INVALID_POLICY`, `E_VIRTUALIZATION_*`, `E_CONNECTOR_*`), and the node
`NovaError` catalogue and `config.extensions` parser include the matching codes and switches.
A disabled switch removes the routes and the `/capabilities` name (`404 E_NOT_FOUND`).

### 3.11 Kernel grounding module (D-N8o)

The last documented kernel ontology module directory, `packages/node/src/ontology/grounding`,
is implemented as a deterministic, dependency-free module with four files:

- **`vocabulary.ts`**: surface normalization (trim, collapse whitespace, lower-case, no
  locale), the closed identifier set (`declareIds` rejects duplicate or malformed ids) and
  `groundMentions`, which grounds mentions through `proposed`, `label` or `alias`, holds
  ambiguous or unknown mentions with sorted candidates and closed reasons, enforces the
  default 256-mention limit, never fabricates an identifier (`fabricated: 0`) and ignores
  aliases that normalize to the empty string.
- **`model.ts`**: `parseGroundingDocument` validates and normalizes catalogs, vocabulary
  terms, metrics and entities (duplicate tables, terms, metrics and ids are rejected; the
  parser is idempotent over its own normalized output), `compileModel` resolves table and
  column bindings into physical addresses while reporting unbound terms in `rejected`,
  emits relationships from foreign keys, and derives SHA-256 `catalogDigest` and model
  `fingerprint`; `modelView` projects the control-plane shape; `resolveTerm` answers
  `{iri,label,synonyms,kind,physical,modelFingerprint}`; `rebindDocument` rewrites dataset
  locations by longest matching prefix and reports unmatched datasets as `unbound` without
  touching logical IRIs; `enumerateBridges` classifies each table with one of eight closed
  reasons and a `links` list.
- **`drift.ts`**: `detectDrift` compares committed bindings with the current catalog and
  reports sorted `column-missing`, `unknown-table`, `unbound-property` and `unbound-column`
  items, skipping unbound class and metric terms.

The node HTTP composition root stores models in the per-tenant `novadb_grounding_models`
table (created on first write) and exposes `POST /ontology/grounding/:model`,
`GET /ontology/grounding/:model`, `POST /ontology/grounding/:model/rebind`, and the data
plane `POST /v1/ontology/grounding/{ground,resolve,bridges}`. Data-plane calls are
authorized through `novadb.ontology.grounding:{ground,resolve,read}` and return envelopes
with `explain.projection: "ontology"`; `bridges` adds `checks.bridges` and `resolve` adds
`checks.catalogDigest`. The layout gate ledger is empty.

### 3.12 Third projection faces (D-N8p)

The third projection now presents query, reasoning and document faces over the committed
ontology records of a tenant (`packages/node/src/ontology/projection`). A projection snapshot
collects the tenant's `ONTOLOGY_LOAD` ontology records ordered by `ruleSetId`, sums their
committed closure epochs into one `closureEpoch`, merges their canonical asserted triples and
derives a document fingerprint and a per-regime closure digest by chaining canonical JSON
through SHA-256. Five HTTP routes read that snapshot; all of them use the five-key envelope,
the `READ_YOUR_WRITES` barrier and `explain.projection: "ontology"`.

| Face | Route | Contract |
|---|---|---|
| Query | `POST /v1/ontology/query` | Body `{query, entailment?, epoch?}`. `entailment` is one of `none`, `rdfs`, `rl` (default `ontology.projection.entailment.default`); `none` queries the asserted graph, `rdfs` and `rl` query the materialised closure. `checks` adds `closureEpoch`, `closureDigest`, `entailment` and `assertions`; `explain` adds `face`, `operators` and `regime`. SPARQL parse, path-budget, poison-graph, write-statement and service refusals map to `422 E_ONTOLOGY_BAD_QUERY` with `context.cause`; a stale `epoch` answers `409 E_ONTOLOGY_EPOCH_FENCED` (`retryable: true`, `context.publishedClosureEpoch`) |
| Entailment | `POST /v1/ontology/reasoning/entail` | Optional body `{epoch?}`. Runs the OWL 2 RL closure with `ontology.projection.closure.maxIterations`; results carry `consistent`, `derived`, `asserted`, `iterations`, `reachedFixpoint`, `inconsistencies`, `coverage` (`implemented`, `declared`, `falseHeadedImplemented`, `falseHeadedDeclared`) and `fingerprint`; `via: "owl2-rl"` |
| Validation | `POST /v1/ontology/reasoning/validate` | Optional body `{data?, epoch?}` where `data` is an array of N-Triples strings (each parsed to exactly one triple). The supplied triples are merged with the asserted graph, saturated under RL and validated against every shape id referenced by the tenant's ontology records; results carry `conforms`, `results`, `byComponent` and `focusCensus`; `via: "shacl-over-rl-closure"` |
| Traversal | `POST /v1/ontology/reasoning/traverse` | Body `{start, hopCap, epoch?}`. Walks the class/property document from `start` within the inheritance-closed domain/range admission rule, sorted deterministic hops; results carry `start`, `hopCap`, `depth`, `paths` (`hops[{property,to}]`, `end`), `truncated` and a `census` (`expanded`, `refused`, `external`, `revisits`); `via: "typed-traversal"`. An unknown start answers `404 E_ONTOLOGY_UNKNOWN_IRI`, an invalid start or hop cap `422 E_ONTOLOGY_BAD_QUERY`. Its `closureDigest` is the asserted-graph digest |
| Document | `GET /v1/ontology/documents/current` | Returns `{epoch, classes:[{id,label,subClassOf}], properties:[{id,label,domain,range,redacted}]}`; `checks` adds `closureEpoch`, `closureDigest` and `masked: []`; `explain.face: "document"` |

The `ontology` startup block is parsed and frozen by the node configuration parser
(`projection.enabled` default `true`, `entailment.default`, `epochFence` frozen at `true`,
`closure.maxIterations` in `[1, 10000]` default `64`, `grounding.maxMentions` in
`[1, 1000000]` default `256`, `caseFold` frozen at `true`, `mapping.sync.enabled` default
`false`, `intervalMillis` in `[1, 86400000]` default `60000`, `autoPublish` frozen at
`false`). With `projection.enabled: false` the five routes and the grounding routes are not
registered, `dataPlaneOperation` maps none of them and `/capabilities` omits `ontology`.
Data-plane calls are authorized through `novadb.ontology.projection:{query,entail,validate}`
and `novadb.ontology.document:read`; these five resource types join the delegated tenancy
vocabulary.

Both materialised closures (`rdfs` and `rl`) share the same vocabulary axioms before the
profile rules fire (D-N6q): every predicate is typed `rdf:Property` (rdf1), every property is
its own `rdfs:subPropertyOf` (rdfs6) and every class its own `rdfs:subClassOf` (rdfs10), and
every `rdfs:domain`/`rdfs:range` declaration of a property fires (rdfs2/rdfs3) rather than
only the first one. The vocabulary axioms apply to the graph's own vocabulary terms, so
`rdf:type`, `rdfs:subClassOf`, `rdfs:subPropertyOf` and `rdf:Property` are themselves typed
and reflexive.

Honest limits: the in-kernel RL materialiser implements 17 of the 78 OWL 2 RL rules and 1 of
the 17 false-headed rules (reported exactly in `coverage`, never as 78/78); the document face
performs no attribute-level masking (`redacted: false`, `masked: []`); `checks.authz.bindingId`
and the condition-language authorization layer are not yet emitted; snapshots are built from
committed ontology records only, so catalog/binding/vocabulary commit artifacts, ABox
generation from table rows and `ontology.mapping.sync` scanning remain open.

### 3.13 MQS shared queue store, subscriptions, SQS protocol surface, Kafka binary wire, multi-partition topics and governance plane (D-N8q, D-N8r, D-N8u, D-N8v, D-N8w, D-N8x, D-N8y, D-N8z, D-N9a, D-N9b, D-N9z, D-N12a)

`packages/extensions/mqs/src/wire.ts` encodes and decodes the two AWS SQS wire protocols
and `sqs.ts` owns the queue plane; the MQS gateway registers a single `POST /` route that
dispatches one action table for both encodings:

- **AWS JSON 1.0 (used by official SDKs).** A request carrying `x-amz-target:
  AmazonSQS.<Action>` is read from its JSON body (empty body means `{}`); a malformed
  target or non-object body is rejected before dispatch. Responses use
  `application/x-amz-json-1.0`, echo `x-amzn-requestid`, and errors carry
  `{"__type":"com.amazonaws.sqs#<Code>","message":...,"Message":...}` with
  `x-amzn-query-error: <Code>;Sender`.
- **Query/XML.** A request without a target header resolves `Action` from the form body
  or the URL query string (`application/x-www-form-urlencoded` bodies are parsed by the
  node HTTP body reader) and decodes indexed collections (`Attribute.N.*`, `Tag.N.*`,
  `TagKey.N`/`TagKeys.N`, `AttributeName.N`, `MessageAttributeName.N`,
  `MessageAttribute.N.*` and the three `*BatchRequestEntry.N.*` shapes) into the same
  action input object. Responses are XML `<ActionResponse>` documents with an
  `<ActionResult>` when non-empty plus `<ResponseMetadata><RequestId>`; errors are XML
  `<ErrorResponse>` documents.

The queue plane keeps per-tenant queues in a shared store (persisted to `mqs-state.json` when a state path is configured). Each queue carries a closed attribute
set with validated numeric bounds (`VisibilityTimeout`, `DelaySeconds`,
`MaximumMessageSize`, `MessageRetentionPeriod`, `ReceiveMessageWaitTimeSeconds`,
`ContentBasedDeduplication`, create-only `FifoQueue`) plus computed `QueueArn`,
`CreatedTimestamp`, `LastModifiedTimestamp` and approximate visible, not-visible and
delayed counts. Messages are appended to a per-queue log and received as competing
consumers: a receive stamps a receipt handle derived from tenant, queue, sequence,
receive attempt and visibility deadline, makes the message invisible until that deadline,
and a delete or visibility change must present the current handle. Delay and retention
expiry gate visibility and pruning; purge clears the log and dedup table behind a 60
second cooldown (`PurgeQueueInProgress`). FIFO queues (name suffix `.fifo` or
`FifoQueue=true`) require `MessageGroupId`, deduplicate within a five minute window by an
explicit `MessageDeduplicationId` or the body hash when content-based deduplication is
enabled, and return 20-digit sequence numbers. Since D-N8x `ReceiveMessage` honors
`WaitTimeSeconds` (0-20, overriding the queue's `ReceiveMessageWaitTimeSeconds`; explicit
`0` forces a short poll) as a real long poll: when no message is visible the pending call
awaits in 25 ms steps without blocking the event loop until a message is committed or the
deadline expires and answers `{Messages: []}` on timeout, while immediate results stay
synchronous and legacy state missing the wait attribute falls back to `0`. Message and system attributes validate
`DataType` (`String`, `Number`, `Binary` with an optional `.custom` suffix) and report
MD5 digests of body, attributes and system attributes; batches hold at most ten entries
with distinct ids and report per-entry `Successful`/`Failed` results. Every rejection
maps to the native SQS error code (unknown action `InvalidAction`, missing queue
`QueueDoesNotExist`, conflicting create `QueueNameExists`, stale or unknown receipt
handle `ReceiptHandleIsInvalid`, oversize body `MessageTooLong`, and the remaining
validation codes) and unexpected failures become `InternalError` with HTTP 500.

Since D-N8r the queue log is shared with the Pub/Sub management plane through
`store.ts`, which scopes state by tenant and project and can persist it atomically to
`mqs-state.json` in the node data directory (temp file plus rename, restored on startup):

- **Named subscriptions.** A subscription compiled from `attributes.<name>=<value>`
  clauses joined by `&&` (values quoted or bare) carries its own watermark, acknowledged
  set, per-message leases (attempt, deadline, handle), first-receive timestamps and
  retention limit. Every matching subscription receives the same message log
  independently; messages that fail a subscription filter are auto-acknowledged, and a
  watermark advances only across contiguous acknowledgements. `:pull` returns up to
  `maxMessages` (1-100) visible messages with receive counts and attributes, `:acknowledge`
  accepts only active leases, and `:modifyAckDeadline` sets a 0-600 second deadline
  (zero redelivers immediately with a new handle).
- **Seek and snapshots.** `:seek` accepts exactly one of `offset`, `time` (seconds) or a
  snapshot belonging to the subscription, prunes expired messages first and reports
  `seekedTo` plus `replayableAcked`; targets beyond retention answer `422
  E_MQS_SEEK_BEYOND_RETENTION` and unknown or foreign snapshots answer `404
  E_MQS_SNAPSHOT_NOT_FOUND`. The SQS entry adds the matching `Seek` action (`Offset`,
  `Time` or `Snapshot`, returning `SeekedTo` and `ReplayableAcked` as strings) and keeps
  FIFO deduplication active only while the original message has not been acknowledged by
  the default subscription.
- **Persistence.** Every mutating SQS action and subscription control method calls
  `save()`, which writes a versioned JSON document (queues, subscriptions with filters,
  messages, leases, snapshots) through a temporary file and atomic rename; a restarted
  node rebuilds the store from that file and recompiles filters. The composition root
  passes `statePath: <dataDir>/mqs-state.json` to `createMqsGateway`.
- **Permissions (D-N8t).** `AddPermission` and `RemovePermission` manage labeled access
  statements on queue state: labels are 1-80 alphanumeric, hyphen or underscore characters;
  each statement lists 1-50 twelve-digit account ids and 1-7 distinct action names from a
  closed SQS action set including `*`; a queue holds at most 20 statements and the rendered
  policy may not exceed the documented 8192-byte ceiling (`OverLimit`). Statements persist
  inside `mqs-state.json`, and legacy state without them loads with an empty ACL.
  `GetQueueAttributes` renders statements as an AWS-shaped `Policy` attribute (`Version`,
  `Id`, label-sorted `Statement` entries with `Sid`, `Effect`, `Principal.AWS` root ARNs,
  `SQS:`-prefixed actions and the queue ARN) and omits it when no statement exists;
  `RemovePermission` succeeds idempotently for unknown labels. The Query decoder maps
  `AWSAccountId.N`/`ActionName.N` onto `AWSAccountIds`/`Actions` so both encodings reach the
  same validation.
- **Queue address contract (D-N9a).** SQS responses that carry a queue address
  (`CreateQueue`, `GetQueueUrl`, `ListQueues`) return the design-document URN form
  `urn:novadb:mqs:<queueName>:<subscriptionId>` (currently `urn:novadb:mqs:<queue>:default`,
  since the default subscription id is `default`). Request parsing accepts that URN form
  after validating the queue-name and subscription-id segments, keeps accepting bare queue
  names and the legacy `http(s)://<host>/mqs/<tenant>/<queueName>` path, and answers
  `InvalidAddress` for malformed or unknown-scheme URNs.
- **Queue resource policies (D-N8y, D-N8z, D-N9a).** `SetQueueAttributes` accepts the `Policy`
  attribute (at most 8192 bytes; `CreateQueue` still answers `InvalidAttributeName` for
  it). `policy.ts` parses the JSON document strictly and fail-closed: top-level `Version`
  (`2008-10-17` default or `2012-10-17`), optional `Id`, and a `Statement` object or
  non-empty array whose entries carry an optional `Sid` (`[A-Za-z0-9_-]{1,80}`),
  `Effect` `Allow`/`Deny`, exactly one of `Principal` (`*` or `{AWS: ...}` listing `*`,
  twelve-digit account ids or `arn:aws:iam::<account>:(root|user/<name>|role/<path>)`)
  or `NotPrincipal`, exactly one of `Action` (`*`, `SQS:*` or a supported `SQS:<Action>`
  name) or `NotAction`, `Resource` (`*` or an `arn:aws:sqs:` expression) and an optional
  `Condition` block. `NotPrincipal` and `NotAction` negate the underlying principal or
  action match. `Condition` maps a closed operator set (`StringEquals`,
  `StringNotEquals`, `StringEqualsIgnoreCase`, `StringNotEqualsIgnoreCase`, `StringLike`,
  `StringNotLike`, `Bool`, `NumericEquals`, `NumericNotEquals`, `NumericLessThan`,
  `NumericLessThanEquals`, `NumericGreaterThan`, `NumericGreaterThanEquals`, `ArnEquals`,
  `ArnNotEquals`, `ArnLike`, `ArnNotLike`, `DateEquals`, `DateNotEquals`, `DateLessThan`,
  `DateLessThanEquals`, `DateGreaterThan`, `DateGreaterThanEquals`, `Null`) to condition
  keys and scalar or array string/number/boolean values. Operators may carry the IAM
  set prefix `ForAnyValue:` or `ForAllValues:` and the `IfExists` suffix (combinable as
  `ForAnyValue:StringLikeIfExists`); an absent key passes under `IfExists` and under
  `ForAllValues:` (which also passes for an empty value list), while `ForAnyValue:`
  requires at least one context value satisfying the operator and `ForAllValues:`
  requires every context value to satisfy it. An invalid context value never satisfies a
  comparison, so it fails the entry. Unknown fields, unknown operators, malformed or
  ambiguous modifier combinations, any set modifier or `IfExists` on `Null`, empty
  condition blocks, malformed keys, non-finite numerics, malformed dates/ARNs and
  non-boolean `Bool`/`Null` values answer `InvalidAttributeValue` instead of being
  ignored. Conditions are ANDed across operators and keys; positive operators match when
  any policy value matches, negated operators match when no policy value matches, a
  missing context key fails positive operators and passes negated operators, `Null` tests
  key presence, and context values of the wrong type fail closed. `StringLike` and
  `ArnLike` implement `*` and `?` with a linear wildcard matcher rather than a backtracking
  regular expression. Each SQS request derives context from the request timestamp
  (`aws:CurrentTime` ISO-8601, `aws:EpochTime` seconds), the caller account and ARN
  (`aws:PrincipalAccount`, `aws:PrincipalArn`; a bare twelve-digit account synthesizes
  its `:root` ARN), the queue tags (`aws:ResourceTag/<key>`, so later requests observe
  `TagQueue` updates), and the HTTP request itself: `aws:SourceIp` (IPv4-mapped IPv6
  addresses normalized to IPv4), `aws:SecureTransport` (`true` only on a TLS socket,
  `false` on the plain HTTP listener) and `aws:UserAgent` when a user-agent header is
  present. The raw document persists beside the ACL in `mqs-state.json`,
  legacy state without `policy` loads without one, and a corrupt persisted document is
  ignored so no policy grant survives. `GetQueueAttributes` returns the uploaded raw
  policy when present, otherwise the ACL projection when statements exist, and omits
  `Policy` when neither exists; `AddPermission`/`RemovePermission` continue to manage the
  ACL. Authorization evaluates the effective statements (uploaded plus ACL-derived)
  against the caller principal, the SQS action name and the queue ARN (exact, `*` or a
  trailing-`*` prefix): an explicit `Deny` wins and returns `E_RESOURCE_POLICY_DENY` even
  when bindings would permit, otherwise `checkAccess` runs and a matching resource-policy
  `Allow` rescues a principal without bindings with code `RESOURCE_POLICY_ALLOW`; the
  audit `plan` records `resourcePolicy: {effect, sid}` and governance XACML
  deny/indeterminate plus super-admin short-circuits keep precedence. Matching an account
  id or `:root` entry covers every principal of that account and exact ARNs match
  exactly; `resolvePrincipal` accepts IAM ARN principals so cross-account callers reach
  SQS through `x-novadb-principal`/`x-nova-principal`.
- **Kafka binary wire (D-N8u, D-N9b).** `kafka.ts` exposes the same shared queue store
  through a non-flexible Kafka binary listener on a plaintext TCP port and, when
  `mqs.kafka.tls` is configured, a TLS 1.3 mTLS port (`minVersion: 'TLSv1.3'`,
  `requestCert: true`, `rejectUnauthorized: true`, SASL required on that port). Requests
  are length-prefixed frames (`int16 apiKey`, `int16 apiVersion`, `int32 correlationId`,
  nullable client id and body) capped at 16 MiB; malformed lengths or framing close the
  socket, and frames pipelined on one socket are dispatched concurrently and answered as
  they complete (each response echoes its correlation id), so a pending JoinGroup,
  SyncGroup or long-poll Fetch never blocks a following `ApiVersions` frame. The
  advertised ApiVersions table (v0-v2, throttle field from v1) holds seventeen keys:
  Produce 0-7, Fetch 0-5, ListOffsets 0-3, Metadata 0-4, OffsetCommit 8 (0-2),
  OffsetFetch 9 (0-2), FindCoordinator 10 (0-1), JoinGroup 11 (0-2), Heartbeat 12
  (0-2), LeaveGroup 13 (0-1), SyncGroup 14 (0-2), DescribeGroups 15 (0-1), ListGroups
  16 (0-1), SaslHandshake 0, ApiVersions 0-2, CreateTopics 0 and SaslAuthenticate 0;
  unsupported versions answer error code 35. Metadata reports
  broker, controller, cluster id (v2+), rack/isInternal (v1+), throttle (v3+) and
  partition data: explicit topics answer per-topic error codes (`0` authorized, `3`
  missing, `29` existing but unauthorized with zero partitions), while the `-1` listing
  returns only authorized queues sorted by name; CreateTopics validates SQS queue names
  (code 42 when invalid), marks `.fifo` queues and persists new queues. Produce accepts
  the v3+ transactional id, decodes legacy message sets (magic 0/1, CRC32) and magic-2
  record batches (CRC32C, zigzag varint framing, gzip and zstd compression, 16 MiB cap)
  from `kafka-records.ts`, skips control batches, appends records to the shared queue
  log (timestamp becomes `sentAtMs`, zero falls back to server time), returns base
  offsets and v5+ `logStartOffset`, persists, and stays silent when `acks = 0`.
  Corrupt record sets answer error code 2 and unsupported compression codecs (snappy,
  lz4, unknown) answer 76 per partition. Fetch returns at most 100 records from the
  requested offset within a per-partition `maxBytes` budget (default 1 MiB, the first
  record always fits) as legacy message sets for v0-v3 and magic-2 batches for v4+,
  together with the high watermark, `lastStableOffset` and zero
  `abortedTransactions` (v4+), `logStartOffset` (v5+), and `OFFSET_OUT_OF_RANGE` (1)
  for negative offsets or offsets past the high watermark; it long-polls future
  requests (up to `maxWaitMs` capped at 5 s, 25 ms poll interval) until a record
  arrives, an error appears or the deadline passes. ListOffsets resolves `-1` to the
  high watermark, `-2` to the earliest offset (`0`) and any other timestamp to the
  first record with `sentAtMs >= timestamp` (or `-1`), with throttle and
  isolation-level framing for v2/v3. SASL PLAIN parses `\0user\0password`, compares
  SHA-256 password digests in constant time, switches the session to the user's
  tenant, and answers error codes 34 (business request before SASL), 33 (unsupported
  mechanism) and 58 (authentication failure), with error responses shaped to the
  requesting API version. The classic consumer-group coordinator in `groups.ts` keeps
  tenant-scoped groups in `Empty`, `PreparingRebalance`, `CompletingRebalance` or
  `Stable` states, assigns anonymous member ids, elects the first joined member as
  leader, picks the first leader protocol every member supports, increments the
  generation, drops members that miss a 5 s rebalance grace window, relays the leader's
  assignments through `SyncGroup`, resolves follower `SyncGroup` requests on leader
  completion or after the member rebalance timeout, sweeps expired sessions and answers
  error codes 22 (illegal generation), 23 (inconsistent group protocol), 25 (unknown
  member) and 27 (rebalance in progress); committed offsets are persisted by `store.ts`
  under an optional `offsets` array in `mqs-state.json` while group membership stays in
  memory. Because both faces share `MqsStore`, Kafka-produced records
  are visible to SQS `ReceiveMessage` and Pub/Sub `:pull`, and SQS `SendMessage`
  records are visible to Kafka Fetch; a real `kafkajs` admin/producer creates
  topics, produces compressed batches and reads them back through SQS, and real
  `kafkajs` consumers commit offsets, resume after a server restart and rebalance
  partitions between members. The listener is
  configured under `mqs.kafka` and starts only when `extensions.mqs` and
  `mqs.kafka.enabled` are both true; `NovaServer.listen()` reports the bound Kafka
  ports alongside HTTP and PostgreSQL.
- **Governance plane and per-request authorization (D-N8v).** `governance.ts` owns a
  per-tenant governance document persisted in `mqs-state.json`: declared resources, role
  bindings, an XACML-style policy, a log-materialized super-admin set and a decision chain.
  Resource ids follow `mqs.queue:<project>:<queue>` and
  `mqs.subscription:<project>:<queue>:<subscription>` with reversible lowercase-safe
  segment encoding; the queue vocabulary carries ten operations (`create`, `describe`,
  `send`, `receive`, `purge`, `tag`, `acl`, `seek`, `attributes`, `delete`) and the
  subscription vocabulary eight (`create`, `describe`, `receive`, `ack`, `seek`, `filter`,
  `snapshot`, `delete`), with the shared `classification` and `region` attributes plus
  `queue`/`topic` string attributes. Registration validates ids, attribute domains and
  source (`host` or `extension`) through the db-stack catalog and derives an integrity
  digest when omitted; duplicate ids answer `409 E_ALREADY_REGISTERED`. `POST
  /control/mqs/bindings` judges whole operation sets (`E_UNKNOWN_UNIT`/`E_MISSING_UNITS`),
  applies the batch all-or-nothing (`assignOperationSets`; any rejection throws with
  `materialized: 0` and its catalogued status, for example `422 E_UNKNOWN_UNIT` or
  `422 E_ESCALATION_REFUSED`), and replaces bindings per `(roleId, resourceId)`; bindings
  carry `allow`/`deny`, optional condition and mask lists. Policies accept the four
  combining algorithms and rules with `effect` `permit`/`deny`/`indeterminate` and
  optional `subjectMatch`/`actionMatch`/`resourceMatch`/`operation`/`resourceType`
  selectors; since D-N8w the matching rules are combined by the declared algorithm
  (`deny-overrides` prefers deny then indeterminate then permit, `permit-overrides`
  prefers permit then indeterminate then deny, `first-applicable` takes the first
  matching rule in order, and `only-one-applicable` treats more than one matching rule as
  indeterminate). A resulting `deny` answers `E_POLICY_DENY`, an `indeterminate` result
  answers `E_INDETERMINATE_DENY` with `plan: {policyId, ruleId}` (the ambiguous
  `only-one-applicable` plan carries `ruleId: null`), and `permit` or not-applicable
  outcomes delegate to `checkTenancyAccessWith` over the principal's bindings
  (`E_NOT_GRANTED`, `E_EXPLICIT_DENY`, `E_CONDITION_UNMET`, with masked properties
  reported). Super admins
  (`root`, `root@platform` seeded, grant/revoke through `POST /control/mqs/principals`)
  short-circuit with code `SUPERADMIN`. Every enforced decision appends
  `{seq, prevDigest, at, actor, operation, resourceId, type, allowed, code, masked, plan,
  digest}` to the chain (`prevDigest` starts at `sha256:genesis`, `digest` is the
  canonical JSON digest from `@agentix-e/db-node/audit`); `GET /control/mqs/decisions`
  replays the chain (`?replay=1` adds `replayValid`) and pages backwards with `limit`
  (1-100, default 20) and the `before` and `after` sequence cursors, returning ascending
  `entries` plus `page: {limit, before, after, hasMore, nextBefore, nextAfter}` (malformed
  values answer `422 E_MQS_BAD_REQUEST`). `before` selects entries with `seq < before` and
  returns the newest `limit` matches; `after` (non-negative; `0` starts at the first
  entry) selects `seq > after` and returns the earliest `limit` matches with `nextAfter`
  set to the last returned `seq` while more remain; supplying both bounds the range to
  `(after, before)` and `after >= before` is rejected. The fourteen governance routes
  (`/control/mqs/quotas`, `/policies`, `/principals`, `/resources[/:id]`, `/bindings`,
  `/decisions`, `/validate`, `/summary`) require a log-materialized super admin
  (`403 E_SUPERADMIN_REQUIRED` otherwise). Data-plane calls are authorized per request:
  Pub/Sub project routes map to `mqs.queue:*`/`mqs.subscription:*` operations and answer
  `403 E_ACCESS_DENIED`; SQS actions authorize before acting (queue operations map to
  `mqs.queue:*`, receive/delete/visibility/seek map to `mqs.subscription:*` on the
  default subscription) and answer `403 AccessDenied` in both wire encodings, while
  `ListQueues` filters by per-queue `describe`; Kafka Produce checks `mqs.queue:send`,
  Fetch checks `mqs.subscription:receive`, ListOffsets checks `mqs.queue:describe`,
  CreateTopics checks `mqs.queue:create` and Metadata checks explicit topics by
  `mqs.queue:describe` (answering code 29 for unauthorized existing topics and code 3 for
  missing ones, while the `-1` listing still omits unauthorized queues), with denials
  answering broker error code 29. The extension owns the vocabulary constants and a `MqsAuthzPrimitives` port; the node
  composition root implements that port in `packages/node/src/mqs-authz.ts` over the
  installed `@agentix-e/db-node@3.3.0` `auth`/`audit` modules, so the extension keeps an
  empty runtime dependency closure. `createMqsGateway` requires the authorization port
  and throws `422 E_MQS_BAD_REQUEST` without it; SQS `CreateQueue`, Kafka `CreateTopics`,
  the Pub/Sub topic route and subscription creation register governed resources, and
  `DeleteQueue`/`DeleteSubscription` unregister them.

**Multi-partition Kafka topics (D-N12a).** A queue carries a `partitions` count (1-64,
default 1) and a mutable `partitionNext` offset counter array, and every message records
the `partition` it belongs to plus a per-partition `offset` that starts at 0 and is never
reused after purge or restart. `CreateTopics` reads `numPartitions` from the request:
`-1` means 1, values below 1 or above 64 answer error code 37 (`invalid partitions`)
without creating the queue, and existing topics still answer success without changes.
`Metadata` reports one partition entry per partition (partition index, leader 0, replicas
`[0]`, ISR `[0]`). `Produce` validates `0 <= partition < partitions` (code 3 otherwise),
appends the decoded records to that partition and returns the first assigned offset as
`baseOffset`. `Fetch` validates the partition, uses that partition's next offset as the
high watermark, filters and orders records by per-partition offset and keeps the 100
record and `maxBytes` budgets. `ListOffsets` resolves `-1` to the partition's next offset,
`-2` to 0 and other timestamps to the first record in the partition whose `sentAtMs` is at
or after the timestamp. `OffsetCommit` validates the partition range and stores the
committed offset per `(topic, partition)`; `OffsetFetch` already returns stored offsets
per partition. Queues created through SQS or Pub/Sub keep `partitions = 1` and messages
without an explicit partition default to partition 0, so SQS sequence ordering and
Pub/Sub subscriptions are unchanged. Legacy `mqs-state.json` queues without `partitions`
or `partitionNext` load as one partition with `partitionNext = [nextSeq - 1]`, and legacy
messages load with `partition = 0` and `offset = seq - 1`. The store rejects out-of-range
partitions and non-positive partition counts with `RangeError`.

Honest limits: the queue plane is not integrated with the commit-chain WAL and has no CDC
yet; the root route has no `dataPlaneOperation` mapping; queue resource policies cover SQS
actions only (Pub/Sub and Kafka paths stay on governance bindings) and populate only
`aws:PrincipalAccount`, `aws:PrincipalArn`, `aws:CurrentTime`, `aws:EpochTime`,
`aws:ResourceTag/<key>`, `aws:SourceIp`, `aws:SecureTransport` and `aws:UserAgent`
(other service-supplied AWS context keys such as `aws:SourceArn` stay absent, so positive
conditions on them fail and `Null` can test their absence); and the Kafka listener
supports 1-64 partitions per queue created through CreateTopics `numPartitions` (SQS and
Pub/Sub queues stay single-partition), no transactions (compressed and magic-2
batches decode, control batches are skipped, but transactional coordinator APIs are not
served), no idempotent-producer sequence tracking, classic non-flexible consumer groups
only (in-memory membership, persistent committed offsets, no static membership or
OffsetDelete/DeleteGroups, and group control APIs are SASL-gated but not yet checked
against governance bindings) and no snappy or lz4 decompression.

### 3.14 Ontology learning control plane (D-N9k)

Deterministic ontology learning runs as a kernel service
(`packages/node/src/service/ontology-learning.ts`) over three pure modules in
`packages/node/src/ontology/learning`: `axioms.ts` validates closed `class`/`property`/`term`
axioms with provenance, `learner.ts` extracts class, property and term axioms from table
samples and literal texts (`extractTermAxioms` applies stop words, `minCount`, `maxWords`,
`minCohesion` n-gram cohesion and longest-match folding) and composes one candidate with
`coverage` and `missingTables`, and `candidates.ts` owns the candidate record shapes, the
SHA-256 content digest, the deterministic `cand-<12hex>` id, the review state machine and
the AG-UI candidate stream. Learning is deterministic and performs no model call; candidate
statistics are frozen zero counters (`llmCalls`, `repairs`, `judgeRejections`,
`fallbackToDirectMapping`).

The node HTTP composition root registers six control routes on the five-key envelope:

| Route | Contract |
|---|---|
| `POST /ontology/learn` | `202` with `results: {jobId, state}`, `duplicate` and `Location: /ontology/jobs/{jobId}`; validates the closed body and an optional `Idempotency-Key` (1..128 characters; same request digest replays, different digest answers `409 E_IDEMPOTENCY_CONFLICT`); the job is `RUNNING` when accepted and completes on a queued microtask into one persisted candidate |
| `GET /ontology/jobs/{jobId}` | `200` with `results: {job}`; job states `RUNNING`, `SUCCEEDED` (result `{candidateId, digest, axiomCount, coverage}`) or `FAILED` (catalogued `error {code, detail}`) |
| `GET /ontology/candidates` | `200` with `results: {candidates, nextCursor}`; `cursor` is the decimal ordinal of the last item of the previous page, `limit` defaults to `limits.defaultPageSize` and is bounded by `limits.maxPageSize` |
| `GET /ontology/candidates/{id}` | `200` with `results: {candidate}` including `axioms`, `stats`, `missingTables`, `coverage`, `digest`, `state` and `provisional` |
| `POST /ontology/candidates/{id}/review` | `200` with `results: {candidateId, state, epoch, digest}`; closed body `actor?`, `decision` (`approve`/`reject`/`edit`), `note?`, `editedAxioms?` (required for `edit`, refused otherwise) |
| `GET /ontology/candidates/{id}/stream` | `text/event-stream` with dense `id:` frames carrying the AG-UI sequence `RUN_STARTED`, `STEP_STARTED learning`, one `TOOL_CALL_START`/`TOOL_CALL_END connector.pull` pair per learned table, `STEP_FINISHED learning`, `STATE_SNAPSHOT` and `CUSTOM on_interrupt` |

Candidates persist in the per-tenant `novadb_learning_candidates` table, created on first
successful completion; jobs and idempotency claims persist in the per-tenant
`novadb_ontology_control` table (D-N9m), so job state and replay survive restarts. The review
state machine accepts only `IN_REVIEW` as a source state: `approve` answers `APPROVED`,
`provisional: false` and epoch equal to the tenant approved count plus one; `reject` ends
the candidate as `REJECTED`; `edit` writes a new `IN_REVIEW` candidate and marks the old one
`SUPERSEDED` in one `batchWrite` guarded by `VERSION_EQ` on the old item and `NOT_EXISTS` on
the new id, while `approve`/`reject` use `putItem` with `ifMatch`. Any other transition and a
concurrent version conflict answer `409 E_HITL_ILLEGAL_TRANSITION`; duplicate axiom IRIs
answer `409 E_LEARNING_DUPLICATE_ENTITY`. Every route fails closed with
`404 E_ONTOLOGY_LEARNING_DISABLED` while `ontology.learning.enabled` is false (the default),
and unknown candidates answer `404 E_CANDIDATE_NOT_FOUND`. The Workbench action adapter
writes the action id (`approve`/`reject`/`edit`) into the forwarded body as the
authoritative `decision`, so those view actions execute this review route in process.

### 3.15 Ontology grounding jobs and HITL resume (D-N9l)

`POST /ontology/ground` turns one approved learning candidate into a compiled semantic
model. Its closed body `{ontologyRef, connectorId, model?, compiler?, metrics?}` requires
an `APPROVED` candidate (any other state answers `409 E_HITL_ILLEGAL_TRANSITION`), defaults
`model` to the candidate id, restricts `compiler` to `ossie`, accepts unique inline metrics
`{name, expression, grain?}` and refuses an existing model with
`409 E_GROUNDING_MODEL_EXISTS`; it answers `202` with `results: {jobId, state}`, the
`duplicate` flag and `Location: /ontology/jobs/{jobId}`. Since D-N9m the route also
accepts a 1..128 character `Idempotency-Key` with the same replay and
`409 E_IDEMPOTENCY_CONFLICT` semantics as learning. The `ONTOLOGY_GROUND` job scans the candidate's
learned tables on a queued microtask, infers column names and JSON types (mixed columns
join sorted type names with `|`), keeps each table primary key (partition key plus
optional sort key), sets `location` to `novadb://<connectorId>/<table>` and composes terms
from candidate axioms: bound `property` axioms map to table columns, unbound `property`
axioms stay unbound, and `class`/`term` axioms become unbound `class` vocabulary terms.
`compileModel` rejects columns that are absent without failing the job; the rejection list
stays on the stored model (`GET /ontology/grounding/{model}`) and the model remains
rebindable. Table listing and row scanning paginate across cursors.

`POST /ontology/runs/{runId}/resume` resolves the pending HITL interrupt of a learning run
(`runId` `learn-{candidateId}`, `interruptId` `int-{candidateId}`, both advertised in the
candidate stream's `CUSTOM on_interrupt` event). The closed body is
`{interruptId, actor?, decision, note?, editedAxioms?}` with the review contract
(`editedAxioms` only for `edit`). Unknown runs, candidates or interrupts answer
`404 E_INTERRUPT_UNKNOWN`; a candidate that is no longer `IN_REVIEW` answers
`409 E_HITL_ILLEGAL_TRANSITION`. The decision is applied through `decideReview` and the
same conditional writes as the review route, then answered as `text/event-stream` with six
dense SSE frames: `RUN_STARTED`, `CUSTOM on_interrupt_resolved`, `STEP_STARTED hitl`,
`STATE_DELTA` replacing `/reviewState` and `/epoch`, `STEP_FINISHED hitl` and
`RUN_FINISHED`.

### 3.16 Durable ontology control plane and grounding idempotency (D-N9m)

Control-plane jobs and idempotency claims live in the tenant-scoped
`novadb_ontology_control` table (created before the first claim) under normalised keys:
`job:{jobId}` stores the job entry (`entry: "job"`, `ordinal`, `kind`, `state`, `params`,
`result` and an optional `error: {code, detail}`) and
`idem:{scope}:{sha256(Idempotency-Key)}` stores the claim (`entry: "idem"`, `scope`,
`digest`, `jobId`). Both `POST /ontology/learn` (`scope: "learn"`) and
`POST /ontology/ground` (`scope: "ground"`) accept an `Idempotency-Key` of 1..128
characters: the digest is the SHA-256 of the canonical JSON request, a replay is resolved
before body validation with `duplicate: true` and the original job, and a different digest
answers `409 E_IDEMPOTENCY_CONFLICT`. A malformed key answers `400 E_VALIDATION_FAILED`.

Job identifiers are allocated per kind from the maximum stored ordinal plus one
(`job-learn-N`, `job-ground-N`). The job entry and any idempotency claim are written
together in one `batchWrite` guarded by `NOT_EXISTS` conditions; a lost race re-reads a
competing claim (replaying or conflicting with it) or retries ordinal allocation, and four
contended attempts answer `409 E_ONTOLOGY_JOB_CONTENTION` (`retryable: true`). The queued
microtask completion persists the terminal `SUCCEEDED` state and result (or `FAILED` with
its catalogued error) back to the job entry, so `GET /ontology/jobs/{jobId}`, replay,
candidates and compiled models survive an engine restart. When the terminal write also
fails the job keeps its last durable `RUNNING` state. The control table is the shared
authority for a single engine; sharing claims across concurrently running processes still
requires the cluster data plane.

## 4. Data model

Five user-facing concepts cover the entire API:

| Concept | Meaning |
|---|---|
| Table | A container for one class of data; one table, one environment |
| Item | One row addressed by primary key inside a table |
| View | A named, immutable semantic recipe (SQL, Cypher, ontology, shape, or rules) |
| Query | One read-only analytical action; all languages enter through the same endpoint |
| Job | A background activity (table creation, load, closure rebuild, archive, backfill, compaction) with progress and cancellation |

All three query languages — SQL, Cypher, and SPARQL — share one query entry and one
normalization pipeline. The ontology is not an add-on: it is the third projection, on equal
footing with SQL and Cypher. The single-node implementation evaluates a bounded SQL/Cypher
subset, a read-only SPARQL 1.1 SELECT profile over tenant-scoped ontology graphs loaded by
`ONTOLOGY_LOAD` from N-Triples, Turtle 1.1 or TriG datasets (blank-node subjects/objects,
property lists, RDF collections and named graphs are first-class; named graphs persist with
the ontology record), bounded runtime ontology assessment (`lang: "assess"` with `rdfs`,
`owl2rl` or `owl2el` saturation, disjointness detection and closed node-shape validation),
and local four-metric vector `nearest` search. The SPARQL evaluator is a total, side-effect-free
algebra over immutable bindings: BGP joins, `OPTIONAL`, `UNION`, `MINUS` (disjoint-domain set
difference), `VALUES` inline tables, `BIND` value expressions with SPARQL built-ins,
`IN`/`NOT IN`, `EXISTS`/`NOT EXISTS`, aggregates (`COUNT`, `SUM`, `AVG`, `MIN`, `MAX`,
`GROUP_CONCAT`, `SAMPLE` with `DISTINCT` and typed value-expression arguments), expression
projections, `GROUP BY` expressions, `HAVING`, trailing `VALUES`, `BASE` resolution,
subqueries, `DISTINCT`/`REDUCED`, `ORDER BY`, `LIMIT`/`OFFSET`, `ASK`, `CONSTRUCT` graph
templates, `DESCRIBE` resource graphs, and forward, inverse or negated property paths that
share one step budget and poison-graph guard. Group semantics follow SPARQL 1.1: `FILTER` runs at
the end of its group, `OPTIONAL`/`UNION`/nested groups/subqueries/`SERVICE` evaluate
independently and join compatibly, `SUM`/`AVG` over integer and decimal terms use exact
scaled BigInt arithmetic, and sequence/alternative paths preserve multiset duplicates; federated `SERVICE` slices are fetched before
evaluation and injected as frozen data so evaluation stays network-free and deterministic. SPARQL `SERVICE [SILENT] <IRI> { ... }`
federation fetches each referenced endpoint once through the `federation` allowlist under a
sliding one-minute quota, per-fetch timeout and `maxPathNodes` payload guard, configurable
seed chunking (`federation.pushdown.maxRows`/`maxChunks`, defaults 64/8) and an in-process
cross-query slice cache (`federation.cache.enabled`/`maxEntries`/`ttlMs`, defaults
`true`/128/0) that replays TTL hits without consuming quota, revalidates expired slices with
`If-None-Match` (`304` refreshes `fetchLsn` while preserving `bodyDigest`), evicts
least-recently-used entries, never caches failed fetches and reports `cacheStats()`, requires an
ETag snapshot anchor, and hands the evaluator a frozen immutable solution slice keyed by
request so the deterministic evaluator performs no I/O of its own; response anchors carry
`etag`, `bodyDigest`, `fetchSnapshotDigest`, `fetchLsn` and the local watermark while the
outbound request carries no local watermark, manifest or epoch metadata. Federated responses
set `federated: true`, `verdict: UNVERIFIED` and explicit `boundary.uncovered` notes, and
A `SERVICE SILENT` clause whose endpoint is not allowlisted, whose slice is missing or whose
rejected fetch failed evaluates as the SPARQL 1.1 identity join with a single empty solution:
the left-hand solutions survive with the remote variables unbound and the response reports
`federated: false` with no anchors, while non-`SILENT` failures still surface the underlying
named error. A variable endpoint (`SERVICE [SILENT] ?var { ... }`) resolves the endpoint IRI
per solution, so each solution joins only the frozen slice fetched for its own binding;
solutions whose endpoint variable is unbound or not an IRI match nothing (or survive with
remote variables unbound under `SILENT`). Bound endpoints are discovered by a deterministic
probe pass that reports bindings and treats not-yet-frozen endpoints as the identity join;
the federation client fetches fresh endpoints under the same allowlist, quota, timeout, ETag
and payload admission and keys each slice by request and bound IRI, and probing repeats
until a round finds no new endpoint (bounded to eight rounds). `SERVICE` clauses also
receive left-hand join seeds as a trailing `VALUES` clause on the outbound request (D-N6r,
D-N6s, D-N6w): a deterministic seed pass evaluates the query with every `SERVICE` as the identity
join and reports, per clause, the distinct tuples of variables that the inner group always
binds and that every left-hand solution binds to an IRI or literal, capped at
`maxRows * maxChunks` tuples (default 64 × 8 = 512), with
blank nodes, optional or derived bindings excluded. Seed sets above `maxRows` (default 64)
tuples are split into disjoint chunks of at most `maxRows` tuples for at most `maxChunks`
(default 8) requests, fetched as separate quota-checked requests and merged
into one frozen slice whose per-chunk snapshot anchors are all recorded in `anchors[]` and
composed into the slice anchor; a set above the `maxRows * maxChunks` cap skips pushdown
instead of truncating.
Constant clauses report one seed; variable
`SERVICE ?var` clauses report one seed per bound endpoint IRI, computed only from the left
solutions that bind that IRI, and endpoint IRIs discovered only from an earlier remote slice
fall back to the unscoped pattern. Inside each contiguous commutative join segment (triples,
`VALUES` and `SERVICE`), local triples and `VALUES` run before adjacent `SERVICE` clauses;
when every adjacent `SERVICE` clause is a constant endpoint with a successful prefetched slice,
they are additionally ordered by ascending join cost (`serviceJoinCost`; ties keep source
order), the joined slice cardinality multiplied by `1 + risk`, where `risk` is the endpoint
p95 latency pressure in `[0, 1]` from `client.endpointRisk` (D-N6az; the factor is `1` when
the endpoint has no samples or no risk callback), so the smaller and less latent remote
result joins first (D-N6ax, D-N6az);
`FILTER`, `BIND`, `OPTIONAL`, `MINUS`, `UNION`, `GRAPH`, groups and subqueries terminate a
segment, so multi-set join results are unchanged (only deterministic row order may follow the
cheaper join) while pushdown and endpoint probing observe local bindings even when the query
text puts `SERVICE` first. The seeds only filter remote rows the local join would
discard, so result multisets are unchanged while remote work and payload shrink. Update statements sent to the query channels and online or frozen OWL 2 DL assessment profiles
(`owl2dl`/`owl2dl-frozen`) are refused by name rather than approximated (query-time entailment
under the `owl-direct`/`owl-rdf-based` regimes is evaluated by the D-N6ad tableau evaluator); SPARQL 1.1 Update executes on the protocol update channel
described below (`POST /sparql` with `application/sparql-update` or a form `update=` field). The parser also accepts single-, double- and triple-quoted strings with `\u`/`\U` escapes, blank-node labels, `[...]` property lists and `(...)` collections in query patterns and `CONSTRUCT` templates, RDF/XML documents through the built-in `parseRdfXml` parser (`rdf:RDF`/`rdf:Description`/typed node elements, `rdf:about`/`ID`/`nodeID`/`resource`/`datatype`, `xml:base`/`xml:lang` scoping, `rdf:parseType="Resource"`/`"Collection"`, property attributes and named refusal of `rdf:parseType="Literal"`), `GRAPH` patterns and `FROM [NAMED]` dataset clauses evaluated over persisted named graphs, zero-variable `VALUES`, empty `IN`/`NOT IN`, multiple `HAVING` constraints, trailing `VALUES` on `ASK`/`CONSTRUCT`, `CONSTRUCT` `GROUP BY`/`HAVING` modifiers, and projection-alias scope checks. It evaluates `MD5`/`SHA1`/`SHA256`/`SHA384`/`SHA512`, `YEAR`/`MONTH`/`DAY`/`HOURS`/`MINUTES`/`SECONDS`/`TIMEZONE`/`TZ`, `NOW`/`RAND`/`UUID`/`STRUUID`, `IRI`/`URI`, `BNODE`, the XSD `boolean`/`integer`/`decimal`/`double`/`float`/`string` casts and zero-argument `CONCAT()`/`COALESCE()`, while non-cast extension-function calls are refused by name. Against the pinned W3C `rdf-tests` revision `dfc065739624865bf58f1aa608bfdbc8b0850345` (CI job `sparql-conformance`, `pnpm run verify:sparql`) the harness passes 68/68 positive-syntax, 41/41 negative-syntax and 327/327 comparable query-evaluation tests with zero mismatches; the same harness executes the W3C SPARQL 1.1 Update manifests (`syntax-update-1/2`, `add`, `basic-update`, `clear`, `copy`, `delete`, `delete-data`, `delete-insert`, `delete-where`, `drop`, `move`, `update-silent`) for 42/42 positive update syntax, 21/21 negative update syntax and 94/94 update-evaluation cases; 4 query-evaluation tests remain classified unsupported by name (all declaring only RIF), while entailment-regime manifests close under the declared supported regime (`RDFS` 36/36, `RDF` 3/3, `D` 1/1, `OWL-Direct` 26/26 through the OWL 2 Direct tableau evaluator, `OWL-RDF-Based` 0 declared). The harness loads `.rdf` data through `parseRdfXml`, parses `.tsv` result tables, and evaluates `qt:serviceData` fixtures as local simulated endpoints for every referenced `SERVICE` request. Turtle/XML absolute IRIs are preserved verbatim, so a prefixed expansion such as `<http://www.example.org>` concatenated with `a` keeps the exact RDF IRI instead of a URL-normalized one.

OWL 2 Direct entailment queries (D-N6ad). The exported evaluator `evaluateOwlDirectQuery`
(`packages/node/src/ontology/reasoning/owl-direct.ts`, re-exported from the ontology index)
evaluates queries under the `owl-direct` and `owl-rdf-based` entailment regimes over the
flat SPARQL-DL query slice parsed by `parseSparqlDlQuery` (`ontology/algebra/sparql.ts`):
`owl-direct` runs a completion-graph tableau directly, while `owl-rdf-based` first closes the
graph under its independent forward-chaining rule set and then classifies the closure with
the same tableau (D-N6ay); the W3C conformance harness routes OWL-regime cases through it,
and the HTTP `/queries` and `/sparql` surfaces reach it through the entailment selector
added by D-N6ae below. The
tableau supports concept NNF (`top`, `bottom`, named, complement, `and`, `or`, `some`, `all`,
`min`, `max`, `oneOf`, `notOneOf`), GCI axioms (`rdfs:subClassOf`, `owl:equivalentClass`,
`owl:disjointWith`, `owl:complementOf`), `rdfs:domain`/`rdfs:range` as GCIs, inverse and
sub-property role closures, `owl:sameAs` union-find with the unique-name assumption
(`owl:differentFrom` does not merge nodes), functional/inverse-functional role cardinalities,
and subset blocking; evaluation is bounded by `OWL_DIRECT_MAX_NODES` (64) and
`OWL_DIRECT_MAX_STEPS` (20000) and fails closed with `ONTOLOGY_CLOSURE_BUDGET_EXCEEDED`.
Query patterns cover `rdf:type`, `rdfs:subClassOf`, `rdfs:domain`, `rdfs:range`, `owl:sameAs`
and role assertions, including anonymous `[...]`/`(...)` class expressions in class positions;
feature refusals use `E_SEMANTIC_UNSUPPORTED` with a named `context.feature`
(`owl-direct-query`, `owl-direct-projection`, `owl-direct-path`, `owl-direct-filter`,
`owl-direct-predicate`, `owl-direct-concept`, `owl-direct-list`). The assessment operation
(`evaluateAssessment`) keeps refusing the `owl2dl`/`owl2dl-frozen` profiles by name; the new
engine is a query-time entailment evaluator under the W3C entailment regimes, not an
assessment profile. The W3C entailment-regime readback closes 26/26 OWL cases with only the
4 RIF cases remaining unsupported: under the D-N6ay scoring order `OWL-RDF-Based` 8/8 run
the independent closure and `OWL-Direct` 18/18 run the tableau (the regime selector is
served on the live HTTP query surfaces by D-N6ae).

OWL 2 RDF-Based closure and classification cache (D-N6ay).
`packages/node/src/ontology/reasoning/owl-rdf-based.ts` exports `closeOwlRdfBased(triples,
{ maxDerivedFacts })`, the 35-rule `OWL_RDF_BASED_RULES` table (`rdf1`, `rdfs2/3/5/7/9/11`,
`scm-cls/eqc1/eqc2/eqp1/eqp2`, `prp-inv1/inv2/symp/trp/spo2/fp/ifp`, `cax-dw`,
`cls-com/int1/int2/uni/svf1/svf2/avf/hv1/hv2/oo`, `eq-sym/trans/rep-s/rep-p/rep-o`),
`OwlRdfBasedOptions`, `OwlRdfBasedClosure` and `OWL_RDF_BASED_MAX_DERIVATIONS = 20_000`.
Saturation runs to a fixed point over the normalized graph and only derives triples whose
terms already occur in the input graph; each productive round is deterministic, the result
is sorted canonically with `{ closure, derived, iterations }`, and the derivation budget
fails closed with `ONTOLOGY_CLOSURE_BUDGET_EXCEEDED` (`context.ruleSet: "owl-rdf-based"`).
Instances of `owl:Nothing` receive every class type through `scm-cls` instead of throwing an
inconsistency error, and `applySchemaRules` separate class-position predicates
(`subClassOf`, `equivalentClass`, `disjointWith`, `complementOf`) from class-object
predicates (`domain`, `range`) so property declarations are not treated as classes.
`owl-direct.ts` builds `owl-rdf-based` knowledge bases from the closure and shares the
tableau classification with `owl-direct`; blank-node individuals are carried through role
assertions, type assertions and term-level query rows, so `owlds02` returns both the IRI and
blank-node rows. Classification reuse is governed by `OwlClassificationCache` (bounded LRU,
default `OWL_CLASSIFICATION_CACHE_ENTRIES = 8`, `stats()` reporting `size`, `maxEntries`,
`hits`, `misses` and `evictions`, `clear()`) and `DEFAULT_OWL_CLASSIFICATION_CACHE`; the
cache key combines the regime, `ontologyDigest(triples)`, `maxNodes` and `maxSteps`, and
`OwlDirectQueryOptions.classificationCache` accepts an isolated cache or `null` to disable
caching. The cache is process-local and bounded; each closure remains capped by `maxSteps`.

HTTP entailment regime selection (D-N6ae). `POST /queries` with `lang: "sparql"` accepts an
optional `entailment` field, and the SPARQL Protocol surface (`GET`/`POST /sparql`: URL query
parameter on GET and direct POST, form field on form POST) accepts the same-named extension
parameter; values are `none` (default simple graph matching), `rdfs`, `rl`, `owl-direct` and
`owl-rdf-based`. W3C SPARQL 1.1 Entailment Regimes declares regimes through SPARQL 1.1
Service Description (`sd:defaultEntailmentRegime` / `sd:entailmentRegime`) rather than a
protocol parameter, so `entailment` is a documented NovaDB protocol extension; D-N6af below
advertises the selectable regimes and OWL 2 RL profile through `sd:feature` while leaving
`sd:defaultEntailmentRegime` unset because simple entailment stays the default. `rdfs` and `rl`
materialize the bounded `evaluateAssessment` closure
for the default graph, every named graph and any resolved dataset graph independently before
`evaluateSparql`, so `GRAPH`, `FROM`, `FROM NAMED` and protocol dataset selections observe
entailed triples per graph; `owl-direct` and `owl-rdf-based` route through
`evaluateOwlDirectQuery`/`evaluateOwlDirectResult` over the flat SPARQL-DL fragment, and
protocol `SELECT`/`ASK` results render from the term-level result so JSON, XML, TSV and CSV
serialization share the tableau semantics. Every non-`none` regime refuses `SERVICE` clauses
with `E_SEMANTIC_UNSUPPORTED` (`context.feature: "entailment-service"`); the OWL regimes
additionally refuse query and protocol datasets with `entailment-dataset`. An inconsistent
closure answers `422 ONTOLOGY_INCONSISTENT`, budget exhaustion answers `422
ONTOLOGY_CLOSURE_BUDGET_EXCEEDED`, and an unknown or duplicated regime answers `400
E_VALIDATION_FAILED` (`context.parameter: "entailment"` on protocol requests). `/queries`
responses echo `entailmentRegime` (plus operators `OWL_ENTAILMENT` and `OWL_DIRECT_SEMANTICS`
or `OWL_RDF_BASED_SEMANTICS`), protocol responses echo `x-nova-entailment`;
`POST /v1/ontology/query` keeps its `none`/`rdfs`/`rl` materialized-closure `entailment`
vocabulary because tableau regimes have no materialized closure.

SPARQL Update USING dereferencing and Service Description completeness (D-N6af). `USING <iri>`
and `USING NAMED <iri>` resolve a local named graph first; when the graph is absent and the IRI is
`http(s)`, `POST /sparql` update requests dereference it through the same `RemoteGraphClient` used
by `FROM`/`FROM NAMED` (allowlist checked before any network I/O and on redirects, conditional
cache, shared quota, `maxPathNodes` cap, blank nodes relabeled `ru<index>_`). A protocol
`using-graph-uri`/`using-named-graph-uri` dataset overrides text USING clauses and suppresses
dereferencing; local graphs always win and make no request. Fetch failures keep the existing
named errors (`422 SERVICE_IRI_NOT_ALLOWED`, `503 FEDERATED_REMOTE_FAILED`, `400
SERVICE_UNAUTHORIZED`, `503 SERVICE_TIMEOUT`, `415 SPARQL_UNSUPPORTED_MEDIA_TYPE`, `422
SPARQL_PARSE_ERROR`, `422 SPARQL_POISON_GRAPH`), and a missing non-HTTP IRI contributes an empty
graph. Fetched USING graphs are evaluation-only: they bind the `WHERE` clause and are never
committed to the graph store. The Service Description (`GET /sparql`) now declares
`sd:supportedLanguage sd:SPARQL11Query` and `sd:SPARQL11Update`, `sd:BasicFederatedQuery`,
`sd:DereferencesURIs` when `federation.allow` is non-empty (the endpoint dereferences
`FROM`/`FROM NAMED`/`USING`/`USING NAMED` IRIs only under that allowlist), and the
request-selectable entailment features `ent:RDFS`, `ent:OWL-Direct`, `ent:OWL-RDF-Based` and
`prof:RL`. Simple entailment stays the default, so `sd:defaultEntailmentRegime` and
`sd:defaultSupportedEntailmentProfile` are not declared as required by W3C SPARQL 1.1 Service
Description (no simple-entailment IRI is defined); `sd:EntailmentRegime` and
`sd:EntailmentProfile` are `sd:Feature` subclasses, which is why `sd:feature` is used to
advertise selectable regimes and the OWL 2 RL profile.

SPARQL Update WHERE federation (D-N6aj, D-N6an). `SERVICE [SILENT] <IRI> { ... }` and
`SERVICE [SILENT] ?var { ... }` clauses inside the `WHERE` group of `DELETE`/`INSERT`, `DELETE`, and
`DELETE WHERE` modify operations are collected before evaluation by `collectSparqlUpdateServices`,
which returns both constant and variable clauses in source order. Constant endpoints are checked and
fetched once through the shared `ServiceFederationClient` before the engine reads its snapshot.
Variable endpoints are discovered deterministically by `Engine.applyOntologyUpdate`: with a
resolver supplied (`ServiceFederationClient.fetchAll` on the HTTP update path), the program runs on a
working copy of the current dataset with `probeServices` recording every endpoint IRI bound to a
variable clause — so earlier `INSERT DATA`/modify operations of the same program are reflected — and
treating unresolved or failed slices as the identity join. Each round builds concrete per-slice
requests keyed by `serviceSliceKey(key, boundIri)`, fetches them through the same allowlist, quota,
timeout, ETag anchor, slice cache and `maxPathNodes` admission, and repeats until no new endpoint
appears, bounded by `MAX_UPDATE_SERVICE_DISCOVERY_ROUNDS = 8`; the final evaluation then runs once
with the combined slice map and commits atomically. Update SERVICE requests are always unscoped:
pushdown seeds are omitted since earlier modify operations can insert or delete local triples that
would change the left-hand join before a later `WHERE` group runs. Slices fetched for identical
endpoint and query text are shared within one program, `SERVICE SILENT` failures evaluate as the
identity join, and non-`SILENT` failures (including a dynamic endpoint outside the allowlist, or a
still-unresolved endpoint after the discovery bound) abort the update with the underlying named
error and no commit. Without a resolver, a bound variable endpoint fails closed with
`422 SERVICE_IRI_NOT_ALLOWED` and `context.iri`/`context.degraded: false`. The update response
remains `204` with the atomic commit LSN.

Remote RDF graph dataset media (D-N6al, named graphs D-N6ar). `parseRdfDocument` parses an RDF body
by media type and reports either a single graph (N-Triples, Turtle, RDF/XML) or a dataset payload
(N-Quads, TriG). `RemoteGraphClient` and the `LOAD` loader advertise `application/n-quads;q=0.7` and
`application/trig;q=0.7` in their Accept headers and accept dataset media with or without named
graphs: TriG relative IRIs resolve against the final document URL or `Content-Location` (the loader
resolves every media against the fetched URL as well). The W3C specs are silent on dataset documents
at graph slots, so NovaDB documents its resolution (D-N6ar): a single-graph slot (`FROM`, `FROM
NAMED`, `USING`, `USING NAMED`, `LOAD ... INTO GRAPH`) receives the union graph of the document (the
default graph merged with every named graph, normalized, blank-node identity preserved across the
document's graphs), while a bare `LOAD` imports the whole dataset into the Graph Store
(`SparqlLoadedDocument` carries `triples`, `defaultTriples` and `namedGraphs`; the `LOAD` branch of
`applySparqlUpdate` merges the default graph into the default graph and each named graph into the
store graph of the same name, keeps existing triples, creates missing graphs and freshens blank
nodes once across the whole document). Query and `USING` evaluation still never commits fetched
graphs; a refused or failed update aborts before commit and keeps its LSN and dataset unchanged. Multipart Graph Store parts accept N-Quads and TriG under the same four-tuple rule as
single-document writes: a default-graph target needs an empty named-graph component, a named target
needs only that graph and an empty default graph, and `.nq`/`.nquads`/`.trig` filenames infer the
media type when no part `Content-Type` is present.

SPARQL Update entailment selection (D-N6ak). Modify operations evaluate their `WHERE` group
against the dataset closed under the selected entailment regime: `rdfs` and `rl` materialize the
RDFS / OWL 2 RL closure per graph with the same `evaluateAssessment` saturation used by query
entailment, covering the default graph, every named graph, `WITH`, protocol `USING`/`USING NAMED`
and prefetched remote `USING` graphs, while `none` matches explicit triples only. `owl-direct` and
`owl-rdf-based` (D-N6ap) evaluate each modify `WHERE` group as a wrapped flat SPARQL-DL
`SELECT * WHERE { ... }` query over the current default graph through the injected
completion-graph evaluator (`SparqlUpdateOptions.evaluateOwl`, wired to `evaluateOwlDirectResult`
by the engine), then instantiate the templates from the returned bindings; the group source text
and request prologue are preserved for the wrapped query, anonymous class expressions and the
`FILTER` subset are supported, and `DELETE WHERE` works from its raw quad block. `WITH`,
`USING`/`USING NAMED`, protocol dataset selection and `SERVICE` are refused with
`E_SEMANTIC_UNSUPPORTED` (`context.feature: "entailment-dataset"` / `"entailment-service"`)
before any remote fetch via `validateSparqlUpdateEntailment`, and fragment violations keep the
`owl-direct-*` feature names. The regime is selected on the update channel with the `entailment` URL parameter
on `application/sparql-update` bodies or the `entailment` form field on form `update=` requests;
duplicates, unknown values and mixing URL entailment with a form body are `400
E_VALIDATION_FAILED`. The update response keeps `204` with `x-nova-applied` and echoes the
selected regime in `x-nova-entailment`; every failure aborts before the commit and leaves the LSN
unchanged.

Endpoint-scoped federation quota, cache invalidation and maintenance locking (D-N6ah).
`federation.endpointQuotas` maps allowlisted normalized endpoints to per-minute limits. Each
outbound request must fit both the shared global `federation.quotaPerMinute` window and its
endpoint window; a denied request consumes no slot in either window, and `SERVICE_QUOTA_EXCEEDED`
names `context.endpoint` and `context.endpointQuotaPerMinute` when the endpoint window blocks.
`ServiceFederationClient.invalidateCache()` clears the process cache and, with
`federation.cache.directory`, atomically writes a new `.generation` token; every client sharing
the directory clears its in-memory cache on its next lookup and ignores slices persisted under an
older generation. Shared-cache pruning takes a non-blocking `.lock` directory: a fresh lock held by
another process skips pruning for that write, while a lock older than 30 seconds is stolen, so
concurrent writers stay lock-free on the data path without pruning each other's entries.

Cross-volume invalidation bus and p95-guided client selection (D-N6az). `federation.invalidation`
configures an HTTP(S) invalidation bus (`endpoint`, optional `authToken`, `pollIntervalMs`
default 1000, `timeoutMs` default 1000; closed keys in `packages/node/src/config.ts`). The bus
answers `GET` with `200` JSON `{ "generation": "..." }` and accepts `POST` JSON
`{ "generation": "..." }` with any `2xx`; requests carry `x-novadb-federation: 1`, `accept:
application/json`, optional `authorization: Bearer <authToken>` and read at most 64 KiB.
`ServiceFederationClient` pulls the bus generation before a cached fetch at most once per
`pollIntervalMs` (zero polls every cached fetch); a changed generation clears the in-memory
cache and persists the effective value as `networkGeneration` on new entries, so persisted
slices from an older generation, or entries written without a bus generation once a bus
generation is known, are ignored. `syncInvalidation()` forces a pull and returns
`{generation, changed, synced}`; `invalidateCacheEverywhere()` clears the local/shared cache
and publishes its fresh token, returning `{generation, published}`; `invalidateCache()` stays
local/shared-directory only. Unreachable buses, non-200 replies, malformed or oversized
payloads and failed broadcasts fail open (the local cache still clears) without failing a
query. `endpointCost(iri)` returns the p95-based per-endpoint cost snapshot and
`endpointRisk(iri)` returns `min(1, latencyP95Ms / timeoutMs)` (undefined before the first
sample); `serviceJoinCost` multiplies the joined slice cardinality by `1 + risk` for ordered
constant-endpoint clauses.

Scoped invalidation, ordered generations and remote graph bus participation (D-N6ba). Locally minted
invalidation generations are timestamp-ordered tokens `novadb-gen:<14-digit epoch ms>:<16 hex nonce>`;
the bus payload may add an `endpoints` array (normalized allowlist keys), making the invalidation
scoped to those endpoints while a payload without `endpoints` stays global. Clients keep a per-endpoint
generation map layered over the global generation: a scoped generation only drops the matching
in-memory slices and only persisted entries for those endpoints become stale, while entries of
unaffected endpoints stay valid and are accepted after a restart. Generations older than the highest
applied token are ignored (no cache clear, `changed: false`); the highest token is also persisted as the
shared-directory `.high-water` mark so a restarted process rejects bus rollbacks, and opaque tokens from
external buses keep equality-only semantics. `invalidateCacheEverywhere(endpoints?)` publishes the scoped
payload locally and over the bus, and `RemoteGraphClient` now joins the same bus: cached remote graph
fetches pull at most once per `pollIntervalMs`, global generations clear every cached graph and scoped
generations clear only matching endpoints, with `syncInvalidation()`, `invalidateCacheEverywhere()` and
local `invalidateCache()` mirroring the SERVICE client. Bus errors still fail open.

Rolling upgrade orchestration and control endpoints (D-N6bb). The cluster package now
depends on the registry `@agentix-e/db-node@3.3.0` subpath `rollingupgrade` and wraps the
upstream `RollingUpgradeOrchestrator` and `RollingUpgradeController` in
`ClusterUpgradeSurface`: `ClusterBatchPlanner` orders batches from the live membership
snapshot (learners first, followers spread by host zone, leaders last; a single voter can
only be upgraded with `allowInfeasible`), and the reserved `quorum` health check requires
a voter majority plus a live leader. Host side effects enter through the closed
`ClusterNodeConfig.upgrade` ports (only `reportedVersion` is mandatory; optional
`requestUpgrade`, `rollback`, `drainNode`, `forceStop`, `isAlive`, `sleep`, `healthChecks`,
`hooks` and `minBakeMs`), and plans are validated against a closed request schema before
the orchestrator is called: unknown keys, out-of-domain values, non-member or duplicate
nodes, missing `batchSize` for `fixed_size`, unregistered health checks or hooks, and
reserved health-check names answer `400 E_VALIDATION_FAILED`. The node advertises the
`rolling-upgrade` capability only when ports are configured and offers `POST
/control/upgrades`, `GET /control/upgrades/{planId}` and pause/resume/rollback routes; a
node without ports answers `503 E_UPGRADE_UNAVAILABLE`, an unknown plan answers `404
E_NOT_FOUND`, and a concurrent plan becomes `409 E_UPGRADE_IN_PROGRESS`. The default
quorum liveness treats a peer named in any injected partition record as unreachable unless
`upgrade.isAlive` overrides it. Rollout control is per node: plans are not broadcast to
other nodes, and the host supplies process restart and rollback mechanics through the
ports.

Extension upgrade orchestration and control endpoints (D-N6bc). The node package now uses
the upstream `@agentix-e/db-node@3.3.0` `ExtensionRegistry`, `ExtensionUpgradeOrchestrator`
and `extensionUpgradesPort` through `packages/node/src/http/extension-upgrades.ts`. Slots
are the closed set of seven extension families (`workbench`, `ai`, `monitor`, `aws`, `gcp`,
`mqs`, `virtualization`); the registry's config-source wrapper answers `undefined` outside
that set, so a host callback cannot create a slot from a typo, and refuses an invalid
version string with `500 E_INTERNAL`. Host side effects enter through the closed
`NovaServerOptions.extensionUpgrades` ports (required `configuredVersion` and `load`;
optional `inUse`, `sleep`, `retireTimeoutMs` in `[0, 600000]` and `retirePollMs` in
`[1, 60000]`), validated and frozen before the engine opens. The server advertises
`extension-upgrade` only when ports are configured and offers `POST
/control/extensions/{slotId}/upgrade` (C-47), `POST /control/extensions/{slotId}/rollback`
(C-48) and a NovaDB-specific `POST /control/extensions/{slotId}/retire` route that
finalizes a timed-out retirement, because the upstream HTTP surface exposes no retire
endpoint while the orchestrator documents `retire(slotId)` as the later completion step.
Upgrade bodies are a closed `{version, retireTimeoutMs?}` shape; an upgrade registers the
new version, awaits the host `load` port and polls `inUse` for the old version to drain,
returning `phase: "retiring"` with `pendingVersion` and `reason:
"E_EXTENSION_RETIRE_TIMEOUT"` when references outlive the window. A failed load restores
the previous active lease and answers `500 E_EXTENSION_LOAD_FAILED` with `context {slotId,
version}`; replaying the active version is idempotent (`loaded: false`, `reason:
"already-active"`); rollback swaps the active and retiring leases; unknown or unconfigured
slots answer `404 E_NOT_FOUND`, and concurrent mutations of a slot during an in-flight
upgrade answer `409 E_UPGRADE_IN_PROGRESS`. A server without ports omits the capability
and answers `503 E_UPGRADE_UNAVAILABLE` on all three routes.

Approval governance with quorum, approver allowlist and self-approval guard (D-N6bn).
`packages/node/src/http/extension-approvals.ts` adds `MIN_EXTENSION_APPROVAL_QUORUM`
(1), `MAX_EXTENSION_APPROVAL_QUORUM` (5), `MAX_EXTENSION_APPROVAL_APPROVERS` (64), the
`ExtensionApprovalSignature` shape and bumps `EXTENSION_APPROVAL_STORE_SCHEMA` to 2,
still loading schema-1 ledgers and rewriting them as schema 2 on the next mutation.
Approval settings accept the closed `requiredApprovals`, `approvers` and
`forbidSelfApproval` keys; approval records carry `requestedBy`, `requiredApprovals`
and `signatures`. A gated request freezes its quorum when opened; a quorum above one
collects one signature per distinct actor and stays `pending` until the quorum is met
(missing decider `400 E_VALIDATION_FAILED`, repeated actor `409
E_EXTENSION_APPROVAL_DUPLICATE`), while a reject vetoes immediately and keeps the
signatures collected so far. `ExtensionLifecycleSurface` accepts an optional `actor` on
every lifecycle action and on approve/reject: with `approvers` or `forbidSelfApproval`
configured the authenticated actor is authoritative, an actor outside the allowlist
answers `403 E_EXTENSION_APPROVAL_FORBIDDEN` with `reason: "actor_not_allowed"`, a
pending request without a requester under `forbidSelfApproval` answers `403` with
`reason: "requester_unknown"`, and a decision by the requester answers `403` with
`reason: "self_approval"`; approving below quorum returns `{approval}` without
executing, and only the quorum-reaching signature runs the action. Control routes and
Workbench approval routes pass `ctx.principal` as the actor. `ExtensionLifecycleSurface`
and `ExtensionApprovalLedger` keep pending and decided signatures durable, and the
Workbench observation adds `requestedBy`, `requiredApprovals` and `signatures` per
approval with the reference-page label printing `[n/m approvals]`. Tests:
`extension-approvals.test.ts` grows to 24 tests, including a real HTTP multi-approver
flow with a real registry download only after quorum and a restart; `npm run verify`
exits 0 with 1265 tests, 155/155 files at or above 95 percent in every dimension (127
at 100 percent), lint clean across 357 modules and layout gate 11 packages with zero
deviations.

Approval alarm snooze policies and acknowledgement metrics (D-N6cd) let a snooze
request omit its duration and inherit a per-slot template or deployment default, and
make acknowledgement and suppression activity observable. Alarm settings gain
`defaultSnoozeMs` (five minutes by default, bounded from one millisecond to seven
days) and `snoozeTemplates`, a closed map from known extension slot ids to bounded
durations. `ExtensionApprovalAlarmSnoozeBody.snoozeMs` becomes optional; an explicit
duration is still validated and wins, while an omitted one resolves from the record's
slot template, then `defaultSnoozeMs`, then the built-in default, and an unknown
approval id answers `E_NOT_FOUND`. `ExtensionApprovalMetrics` now also reports
`nearDueAcknowledged`, `nearDueSnoozed`, `expiredAcknowledged` and `expiredSnoozed`,
counting only acknowledgements of the current deadline window and snoozes whose
`snoozedUntil` has not elapsed; observations project the four counters and the
Workbench summary adds `acked` and `snoozed` counts. The ledger schema remains 9.

Approval alarm activity timeline and actor metrics (D-N6cg) persist every operator
acknowledgement and snooze of an alarm window. `extension-approvals.ts` adds
`MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY` (500), the frozen `ExtensionApprovalAlarmActivity`
entry (`activity`, `kind`, `approvalId`, `slotId`, `deadlineAt`, `at`, optional `actor`
and `snoozedUntil`), and `ExtensionApprovalAlarmMetrics` with per-actor counts.
`acknowledgeAlarm` and `snoozeAlarm` append one bounded entry each on the same mutation
that updates the record; the ledger file schema rises to 10 storing `{schema, records, alarmActivity}`,
while schemas 1 through 9 still load with an empty timeline and older documents carrying
a timeline are rejected as corrupt. `ExtensionApprovalLedger.alarmActivity(limit?)`
answers the newest entries oldest first and validates `limit` in 1-500, and
`alarmMetrics()` reports total acknowledgements and snoozes plus `actors` ordered by
total descending, then actor name ascending, with unnamed actions last.
`ExtensionLifecycleSurface.approvalAlarmActivity(limit?)` returns frozen `{activity, metrics}`
and `server.ts` adds `GET /control/extensions/lifecycle/approvals/alarms/activity?limit=N`.
`extension-observation.ts` and the Workbench observability module project `alarmMetrics`
and `alarmActivity`, add both fields to the observation delta vocabulary, extend the
overview and summary (`alarmAcknowledgements`, `alarmSnoozes`, `alarmActors`), and the
Workbench UI renders an `Alarm activity` timeline and summary line.

Durable rolling upgrade recovery and journal TTL (D-N6cm) close the gap left by journal-only rollout durability, where a restarted node answered `GET /control/upgrades/{planId}` from the journal but could not continue an interrupted rollout and paused by time never expired. `ClusterUpgradeJournal` now accepts `ttlMs` (integer in [1000, 2592000000]); a plan expires when its latest recorded activity is older than the TTL, reads omit expired plans and the next append compacts the file once any plan has expired, keeping the count cap separate so orphan status entries do not trigger eviction. `interruptedPlans()` and `planRecord()` expose the recovery view, and `isTerminalUpgradePhase` names `completed`, `failed` and `aborted`. `ClusterUpgradeSurface.recover(planId?)` re-validates the recorded plan against the current cluster membership, registered health checks, hooks and configured ports, restarts it under the same plan id so the controller owns it again, and wraps the probe, drain and upgrade ports so nodes already recorded as completed report the target version without draining or restarting; hooks and health checks still run. The node exposes `POST /control/upgrades/recover` with an optional `{ planId }` body.

Release gate rules can now match manifest entry paths (D-N6da). A rule accepts `entryPatterns` matched against the target entry and `fromEntryPatterns` matched against the previous entry, each a non-empty list of at most 16 bounded glob patterns (at most 256 characters, no surrounding whitespace or control characters and no duplicates). `*` matches inside one path segment, `**` crosses slashes, a `**/` segment matches zero or more whole segments, `?` matches one non-slash code unit and other characters are literal; a compiled finite-state walk evaluates a path in linear time without regular-expression backtracking. Any pattern in a list may match, an empty target entry never satisfies `entryPatterns`, an added change never satisfies `fromEntryPatterns` and both predicates on one rule are conjunctive. Path-matched rules widen gating, raise the quorum, shorten the TTL and scope freeze windows exactly like major-version rules, and the policy summary, observation and Workbench expose the lists (`entry <patterns>` and `from-entry <patterns>` in the Workbench rule text).

Dead-lettered release approval webhooks can now be redriven automatically under a bounded policy (D-N6dg). `parseExtensionReleaseGateDeadLetterRedrivePolicy` validates optional `{ delayMs?, maxRedrives? }` (`delayMs` 0..3600000 ms, default 60000; `maxRedrives` 1..10, default 3; `null` disables) and is exposed through `extensionReleases.deadLetterRedrive` / `releaseGateDeadLetterRedrive`. Delivery entries persist optional `redrives` counts and dead letters persist `nextRedriveAt`, validated against `failedAt`, `expiresAt` and the redrive budget; when a recipient exhausts `retry.maxAttempts` the parked entry schedules its next redrive only while budget remains and the instant stays inside the approval deadline. Each webhook sweep first resets due dead letters to `attempts: 0`, increments `redrives` and leaves sibling recipients untouched before dispatching normally, so recovered receivers deliver and failing ones re-park or stop at the budget; manual `replayReleaseGateDeadLetter` still resets the cycle. `releases().gate.deadLetterRedrive` exposes the resolved policy or `null`, observations project it and dead-letter `nextRedriveAt`, and Workbench renders `redrive <max>x every <delay> | off`.
Release approval notifications can now be delivered by a built-in transport instead of a host callback (D-N6dk). A new `extension-notify.ts` module validates one closed notification option: an `smtp` object (`host`, `from`, one or up to 32 `to` addresses, optional `port` defaulting to 25/587/465 for `none`/`starttls`/`tls`, `security` defaulting to `starttls`, paired `username`/`password` for AUTH PLAIN or LOGIN, optional `ca` PEM bundle, `subjectPrefix`, `heloDomain` defaulting to `localhost` and `timeoutMs` defaulting to 10000 within 1..60000), an `http` object (`url` without embedded credentials, optional bearer `token`, optional non-reserved single-line `headers` and `timeoutMs`) that POSTs the JSON notification message, a custom `{ id?, send }` object or bare send function whose id defaults to `custom`, or `null`/`undefined`. `renderExtensionNotification` deterministically renders a subject and a line-oriented body from structured facts, the three `createExtensionRelease*Notification` helpers adapt reminder, escalation and webhook events, and `createExtensionNotificationCallbacks` binds one transport to all three release-gate callbacks. `ExtensionUpgradeSurface` accepts `releaseGateNotify` (requiring `releaseGate`) and the server accepts `extensionReleases.notify`; the host reminder or escalation callback runs first and the built-in transport runs after it, the webhook callback joins the recipient list under id `notify` (or `notify-2`, `notify-3`, ... when that id is already taken), and `releases().gate.notify` exposes only `{ transport, target }` with credentials, query strings and tokens redacted. SMTP connections always carry an error listener, enforce one deadline across connection, handshake, greeting, EHLO, STARTTLS, authentication, envelope and body, bound connect and STARTTLS handshakes with explicit timers so a stalled wrapped TLS socket cannot hang, prefer AUTH PLAIN and fall back to AUTH LOGIN, encode non-ASCII headers as RFC 2047, and report every rejection with the failing stage; HTTP deliveries fail on non-2xx status and timeouts. Observations project the same summary and Workbench renders `notify <transport> <target>` on the approvals panel.
Release-gate sweeps can now be elected by a cross-host lease carried beside the gate ledger (D-N6dj). A new `extension-ledger-lease.ts` module owns one JSON lease document beside a ledger file, guarded by the same cross-process ledger lock: `acquireExtensionLedgerLease` takes an unheld, released or expired claim and advances a monotonic fencing token, while a live claim held by another host answers the blocking holder, token, expiry and remaining ms instead of stealing it. `renewExtensionLedgerLease` extends only a live matching holder and token and never shortens a claim when the clock steps backwards, `releaseExtensionLedgerLease` clears the holder but keeps the highest token so the next acquisition issues the next fence, `describeExtensionLedgerLease` reports `{ token, holder, expired, remainingMs }`, and `withExtensionLedgerLease` runs one action under the claim, releases it unconditionally and throws the retryable `E_NOT_LEADER` error when another host owns the lease. `ExtensionUpgradeSurface` accepts `releaseGateLease` (`{ holderId, leaseMs?, file? }`, default document `<releaseGateFile>.lease`, requiring `releaseGate` and `releaseGateFile`) and the server accepts the closed `extensionReleases.lease` (`holderId`/`leaseMs`). When configured, the deadline sweep, reminders, escalations and webhook dispatch first ensure the node holds the lease, renewing once half the lifetime remains and skipping the sweep when another host holds it, so a multi-node deployment pointing at one release gate does not repeat deliveries. `releases().gate.lease` exposes the local holder id, lease lifetime, current holder, fencing token, expiry, remaining time, expiry flag and whether this node holds it; observations project the same shape and Workbench renders the lease holder, token and remaining time on the approvals panel.
Release-gate decisions can now require a multi-writer quorum commit (D-N6dl). A new `extension-ledger-quorum.ts` module owns one JSON quorum document beside a ledger file (`EXTENSION_LEDGER_QUORUM_SCHEMA` 1, suffix `.quorum`), guarded by the shared cross-process ledger lock and written atomically through a temporary sibling file. The closed option `{ writerId, quorum?, writers?, ttlMs? }` (quorum 2..10 default 2, up to 16 unique writers that must include `writerId`, ttlMs 1000..604800000 default 300000) is parsed by `parseExtensionLedgerQuorumOption`, which accepts an optional `file` path only for the surface-level `releaseGateQuorum` option. `proposeExtensionLedgerProposal` records `{ id, kind, payload, proposer, baseRevision, createdAt, expiresAt, state: pending, votes }` with the proposer's approve vote and deduplicates an identical pending proposal; `voteExtensionLedgerProposal` accepts one approve or reject vote per writer per proposal. An approve quorum performs the optional commit hook first and then writes `committed` while advancing the shared revision (a throwing hook writes nothing and leaves the vote retryable); a reject quorum marks the proposal `rejected`; unknown ids raise `E_NOT_FOUND`, non-pending or duplicate votes raise 409 `E_EXTENSION_RELEASE_QUORUM_STATE`, and readers normalise stale (`baseRevision < revision`) and expired (past `expiresAt`) proposals. `summarizeExtensionLedgerQuorum` lists only the newest eight proposals and omits payloads and reasons. On a release gate, enabling `quorum` (server `extensionReleases.quorum`, surface `releaseGateQuorum`, default file `<releaseGateFile>.quorum`) turns direct `approveReleaseGate`/`rejectReleaseGate` into 409 `E_EXTENSION_RELEASE_QUORUM_REQUIRED` and routes decisions through `proposeReleaseGateDecision`/`voteReleaseGateDecision` (kind `release-gate-decision`, payload `{ approvalId, decision, decidedBy?, reason? }`); the commit hook reuses the existing decision path and, when the quorum approves, the post-approval freeze-window and apply flow runs in the voting request. `releases().gate.quorumLedger`, observations and Workbench (`quorum-ledger <writer> <quorum>w rev<revision> pending ...`) expose the ledger, and three HTTP routes serve it under `/control/extensions/releases/quorum`.
Managed release freeze windows now keep a durable archive and the gate exposes one aggregated effective policy (D-N6dm). The freeze window checkpoint moves to schema 2 (`EXTENSION_RELEASE_FREEZE_WINDOWS_SCHEMA`, schema 1 still readable through `MIN_EXTENSION_RELEASE_FREEZE_WINDOWS_SCHEMA`) and adds an `archive` array of up to `MAX_EXTENSION_RELEASE_FREEZE_WINDOW_ARCHIVE` (128) records in the same atomically replaced document. Deleting a managed window appends `{ ...record, archivedAt, archivedBy?, reason? }` instead of dropping it; `readArchive`, `appendExtensionReleaseFreezeWindowArchive` and `cloneExtensionReleaseFreezeWindowArchiveRecord` manage the history and `parseExtensionReleaseFreezeWindowArchiveBody` validates the closed optional metadata (`archivedBy` up to 64 characters, `reason` up to `MAX_EXTENSION_RELEASE_FREEZE_WINDOW_ARCHIVE_REASON_LENGTH` 256), accepting `undefined` as `{}`. The store `update` callback now receives `(windows, archive)` and may replace either half independently; malformed archive entries are skipped on read while repeated identifiers stay as history. The surface keeps the archive in sync with the shared checkpoint, adds `archivedReleaseFreezeWindows()` and `releasePolicy()`, and `deleteReleaseFreezeWindow(windowId, body?)` archives the removed window. `release-gate.ts` exports `summarizeExtensionReleaseGateRule`, `applyExtensionReleaseGateManagedWindows` and `summarizeExtensionReleaseGateEffectivePolicy`, which aggregate the static policy, its conditional rules and the enabled managed windows into `ExtensionReleaseGateEffectivePolicy` (effective fields, merged `freezeWindows`, summarized `rules`, `sources` counts for policy/rule/managed/enabled/archived windows and rules, and `frozenUntil` over policy plus managed windows active at the summary clock). `releases().gate` gains `archivedFreezeWindows` and `effectivePolicy`, HTTP adds `GET /control/extensions/releases/freeze-windows/archive` and `GET /control/extensions/releases/policy`, `DELETE /control/extensions/releases/freeze-windows/:windowId` accepts `archivedBy` and `reason` query parameters, and observations plus Workbench render `archive … | effective …`.
Approval alarm streams now persist their replay window and serve cursor pages across restarts (D-N6dn). `packages/node/src/http/extension-alarm-stream.ts` adds `ExtensionApprovalAlarmJournal` over `EXTENSION_APPROVAL_ALARM_JOURNAL_FILE` (`extension-approval-alarms.jsonl`): a stream constructed with `journalFile` reloads the newest `maxEvents` valid events, restores the sequence counter and continues appending best effort (`0600`, directory `0700`), compacting to the newest window through a sibling temporary file and rename once the file holds twice the window; an unreadable journal answers an empty window, malformed or truncated lines are skipped, duplicate sequences keep the last line, and no write or compaction failure blocks alarm delivery. `parseExtensionApprovalAlarmEvent` validates the closed stored event shape, and the restored sequence continuity keeps `Last-Event-ID` resume working after a node restart. `GET /control/extensions/lifecycle/approvals/alarms/replay?after=&limit=` answers a frozen cursor page `{events, count, after, nextAfter, earliestSeq, latestSeq, more}` (defaults `after=0`, `limit=100`, maximum 1000; bad values or unknown keys answer `400 E_VALIDATION_FAILED`, a missing lifecycle surface answers `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE`), so a separate dashboard or Workbench process can catch up from its cursor and then follow the SSE stream. `ExtensionLifecycleSurfaceOptions.approvalAlarmJournalFile` carries the file and the node composition root always wires `<dataDir>/extension-approval-alarms.jsonl`.
Alarm streams can now follow events that another process appended to the shared journal and subscribers can narrow delivery by event type (D-N6do). `ExtensionApprovalAlarmJournal.read()` returns a read-only tolerant snapshot of the newest valid events without mutating append state; `ExtensionApprovalAlarmStreamOptions.followIntervalMs` (integer 20..60000 ms, requires `journalFile`) starts an unref'd poll timer that calls `syncFromJournal()`, which ingests only events strictly above the highest known sequence, keeps the newest `maxEvents` events, notifies local subscribers with per-subscriber exception isolation and answers the frozen list of newly ingested events (a no-op without a journal or when nothing changed). `publish` syncs from the journal first so local sequence numbers continue after events written elsewhere. `dispose()` stops the timer idempotently. `subscribe(listener, { types })` validates a closed subscription option whose non-empty `types` list limits delivery to the listed alarm event types. `ExtensionLifecycleSurfaceOptions.approvalAlarmFollowIntervalMs` forwards the option to the stream and `close()` disposes it; `server.ts` enables the default 1000 ms follow clock and calls `syncFromJournal()` at the start of the alarm replay and SSE routes so cross-process events are visible without waiting for a poll.
Alarm journals now support bounded retention, explicit pruning and export (D-N6dp). `ExtensionApprovalAlarmJournalOptions` accepts `retentionMs` (integer `MIN/MAX_EXTENSION_APPROVAL_ALARM_RETENTION_MS` 1000..2592000000 ms, default `DEFAULT_EXTENSION_APPROVAL_ALARM_RETENTION_MS` 86400000 at the node) and an injectable `now` clock; the journal exposes `retentionMs` and `latestSeq` (highest valid sequence seen, including expired events). `read()`/`load()` hide expired events without touching the file, `prune()` atomically rewrites the journal with only retained valid events through a sibling temporary file and rename (dropping expired events, duplicate sequences and malformed lines; missing or unwritable paths are swallowed), and append compaction applies the same filter. `ExtensionApprovalAlarmStreamOptions.retentionMs` bounds the in-memory window too: `size`, `oldestSeq`, `replay` and `publish` evict aged events, the journal receives the same retention and clock, and a restart restores a monotonic sequence from `journal.latestSeq` even when every retained event expired; `syncFromJournal()` advances the sequence over expired journal gaps and answers a frozen empty list for them. `ExtensionLifecycleSurfaceOptions.approvalAlarmRetentionMs` forwards the option and `server.ts` passes the 24-hour default. `GET /control/extensions/lifecycle/approvals/alarms/export` accepts closed query keys `format` (`csv` default or `ndjson`), `since` and `until` (inclusive non-negative safe integer epoch ms, `since <= until`) and returns the retained synced window, filtered by event timestamp, as `text/csv` or `application/x-ndjson` with an attachment `content-disposition` and `x-nova-applied` header; invalid values answer `400 E_VALIDATION_FAILED` and an unconfigured lifecycle surface answers `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE`. The helpers `parseExtensionApprovalAlarmExportQuery`, `renderExtensionApprovalAlarmExport`, `renderExtensionApprovalAlarmExportCsv`, `renderExtensionApprovalAlarmExportNdjson` and `exportExtensionApprovalAlarmEvents` and the `ExtensionApprovalAlarmExportQuery`/`ExtensionApprovalAlarmExportFormat` types are re-exported from `index.ts`.
Approval alarms can now share one sequence space across nodes and replicate between them (D-N6dq). `packages/node/src/http/extension-alarm-sequence.ts` adds `ExtensionApprovalAlarmSequenceLedger` over `EXTENSION_APPROVAL_ALARM_SEQUENCE_SCHEMA` 1: an exclusive lock (`withExtensionLedgerLock`) around a read-allocate-write cycle persists `{schema, next, allocations}` through a `0600` temporary file and rename and returns unique gap-free sequences per origin; the shared ledger lock now re-checks lock ownership with `lstatSync(..., { throwIfNoEntry: false })` and only reclaims a lock whose file exists and is stale or a symbolic link, so a lock that another process released and recreated is never deleted by a racing contender. `ExtensionApprovalAlarmStream` accepts `origin` plus a `sequenceAllocator` (such a ledger), tags every alarm event with `origin`, allocates through the allocator when configured and keeps its local counter monotonic; `ingest(events)` validates stored event shapes, orders by sequence, ignores duplicates, rejects conflicting events for an existing sequence atomically with `E_VALIDATION_FAILED`, persists fresh events to the journal and notifies subscribers. `packages/node/src/http/extension-alarm-replication.ts` adds `ExtensionApprovalAlarmReplicator` (`fetch` injectable, up to 16 sources, per-source cursor file, bounded interval 20..60000 ms and pages 1..100): it pages each peer's replay route, ingests fresh events, persists cursors atomically, resets a cursor when the peer sequence space resets and records per-source failures without stopping other sources. `ExtensionLifecycleSurfaceOptions` forwards `approvalAlarmSequenceLedgerFile` and `approvalAlarmReplication`; `ExtensionAlarmFederationOptions` carries both through `NovaServerOptions.extensionAlarmFederation`; `GET /control/extensions/lifecycle/approvals/alarms/replication` reports the ledger snapshot and replicator status, and `E_EXTENSION_ALARM_SEQUENCE_FAILED` (HTTP 500, retryable) covers ledger I/O failures.
Approval alarm events that leave the active journal can now be tiered into an immutable disk archive and cleaned by a background maintenance loop (D-N6dr). `packages/node/src/http/extension-alarm-archive.ts` adds `ExtensionApprovalAlarmArchive` over `EXTENSION_ALARM_ARCHIVE_SCHEMA` 1: it lists segments (`alarm-archive-<firstSeq>-<lastSeq>.jsonl`, each a schema header line plus event lines), pages archived events with `since`/`until`/`after`/`limit` bounds, appends only sequences not already archived through a `0600` temporary file and rename (`E_EXTENSION_ALARM_ARCHIVE_FAILED`, HTTP 500 retryable on I/O failure), and prunes segments whose newest event is older than `retentionMs` together with stale `alarm-archive-*.tmp` files. Reads tolerate missing directories, foreign schema headers, header-only files, directories named like segments, malformed lines and duplicate sequences across segments. `ExtensionApprovalAlarmMaintainer` runs on demand or on a bounded interval (20..86400000 ms): it reads `ExtensionApprovalAlarmStream.reclaimableEvents()` backed by a new `ExtensionApprovalAlarmJournal.reclaimable()`, appends those events to the archive first, prunes the journal through `pruneJournal()` only after the archive write succeeds, then prunes the archive tier; archive failures stay on the report as `error` and never remove active journal events. `ExtensionLifecycleSurfaceOptions` adds `approvalAlarmArchiveDirectory`, `approvalAlarmArchiveRetentionMs` and `approvalAlarmMaintenanceIntervalMs`, exposes `approvalAlarmArchive()`, `approvalAlarmMaintainer()`, `approvalAlarmArchiveStatus()` and `approvalAlarmArchivePage()`, and disposes the maintainer on `close()`. `NovaServerOptions.extensionAlarmArchive` (`ExtensionAlarmArchiveOptions`: `enabled?`, `retentionMs?`, `intervalMs?`) enables the archive by default under `<dataDir>/extension-approval-alarm-archive` with a seven-day archive retention and a 30-second maintenance interval; `enabled: false` disables it. `GET /control/extensions/lifecycle/approvals/alarms/archive`, `GET /control/extensions/lifecycle/approvals/alarms/archive/events` and `POST /control/extensions/lifecycle/approvals/alarms/archive/run` expose status, paged archived events and manual maintenance runs.

Alarm archive segments can now be gzip-compressed and archive writers on different nodes serialize on one shared lock (D-N6ds). `ExtensionApprovalAlarmArchive` adds `compression` (`'none'` default, `'gzip'` writes `alarm-archive-<firstSeq>-<lastSeq>.jsonl.gz`), `compressionLevel` (1..9, default 6), `lockTimeoutMs` and `lockStaleMs` (defaults and bounds from `extension-ledger-lock.ts`). Reads accept plain and gzip segments in one directory, decode gzip with `gunzipSync`, skip corrupt gzip payloads or foreign schema headers, and report per-segment `compressed` and on-disk `bytes`. `append()` and `prune()` hold the cross-process `.archive.lock` file: a peer that waited re-scans after the winner commits, skips already archived sequences and writes no duplicate segment, a lock held past `lockTimeoutMs` fails with retryable `E_EXTENSION_ALARM_ARCHIVE_FAILED`, and a lock older than `lockStaleMs` is reclaimed. `ExtensionApprovalAlarmMaintainer.runOnce()` records archive append and prune failures as `error` and keeps the first failure message when both steps fail. `ExtensionLifecycleSurfaceOptions` adds `approvalAlarmArchiveCompression` and `approvalAlarmArchiveCompressionLevel`, `ExtensionApprovalAlarmArchiveStatus` reports `compression`, and `NovaServerOptions.extensionAlarmArchive` accepts `compression`/`compressionLevel` and writes gzip segments by default.
Alarm archive segments can now be encrypted at rest, rehydrated by cursor into the active stream, and maintained with jittered exponential backoff (D-N6dz). `ExtensionApprovalAlarmArchive` adds `encryption: 'none' | 'aes-256-gcm'` (`ExtensionAlarmArchiveEncryption`, `DEFAULT_EXTENSION_ALARM_ARCHIVE_ENCRYPTION`, `EXTENSION_ALARM_ARCHIVE_ENCRYPTION_KEY_BYTES` 32). Passing `encryptionKey` as a 32-byte `Uint8Array` or 64 hexadecimal characters makes new segments `alarm-archive-<firstSeq>-<lastSeq>.jsonl.enc` or `.jsonl.gz.enc`: each file starts with the `NAE1` magic, a random 12-byte nonce, a 16-byte AES-GCM authentication tag and the ciphertext, with the segment file name bound as additional authenticated data so a renamed segment fails authentication. Readers accept plain, gzip and encrypted segments in one directory; an encrypted segment is skipped when no key is configured, the key differs or the payload was tampered with, and every readable segment reports `encrypted` and a SHA-256 `digest` of its stored bytes beside `compressed` and `bytes`. `ExtensionApprovalAlarmMaintainer` adds `jitterRatio` (default 0.2, 0..1), `backoffMaxMs` (default 300000, 20..86400000), `now` and `random`, replaces the fixed interval timer with a chained timeout computed by the exported `computeExtensionAlarmMaintenanceDelayMs` helper, applies symmetric jitter to every delay, multiplies the base delay by two for each consecutive failed run up to `backoffMaxMs` without ever going below `intervalMs`, resets the failure streak on a clean run, and exposes `jitterRatio`, `backoffMaxMs`, `consecutiveFailures` and `nextRunAt` on `status()`. `ExtensionLifecycleSurfaceOptions` adds `approvalAlarmArchiveEncryptionKey`, `approvalAlarmMaintenanceJitterRatio` and `approvalAlarmMaintenanceBackoffMaxMs` (all requiring `approvalAlarmArchiveDirectory`), `ExtensionApprovalAlarmArchiveStatus` reports `encryption`, and `rehydrateApprovalAlarmArchive(query)` reads one archived page and merges it into the active alarm stream idempotently, persisting newly ingested events to the journal and notifying subscribers while returning `{scanned, rehydrated, more}`; without an archive it refuses with `E_EXTENSION_LIFECYCLE_UNAVAILABLE`. `NovaServerOptions.extensionAlarmArchive` accepts `encryptionKey`, `jitterRatio` and `backoffMaxMs` and the server serves `POST /control/extensions/lifecycle/approvals/alarms/archive/rehydrate` with the archive query keys.

A pluggable object store registry can now parse declarative locations and arbitrate deterministic storage backend choices (D-N6ea). `packages/node/src/http/storage-registry.ts` exports `STORAGE_TIER_IDS`, `OBJECT_STORE_BUILTIN_SCHEMES`, `MAX_OBJECT_STORE_BACKENDS`, `MAX_OBJECT_STORE_BACKEND_SCHEMES`, `MAX_OBJECT_STORE_LOCATION_LENGTH`, `MAX_OBJECT_STORE_PREFIX_LENGTH`, `MAX_OBJECT_STORE_LOCATION_QUERY_KEYS`, `parseObjectStoreLocation`, `isObjectStoreScheme` and `ObjectStoreRegistry`, with result types `ObjectStoreLocation`, `ObjectStoreBackendRegistration`, `ObjectStoreBackendSummary`, `ObjectStoreResolution` and `ObjectStoreResolutionReason`. Locations such as `s3://novadb-archive/snapshots?region=us-east-1`, `file:///var/lib/novadb/hot` and `x-gcs://bucket/path` parse into frozen serializable values: the scheme is lower-cased, only the five built-in schemes and `x-` names are accepted, `file` forbids a host and requires an absolute non-root path, every other scheme requires a bucket, empty or traversal segments and percent-encoded separators or control characters are rejected, and query keys are validated, de-duplicated and sorted while `region` is projected. `ObjectStoreRegistry` holds backends registered with their routing name, owning package, schemes, priority, configuration epoch, global epoch and an `IStorageBackend`; validation rejects malformed descriptors, duplicate names (`E_DUPLICATE_BACKEND`) and registries beyond 64 entries, listings are frozen and sorted by name, and the registry freezes either explicitly or on the first `resolve` call (even when that resolution fails), after which registration answers `E_REGISTRY_FROZEN`. Resolution filters by scheme and orders candidates by priority, then configuration epoch, then global epoch; an exact tie on all three answers `E_TIE_BROKEN`, an unsupported scheme is refused by the parser (`E_SCHEME_UNKNOWN`), and an unserved scheme answers `E_NO_BACKEND` with the tier and scheme in context. `NovaServerOptions.objectStoreRegistry` injects a registry, adds the `storage` capability bit, and exposes `GET /admin/storage/backends` (descriptors only, never backend internals) and `POST /admin/storage/resolve` (`{tier, location}`); `E_LOCATION_MALFORMED`, `E_BUCKET_REQUIRED`, `E_SCHEME_UNKNOWN`, `E_NO_BACKEND`, `E_TIE_BROKEN`, `E_DUPLICATE_BACKEND` and `E_REGISTRY_FROZEN` join the error catalogue with fixed statuses and `engineWriteDelta` 0 on every refusal. Storage tier configuration, table-level archive location overrides and snapshot execution remain open on the same contract.

Declarative storage tiers now bind locations to tiers, expose per-tier arbitration inputs and list resolved tiers over HTTP (D-N6eb). `packages/node/src/http/storage-tiers.ts` adds `DEFAULT_STORAGE_TIER_LOCATIONS` (`file:///var/lib/novadb/hot`, `warm`, `cold` and `archive`), `MIN_OBJECT_STORE_REQUEST_BUDGET` (1), `MAX_OBJECT_STORE_REQUEST_BUDGET` (1024), `MAX_DERIVED_OBJECT_STORE_REQUEST_BUDGET` (16), `deriveObjectStoreRequestBudget(parallelism?)` (half the parallelism clamped to 1..16, defaulting to host `availableParallelism()`), `StorageTierCatalog` and the `StorageTierDeclaration`, `StorageTierDescriptor` and `StorageTierStatus` types. `storage-registry.ts` adds `MAX_STORAGE_TIER_BACKEND_PRIORITIES` (64), the `StorageTierBackendPriority` type, `validateStorageTierBackendPriority` and an optional `backendPriority` second argument to `resolve`: entries replace the `priority`, `configEpoch` and `globalEpoch` of every backend whose `package` matches, leave unlisted packages untouched, and the effective values drive ranking, tie refusal and the returned candidates. `UserConfig.storage.tiers` accepts `{tier, location, backendPriority?, objectStoreRequestBudget?}` declarations; `config.ts` validates every field as `ConfigError`, reuses `parseObjectStoreLocation` for locations so malformed locations, missing buckets and unknown schemes surface as config errors, and orders parsed tiers canonically. Omitting `storage.tiers` leaves the parsed storage config unchanged and the catalog falls back to the four built-in tiers; explicit declarations replace the defaults and may cover any non-empty subset. `StorageTierCatalog` rejects non-array, empty, oversized and duplicate declarations, lists descriptors canonically, answers `tier(id)` and resolves every declared tier through the registry (`resolveAll`) with each tier's own location and overrides. `NovaServerOptions.storageTiers` injects a catalog (anything else fails with `ConfigError('storageTiers')`), otherwise the server builds one from `config.storage.tiers`, and `GET /admin/storage/tiers` returns `{tiers: [{tier, location, backendId, priority}]}` in canonical order with `applied` equal to the engine LSN. The first tier resolution freezes the registry, failures propagate unchanged (`E_NO_BACKEND` 503, `E_TIE_BROKEN` 409, `engineWriteDelta` 0), and table-level archive overrides, snapshot execution and migration remain open on the same contract.

Tables can now override their archive target and arbitration inputs (D-N6ec). `packages/specs/src/core/table.ts` adds `TableArchiveConfig` (`location`, optional `backendPriority`, read-only `backendId`) and an optional `archive` field on `TableDefinition`. `Engine.updateTable` accepts `archive` (an object or `null` to clear the override back to the tier): it validates unknown fields, parses the location with the shared declarative parser, validates per-package `backendPriority` entries and checks any supplied `backendId` with the newly exported `isObjectStoreBackendName`, then persists the frozen declaration through `UPDATE_TABLE` WAL and echoes it from `GET /tables/{table}`; `POST /tables` still creates tables without an override. In `server.ts`, `resolveTableArchiveBody` intercepts a plain-object `archive` on `PATCH /tables/{table}`: it rejects a client-supplied read-only `backendId` and passes through unknown-field declarations to the engine, validates the location and priority inputs before arbitration, resolves the backend through `ObjectStoreRegistry.resolve({ tier: 'archive', location }, backendPriority)` and passes the selected `backendId` to the engine. Because declaration validation happens before resolution, malformed payloads never freeze the registry; valid declarations freeze it at arbitration time and arbitration failures stay `503 E_NO_BACKEND` / `409 E_TIE_BROKEN` with `engineWriteDelta: 0` and leave the table unchanged. The cluster engine gateway echoes `archive` in its table view. Snapshot creation, restore, physical recycle, remote archive segment indexing and tier migration remain open on the same contract.

Archive snapshot capture, descriptor readback, restore and separate physical recycle are now wired end to end (D-N6ed). `packages/node/src/http/storage-snapshots.ts` adds `STORAGE_SNAPSHOTS_FILE` (`storage-snapshots.json`), `STORAGE_SNAPSHOTS_SCHEMA` (1), `MAX_STORAGE_SNAPSHOTS` (256), `MIN_SNAPSHOT_CHUNKS` (1), `MAX_SNAPSHOT_CHUNKS` (64), `MAX_SNAPSHOT_ENTRIES` (100000), `MAX_SNAPSHOT_DOCUMENT_BYTES` (64 MiB), `DEFAULT_SNAPSHOT_ARCHIVE_RETENTION_SECONDS` (604800), `SNAPSHOT_DOCUMENT_FORMAT_VERSION` (1), `SNAPSHOT_ID_PATTERN`, `SnapshotCatalog`, `parseSnapshotsCreateBody`, `buildSnapshotDocument`, `splitSnapshotChunks`, `parseSnapshotDocument`, `formatSnapshotLocation`, `snapshotChunkKey`, `resolveSnapshotTarget`, `snapshotRetentionSeconds` and `planSnapshotRestore`. `ObjectStoreRegistry.resolveTarget` returns the resolved target and its six-method backend; `resolveSnapshotTarget` prefers the table `archive` override over the declared `archive` tier, rejects a table `archive.backendId` that disagrees with arbitration (`E_STORAGE_EPOCH_FENCED`) and reports a missing tier (`E_NO_BACKEND`). `SnapshotCatalog` keeps descriptors and tombstones in `storage-snapshots.json` under the data directory, writes atomically with mode `0600`, loads strictly at startup (`E_SNAPSHOT_STATE_CORRUPT` / `E_SNAPSHOT_STATE_FAILED`) and enforces the 256-record bound (`E_SNAPSHOT_LIMIT`). Snapshot identifiers are sequential `s<number>` values; each capture validates `{table, lsn, chunks}` against the applied LSN (`E_SNAPSHOT_LSN_MISMATCH`), builds a canonical JSON document (format 1, at most 100000 entries and 64 MiB), splits it into balanced chunks, uploads each chunk through `IStorageBackend.upload` and records its key, byte length and SHA-256; upload failures are rolled back by deleting already uploaded chunks. The descriptor echoes `location`, `backendId`, `fencingToken` (`<sequence>:<lsn>`), `bytes`, `createdAt`, `retentionSeconds` (the table lifecycle rule's `archiveRetentionSeconds`, defaulting to 7 days) and tenant-scoped chunks. `GET /snapshots/{id}` reads an active descriptor, `POST /snapshots/{id}/restore` downloads all chunks to a temporary directory, verifies byte counts and SHA-256 (`E_SNAPSHOT_CORRUPT`), validates the document identity and key schema (`E_SNAPSHOT_DEFINITION_MISMATCH`), plans PUT/DELETE mutations for the live row diff and applies them through `engine.batchWrite` in `limits.maxBatchItems` batches, returning `{applied, restoredTier:"hot"}`. `DELETE /snapshots/{id}` only tombstones the descriptor (`{applied, physicalRecycle:false}`); `POST /snapshots/recycle` independently deletes chunks of tombstones whose retention elapsed, reports `{recycled, failed}`, stops a snapshot's deletion on the first backend error and removes catalog records only for fully recycled snapshots. All routes return the five-key envelope; capture, descriptor reads, logical delete and recycle leave the engine LSN unchanged, while restore advances it through the engine write path. GET routes use `novadb.table:read`; write routes use `novadb.table:write`; remote archive segment indexing, tier migration execution and real S3/GCS/Azure protocol backends remain open.

The composition root now ships built-in object store backends and registers them by default (D-N6ee). `packages/node/src/http/storage-backends.ts` adds `MAX_OBJECT_STORE_KEY_LENGTH` (1024), `FILE_OBJECT_STORE_PARTIAL_SUFFIX` (`.partial`), `BUILTIN_OBJECT_STORE_PACKAGE` (`@agentix-e/novadb-node`), `BUILTIN_MEMORY_BACKEND_NAME` (`novadb-memory`), `BUILTIN_FILE_BACKEND_NAME` (`novadb-file`), `BUILTIN_OBJECT_STORE_PRIORITY` (0), `BUILTIN_OBJECT_STORE_CONFIG_EPOCH` (0), `BUILTIN_OBJECT_STORE_GLOBAL_EPOCH` (0), `FileObjectStoreBackend`, `createBuiltinObjectStoreRegistrations`, `createDefaultObjectStoreRegistry`, `FileObjectStoreOptions` and `BuiltinObjectStoreOptions`. `FileObjectStoreBackend` validates every key and prefix (relative segments only, no empty segments or `.`/`..`, no backslashes or control characters, at most 1024 characters; violations answer `400 E_VALIDATION_FAILED`), stages writes through `<target>.partial` plus rename and removes the staging file on failure, walks only the directory named by the listing prefix while filtering by prefix and skipping `.partial` files and non-regular entries, reports write access through `health()` and sums regular non-partial files in `getUsageBytes()`. Its root defaults to `/` so a `file:///var/lib/novadb/archive` location maps to the matching absolute path; `fileRoot` scopes the backend when a deployment or test needs a bounded tree. The memory backend wraps the upstream `InMemoryStorageBackend` (`in-memory`) under `novadb-memory`. Both built-ins register with priority 0 and zero epochs, so any extension backend with a positive priority or epoch wins arbitration, and a custom registry passed to `createNovaServer` replaces them entirely. When `NovaServerOptions.objectStoreRegistry` is omitted, `createNovaServer` builds the default registry so all four built-in `file:///var/lib/novadb/<tier>` tiers resolve and file snapshots work end to end; `s3`, `gs`, `azure` and `x-*` schemes remain fail-closed with `503 E_NO_BACKEND` until an extension or injected registry contributes them. `index.ts` exports the new constants, class, functions and types. Built-in S3/GCS/Azure protocol clients, snapshot compression/encryption and tier migration execution remain open.

The node package now ships an opt-in S3-compatible protocol backend (D-N6ef) in `packages/node/src/http/storage-s3.ts`: constants `S3_DEFAULT_REGION` (`us-east-1`), `S3_DEFAULT_REQUEST_BUDGET` (4), `S3_DEFAULT_REQUEST_TIMEOUT_MS` (30000), `S3_DEFAULT_MAX_ATTEMPTS` (3), `S3_DEFAULT_RETRY_BASE_DELAY_MS` (100), `S3_DEFAULT_RETRY_MAX_DELAY_MS` (5000), `S3_MAX_ATTEMPTS` (8), `S3_MAX_REQUEST_TIMEOUT_MS` (600000), `S3_MAX_RETRY_DELAY_MS` (60000), `S3_MAX_LIST_KEYS` (1000) and `S3_REGISTRATION_NAME` (`novadb-s3`); types `S3Credentials`, `S3CredentialsProvider`, `S3AddressingStyle`, `S3ObjectStoreOptions` and `S3ObjectStoreRegistrationOptions`; the `S3ObjectStoreBackend` class (`name` `s3`), the `S3ObjectStoreError` class exposing `status` and `code`, and `createS3ObjectStoreRegistration`. Options cover the bucket, region, endpoint origin, path or virtual-hosted addressing, static or per-attempt provider credentials, request budget, timeout, attempts, retry delays and an optional PEM CA for private HTTPS endpoints; malformed values fail with `400 E_VALIDATION_FAILED`, and keys and prefixes reuse the file backend validation rules. Requests are signed with AWS Signature Version 4 (canonical method, path, sorted query, signed headers, `x-amz-content-sha256` payload hash and `AWS4-HMAC-SHA256` authorization with an optional session token). Uploads stream after SHA-256 hashing a regular file, downloads stage through `<dest>.partial` plus rename and clean up on failure, listings paginate `ListObjectsV2` with continuation tokens, entity decoding, malformed-response and token-loop refusals, deletes treat `404` as idempotent success, `health()` probes the bucket with a single `HEAD`, and `getUsageBytes()` sums listed sizes. Retries cover `408`, `429`, `5xx` and whitelisted transport failures with `Retry-After` or bounded exponential backoff; timeouts map to `ETIMEDOUT` and a semaphore enforces `requestBudget` on in-flight attempts. `createS3ObjectStoreRegistration` defaults to route `novadb-s3` under `@agentix-e/novadb-node` with scheme `s3` and zero priority and epochs; the default registry stays unchanged so `s3` remains fail-closed until a deployment or extension registers the backend. `index.ts` exports the new surface. `packages/node/test/storage-s3.test.ts` adds 9 real tests against an independently written SigV4-verifying HTTPS/HTTP S3-compatible server (option and input validation, upstream storage backend conformance, session-token and signature rejection, XML entity round-trips, virtual-hosted addressing, rotating credential providers, private-CA TLS, health failures, retry/backoff/Retry-After bounds, timeouts, pagination and malformed XML matrices, token loops, concurrency budget and idempotent delete), and `packages/node/test/storage-s3-http.test.ts` adds 2 real HTTP tests covering signed snapshot capture/restore/override/recycle and failure mapping with rollback and retryable recycle; `npm run verify` exits 0 with **1767** tests (1766 pass, one `psql` skip, zero fail), 180/180 files at or above 95 percent on all four dimensions (141 at 100 percent; `storage-s3.ts` 99.79/99.79/100/97.41), lint 427 modules and layout gate 11/0. GCS and Azure protocol backends, multipart upload, snapshot compression/encryption and tier migration execution remain open.

The node package now also ships an opt-in GCS-compatible protocol backend (D-N6eg) in `packages/node/src/http/storage-gcs.ts`: constants `GCS_DEFAULT_ENDPOINT` (`https://storage.googleapis.com`), `GCS_DEFAULT_REQUEST_BUDGET` (4), `GCS_DEFAULT_REQUEST_TIMEOUT_MS` (30000), `GCS_DEFAULT_MAX_ATTEMPTS` (3), `GCS_DEFAULT_RETRY_BASE_DELAY_MS` (100), `GCS_DEFAULT_RETRY_MAX_DELAY_MS` (5000), `GCS_MAX_ATTEMPTS` (8), `GCS_MAX_REQUEST_TIMEOUT_MS` (600000), `GCS_MAX_RETRY_DELAY_MS` (60000), `GCS_MAX_LIST_RESULTS` (1000) and `GCS_REGISTRATION_NAME` (`novadb-gcs`); types `GcsCredentials`, `GcsCredentialsProvider`, `GcsObjectStoreOptions` and `GcsObjectStoreRegistrationOptions`; the `GcsObjectStoreBackend` class (`name` `gcs`), the `GcsObjectStoreError` class exposing `status` and `code`, and `createGcsObjectStoreRegistration`. Options cover the bucket, endpoint origin, static or per-attempt provider bearer credentials, request budget, timeout, attempts, retry delays and an optional PEM CA for private HTTPS endpoints; malformed values fail with `400 E_VALIDATION_FAILED`, and keys and prefixes reuse the file backend validation rules. Every attempt resolves credentials and sends `Authorization: Bearer` through the Google Cloud Storage JSON API: uploads `POST /upload/storage/v1/b/<bucket>/o?uploadType=media&name=...` stream a regular file, downloads `GET /storage/v1/b/<bucket>/o/<encoded key>?alt=media` stage through `<dest>.partial` plus rename and clean up on failure, listings paginate `GET /storage/v1/b/<bucket>/o` with `maxResults=1000`, optional `prefix` and `pageToken`, parse JSON `items` (int64 sizes as decimal strings or numbers) and `nextPageToken`, reject malformed pages as non-retryable `MalformedListResponse` and repeated tokens as `ListPaginationLoop`, deletes treat `404` as idempotent success, `health()` probes bucket metadata with a single `GET` without throwing, and `getUsageBytes()` sums listed sizes. Retries cover `408`, `429`, `5xx` and whitelisted transport failures with `Retry-After` or bounded exponential backoff; timeouts map to `ETIMEDOUT` and a semaphore enforces `requestBudget` on in-flight attempts. `createGcsObjectStoreRegistration` defaults to route `novadb-gcs` under `@agentix-e/novadb-node` with scheme `gs` and zero priority and epochs; the default registry stays unchanged so `gs` remains fail-closed until a deployment or extension registers the backend. `index.ts` exports the new surface. `packages/node/test/storage-gcs.test.ts` adds 9 real tests against an independently written bearer-verifying HTTP/HTTPS GCS-compatible server (option, key, prefix and token validation, registration metadata, upstream storage backend conformance, encoded special-character keys and wrong-token refusals, per-attempt credential rotation and invalid providers, private-CA HTTPS, health failures, retry and error-body matrices, pagination with malformed JSON and token loops, concurrency budget and idempotent delete), and `packages/node/test/storage-gcs-http.test.ts` adds 2 real HTTP tests covering bearer-authorized snapshot capture, restore, override and recycle plus failure mapping with rollback and retryable recycle; `npm run verify` exits 0 with **1778** tests (1777 pass, one `psql` skip, zero fail), 181/181 files at or above 95 percent on all four dimensions (141 at 100 percent; `storage-gcs.ts` 99.77/99.77/100/97.32), lint 431 modules and layout gate 11/0. Azure protocol backends, multipart upload, conditional writes, snapshot compression/encryption and tier migration execution remain open.

The node package now also ships an opt-in Azure Blob-compatible protocol backend (D-N6eh) in `packages/node/src/http/storage-azure.ts`: constants `AZURE_BLOB_ENDPOINT_SUFFIX` (`.blob.core.windows.net`), `AZURE_STORAGE_API_VERSION` (`2021-12-02`), `AZURE_DEFAULT_REQUEST_BUDGET` (4), `AZURE_DEFAULT_REQUEST_TIMEOUT_MS` (30000), `AZURE_DEFAULT_MAX_ATTEMPTS` (3), `AZURE_DEFAULT_RETRY_BASE_DELAY_MS` (100), `AZURE_DEFAULT_RETRY_MAX_DELAY_MS` (5000), `AZURE_MAX_ATTEMPTS` (8), `AZURE_MAX_REQUEST_TIMEOUT_MS` (600000), `AZURE_MAX_RETRY_DELAY_MS` (60000), `AZURE_MAX_LIST_RESULTS` (1000) and `AZURE_REGISTRATION_NAME` (`novadb-azure`); types `AzureCredentials`, `AzureCredentialsProvider`, `AzureObjectStoreOptions` and `AzureObjectStoreRegistrationOptions`; `AzureObjectStoreBackend` (`name` `azure`) implementing the six `IStorageBackend` methods; `AzureObjectStoreError` (`status`, `code`); and `createAzureObjectStoreRegistration` (defaults `name` `novadb-azure`, package `@agentix-e/novadb-node`, scheme `azure`, zero priority and epochs). The backend validates account, container, endpoint, a base64 account key and storage options eagerly, resolves the key for every attempt and sends `x-ms-version: 2021-12-02`, `x-ms-date` and a `SharedKey` HMAC-SHA256 `Authorization` over the method, content headers, sorted `x-ms-*` headers and canonicalized resource. Uploads `PUT` a `BlockBlob`, downloads stream through `.partial` and rename, `list(prefix)` follows `NextMarker` pages of container XML with `comp=list`, `restype=container` and `maxresults=1000` (decoding named and numeric XML entities and rejecting malformed pages with non-retryable `MalformedListResponse` and repeated markers with `ListPaginationLoop`), `delete` treats `404` as idempotent, `health()` sends one container metadata `GET` and `getUsageBytes()` sums listed sizes. Retryable responses (`408`, `429`, `5xx`) and transport failures retry using integer-second `Retry-After` or capped exponential backoff under a hard per-attempt timeout and request semaphore. `index.ts` re-exports the new surface; the default registry leaves `azure` tiers fail-closed with `503 E_NO_BACKEND` until a registration is injected. See `docs/architecture/design-conformance.md` for the D-N6eh record.

Archive snapshots now support optional per-chunk gzip compression and application-layer AES-256-GCM encryption (D-N6ei) through `packages/node/src/http/storage-snapshot-codec.ts`: constants `SNAPSHOT_COMPRESSION_VALUES`, `SNAPSHOT_ENCRYPTION_VALUES`, `DEFAULT_SNAPSHOT_COMPRESSION`, `DEFAULT_SNAPSHOT_ENCRYPTION`, `SNAPSHOT_AES_KEY_BYTES`, `SNAPSHOT_AES_IV_BYTES`, `SNAPSHOT_AES_TAG_BYTES`, `SNAPSHOT_GZIP_LEVEL`, `SNAPSHOT_CODEC_MAX_DOCUMENT_BYTES` and the key, IV and tag patterns; `SnapshotCompression`, `SnapshotEncryption`, `SnapshotCodecOptions`, `SnapshotCodec`, `EncodedSnapshotChunk` and `SnapshotChunkDecodeContext`; `isSnapshotCompression`, `isSnapshotEncryption`, `isSnapshotCodecIv`, `isSnapshotCodecTag`; `parseSnapshotCodecOptions`; and `encodeSnapshotChunk`/`decodeSnapshotChunk`. `createNovaServer(options.snapshotCodec)` validates `compression` (default `identity`), `encryption` (default `none`) and a canonical base64 32-byte `encryptionKey` required exactly when encryption is `aes-256-gcm`. Chunks are compressed first and encrypted second with a fresh 12-byte IV per chunk, a 16-byte authentication tag and the chunk's `snapshotId:index` as additional authenticated data. The snapshot descriptor records `compression` and `encryption`; encrypted chunk records carry `iv` and `tag`; the state schema moves to 2 while schema 1 remains readable; keys are never persisted. Restore verifies stored bytes and digest, then authenticates, decrypts and decompresses from the descriptor, answering `E_SNAPSHOT_KEY_UNAVAILABLE` when an encrypted snapshot meets a server without a key and `E_SNAPSHOT_CORRUPT` on authentication, decompression or decompressed-size failures. The new module is re-exported from `index.ts`; see `docs/architecture/design-conformance.md` for the D-N6ei record.

Archive snapshots now use content-addressed chunk objects, content-defined chunking and parent chains (D-N6ej) through `packages/node/src/http/storage-snapshot-dedup.ts`: constants `SNAPSHOT_CHUNKING_VALUES` (`fixed`, `cdc`), `DEFAULT_SNAPSHOT_CHUNKING` (`cdc`), `SNAPSHOT_CONTENT_KEY_PREFIX` (`objects`), `SNAPSHOT_CDC_MIN_CHUNK_BYTES` (4096), `SNAPSHOT_CDC_MAX_CHUNK_BYTES` (65536), `SNAPSHOT_CDC_MASK` (0x3fff), `SNAPSHOT_CDC_MAX_CHUNKS` (16384), the `SnapshotChunking` type, `isSnapshotChunking`, `chunkSnapshotDocument`, `snapshotContentKey` and `snapshotChunkReferenceKey`. `chunkSnapshotDocument` cuts at deterministic gear rolling-hash boundaries so a local edit keeps surrounding chunk boundaries and unchanged chunks reuse their objects; empty documents produce one empty chunk and every chunk stays within the minimum and maximum bounds. `storage-snapshots.ts` raises `STORAGE_SNAPSHOTS_SCHEMA` to 3 while schemas 1, 2 and 3 remain readable; descriptors add `chunking`, `parentSnapshotId` and `reusedChunks`; `parseSnapshotsCreateBody` accepts optional `chunking` (`fixed` requires `chunks` in 1..64, `cdc` rejects `chunks`, omitted values default to `cdc`) and `parentSnapshotId`; `SnapshotCatalog` adds `allDescriptors`, `hasObject` and `latestActive`. `POST /snapshots` stores each encoded chunk at `<prefix>/objects/<sha256>`, reuses objects already referenced by any catalog record or uploaded earlier in the same request, auto-chains to the latest active snapshot of the same tenant table unless `parentSnapshotId` is explicit or `null`, rejects missing, tombstoned or cross-table parents with `409 E_SNAPSHOT_PARENT_INVALID`, and returns `chunking`, `parentSnapshotId`, `chunks`, `uploadedChunks`, `reusedChunks` and `bytes`; upload rollback deletes only objects uploaded by the failing request. `POST /snapshots/recycle` deletes a content-addressed object only when no retained or still-recorded snapshot references it, deletes each shared object once, and keeps shared objects while any snapshot still points at them. `errors.ts` adds `E_SNAPSHOT_PARENT_INVALID` (409) and `index.ts` re-exports the new surface; see `docs/architecture/design-conformance.md` for the D-N6ej record.

Archive snapshots now expose listing, immutability locks and integrity verification (D-N6ek). `packages/node/src/http/storage-snapshot-lock.ts` adds `SNAPSHOT_LOCK_MAX_SECONDS` (315360000), `SNAPSHOT_LOCK_BODY_KEYS` (`seconds`), `parseSnapshotLockBody`, `nextSnapshotLockUntil` and `isSnapshotLocked`. Locks only ever extend: the effective deadline is the later of the existing lock and `now + seconds`, so a shorter request is an idempotent no-op that reports `extended: false`. `storage-snapshots.ts` raises `STORAGE_SNAPSHOTS_SCHEMA` to 4 while schemas 1 through 4 remain readable, adds `lockedUntil` to descriptors (legacy records default to `null`) and adds `SnapshotCatalog.list(tenant)` and `SnapshotCatalog.lock(tenant, snapshotId, lockedUntil)`. `GET /snapshots` lists the caller tenant's active snapshots in sequence order; `POST /snapshots/{id}/lock` sets or extends the lock; `POST /snapshots/{id}/verify` reads every chunk back, verifies size and SHA-256, decodes the codec, parses the document and checks identity and key schema without mutating live data; `DELETE /snapshots/{id}` answers `409 E_SNAPSHOT_LOCKED` while the lock is active. Restore and verify share one document loader, so both apply identical corruption, definition and key-availability checks. `errors.ts` adds `E_SNAPSHOT_LOCKED` and `index.ts` re-exports the new surface; see `docs/architecture/design-conformance.md` for the D-N6ek record.

Multipart resumable uploads with checksum verification and ETag conditional writes (D-N6el) are now available under `/admin/storage/uploads` through `packages/node/src/http/storage-uploads.ts`. A session reserves one registered backend key and accepts ordered raw `application/octet-stream` parts under `multipart-uploads/<uploadId>/part-NNNNN`; every part is verified against the required `x-nova-part-sha256` header, stored atomically and recorded in `storage-uploads.json` (schema 1, atomic `0600`), so clients resume by reading `missingParts` from the status view after a restart and identical re-uploads report `stored: false`. Completion requires contiguous parts, re-verifies each staged part, assembles in part order, checks optional declared `bytes` and `sha256`, and enforces strong ETag preconditions where the ETag of stored bytes is `"<sha256>"`: `ifNoneMatch` requires an absent target and `ifMatch` requires a present target with the same ETag, computing the current target ETag by hashing existing content; mismatches answer `412 E_PRECONDITION_FAILED` with `currentEtag`. Conditional checks and the final upload are serialized per backend key inside one process; cross-process atomic conditional writes depend on backend support the six-method storage interface does not expose and are not claimed. Sessions expire after `storageUploads.sessionTtlMs` (default 24 hours) and answer `410 E_UPLOAD_EXPIRED` while abort and recycle still delete their staged parts; cleanup failures keep sessions for retry. `errors.ts` registers the upload error family and `index.ts` re-exports the module; see `docs/architecture/design-conformance.md` for the D-N6el record.

Scheduled snapshot capture, retention-policy scheduling and point-in-time recovery (D-N6em) are now available through `storage-snapshot-schedules.ts` and `storage-snapshot-pitr.ts`. A schedule binds one tenant table to an `intervalSeconds` (1..31536000) and a retention policy `{ keepLast: 1..256, maxAgeSeconds?: 1..315360000 }`; schedules persist in `snapshot-schedules.json` (schema 1, atomic `0600`, at most 64) and are driven by a serialized tick queue plus an optional background timer (`snapshotSchedules.autoTickMs`, default 30 seconds, `null` disables; `POST /snapshots/schedules/tick` always runs due schedules for the caller tenant, while the timer runs all tenants). A due schedule captures a snapshot at the applied LSN on the shared capture path, then tombstones snapshots outside the policy: the newest `keepLast` active snapshots are always retained, older snapshots are retained while younger than `maxAgeSeconds` (or always when the bound is absent), active immutability locks are never overridden and are reported in `skippedLocked`, and tombstoned snapshots still await the existing `POST /snapshots/recycle` pass for physical object deletion. Failed captures record `lastStatus: failed`, `lastError` and advance `nextRunAt` one interval past the attempt like successful captures, without catch-up loops. `POST /snapshots/retention` applies a policy on demand to an existing table. `POST /snapshots/{id}/restore` accepts an optional `{ targetLsn }` between the snapshot LSN and the applied LSN: WAL `PUT_ITEM` and `DELETE_ITEM` mutations for that tenant table in `(snapshotLsn, targetLsn]` are replayed onto the snapshot rows in log order, ignoring other tenants, tables and mutation kinds, and the reconstructed rows are applied through the existing restore write path; malformed bodies answer `400 E_VALIDATION_FAILED`, out-of-range targets `409 E_SNAPSHOT_PITR_TARGET_INVALID`, and unreadable or corrupt WAL `502 E_SNAPSHOT_READ_FAILED`. The restore response always includes `targetLsn` (the snapshot LSN for a verbatim restore) and `replayedRecords`. Point-in-time replay reads the full WAL file and filters by LSN, and time-stamped targets are not claimed because WAL records carry no wall-clock field; schedules live in one node's `dataDir` and are not coordinated across nodes. See `docs/architecture/design-conformance.md` for the D-N6em record.

Snapshot operation approval gates (D-N6en) are now available through `storage-snapshot-approvals.ts`. `createNovaServer` accepts `snapshotApprovals` with `operations` (any of `restore`, `delete`, `recycle`; empty by default so existing deployments are unchanged), `ttlMs` (1000..2592000000, default 86_400_000, `null` disables expiry), `approvers` (non-empty actor allowlist), `forbidSelfApproval` and an injectable `now` clock. For each gated operation the request is still validated first (closed body, active snapshot, immutable lock state, point-in-time target bounds), then recorded as a pending approval and answered `202` with `{ approval }` instead of executing. Approvals persist in `dataDir/snapshot-approvals.json` (schema 1, atomic `0600`, at most 128 records, oldest settled or expired record evicted when full, all-pending full catalogs answering `409 E_SNAPSHOT_APPROVAL_LIMIT`); each record carries `approvalId` (`a<number>`), `tenant`, `operation`, `snapshotId`, `targetLsn`, a SHA-256 `requestDigest` over those request parameters, `requestedBy`, `state`, `createdAt`, `expiresAt`, `decidedAt`, `decidedBy`, `reason`, `error` and `result`. `GET /snapshots/approvals` (optional `state` in `all`, `pending`, `completed`, `failed`, `rejected`, `expired` and `limit` in 1..128, returning the most recent N records in identifier order) and `GET /snapshots/approvals/{id}` are tenant-scoped; `POST /snapshots/approvals/{id}/approve` and `.../reject` accept an empty body or `{ reason }` (1..512 characters) and require a pending record, enforce the approver allowlist and self-approval ban (`403 E_SNAPSHOT_APPROVAL_FORBIDDEN`), and settle exactly once (`409 E_SNAPSHOT_APPROVAL_STATE`). Approval executes the original restore, delete or recycle once inside a serialized queue and always answers `200` with the closed record: `completed` with the operation result, or `failed` with the normalized `{ code, message }` failure (for example `E_SNAPSHOT_READ_FAILED` for corrupt WAL or `E_SNAPSHOT_LOCKED` for a lock acquired after the request); rejection records `rejected`. Expiry is derived lazily from `expiresAt` and never rewrites the ledger; corrupt state is refused at construction (`500 E_SNAPSHOT_APPROVAL_STORE_CORRUPT`) and write failures roll back the in-memory change (`500 E_SNAPSHOT_APPROVAL_STORE_FAILED`). Approvals are local to one node's `dataDir`, only gate the restore, delete and recycle routes (schedules, retention, capture, lock and verify are not gated), and the queue is in-process rather than cross-node. See `docs/architecture/design-conformance.md` for the D-N6en record.

The Workbench reference page now includes a Storage panel (D-N6eo) that observes snapshot storage for the selected tenant and acts on pending snapshot approvals. On page load and on refresh it reads `GET /snapshots`, `GET /snapshots/schedules`, `GET /snapshots/approvals?limit=50` and `GET /admin/storage/backends` with the `x-nova-tenant` header and shows a summary (active snapshots with total bytes, schedules, pending and total approvals, backends), an active snapshots table (identifier, table, LSN, bytes, chunks, compression, encryption, creation time, lock expiry), a retention schedules table (identifier, table, interval, keepLast, maxAgeSeconds, next run, last status), a storage backends table (name, package, schemes, priority) and an operation approvals list covering every state. Pending approvals offer Approve and Reject buttons that post to the existing `POST /snapshots/approvals/{id}/approve` or `/reject` routes with an optional reason (512 character limit) and an optional approver principal sent as `x-nova-principal`; approval runs the gated restore, delete or recycle through the node's serialized approval queue, so a rejected delete leaves the snapshot active and an approved delete moves it out of the active snapshot table. Failures surface the problem code and detail in a `role="alert"` region without discarding the last rendered data. The panel is read-and-decide only: snapshot capture, restore, schedule creation, locking and retention stay on their REST routes, updates are manual rather than streamed and the page remains English-only. See `docs/architecture/design-conformance.md` for the D-N6eo record.

The Workbench Storage panel also drives snapshot operations (D-N6ep). A `Run storage action` form posts the public snapshot routes: `capture` reads `GET /tables/{table}` for the applied LSN and then `POST /snapshots` with `{table, lsn, chunks: 1}`; `restore` posts `{}` or `{targetLsn}` to `POST /snapshots/{id}/restore`; `lock` posts `{seconds}` to `POST /snapshots/{id}/lock`; `create-schedule` posts `{table, intervalSeconds, retention}` to `POST /snapshots/schedules`; `apply-retention` posts `{table, retention}` to `POST /snapshots/retention`; `tick-schedules` and `recycle` post empty bodies to `POST /snapshots/schedules/tick` and `POST /snapshots/recycle`. Client-side checks reject empty table or snapshot fields and non-integer numbers before any request, and server errors surface in the alert region. Operations gated by `snapshotApprovals` answer `202` and the panel reports `Approval requested: <id>.` while reloading the approvals list; an approval state selector reloads `GET /snapshots/approvals?state=<state>&limit=50` with `all`, `pending`, `completed`, `failed`, `rejected` or `expired`.
Snapshot approvals now support a multi-approver quorum and signed webhook notifications (D-N6eq). Configure `snapshotApprovals.requiredApprovals` (1..8, default 1) so a gated restore, delete or recycle stays `pending` while distinct allowed approvers cast partial votes through `POST /snapshots/approvals/:id/approve`: a partial vote answers `200` with the still-pending record (its `votes` carry `principal`, `reason` and `decidedAt`) and event `voted`, a second vote by the same actor answers `409 E_SNAPSHOT_APPROVAL_STATE` before any side effect, and the vote that reaches the quorum executes the operation and settles the record (`completed` or `failed`) in the same atomic ledger write. A rejection settles immediately and keeps the votes already cast. The ledger schema is 2 and still reads schema 1 documents, upgrading them in memory. Setting `snapshotApprovals.notify` to `{url, secret?, timeoutMs?, maxAttempts?}` mirrors `requested`, `voted`, `completed`, `failed` and `rejected` events as canonical JSON `{schema: 1, event, approval}` with `x-nova-event`, `x-nova-delivery` and optional `x-nova-signature: sha256=<hmac>` headers; delivery retries up to `maxAttempts` and never changes the recorded outcome, and every gated or decision response carries `results.notification` (`null` when unconfigured). The Workbench Storage panel shows quorum progress per approval and reports partial votes as `Approval recorded: <id> (<votes> of <required> approvals).`

Snapshot approvals can be swept, reminded and searched (D-N6er). The ledger schema is 3 and still reads schema 1 and 2 documents: schema 3 persists `expired` records and a `remindedAt` timestamp (`null` for legacy records), accepts `expired` only in schema 3 and requires an expired record to carry `expiresAt` with no decision, error or result and votes below quorum. `snapshotApprovals.remindBeforeMs` (`null` or 1000..604800000 ms, requires a bounded `ttlMs` and must not exceed it) arms one-time reminders. `SnapshotApprovalCatalog.sweep(tenant)` transitions every pending approval of one tenant past `expiresAt` to a persisted `expired` state, stamps pending approvals that entered the reminder window with `remindedAt` once, and writes both in one atomic ledger write (rolling back on write failure); nothing is written when no record transitions. `POST /snapshots/approvals/sweep` accepts an empty body, runs inside the serialized approval queue, answers `200 {expired, reminders, notifications}` with identifier lists and mirrors `expired` and `reminder` webhook events. `GET /snapshots/approvals` accepts `operation` (`restore`, `delete`, `recycle`), `q` (1..128 characters, case-insensitive substring over approval id, operation, snapshot, requester, decider, reason and votes) and `before` (approval identifier cursor) in addition to `state` and `limit`, and answers `{approvals, nextBefore}` where `nextBefore` is the cursor for the next older page or `null`. The Workbench Storage panel adds an approval operation selector, an approval search field, a `Sweep approvals` button and a `Load older approvals` button that prepends the next older page.

Snapshot approval notifications can now be queued in a durable outbox with retry schedules and dead-letter replay (D-N6es). `packages/node/src/http/storage-snapshot-approval-outbox.ts` stores deliveries in `dataDir/snapshot-approval-outbox.json` (schema 1, atomic mode `0600`, at most 256 entries, oldest entry evicted at capacity). Each entry keeps `deliveryId` (`d<number>`), `tenant`, `approvalId`, `event`, the SHA-256 `digest` and the exact canonical `body`, `state` in `pending`, `delivered` or `dead`, `attempts`, `createdAt`, `nextAttemptAt`, `lastAttemptAt`, `lastStatus`, `lastError` and `deliveredAt`. Configuring `snapshotApprovals.outbox` (`maxAttempts` 1..10 default 5, `retryBaseMs` 10..300000 default 1000, `retryMaxDelayMs` in `[retryBaseMs, 3600000]` default 60000) alongside `snapshotApprovals.notify` persists every approval event before its first attempt; a failed attempt schedules `now + min(retryMaxDelayMs, retryBaseMs * 2^(attempts-1))` and the entry becomes `dead` once its attempt budget is spent. `GET /snapshots/approvals/outbox` lists deliveries of the caller tenant (`state` in `all`, `pending`, `delivered`, `dead`; `limit` 1..256; `before` delivery cursor) and reports `nextBefore`; `POST /snapshots/approvals/outbox/flush` runs one delivery attempt for each due pending entry of the tenant and answers `{attempted, delivered, retried, dead}`; `POST /snapshots/approvals/outbox/:id/replay` re-arms a `dead` or `delivered` entry with a fresh attempt budget and delivers it once, answering `409 E_SNAPSHOT_APPROVAL_OUTBOX_STATE` while the entry is pending. Retries and replays reuse the stored body and digest, so `x-nova-delivery` stays stable for receiver-side deduplication; outbox write failures surface in the immediate notification without changing the approval outcome; a corrupt outbox file fails startup with `500 E_SNAPSHOT_APPROVAL_OUTBOX_STORE_CORRUPT` and a failed write answers `500 E_SNAPSHOT_APPROVAL_OUTBOX_STORE_FAILED` with the change rolled back. Retries are driven by explicit flush; there is still no background retry timer and no per-tenant webhook endpoints. See `docs/architecture/design-conformance.md` for the D-N6es record.


Snapshot approval outbox deliveries can now be flushed automatically with jittered retry delays and observable scheduler status (D-N6et). `snapshotApprovals.outbox` accepts `autoFlushMs` (`null` or 50..3600000, default `null`) and `retryJitterPercent` (0..50, default 0); when both `notify` and `outbox` are configured and `autoFlushMs` is set, the server runs an unref'ed interval that flushes every tenant's due pending deliveries through the approval serial queue. A failed attempt now schedules `min(retryMaxDelayMs, baseDelay + floor(baseDelay * retryJitterPercent * sample / 100))` where `baseDelay = min(retryMaxDelayMs, retryBaseMs * 2^(attempts-1))` and `sample` comes from the injectable `random` source (default `Math.random`, validated to be finite and in `[0, 1)`); a zero jitter ratio never touches the random source. `SnapshotApprovalOutbox.dueAll()` returns due pending entries of every tenant in delivery-id order and `flushDueSnapshotApprovalOutbox` drains them returning `{attempted, delivered, retried, dead}`. `GET /snapshots/approvals/outbox/scheduler` reports `{autoFlushMs, runs, lastRunAt, lastResult, lastError}` and stays inert (`null` values, zero runs) without an outbox runtime; manual flush, replay, sweep, approve, reject and approval admission share the serial approval queue so an automatic flush cannot race a decision. The Workbench Approval deliveries panel shows `#storage-outbox-scheduler` (`Auto flush: disabled.` or `Auto flush: every <ms> ms | runs <n> | last <iso> | <d> delivered, <r> retried, <x> dead` plus an error suffix). Per-tenant webhook endpoints, inbound callback verification and delivery deadlines remain open. See `docs/architecture/design-conformance.md` for the D-N6et record.

Approval webhook notifications can be routed to several event-filtered endpoints whose failures trip per-endpoint circuit breakers (D-N6eu). `snapshotApprovals.notify` accepts either the single-endpoint `{url, secret}` form or `endpoints`: 1..8 objects with unique lowercase-slug `id` (pattern `^[a-z][a-z0-9-]{0,31}$`), `url`, optional `secret`, optional `events` subset (non-empty, no duplicates) and optional `timeoutMs` inheriting the top-level timeout; top-level `url` and `secret` must not be combined with `endpoints`, a single-endpoint configuration resolves to `endpoints: [{id: "default", ...}]` carrying every event, and the resolved primary fields mirror `endpoints[0]`. Every approval event is queued once per subscribed endpoint with its own `endpointId`, and an event nobody subscribes to queues nothing. The outbox document is schema 2 (schema 1 files still load, their entries default to endpoint `default`, and they are rewritten as schema 2 on the next mutation) and persists endpoint circuit breakers `breakers: [{endpointId, consecutiveFailures, openUntil}]`. `snapshotApprovals.outbox` gains `breakerFailureThreshold` (1..10, default 3) and `breakerCooldownMs` (100..3600000, default 30000): a failed attempt increments the endpoint's consecutive failures, opens the breaker (`openUntil = now + breakerCooldownMs`) once the threshold is reached, reopens it after a failed probe and clears it on any successful attempt; `SnapshotApprovalOutbox.endpointState(id)`, `isBlocked(id)` and `breakers()` expose the state. Deliveries, automatic flushes and manual flushes skip entries whose endpoint breaker is open or whose endpoint is no longer configured without spending attempts, and `replay` refuses such a delivery with `400 E_VALIDATION_FAILED`. `GET /snapshots/approvals/outbox/scheduler` now also reports `breakers`: one `{endpointId, consecutiveFailures, openUntil, blocked}` view per configured endpoint in declaration order and `[]` without an outbox runtime.

Approval outbox attempts are guarded by process-local in-flight claims and expose tenant delivery metrics (D-N6ev). `SnapshotApprovalOutbox.claim(tenant, deliveryId)` reserves a pending delivery whose `nextAttemptAt` is due and returns its current entry, or `null` when the delivery is missing for the tenant, settled, already claimed or not yet due; `release(deliveryId)` clears the claim, `inFlight()` lists claimed identifiers in identifier order, and every immediate notification, replay and flush holds a claim around its webhook attempt and releases it in `finally`. Overlapping flushes therefore never send the same pending delivery twice, and a flush holding a stale due snapshot skips an entry whose retry another flush already moved into the future. `metrics(tenant)` reports `{total, pending, delivered, dead, due, inFlight, latency, oldestPendingAgeMs}` at the current clock instant, with `latency: {minMs, maxMs, averageMs}` over delivered entries (`null` without deliveries) and `averageMs` rounded; `EMPTY_SNAPSHOT_APPROVAL_OUTBOX_METRICS` is the zero shape returned for unknown tenants. `GET /snapshots/approvals/outbox/metrics` serves the tenant-scoped metrics (empty metrics when no outbox runtime exists), `GET /snapshots/approvals/outbox/scheduler` also reports `running` and `inFlight`, and the automatic flush timer skips a tick while the previous scheduled flush is still running so slow endpoints never accumulate a run backlog. The Workbench Approval deliveries panel renders the metrics as `#storage-outbox-metrics` (`Metrics: unavailable.` or `Metrics: <n> pending, <n> due, <n> in flight, <n> delivered, <n> dead` with optional latency and oldest-pending suffixes).

Approval webhook delivery is decoupled from the approval ledger lock, bounded per endpoint and leased per in-flight claim (D-N6ew). Approval events are queued durably inside the ledger serialization so event order matches ledger order, while every webhook attempt runs after the lock is released; a slow or saturated endpoint therefore never blocks other approval decisions, sweeps, flushes or replays. `snapshotApprovals.notify.maxConcurrent` (default 4, range 1..32) sets the default concurrent in-flight delivery budget per endpoint and `endpoints[].maxConcurrent` overrides it per endpoint; `snapshotApprovals.outbox.claimLeaseMs` (default 60000 ms, range 1000..3600000) bounds how long an abandoned claim can block a delivery. `SnapshotApprovalOutbox.claim(tenant, deliveryId, maxConcurrent)` refuses a delivery once its endpoint already holds that many active claims and records a lease that expires after `claimLeaseMs`; expired claims are pruned on every read and `inFlightForEndpoint(endpointId)` reports one endpoint's active claims. `enqueueSnapshotApprovalEventToEndpoints` persists one delivery per subscribed endpoint without sending, and `attemptSnapshotApprovalDelivery` performs one attempt that keeps the entry pending with `attempts: 0` when the endpoint circuit is open, the endpoint is at its concurrency limit or the delivery is already in flight. `GET /snapshots/approvals/outbox/scheduler` reports `concurrency`: one `{endpointId, maxConcurrent, inFlight}` entry per configured endpoint (`[]` without an outbox runtime), and the Workbench shows it as `#storage-outbox-concurrency`.

Approve and reject decisions can require signed inbound callbacks (D-N6ex). When `snapshotApprovals.callback` is configured with a shared `secret` (16..256 characters) and an optional `maxSkewMs` (default 300000, range 1000..3600000), `POST /snapshots/approvals/:id/approve` and `POST /snapshots/approvals/:id/reject` require `x-nova-callback-timestamp` (epoch milliseconds) and `x-nova-callback-signature` (`sha256=<hex>` HMAC-SHA256 over the canonical JSON of `{action, approvalId, principal, reason, tenant, timestamp}`); verification runs before the approval lock and before any ledger lookup, so an unsigned request never reveals whether an approval exists. A missing or malformed header answers `401 E_SNAPSHOT_APPROVAL_CALLBACK_INVALID`, a timestamp outside the skew window answers `401 E_SNAPSHOT_APPROVAL_CALLBACK_EXPIRED`, and a mismatching signature answers `401 E_SNAPSHOT_APPROVAL_CALLBACK_INVALID`. `signSnapshotApprovalCallback` is exported for callback senders, `GET /snapshots/approvals/callback` reports `{enabled, maxSkewMs}`, and the Workbench shows it as `#storage-approval-callback`. Without a configured callback the decision routes keep their original behavior.

Approval deliveries can carry priorities and expire before they are sent (D-N6ey). `snapshotApprovals.outbox.deliveryTtlMs` (null or an integer in 1000..86400000, default null) sets a deadline for every new delivery and `snapshotApprovals.outbox.eventPriorities` maps any of the seven approval notify events to `low`, `normal` (default) or `high`; the resolved policy is reported by `GET /snapshots/approvals/outbox/policy` as `{enabled, deliveryTtlMs, eventPriorities}`. Outbox entries now store `priority`, `expiresAt` and `expiredAt` in schema 3 (schemas 1 and 2 still load with defaults), and a pending entry whose `expiresAt` has passed moves to the terminal `expired` state before any read, claim, attempt, replay or metrics call, persisted once and rolled back if the write fails; `expired` entries are never sent, report `attempts: 0` with `delivery <id> expired`, count in `metrics.total`, and can be re-armed with `replay` using a fresh TTL. Due deliveries are worked in `high`, `normal`, `low` order and then by delivery sequence, the outbox list accepts a `priority` filter, and the Workbench shows the policy as `#storage-outbox-policy` plus the `expired` state and expired metrics.
Inbound approval callbacks support key rotation and nonce replay protection (D-N6ez). `snapshotApprovals.callback` accepts `keyId` (`[A-Za-z0-9._-]{1,64}`), up to eight unique `previousKeys` (`{keyId, secret}` with 16..256 character secrets) and `nonceTtlMs` (`null` disables replay protection, otherwise an integer in 1000..86400000). A request may carry `x-nova-callback-key-id` to select the primary key (when it matches `keyId`) or a rotated-out key; an unknown or malformed id answers `401 E_SNAPSHOT_APPROVAL_CALLBACK_INVALID`, while a missing id verifies against the primary secret with the legacy canonical payload. `x-nova-callback-nonce` (8..128 characters `[A-Za-z0-9._-]`) is required when `nonceTtlMs` is set and is included, together with a supplied key id, in the signed canonical JSON so it cannot be stripped or altered. `SnapshotApprovalCallbackVerifier` runs the signature check and then consumes the nonce in a per-process cache bounded to 10000 entries (expired entries pruned on each callback, earliest-expiring entry evicted when full, entries scoped by key id); a second use within `nonceTtlMs` answers `409 E_SNAPSHOT_APPROVAL_CALLBACK_REPLAYED` and the nonce becomes reusable after the window. `GET /snapshots/approvals/callback` reports `{enabled, maxSkewMs, keyId, previousKeyIds, nonceTtlMs}` (all null or empty when disabled), and the Workbench appends `key <id>`, `previous keys <ids>` and `nonce ttl <ms> ms` to `Callback verification: enabled (max skew <ms> ms).` when configured.

Storage operations now stream a live per-tenant activity feed and the Workbench shows it as a storage activity timeline (D-N7m). `packages/node/src/http/storage-events.ts` adds `StorageEventLog`, a per-tenant bounded activity log (default capacity 256, up to 4096) with monotonic `storage-<n>` event ids, `parseStorageEventStreamRequest`, `pipeStorageEventStream`, constants for the stream bounds and the closed 23-type `STORAGE_EVENT_TYPES` set (`snapshot.created|verified|locked|restored|deleted|recycled`, `retention.applied`, `schedule.created|deleted|ticked|ran`, `approval.requested|voted|approved|rejected|failed|swept`, `outbox.flushed|replayed`, `upload.created|completed|aborted|recycled`); events carry `{eventId, sequence, type, tenant, at, subjectId, summary}` and never include table data or secrets. `packages/node/src/http/server.ts` records an event after each storage state transition (snapshot capture, verify, lock, restore, delete and recycle; retention application; schedule creation, deletion, tick and run outcome; approval request, vote, decision, execution failure and sweep; outbox flush and replay; upload creation, completion, abort and recycle) and adds `GET /snapshots/events`: a Server-Sent Events stream with query bounds `limit` (1..200, default 50 recent records), `heartbeatMs` (100..60000, default 15000), `timeoutMs` (0 to stay open or 1000..600000), `maxEvents` (1..1000, default 500), and `Last-Event-ID: storage-<n>` replay of every retained record after the marker (400 `E_VALIDATION_FAILED` for a malformed marker, 409 `E_RESUME_UNAVAILABLE` with `{lastEventId, latestSequence, oldestSequence}` for a future or evicted marker). Frames use `id: storage-<n>`, `event: storage` and JSON data, keep-alive comments are written every `heartbeatMs`, and the stream closes with `event: closed` and `{reason: "max_events"|"timeout"}` when a bound is reached. Sequences and retention windows are per tenant, so one tenant's event ids do not disclose another tenant's activity. The Workbench adds a Storage activity section (`#storage-live` toggle, `#storage-live-status` status, `#storage-activity` list) that opens the stream automatically for the selected tenant, prepends up to 50 events, silently refreshes the storage panel on a 120 ms debounce without replacing action status text, retains its `Last-Event-ID` across pause/resume, resets the timeline and marker when the tenant changes, and ignores malformed frames. The activity log is in-process and volatile; it survives neither restart nor cluster replication.
The storage activity journal is now durable, filterable and exportable (D-N7n). `StorageEventLog` accepts an optional `file` path, loads a schema 1 document (`{schema: 1, tenants: {<tenant>: {latest, events}}}`) when present, validates every tenant, event, sequence and latest invariant and refuses malformed documents with `E_STORAGE_EVENT_LOG_CORRUPT` (I/O failures answer `E_STORAGE_EVENT_LOG_FAILED`). Each append is persisted atomically by writing `${file}.${pid}.tmp` with mode `0600` and renaming it into place; if that write fails the in-memory append (including any evicted record and the sequence increment) is rolled back before the error is raised, so memory, disk and subscribers stay consistent. The node stores the journal at `join(config.dataDir, STORAGE_EVENTS_FILE)` so per-tenant sequences and windows survive restarts; `storageEvents.capacity` configures the per-tenant window from 1 through 4096. `GET /snapshots/events` accepts a comma-separated `type` filter (`parseStorageEventTypeFilter`) applied to replay and live delivery; duplicated types collapse and an empty or unknown type answers 400 `E_VALIDATION_FAILED`. `GET /snapshots/events/history` accepts `limit` (1..200, default 50), `type`, `before: storage-<n>` (exclusive upper cursor) and `format=json|ndjson`: JSON returns `{events, latestSequence, oldestSequence, nextBefore}` oldest first with `nextBefore` naming the cursor for the next older matching page, while NDJSON streams one event per line as `application/x-ndjson` with a `content-disposition` attachment header and `x-nova-storage-next-before` when more matching records remain. `StorageEventLog.history` exposes the same pagination in process. Workbench adds an activity type selector (all 23 types), a filtered history merge that deduplicates by event id and keeps the 50 newest matches, and an export button that downloads filtered records as NDJSON.
Storage activity history now supports forward cursors, time-range filters, age retention and streaming full exports (D-N7o). `GET /snapshots/events/history` accepts `after: storage-<n>` as an exclusive lower cursor (mutually exclusive with `before`, malformed values answer 400): forward pages are oldest first, set `nextAfter` to the last returned id while newer matches remain, return an empty page when the cursor is at or beyond `latestSequence`, and answer 409 `E_RESUME_UNAVAILABLE` with `{lastEventId, latestSequence, oldestSequence}` when the cursor fell behind the retained window (including a window emptied by age retention). NDJSON history responses mirror this with `x-nova-storage-next-after`. `from` and `to` accept inclusive ISO-8601 timestamps on `GET /snapshots/events` (replay and live frames), `/snapshots/events/history` and the new `GET /snapshots/events/export`; malformed values, numeric epochs and `from > to` answer 400. `StorageEventLog` accepts `maxAgeMs` (1000..31536000000): records whose timestamp is at or before `now - maxAgeMs` are pruned across every tenant on the next append, on an explicit `prune()` call (which persists and returns the removed count) and in memory when a persisted journal loads. A failed persist rolls both the append and the pruned windows back, `latestSequence` never moves backwards and an age-emptied window rejects stale cursors instead of silently skipping activity. `GET /snapshots/events/export` accepts `type`, `from`, `to`, `after` and `before` (which may be combined to export a sequence range) and streams every retained matching record as `application/x-ndjson; charset=utf-8` in chunks of `STORAGE_EVENT_EXPORT_BATCH_SIZE` (64), waiting for `drain` when the socket buffer is full and stopping without `end()` on early close; it sets `content-disposition: attachment; filename="storage-events.ndjson"`, `cache-control: no-store` and `x-nova-storage-exported`. The node reads `limits.storageEventCapacity` (default 256, 1..4096) and `limits.storageEventMaxAgeMs` (default 0 = disabled, otherwise 1000..31536000000), with `storageEvents.capacity`/`storageEvents.maxAgeMs` server options taking precedence. Workbench exports through the streaming endpoint and reports the downloaded count. The journal remains single-node and un-replicated, has no cross-process writer lock and prunes only on append, explicit `prune()` or load (there is no background timer).

Storage activity streams now accept a node-level default for the queue byte bound and expose metrics in the Prometheus text exposition format (D-N7t). `packages/node/src/config.ts` and `packages/specs/src/core/config.ts` add `limits.storageEventStreamQueueMaxBytes` (default `0`; `0` keeps only the frame-count bound, otherwise 256..`MAX_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES` 4194304; invalid values raise `ConfigError`), and the server accepts the matching `storageEvents.queueMaxBytes` option, validated by `validateStorageEventStreamQueueMaxBytes` at construction (`E_VALIDATION_FAILED`). `parseStorageEventStreamRequest` takes an optional `StorageEventStreamRequestDefaults` third argument; when the request omits `queueMaxBytes` the validated default applies, while an explicit query value still wins and `queueMaxBytes=0` disables the byte bound. `GET /snapshots/events/metrics` now accepts `format=json` (the default, returning the existing envelope) or `format=prometheus`, which returns Prometheus text exposition format `0.0.4` (`text/plain; version=0.0.4; charset=utf-8`) rendered by `formatStorageEventMetricsPrometheus` with the names `novadb_storage_event_streams_opened_total`, `novadb_storage_event_streams_active` (gauge), `novadb_storage_event_streams_closed_total{reason="max_events|timeout|slow_consumer|disconnect"}`, `novadb_storage_event_stream_dropped_frames_total` and `novadb_storage_event_stream_dropped_bytes_total`; every close reason is always emitted. Other formats, empty values and unknown query parameters answer 400 `E_VALIDATION_FAILED`. `index.ts` re-exports the new constants, functions and types. The journal remains single-node, un-replicated and without a cross-process writer lock.
Snapshot schedule retry policies now support jitter and non-retryable error classification (D-N12c). The schedule state document advances to schema 11 (readable schemas `1` through `11`; older documents load with `jitterPercent: 0`, `nonRetryableErrorCodes: []` and `retrySuppressed: false` and migrate on the next write). A policy gains `jitterPercent` (integer 0..50, default 0) and `nonRetryableErrorCodes` (sorted unique list of at most 32 codes matching `/^[A-Z][A-Z0-9_]{2,63}$/`, default empty). The retry delay is `min(maxDelaySeconds * 1000, baseDelay + floor(baseDelay * jitterPercent * sample / 100))` with `baseDelay = min(maxDelaySeconds * 1000, baseDelaySeconds * 1000 * 2^(attempt - 1))`; `sample` comes from an injectable `random` source (`SnapshotSchedulesOptions.random` for the server, `SnapshotScheduleCatalogOptions.random` for the catalog, default `Math.random`), a zero-jitter policy never samples the source, and out-of-range or throwing sources are refused with 400 `E_VALIDATION_FAILED`. Failure classification reads the code before the first `:`: explicit `nonRetryableErrorCodes` win, otherwise the product error catalog's `retryable` flag decides through `isRetryableNovaErrorCode`, and unknown or unprefixed failures remain retryable. A failed job records `retrySuppressed` (never together with `retryCancelledAt`) and run results expose it; suppressed failures get no `nextRetryAt` yet remain manually retryable. Editing a policy retimes pending retries with the new jitter, suppresses pending retries the new policy classifies non-retryable, and marks never-pending failed jobs suppressed when the new policy classifies them non-retryable; suppressed, cancelled, retried-parent and captured jobs never revive. Workbench creation exposes `Retry jitter percent` and `Non-retryable error codes` and job rows mark suppressed failures with `non-retryable`.

Snapshot schedule misfire policies now support full grid catch-up and missed-run threshold auto-pause (D-N12d). The schedule state document advances to schema 12 (readable schemas `1` through `12`; older documents load with `missedRunThreshold: null`, `pauseReason: 'manual'` when paused, `scheduledFor = startedAt` for schedule/catchup jobs and `null` for manual/retry/auto jobs, and migrate on the next write). `misfirePolicy` accepts `skip`, `fire-once` and `catchup` (default `skip`); `catchup` backfills overdue grid points one job per grid point from the oldest unrun point, capped at 10 runs per tick (`MAX_SNAPSHOT_SCHEDULE_CATCHUP_RUNS`) so long outages drain across ticks. Jobs gain `scheduledFor` (the due grid instant for `schedule`/`catchup` jobs, `null` otherwise, bounded by `createdAt <= scheduledFor <= startedAt`) and the trigger set extends with `catchup`; a catchup job moves `nextRunAt` to its grid instant plus one interval. `missedRunThreshold` (`null` or integer `>= 1`, default `null`) suspends the schedule in the same write once cumulative misses reach it (`paused: true`, `pauseReason: 'missed-run-threshold'`); `pause()` keeps an automatic reason, and `resume()` clears the reason and resets `missedRunCount` and `lastMissedAt` while preserving the existing re-anchor rule. Schema 12 permits a lagging cursor (`nextRunAt <= lastRunAt`) only under `catchup`; leaving `catchup` for `skip`/`fire-once` re-anchors `nextRunAt` to `now + interval`. Ticks that encounter overdue `catchup` schedules record `schedule.run_missed` with the backfill count, backfill at most 10 grid points (grid points still inside `startingDeadlineSeconds` are on time), auto-pause `fire-once`/`catchup` schedules that reach the threshold before the late run starts, and reuse `schedule.paused`/`schedule.run_skipped` so the event closed set stays at 31 types. Workbench exposes `Misfire policy`, `Starting deadline seconds` and `Missed run threshold` in the creation form, renders a `Threshold` column with `paused (<reason>)` or `active` state, and appends ` | for <scheduledFor>` to scheduled/catchup job rows.

Cancellation reasons and run metrics are now first-class on the schedule surfaces (D-N12i). The schedule document schema is 13: `SnapshotScheduleJob.retryCancelledReason` stores why a pending retry was cancelled, `DELETE /snapshots/schedules/:id/jobs/:jobId/retry?reason=` passes an optional bounded reason (<= 200 characters) that reaches the job, the `schedule.retry_cancelled` event summary and the response, and retry-policy edits stamp `SNAPSHOT_SCHEDULE_POLICY_CANCEL_REASON` on retired retries. The run ledger schema is 2: terminal records carry a bounded `reason` set to one of the exported server constants (replaced, lease lost, schedule removed, captured failure code or abandoned), `captured` completions reject reasons and schema 1 documents load with `null` reasons before being rewritten as schema 2. `SnapshotScheduleRunLedger.summary(tenant, { scheduleId })` aggregates status counts, unsuccessful totals, per-schedule rows, reason frequencies and captured wall time, and `GET /snapshots/schedules/runs/summary?scheduleId=` exposes it over HTTP. Workbench shows the summary in `#storage-schedule-runs-status` and appends the cancellation reason to job timeline entries.

Durable snapshot schedule run state now survives crashes through a run ledger (D-N12h). `packages/node/src/http/snapshot-schedule-run-ledger.ts` (re-exported from `packages/node/src/index.ts`) provides `SnapshotScheduleRunLedger`, `parseSnapshotScheduleRunLedgerOptions`, `parseSnapshotScheduleRunLedgerQuery` and the run ledger constants and types. Every schedule run opens a `running` record before the capture starts and closes it as `captured`, `failed`, `replaced` or `lease_lost` carrying `snapshotId`, `error` and `jobId`; settled records stay immutable for late completions. Run identifiers come from a persisted `nextSequence` so they stay unique across restarts and across nodes sharing the document. Startup, ticks and `POST /snapshots/schedules/runs/recover` mark unprotected `running` records as `abandoned` at the recovery instant (a record stays running only while its run is active in process or its run lease still names the same holder before expiry) and record `schedule.run_abandoned` activity events; a recovery with nothing to mark leaves the document untouched and never reads the clock. The `snapshotScheduleRunLedger` server option overrides `stateFile` (default `<dataDir>/snapshot-schedule-run-ledger.json`) and `capacity` (10 to 4096, default 256). Documents reload under the shared cross-process ledger lock and persist atomically; capacity evicts oldest terminal records first; unhealthy or foreign documents load empty. `GET /snapshots/schedules/runs` pages tenant runs newest first with `limit`, `before`, `scheduleId` and `status`, and the storage event closed set grows to 32 types.

Cross-node replication of the storage activity journal and the snapshot schedule job ledger is available through `packages/node/src/http/storage-fleet-replication.ts` (D-N12g, re-exported from `packages/node/src/index.ts`). The `storageFleetReplication` server option names one to sixteen peer nodes (`sources` with `id`, `baseUrl` and optional request `headers`), an optional background `intervalMs` (default 2000 ms, `null` disables the timer), an optional `stateFile` (default `<dataDir>/storage-fleet-replication.json`), page sizes (`activityLimit` default 50 up to 200, `jobLimit` default 20 up to 100), `maxPages` (default 10 up to 100) and ledger capacities (`activityCapacity` and `jobCapacity`, default 1000 up to 10000). `StorageFleetReplicator` pulls each source independently: activity pages use `after=storage-<cursor>` forward from the durable cursor, and a source without a cursor (or one whose cursor the peer rejects with 409 `E_RESUME_UNAVAILABLE`) bootstraps from the newest retained history page and walks older pages with `before` for at most `maxPages` pages; schedule jobs are listed per schedule newest page first and stop as soon as one page is already fully replicated. Records are deduplicated by source id plus native event or job id, malformed remote pages are reported per source without failing the other source or the job pass, stale job evictions keep the newest `startedAt`, and the merged ledger and cursors persist best effort to one JSON document. Read routes `GET /snapshots/fleet/activity` (`limit`, `source`, `type`), `GET /snapshots/fleet/jobs` (`limit`, `source`, `scheduleId`, `status`) and `GET /snapshots/fleet/replication` expose the merged ledger, while `POST /snapshots/fleet/replication/tick` runs one round on demand; all four answer 404 `E_NOT_FOUND` when replication is not configured. No event type or schedule schema field is added.

Cross-node replication also accepts pushes, exposes an incremental SSE feed and backs off unhealthy sources (D-N12j). The replication state document is schema 2 (readable schemas 1 and 2): every replicated activity record carries a durable local `sequence` numbered from `nextSequence`, and per-source health (`consecutiveFailures`, `lastAttemptAt`, `lastSuccessAt`, `nextAttemptAt`, `lastError`) persists next to the cursors. `backoffBaseMs` (default 1000, 100 to 60000) and `backoffMaxMs` (default 30000, 100 to 600000, at least the base) bound an exponential per-source backoff: a failed round increments the failure streak, records the error and sets `nextAttemptAt`; `status().health[]` classifies `healthy` (no failures), `degraded` (below three failures) and `down` (three or more failures). Sources inside their backoff window are skipped (`skipped: true` with zeroed `ok` results) unless `pullOnce({ force: true })` or `POST /snapshots/fleet/replication/tick?force=true` is used; a successful round or a push resets health. `POST /snapshots/fleet/ingest` takes a closed body of `source`, optional `activity` and optional `jobs` (at most 500 records per family), validates every record before mutating, requires the source to be configured, merges idempotently and answers accepted and duplicate counts; the push marks the source healthy. `GET /snapshots/fleet/stream` is an SSE subscription over replicated activity: `limit`, `source`, `type`, `after` (a local `f<n>` sequence id) and `Last-Event-ID` resume (both must agree when present), `heartbeatMs` (default 15000, 100 to 60000) and `maxEvents` (default 100, 1 to 1000). Records are sent as `id: f<n>` / `event: fleet` frames, live ingestions fan out through `subscribe`, and the stream ends with `event: closed` `{"reason":"max_events"}`. Unconfigured nodes answer 404 `E_NOT_FOUND` on push and stream routes.
In-flight schedule captures can now be cancelled explicitly and the reason reaches the storage transport (D-N12k). The run ledger document is schema 3 (readable schemas 1, 2 and 3) and adds the `cancelled` status: a `cancelled` record must carry a bounded reason (rejected otherwise), `captured` runs still reject reasons, summaries include `cancelled` with `unsuccessful` covering `failed`, `replaced`, `lease_lost`, `cancelled` and `abandoned`, and documents written by earlier schemas upgrade on the next write. `POST /snapshots/schedules/runs/:runId/cancel?reason=` accepts an empty body and the closed query `reason` (at most 200 characters; omitted uses `SNAPSHOT_SCHEDULE_RUN_CANCEL_DEFAULT_REASON`), answers 400 `E_VALIDATION_FAILED` for malformed run ids or queries, 409 `E_SNAPSHOT_SCHEDULE_RUN_NOT_ACTIVE` when no active run of the caller's tenant matches, and otherwise marks the run cancelled, aborts its capture signal and waits for settlement. Each chunk upload is raced against the capture signal: aborting calls `controller.abort` with a `NovaError` (`E_SNAPSHOT_SCHEDULE_RUN_CANCELLED`) whose message carries the operator reason, so the storage transport observes it on `signal.reason`, already uploaded chunks are rolled back and an upload that settles late best-effort deletes its chunk key. Cancelled manual and retry runs answer 409 `E_SNAPSHOT_SCHEDULE_RUN_CANCELLED`; cancelled `schedule` and `catchup` runs reschedule the next grid point and record `schedule.run_cancelled` (storage event closed set 33 types); no snapshot descriptor and no schedule job are recorded. Workbench shows the `cancelled` count in the run summary line and offers `schedule.run_cancelled` in the activity type filter.
Recovery now requeues abandoned automatic runs and the run ledger maintains bounded retention (D-N12l). `SnapshotScheduleRunLedger` accepts a `retentionMs` option (60000 to 2592000000, default `null`) that prunes settled records once their `finishedAt` (or `abandonedAt` for abandoned runs) is at or before `now - retentionMs` on every mutation, never pruning running records or records without a settlement instant; `compact({ retentionMs?, nowMs?, tenant? })` applies age and capacity pruning (age scoped to one tenant when given) and rewrites the document canonically only when its bytes differ, returning `{ kept, removed, rewritten }`. The ledger exports `SNAPSHOT_SCHEDULE_RUN_LEDGER_OPTION_KEYS` (now `stateFile`, `capacity`, `retentionMs`), `SNAPSHOT_SCHEDULE_RUN_COMPACT_QUERY_KEYS`, `parseSnapshotScheduleRunCompactQuery`, `SNAPSHOT_SCHEDULE_RUN_REQUEUE_STATUSES`, the five `SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_*` reason constants and the `SnapshotScheduleRunRequeue` types. `storage-snapshot-schedules.ts` adds `SnapshotScheduleCatalog.requeueAbandonedRun(tenant, scheduleId, requeueAtMs)`, which moves a due or overdue `nextRunAt` to the requeue instant (never at or before `lastRunAt`) and answers `null` for missing, paused or already scheduled schedules. `server.ts` expands `POST /snapshots/schedules/runs/recover` with a per-run `requeued` decision list, records `schedule.run_requeued` when a schedule is re-armed, and adds `POST /snapshots/schedules/runs/compact` with a tenant-scoped `{ compaction }` response and a `schedule.runs_compacted` event when records were pruned; `storage-events.ts` grows to 35 event types and Workbench offers both new filters. Manual, retry, auto and catchup runs are reported as skipped with their reason, and catchup policies keep their own backfill path.

Nodes now share a hybrid logical clock and a unified causal watermark (D-N12m). `packages/node/src/http/cluster-clock.ts` exports `ClusterClockStamp` (`wallMs`, `counter`, `nodeId`), `formatClusterClockStamp`, `parseClusterClockStamp`, `compareClusterClockStamps`, `parseClusterClockOptions`, `parseClusterClockObserveBody`, `parseClusterWatermarkWaitBody`, `ClusterClock`, `CausalWatermark`, the file and schema constants `CLUSTER_CLOCK_FILE`, `CLUSTER_CLOCK_SCHEMA`, `CLUSTER_WATERMARK_FILE`, `CLUSTER_WATERMARK_SCHEMA`, the patterns `CLUSTER_CLOCK_NODE_ID_PATTERN` and `CLUSTER_CLOCK_STAMP_PATTERN`, the bounds `MAX_CLUSTER_CLOCK_COUNTER` (999999), `CLUSTER_WATERMARK_MAX_PEERS` (64), `CLUSTER_WATERMARK_WAIT_POLL_MS` (20), `DEFAULT_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS` (5000), `MIN_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS` (0) and `MAX_CLUSTER_WATERMARK_WAIT_TIMEOUT_MS` (60000), and the closed key sets `CLUSTER_CLOCK_OPTION_KEYS`, `CLUSTER_CLOCK_OBSERVE_BODY_KEYS` and `CLUSTER_WATERMARK_WAIT_BODY_KEYS`. A stamp formats as `<wallMs>-<counter>-<nodeId>` and compares by wall milliseconds, then logical counter, then node identifier, so cross-node order does not depend on wall-clock skew. `ClusterClock.now` ticks a local event from a finite non-negative physical millisecond reading: a reading ahead of the wall resets the counter, otherwise the counter increments and carries into the wall after `MAX_CLUSTER_CLOCK_COUNTER`; `observe` folds a remote stamp into the local clock without moving it backwards (larger wall adopted with the remote counter plus one, equal wall with the larger counter plus one), and `read` does not tick. Each mutation persists `cluster-clock.json` atomically before taking effect, a restart resumes at or above the last issued stamp, and a failed write answers 500 `E_CLUSTER_CLOCK_STATE_FAILED` leaving the in-memory stamp unchanged. `CausalWatermark` records the highest stamp seen per peer (monotonic, bounded to 64 peers, never listing the local node) in `cluster-watermark.json`, reports `{ nodeId, clock, watermark, peers }` with `watermark` equal to the maximum of the local clock and every peer entry, and offers `waitFor(minStamp, timeoutMs)` as a read barrier that resolves when covered or reports `reached: false` at the bounded timeout without ticking the clock; persistence failures answer 500 `E_CLUSTER_WATERMARK_STATE_FAILED`. The `clusterClock: { nodeId, stateFile?, watermarkStateFile?, now? }` server option enables `GET /cluster/clock`, `POST /cluster/clock/observe`, `GET /cluster/watermark` and `POST /cluster/watermark/wait`; without it the routes answer 404 `E_NOT_FOUND`. Fleet replication accepts an optional `clock` on pushed ingest bodies and, when a clock observer is configured, pulls `GET /cluster/clock` from each source and merges stamps through `onRemoteClock`, silently ignoring malformed or unreachable peers. All new symbols are re-exported from `packages/node/src/index.ts`.
Stored objects gain a cross-process conditional-write ledger (D-N12n). `packages/node/src/http/storage-write-ledger.ts` exports `ObjectWriteLedger`, the entry type `StorageWriteLedgerEntry` (`target`, `key`, `generation`, `sha256`, `size`, `etag`, `updatedAt`), the commit operation type `StorageWriteCommitOperation`, the parsers `parseStorageWriteLedgerOptions`, `parseStorageWriteLedgerListQuery`, `parseStorageWriteLedgerHeadQuery` and `parseStorageWriteCommitBody`, the helper `formatStorageWriteEtag`, the file and schema constants `STORAGE_WRITE_LEDGER_FILE` (`storage-write-ledger.json`) and `STORAGE_WRITE_LEDGER_SCHEMA` (1), the patterns `STORAGE_WRITE_TARGET_PATTERN`, `STORAGE_WRITE_ETAG_PATTERN` and the bounds `MAX_STORAGE_WRITE_KEY_LENGTH` (1024), `MAX_STORAGE_WRITE_COMMIT_OPS` (64), `DEFAULT_STORAGE_WRITE_LEDGER_CAPACITY` (256), `MIN_STORAGE_WRITE_LEDGER_CAPACITY` (16), `MAX_STORAGE_WRITE_LEDGER_CAPACITY` (4096), `DEFAULT_STORAGE_WRITE_LEDGER_LIST_LIMIT` (100) and `MAX_STORAGE_WRITE_LEDGER_LIST_LIMIT` (500), and the closed key sets `STORAGE_WRITE_LEDGER_OPTION_KEYS`, `STORAGE_WRITE_LEDGER_LIST_QUERY_KEYS`, `STORAGE_WRITE_LEDGER_HEAD_QUERY_KEYS`, `STORAGE_WRITE_LEDGER_COMMIT_BODY_KEYS` and `STORAGE_WRITE_OPERATION_KEYS`. Every committed write owns one entry whose `generation` starts at 1 and increments per object; `commit(ops, nowMs?)` checks `ifMatch` (quoted lowercase SHA-256 ETag equality), `ifNoneMatch` (create-only) and `expectedGeneration` (compare-and-swap where an absent object is generation 0) for each operation against the pre-commit snapshot under the shared cross-process ledger lock, then applies the whole batch atomically. A failed precondition answers 412 `E_PRECONDITION_FAILED` naming the key and the condition and writes nothing, while unconditional operations inside one batch apply in order. The document is bounded by `capacity` and evicts the stalest entries by `updatedAt`, then `target` and `key`; damaged or foreign documents load empty and a write failure answers 500 `E_STORAGE_WRITE_LEDGER_STATE_FAILED` leaving the stored document untouched. The `storageWriteLedger` option enables `GET /storage/object-ledger`, `GET /storage/object-ledger/head` and `POST /storage/object-ledger/commit`; without it the routes answer 404 `E_NOT_FOUND`. All new symbols are re-exported from `packages/node/src/index.ts`.

Multi-step runs now report step-level progress, replayable events and Prometheus metrics (D-N12o). `packages/node/src/http/run-progress.ts` exports `RunProgressJournal`, the view types `RunProgressRun`, `RunProgressStep`, `RunProgressEvent`, `RunProgressSnapshot` and `RunProgressMetrics`, the parsers `parseRunProgressOptions`, `parseRunProgressBeginBody`, `parseRunProgressStepBody`, `parseRunProgressCompleteBody`, `parseRunProgressQuery` and `parseRunProgressMetricsQuery`, the renderer `formatRunProgressMetricsPrometheus`, the file and schema constants `RUN_PROGRESS_FILE` (`run-progress.json`) and `RUN_PROGRESS_SCHEMA` (1), the pattern `RUN_PROGRESS_ID_PATTERN`, the closed sets `RUN_PROGRESS_STEP_STATUSES` (`pending`, `running`, `succeeded`, `failed`, `skipped`, `cancelled`), `RUN_PROGRESS_RUN_STATUSES` (`running`, `succeeded`, `failed`, `cancelled`), `RUN_PROGRESS_TERMINAL_STEP_STATUSES`, `RUN_PROGRESS_STEP_UPDATE_STATUSES`, `RUN_PROGRESS_COMPLETE_STATUSES`, `RUN_PROGRESS_REASONS` (`timeout`, `cancelled`, `lease-lost`, `backend-error`, `validation-error`, `precondition-failed`, `not-found`, `unknown`), `RUN_PROGRESS_EVENT_TYPES` (`run.started`, `step.updated`, `run.completed`), the bounds `MAX_RUN_PROGRESS_STEPS` (32), `RUN_PROGRESS_DETAIL_MAX_LENGTH` (240), `DEFAULT_RUN_PROGRESS_CAPACITY` (64), `MIN_RUN_PROGRESS_CAPACITY` (4) and `MAX_RUN_PROGRESS_CAPACITY` (1024), and the closed key sets `RUN_PROGRESS_OPTION_KEYS`, `RUN_PROGRESS_BEGIN_BODY_KEYS`, `RUN_PROGRESS_STEP_BODY_KEYS`, `RUN_PROGRESS_COMPLETE_BODY_KEYS`, `RUN_PROGRESS_QUERY_KEYS` and `RUN_PROGRESS_METRICS_QUERY_KEYS`. A run opens with 1 to 32 pending steps; each transition moves one step to `running` or a terminal status and records a typed reason for `failed` and `cancelled` steps; `complete` closes any open steps as `skipped` before recording `run.completed`. Events carry a globally monotonic `seq`, so `snapshot(runId, afterSeq)` replays incrementally from an exclusive cursor; replaying the identical terminal transition is a no-op that answers the current snapshot, any other change to a terminal step or run answers 409 `E_RUN_PROGRESS_TRANSITION`, and an unknown run answers 404 `E_NOT_FOUND`. The document is bounded by `capacity` and evicts the oldest settled runs before touching active runs; damaged or foreign documents load empty and a write failure answers 500 `E_RUN_PROGRESS_STATE_FAILED`. `metrics()` reports run, step and failure counts plus the lifetime event count, rendered as `novadb_run_progress_runs`, `novadb_run_progress_steps`, `novadb_run_progress_step_failures` and `novadb_run_progress_events_total` with every series always present. The `runProgress` option enables `POST /snapshots/runs/progress`, `POST /snapshots/runs/progress/:runId/steps`, `POST /snapshots/runs/progress/:runId/complete`, `GET /snapshots/runs/progress/:runId` and `GET /snapshots/runs/progress/metrics`; without it the routes answer 404 `E_NOT_FOUND`. All new symbols are re-exported from `packages/node/src/index.ts`.


`RunProgressJournal` now exposes `list()` and the node exposes `GET /snapshots/runs/progress` (D-N12p). The list returns every retained run newest first by `startedAt` then `runId`, without per-run events, and the route answers `{ "runs": [...], "total": <count> }` or 404 `E_NOT_FOUND` (`run progress is not configured`) when `runProgress` is absent. The Workbench reference page adds a **Runs and object writes** console driven by real HTTP routes: tracked-run and object-ledger tables, run metrics, event replay with an `afterSeq` cursor, run begin, step update and completion forms with typed reasons, object head lookup and conditional object commit with create-only (`ifNoneMatch`) or expected-generation preconditions. The forms validate client-side before sending, show server `code: detail` errors, render unconfigured features as informational states, and reuse the accessible table and alert conventions of the existing panels.

`RunProgressJournal` gains `events(afterSeq, runId)` and `subscribe(listener)` for an ordered, resumable event feed and process-local live notifications (D-N12q). A new `run-progress-stream.ts` module exposes `GET /snapshots/runs/progress/stream`, an SSE endpoint that replays recorded events after `afterSeq` or a `Last-Event-ID: run-<seq>` resume token (the header wins when both are present), filters by `runId` when supplied, follows later mutations when `follow` is true (the default), frames each event as `id: run-<seq>`, `event: <type>` and JSON `data:`, sends `: keep-alive` comments every `heartbeatMs`, and closes at `maxEvents`, `timeoutMs`, client disconnect or a bounded backpressure queue overflow (64 frames). The Workbench **Runs and object writes** console adds a **Follow live events** toggle that consumes this stream with the tenant header, appends events, refreshes runs and metrics with stale-response ordering, resumes from the last sequence after a stop, and shows connected, stopped and failed states.

`ClusterSessionLedger` in `packages/node/src/http/cluster-session.ts` adds causally consistent session tokens on top of the clock and watermark (D-N12r). `POST /cluster/sessions` (body `{}` or `{ ttlMs }`) answers 201 with a session whose causal floor is a fresh local clock stamp, formatted as the token `cs1:<sessionId>:<stamp>`; `GET /cluster/sessions` lists active sessions newest first with `{ sessions, total }`, `GET` and `DELETE /cluster/sessions/:id` read and close one session, `POST /cluster/sessions/:id/advance` raises the floor (a stamp at or below the current floor is a no-op that does not rewrite the document), `POST /cluster/sessions/:id/await` waits until the unified watermark covers the floor, and `POST /cluster/sessions/token/await` accepts a token from any node and waits for its stamp without requiring a local session record. Sessions persist to `cluster-sessions.json` (schema 1, capacity 1 to 1024 default 64 with lowest-number eviction, TTL 1000 to 86400000 ms default 300000) atomically before in-memory changes; expired or closed sessions answer 404 `E_NOT_FOUND`. The routes require `clusterClock` and are enabled by the `clusterSessions` server option.

`ClusterReplicationLedger` also records audited reviewer decisions (D-N12t). `resolve(id, decision, actor)` keeps the deterministic winner or adopts the loser payload as a fresh local version stamped above the stored winner (advancing the cluster clock first when needed), then removes the conflict from the active log and appends the decision to a bounded resolution log in one atomic state transition. `POST /cluster/replication/conflicts/:id/resolve` exposes the decision and `GET /cluster/replication/resolutions` lists the audit log newest first; the Workbench page renders a replication console over the register, conflict and resolution routes.

`ClusterReplicationSync` in `packages/node/src/http/cluster-replication-sync.ts` adds background synchronization for that register (D-N12u). Each configured peer is pushed the local export in batches of at most `MAX_CLUSTER_REPLICATION_MERGE_RECORDS` and then pulled from, pushing first so the peer records a concurrent loser before the local register adopts the winner; `mode` restricts a peer to `push`, `pull` or `both`. Peer failure streaks drive exponential backoff bounded by `backoffBaseMs`/`backoffMaxMs` with health states `healthy`, `degraded` (one or two failures) and `down` (three or more), while forced ticks bypass the backoff. Status and counters persist best effort to `cluster-replication-sync.json` schema 1; a damaged, foreign or unreadable document is ignored, and persistence failures are swallowed so they never turn a successful round into an error. `GET /cluster/replication/sync` reports node identity, interval, per-peer health/counters and the last round; `POST /cluster/replication/sync/tick` returns the completed round. The Workbench replication console reads the status, exposes a `Sync now` action and displays each peer's health and applied counters.

`cluster-replication-stream.ts` adds an SSE observation stream for the replication register (D-N12v): `GET /cluster/replication/stream` polls one bounded snapshot of the register page, active conflicts, resolution audit and optional sync status and emits it as `event: snapshot` with `id: <digest>` and `{ digest, overview }` only when the SHA-256 digest of its canonical key-sorted JSON changes. The closed query set bounds `limit` (1 to 500, default 100), `intervalMs` (100 to 60000, default 1000), `timeoutMs` (1 to 120000, default 30000), `maxEvents` (1 to 100, default 10) and `heartbeatMs` (100 to 600000, default 15000); a `Last-Event-ID` digest matching the current observation suppresses the initial frame, and malformed queries or markers answer `400 E_VALIDATION_FAILED`. Streams keep `: heartbeat` comments alive and end with `event: closed` carrying `max_events`, `timeout` or `source_error`; client disconnect ends silently. `ClusterReplicationLedger.nodeId` is now readable. The Workbench replication console adds a `Live updates` toggle consuming this stream with the tenant header: register rows, active conflicts, the resolution audit and the sync summary re-render on each pushed snapshot, the status reads `Replication live: n record(s), m active conflict(s).` while attached (including concurrent manual refreshes) and the toggle returns to `Live updates` on stop. Bound: no delta patches, no event cursor, no server-side filters and no relay to other nodes.

`ClusterReplicationLedger` gains a revisioned incremental change feed (D-N12w) in `packages/node/src/http/cluster-replication.ts`. Every applied local write, adopted loser resolution and merged incoming entry allocates the next monotonic revision, and a per-register `epoch` UUID is regenerated whenever the ledger restarts from empty state. `GET /cluster/replication/changes` accepts only `since` (non-negative safe integer, default 0), `target`, `prefix` and `limit` (1 to 500, default 100); a `since` above the current revision or a malformed value answers `400 E_VALIDATION_FAILED`. The result carries `nodeId`, `epoch`, `since`, `cursor`, `nextSince`, `hasMore`, `total` and `records` sorted by ascending revision with each record exposing `revision`, while `list()` and `export()` keep hiding revisions. The register document (schema 1) persists `epoch` and per-record revisions, assigns revisions in stored order to legacy documents and ignores a damaged epoch or revision set as a whole. `ClusterReplicationSync` pulls incrementally through `/changes`, persists `pullCursor` and `pullEpoch` beside peer health (status exposes `pullCursor`), consumes at most 64 pages per pull, resets to `since=0` once on a `400` or epoch change and fails when the rejection or epoch churn repeats, keeps the persisted cursor untouched when a reset fails, falls back to `/export` when a peer has no change feed (404 on the first probe; a later 404 fails), and strictly validates every page before merging. `cluster-replication-peers.ts` exposes an observational peer directory: `GET /cluster/replication/peers` returns `nodeId`, `configured`, `discovered` (merged across seeds with sorted `via`, `firstSeenAt` and `lastSeenAt`), `refreshedAt` and per-seed `sources`; `POST /cluster/replication/peers/refresh` queries each seed's directory, validates closed entries, identity, http(s) base URLs without credentials and the 64-entry bound, drops the local node and configured seeds from `discovered`, and retains a failed seed's previous listing without advancing its last-seen times. Both routes require `clusterReplicationSync` (404 otherwise), reject query parameters and non-empty refresh bodies, and never contact discovered peers. The Workbench replication panel prints peer pull cursors and a `Peer directory:` line.

Peer discovery refreshes with jitter, backs off on failure and reports staleness, and the scrape endpoint carries request histograms (D-N12z). `ClusterReplicationPeerDirectory` draws each background delay from the base interval (or `min(interval * 2^consecutiveFailures, maxBackoffMs)` after fully-failed rounds) scaled by a symmetric jitter factor `1 + jitterRatio * (2 * random() - 1)`, clamped to at least one millisecond; only rounds in which every configured seed failed advance the failure streak and any successful seed resets it. Its status reports `stale`, `ageMs`, `consecutiveFailures` and `nextRefreshAt`, with `staleAfterMs` defaulting to twice the refresh interval when a background interval is configured and `null` otherwise. The replication register reports retained bytes (`bytes`, `novadb_cluster_replication_records_bytes`) and a sorted per-target breakdown (`targetStats()`, `novadb_cluster_replication_target_records`/`_bytes{target}`), and the directory exports `novadb_cluster_replication_directory_stale`, `_age_seconds` and `_consecutive_failures`. `packages/node/src/http/request-metrics.ts` counts and times every handled HTTP request by method, matched route template from the router and status code into `novadb_http_requests_total` and a fixed-bucket `novadb_http_request_duration_seconds` histogram; `GET /metrics` composes that section between storage events and run progress and excludes scrape requests themselves so consecutive scrapes stay comparable.

Workspace packages ship publishable artifacts verified by a release gate (D-N13c). `scripts/release-gate.mjs` runs `pnpm pack` for each of the eleven packages, parses the tarball in memory and rejects metadata drift, dangling export or bin targets, `workspace:` or unpinned dependency ranges, compiled tests, source maps, build info, bundled sources, env files, secret markers, absolute home paths, a missing or mismatched LICENSE, a missing README and budget overruns. `pnpm pack` resolves `workspace:*` ranges to the shared workspace version and applies `publishConfig.exports`, which strips the local `development` condition from extension packages; the worker bins (`ontology-worker`, `federated-worker`, `workbench-gateway`) load compiled `dist/src` modules so they work inside an installed package, and every package ships the repository LICENSE and a package README. `npm run release:gate` runs inside `npm run verify`.

The Workbench reference page opens with a system overview built from the same unified metrics snapshot as the scrape endpoint (D-N13b). `summarizeWorkbenchOverview` in `packages/extensions/workbench/src/overview.ts` projects a structural `WorkbenchOverviewMetrics` input into six frozen sections without importing node metrics modules: replication records, bytes and conflicts plus synchronizer peer counts (`healthy`, `degraded`, and `down` for every other state) and directory seed discovery/staleness; HTTP request and route totals; query totals broken into `ok` and `error` with summed rows (other outcomes count only toward the total); extension slot and approval counts; storage event stream counts; and run progress counts with event totals. Unconfigured replication, extension or run-progress sections keep their fields with `configured: false` and zero counters. `createWorkbenchGateway` accepts an optional `overview` reader and serves `GET /workbench/overview` with `{ status: 200, results, applied }`, where `results` is the frozen projection or `null` when no reader is configured; `server.ts` extracts its `/metrics` snapshot builder into one closure that feeds both `/metrics` and this route. The page adds a sticky ten-link section navigation bar and a System overview panel with six cards (replication, HTTP requests, queries, extensions, storage events, run progress), loads the overview automatically on startup and reloads it through the Refresh overview button, reporting errors inline and treating a missing projection as unavailable.

The Workbench overview also covers the configured replication cluster (D-N13e). `parseWorkbenchOverview` validates and freezes a peer's overview document (extra fields are ignored, malformed documents return `null`), and `summarizeWorkbenchClusterOverview` adds node-local request, query, extension, storage and run counters across the local node and peers with `ok` plus a validated overview while keeping failed peers visible and excluding them from totals; replicated register counters stay per-node because synchronized registers duplicate entries. `WorkbenchGatewayOptions.clusterOverview` feeds `GET /workbench/overview/cluster`, which returns `{ status: 200, results, applied }` with the cluster document or `results: null` when no source is supplied; the local `GET /workbench/overview` route keeps its existing shape. `packages/node/src/http/workbench-cluster-overview.ts` fans out in parallel to each configured replication sync peer's local `/workbench/overview` with its configured headers, an `AbortSignal.timeout`, JSON envelope validation and per-peer error isolation, measuring latency per peer. The page adds a Cluster overview area with a Refresh cluster overview button, six aggregate cards and a per-node table showing local/peer status, latency and node-local counters, so partial failures stay visible instead of hiding unreachable nodes. The page does not contact discovered directory peers automatically, does not recurse into peers' cluster routes, and does not emit headers or peer base URLs in the response.

The Workbench overview also exposes a bounded in-memory history (D-N13f). `summarizeWorkbenchOverviewHistory` filters retained samples by inclusive `since`/`until` epoch-millisecond bounds, keeps the most recent `limit` samples (default 60, maximum 500), and projects each point with cumulative requests, queries, rows, errors and pending approvals plus deltas that clamp at zero across a node restart; the response also reports recorded `total`, evicted `dropped`, time-filtered `matched` and a `truncated` flag. `GET /workbench/overview/history` accepts `limit`, `since` and `until` (D-N13g adds `step`), rejects out-of-range limits, malformed timestamps, a `since` after `until` and unknown keys, and returns `results: null` when no history source is supplied. `packages/node/src/http/workbench-overview-history.ts` implements `WorkbenchOverviewHistoryStore`, a ring of at most 120 samples by default (1..1000 configurable, injectable clock) that records one sample whenever the local `/workbench/overview` is read or captured as the local leg of `/workbench/overview/cluster`; the D-N13f store scheduled no timer and persisted nothing, while D-N13g adds both below. The page adds an Overview history area with a time-range selector, refresh button, status/error line, an inline SVG trend of new requests and new rows and a table of the latest 20 samples, plus cluster node filter (node id or status) and sort controls (configured order, node name, latency, requests; ascending or descending, missing latency last) with a `Showing X of Y node(s).` status. The chart is sampled on read rather than on a fixed interval, so deltas describe change between observations, not a rate per second.

Overview history is now sampled on a fixed interval, persisted across restarts and queryable in fixed buckets (D-N13g). The new `workbench.overview` block configures `sampleIntervalMs` (default 30,000 ms, `0` disables the background sampler, otherwise 10..3,600,000), `maxSamples` (default 120, 1..1000) and `persistence` (default `true`); `WorkbenchOverviewSampler` runs an unref'd interval timer whose `start()`/`stop()` are idempotent and whose callback failures are swallowed so a failed capture never stops sampling, and `server.ts` starts it when the Workbench extension is enabled and stops it on close. `WorkbenchOverviewHistoryStore` accepts an optional `filePath` and mirrors the ring after each record to one schema 1 document (`workbench-overview-history.json`, mode `0600`, written through a temporary sibling and rename); on startup it validates the document schema, counters, monotonic non-decreasing timestamps and every overview with `parseWorkbenchOverview`, trims a larger stored ring to the configured capacity while preserving evicted-sample accounting, and ignores a missing, unreadable, malformed or internally inconsistent file as an empty history. Failed writes are best effort and leave the previous document untouched. `GET /workbench/overview/history` accepts an optional `step` (1..86,400,000 ms): after inclusive time filtering and the newest-`limit` cut, samples are grouped by `floor(at / step)` and each bucket reports the last sample's timestamp and cumulative counters, the sum of its clamped deltas, and the number of folded samples; `query.step` echoes the applied width, `truncated` still reports whether the limit dropped retained samples, and invalid steps answer 422 `E_VIEW_BAD_INPUT`. The Workbench history area adds an Aggregation selector (raw, 10 s, 30 s, 1 min, 5 min buckets), reloads the route with `step`, shows a Samples column and distinguishes raw and bucketed status lines.

The Workbench overview also evaluates threshold alert rules against the latest overview (D-N13h). `packages/extensions/workbench/src/overview-alerts.ts` closes the metric set to `requests.total`, `queries.total`, `queries.errors`, `approvals.pending`, `replication.conflicts`, `replication.syncDown`, `runs.failed` and `storage.droppedFrames`, the comparator set to `gt`, `gte`, `lt`, `lte` and `eq`, and the severity set to `warning` and `critical`; at most 32 rules are accepted and identifiers must match `[a-z0-9][a-z0-9._-]*` with at most 64 characters. `parseWorkbenchOverviewAlertRules` rejects malformed documents with 422 `E_VIEW_BAD_INPUT`, defaults an omitted severity to `warning`, and freezes the returned rules; `evaluateWorkbenchOverviewAlerts` returns a frozen `{ evaluatedAt, rules, firing, alerts }` report whose alerts repeat the condition, observed value and firing state in rule order. `GET /workbench/overview/alerts` evaluates the persisted rules against the live overview and answers `results: null` when the node exposes neither the overview nor the rule source; `PUT /workbench/overview/alerts` validates and replaces the whole rule set, returning `{ rules, count }` and 422 `E_VIEW_BAD_INPUT` when the node has no rule writer. `WorkbenchOverviewAlertStore` mirrors the rule set atomically to `workbench-overview-alerts.json` under `dataDir` (schema 1, mode `0600`, temporary sibling plus rename); loading validates the schema and every rule, ignores malformed or inconsistent documents as an empty set and leaves the previous document untouched when a write fails. The Overview alerts panel adds a refresh button, a status line, an Add alert rule form and a rule table with Firing/Ok state and a Remove button per rule; rule changes reload the evaluation.

The overview alert lifecycle (D-N13i) adds an optional sustained duration and a bounded transition history. Every rule accepts `for` (integer `0..86400000` ms, default `0`); missing `for` defaults to `0` and invalid values are rejected with 422 `E_VIEW_BAD_INPUT` alongside the existing malformed-rule matrix. `evaluateWorkbenchOverviewAlerts` remains stateless and returns `{ evaluatedAt, rules, firing, pending, alerts, history }`: each alert reports `for`, `state` (`inactive`, `pending` or `firing`), `since` and effective `firing`, a true condition with `for` zero fires immediately and a true condition with a positive `for` reports `pending`. `WorkbenchOverviewAlertTracker` is the stateful evaluator: it moves rules from `pending` to `firing` once the condition has held for at least `for` ms, returns them to `inactive` when the condition clears, records immutable `{ at, ruleId, from, to, value, severity }` transitions in a 100-entry ring, exports and restores frozen snapshots, reconciles removed rules or changed metric/comparator/threshold/`for` conditions by dropping their state without a transition, and keeps state across severity changes. `parseWorkbenchOverviewAlertTrackerSnapshot` validates and freezes persisted snapshots with the same 32-rule and 100-transition ceilings. The gateway accepts `evaluateOverviewAlerts` to answer `GET /workbench/overview/alerts` through the host tracker; without it the stateless evaluation remains. `WorkbenchOverviewAlertStateStore` persists `{ schema: 1, rules, history }` to `workbench-overview-alert-state.json` under `dataDir` through a `0600` temporary sibling and rename, skips identical consecutive payloads, ignores malformed documents as `null`, and tolerates write failures. `server.ts` restores the tracker, evaluates and persists on alert reads and on background samples when rules exist (otherwise it only samples overview history), and reconciles state when rules are replaced. The page adds a For (ms) input, a For column, a pending (amber) state, a Recent alert transitions table newest first and the status line `Overview alerts loaded: X of Y rule(s) firing, P pending, T transition(s) recorded.`.

Alert silences and outbound webhook notifications are now part of the overview alert lifecycle (D-N13j). `overview-alert-notifications.ts` validates time-boxed silences (`id`, optional `ruleId` where `null` covers every rule, integer `startsAt`/`endsAt` within a 30-day window, printable `reason` of at most 200 characters, `createdAt` stamped on creation, at most 32 stored silences), tests whether a silence covers a rule at an instant, and maps transitions into `firing` or back from `firing` to `inactive` into frozen notification payloads; `WorkbenchOverviewAlertReport` gains a frozen `transitions` list limited to transitions produced by the current evaluation. The gateway exposes silence CRUD under `/workbench/overview/alerts/silences` and the delivery ledger under `/workbench/overview/alerts/outbox` including dead-letter replay. `WorkbenchOverviewAlertSilenceStore` keeps schema 1 silences in `workbench-overview-alert-silences.json`, prunes expired entries and answers duplicates with 409 and a full list with 422. When the server is created with `overviewAlertNotify`, `WorkbenchOverviewAlertOutbox` persists up to 128 deliveries in `workbench-overview-alert-outbox.json` with states `pending`, `delivered`, `dead` and `suppressed`, stable `d<number>` identities, verbatim bodies, optional bearer token and HMAC-SHA256 signature headers, serialized attempts with exponential backoff (base 1000 ms, default attempts 5, timeout 5000 ms), dead-letter replay and oldest-non-pending eviction. `server.ts` enqueues every firing/resolved transition, records silenced transitions as `suppressed` without sending, and flushes asynchronously while the existing overview sampler drives background evaluation and retries. The page adds Alert silences (create, list, remove) and Alert notifications (state, attempts, last status/error, replay) panels.


Overview alert notifications now route to multiple receivers, support inhibitions and repeat sustained firing events (D-N13k). `overview-alert-routing.ts` validates receiver names and selects receivers for a rule and severity from ordered routes: without routes every configured receiver is notified, matching routes are applied in order and deduplicated, unmatched events fall back to the `default` receiver and unknown receivers are ignored. Inhibitions suppress a target rule's firing event while a configured source rule is firing, leaving resolved events deliverable, and `buildWorkbenchOverviewAlertRepeatNotification` builds repeat firing payloads. `overviewAlertNotify` accepts either the legacy single-webhook shape (`url` with optional token, secret and budgets) or the grouped shape (`receivers` with optional `routes` and `inhibitions`; at most 16 receivers, 64 routes and 32 inhibitions; receiver names are lowercase slugs of at most 32 characters; every receiver carries its own URL, optional bearer token and HMAC secret, timeout, attempt budget, base delay and repeat interval of 0 or 1..604800000 ms; routes must constrain a rule id and/or severity and require a `default` receiver; inhibitions must reference two different rule ids). The outbox persists schema 2 entries with their `receiver` and `suppressedBy` (`silence` or `inhibition`, silence taking precedence), still loads schema 1 documents as `default` entries with `silence` reasons and rewrites them as schema 2, delivers each entry with its receiver's credentials and budget, and reports `receiver <name> is not configured` on retries of entries whose receiver was removed until they are dead-lettered. `server.ts` routes each firing/resolved transition per receiver, suppresses inhibited firing events, and repeats a sustained firing notification once per receiver interval when the outbox ledger's last firing entry for that rule and receiver is older than the interval. The Workbench delivery panel adds a Receiver column and renders `suppressed (silence)` or `suppressed (inhibition)` in the State column.
Overview history supports server-side bucket statistics and interactive charts (D-N13l). `GET /workbench/overview/history` accepts `aggregate` (`last`, `avg`, `min`, `max`, default `last`) beside `limit`, `since`, `until` and `step`; invalid values answer 422 `E_VIEW_BAD_INPUT` and direct projection calls reject them with `RangeError`. When `step` folds samples into buckets, `requests`, `queries`, `rows`, `errors` and `pendingApprovals` are reported as the last sample, the average rounded to two decimals, the minimum or the maximum of that bucket while `deltas` remain summed increments and `samples` counts folded samples; raw responses echo `query.aggregate` without changing gauges. `overview-chart.ts` exports pure helpers for pointer ratios, nearest point indices, ordered brush spans and inclusive bucket windows. The Workbench page adds a Bucket statistic selector, hover crosshair with SVG tooltip and live point inspector, drag-to-zoom that requests the selected `since`/`until` window from the server, Reset zoom and click-to-drill-down on aggregated points into that bucket's raw samples.
Overview alert routes and silences now evaluate label matchers (D-N13m). Every overview alert exposes a fixed label set (`alertname` from the rule id, `metric`, `comparator` and `severity`). Matchers use Prometheus-style operators: `=` and `!=` compare exact values while `=~` and `!~` evaluate fully anchored regular expressions. A route may carry up to 16 matchers beside its optional `ruleId` and `severity` constraints (at least one constraint is required), and a route matches only when its rule, severity and every matcher hold; unmatched events still fall back to the `default` receiver. Alert silences accept up to 16 optional matchers that combine with their optional `ruleId` and active time window, so a silence can target any severity, metric, comparator or rule name pattern without enumerating rules. Silence documents are written as schema 2 and schema 1 documents load as matcher-free silences. Malformed matcher lists, unknown labels, invalid operators, empty or oversized values, invalid regular expressions and duplicates are rejected with 422 `E_VIEW_BAD_INPUT` on the silence API and `ConfigError` at startup for routes.
Overview alert routes now apply Alertmanager-style first-match evaluation with explicit continuation and inhibitions match alert labels (D-N13n). Routes are evaluated in order: the first route whose `ruleId` (against `alertname`), `severity` and label matchers all hold selects its receiver and stops evaluation unless the route sets `continue: true`; continued routes accumulate receivers in order and skip duplicates, a route naming a receiver that is not configured is ignored without stopping evaluation, and an unmatched event still falls back to the `default` receiver. This supersedes the D-N13k accumulate-all behavior, and `parseWorkbenchOverviewAlertNotifyOptions` accepts the boolean `continue` option (default `false`) while duplicate-route keys include the flag. Inhibitions are expressed with label matchers: `WorkbenchOverviewAlertInhibition` carries `sourceMatchers`, `targetMatchers` and `equalLabels` over the fixed alert labels (`WORKBENCH_OVERVIEW_ALERT_INHIBITION_EQUAL_LABELS` closes equal labels to `metric`, `comparator` and `severity`). A firing alert from a different rule (sources with the same `alertname` as the target are ignored, so an alert never inhibits itself) that matches the source matchers and agrees with the target on every equal label suppresses the target firing event, while resolved events stay deliverable. Legacy `{ sourceRuleId, targetRuleId }` entries normalize to `alertname` equality matchers with no equal labels. Startup parsing rejects unknown keys, non-array or oversized matcher lists, invalid or duplicate matchers, invalid or duplicate equal labels, empty source and target matcher lists, equal exact `alertname` matchers on both sides, mixed legacy and matcher keys and duplicate normalized inhibitions with `ConfigError`; the server builds the label set of every firing alert for each evaluation and passes those sets to `isWorkbenchOverviewAlertInhibited`.
Overview alert routes now form a nested tree with inherited constraints (D-N13o). A route node carries `children: []` by default and a nullable `receiver`; a node without a receiver acts as a grouping node that only dispatches to its children. Evaluation walks a sibling list in order: a node applies when its `ruleId` (against `alertname`), `severity` and label matchers hold; matching nodes evaluate their children first so children inherit the parent's constraints, and only when no child selected a receiver does the node's own receiver apply. A node naming an unconfigured receiver selects nothing and evaluation continues; the first matching sibling that selected receivers stops the walk unless it sets `continue: true`, in which case later siblings accumulate receivers in order without duplicates. Unmatched events still fall back to the `default` receiver. Startup parsing accepts recursive `children` arrays, requires a receiver or at least one child per node, still requires each node to constrain `ruleId`, `severity` or `matchers`, caps total nodes at `MAX_WORKBENCH_OVERVIEW_ALERT_ROUTES`, caps nesting at `MAX_WORKBENCH_OVERVIEW_ALERT_ROUTE_DEPTH` (4 levels) and rejects sibling duplicates by full subtree identity. Existing flat `routes` configuration remains valid.
Overview alert notifications can now be grouped and batched per receiver with route-level grouping overrides (D-N13p). `packages/extensions/workbench/src/overview-alert-grouping.ts` defines the closed grouping labels (`alertname`, `metric`, `comparator`, `severity`), sorted label projection, the group key `receiver|label=value,...`, batch events `firing`, `resolved` and `mixed`, and the caps of 4 `groupBy` labels, `groupWaitMs` <= 300000, `groupIntervalMs` <= 3600000, 64 buffered alerts and 64 retained groups. A route node accepts optional `groupBy`, `groupWaitMs`, `groupIntervalMs` and `repeatIntervalMs`, and `selectWorkbenchOverviewAlertDeliveryTargets` resolves the effective settings along the matched route chain: overrides inherit to descendants, `continue` keeps the first hit's settings for repeated receivers, unmatched events fall back to the `default` route or the root settings, and grouping stays disabled while `groupBy` is empty. The alert outbox stores schema 3 with a retained `groups` array and per-entry `ruleId`, `groupKey` and `alertCount` (batches carry `ruleId: null`); schema 1 and 2 documents still load. Grouped targets buffer alerts per group key, send the first batch after `groupWaitMs`, send later batches no earlier than `groupIntervalMs` after the last send, flush a full 64-alert buffer immediately, record suppressed transitions as suppressed single entries while updating the group's active alerts and repeat clock, and repeat a quiet group's active firing alerts once `lastSentAt + repeatIntervalMs <= now` while leaving out alerts that are still silenced or inhibited. `server.ts` flushes due groups after every evaluation and from the alert query and replay paths, and the Workbench deliveries table shows a Group column (`groupKey xN` for batches, `-` for single events).
Overview alert delivery now has an independent background scheduler, deterministic retry jitter and Slack-compatible chat receivers (D-N13q). `packages/extensions/workbench/src/overview-alert-scheduler.ts` bounds the scheduler interval (10..3600000 ms) and retry jitter ceiling (0..60000 ms), derives a deterministic FNV-1a jitter offset in `[0, jitterMs]` from a stable key and computes retry delays as the exponential backoff plus jitter capped at the receiver's maximum delay. Receiver configuration accepts `retryJitterMs` and `format` (`json` or `slack`, default `json`); the outbox schedules retries with key `${deliveryId}:${attempts}` and renders `slack` receivers as a `{ text }` Slack mrkdwn message once at entry creation (single alerts and group batches, `&`, `<` and `>` escaped, truncated to 4000 code units with `...`), so the signed bytes replay verbatim and persisted entries still deliver after a restart. The server option `overviewAlertDeliveryIntervalMs` requires `overviewAlertNotify` and starts `WorkbenchOverviewAlertScheduler`, an unref'd timer that flushes due batches, repeats and retries without waiting for overview reads, skips ticks while a previous asynchronous tick is pending, swallows tick failures and stops on server close.
Overview alert management now exposes a sanitized receiver inventory and enforces silence ownership (D-N13r). `packages/extensions/workbench/src/overview-alert-management.ts` reduces receiver URLs to `scheme://host[:port][/path]` (dropping credentials, query strings and fragments), renders secrets only as `authenticated` and `signed` flags, counts route nodes recursively and freezes a management view combining receivers, counts, inhibitions and root grouping. Silences gain a `createdBy` principal stamped from the request context (never accepted from the request body), persisted in schema 3 documents while schema 1 and 2 documents still load with an empty owner. The gateway option `overviewAlertSilenceRoles` restricts silence creation and removal to callers carrying one of the configured roles in `x-novadb-roles` (403 `E_VIEW_FORBIDDEN` otherwise), and `GET /workbench/overview/alerts/receivers` serves the management view to the Workbench Alert receivers panel.
Overview alert receivers can now be managed at runtime and silences edited by their owners (D-N13s). `packages/node/src/http/workbench-overview-alert-receivers.ts` persists the receiver inventory in one atomically replaced `0600` schema 1 document (`workbench-overview-alert-receivers.json`), falling back to the startup receivers when the document is missing or malformed, and the gateway exposes `POST`, `PUT` and `DELETE /workbench/overview/alerts/receivers` returning sanitized receiver views and the refreshed management view; removing a receiver still referenced by a route is rejected with 409 `E_VIEW_REFERENCED`, and every successful write refreshes the notify endpoint and the outbox receiver set. Silences gain `PATCH /workbench/overview/alerts/silences/:silenceId`, which updates only `ruleId`, `matchers`, `startsAt`, `endsAt` and `reason` and revalidates the merged record, plus an owner exception (`overviewAlertSilenceOwnerActions`) that lets a silence creator edit or delete their own silences without a silence role. Separate optional role lists (`overviewAlertReadRoles`, `overviewAlertReceiverRoles`, `overviewAlertSilenceRoles`) isolate reads, receiver writes and silence writes via 403 `E_VIEW_FORBIDDEN`.
Overview alert receivers can now target incident-response services directly (D-N13t). Receivers with format `pagerduty` send Events API v2 events keyed by the receiver token as routing key: firing and mixed batches send `trigger` with a payload (summary capped at 1024 characters, source `nova-db`, severity, ISO timestamp, component, group, class and rule details) while resolved events send `resolve` with the stable `novadb:` dedup key and no payload. Receivers with format `opsgenie` send Alerts API create bodies with `Authorization: GenieKey <token>`, a stable `novadb:` alias, a message capped at 130 characters, priority `P1` for critical and `P3` for warning, tags and string-valued details, and resolved deliveries are posted to `<url>/<alias>/close?identifierType=alias`. Both formats require a token in the receiver configuration; the outbox dispatches bodies, authorization headers and delivery URLs per format.
Overview alert receivers can now deliver plain-text email over SMTP (D-N13u). A receiver with format `email` carries an `email` object (host, security mode, envelope sender, one or more recipients, optional port, username and password, CA bundle, subject prefix and EHLO domain) instead of a URL, token or secret. The pure `overview-alert-email.ts` renderer produces the subject and body once when a delivery entry is created, the shared `smtp-client.ts` client sends plain, STARTTLS or implicit TLS connections with AUTH PLAIN or LOGIN, and the outbox records status 250 on acceptance or the SMTP server reply on failure. The same receiver object works at startup, in the runtime receiver store and through the Workbench email form.
Receiver mutations are now auditable and HMAC signing secrets rotate safely (D-N13v). Each create, replace, remove and secret rotation appends one sanitized event to a bounded `0600` audit trail served by `GET /workbench/overview/alerts/audit?limit=`; events name the action, receiver, format, acting principal, changed receiver field names and the rotation expiry, never secret, token or password values. `POST /workbench/overview/alerts/receivers/:name/rotate-secret` generates a new `whsec_` secret shown once in the response, keeps the replaced secret for a bounded window (60 s to 7 days, default 24 h) and the outbox signs deliveries with both the current and the previous secret (`x-nova-alert-signature` and `x-nova-alert-signature-previous`) until the window ends; replacing or deleting the receiver clears its rotation. The Workbench UI adds a `Rotate secret` action and a receiver audit table.
Overview history now summarizes latency and throughput more precisely (D-N13w). `aggregate=p50|p95|p99` returns nearest-rank percentiles per bucket, and every history point reports `rates` for requests, queries and rows per second between returned points. Named history views store a relative range, bucket width, statistic and limit in `workbench-overview-history-views.json` (`0600`) and are managed through `GET/PUT/DELETE /workbench/overview/history/views`, so operators can save and reapply useful presets from the Workbench UI.
Overview history can now be viewed across the cluster (D-N13x). `GET /workbench/overview/history/cluster` fans out to configured replication peers' local histories, validates them, merges their timelines with carry-forward fleet sums, and applies the same limit, time bounds, bucketing and statistics as the local history route. The Workbench Overview history panel adds a `Scope` selector and a node table showing which peers contributed or failed.
The alert receiver audit trail is now queryable (D-N13y). `GET /workbench/overview/alerts/audit` accepts `limit`, `before`, `action`, `receiver`, `actor`, `since` and `until`, returns `events`, `matched`, `total` and `nextBefore` for cursor pagination, and successful dead-letter replays record a `delivery.replayed` event naming the receiver, format and acting principal. The Workbench audit panel adds filters and a `Load older` cursor control.
Saved views are now attributable and auditable (D-N13z). Every view carries an `owner` and a `visibility` (`shared` or `private`): shared views are visible to every caller, private views only to their owner, `GET /workbench/overview/history/views` accepts `scope=all|shared|mine`, `PUT`/`DELETE` enforce ownership and optional `overviewHistoryViewRoles`, and every successful save or removal records a `view.saved` or `view.removed` event queryable through `GET /workbench/overview/history/views/audit` with a `before` cursor.
Overview history now supports cursor pagination (D-N14a). Both `GET /workbench/overview/history` and `GET /workbench/overview/history/cluster` accept an exclusive `before` epoch-millisecond cursor and return `nextBefore` (or `null`) so clients can walk older pages deterministically; `matched` stays cursor-independent and page boundaries reset deltas and rates to zero.
Overview history now offers bounded-memory percentile sketches and cluster paging (D-N14b). Passing `quantiles=sketch` evaluates `p50`/`p95`/`p99` buckets through `WorkbenchOverviewDDSketch` with a documented 1% relative-error guarantee instead of retaining raw bucket samples; cluster history forwards `since`/`until`/`before` to peers so `Load older samples` works across the fleet.
Inbound alert delivery receipts are now signed, validated and persisted (D-N14c). Receivers acknowledge, resolve or reject an alert delivery with `POST /workbench/overview/alerts/receipts`, authenticated by `x-nova-alert-receipt-timestamp` and `x-nova-alert-receipt-signature` (`sha256=<hex>` HMAC-SHA256 over the canonical `receipt.v1` string, verified in constant time against the receiver's current secret or the previous secret of an open rotation window within a 300000 ms skew bound). The receipt state machine only moves forward (`acknowledged` to `resolved` or `rejected`), repeats answer 200, conflicting states or receivers answer 409 `E_VIEW_CONFLICT`, malformed bodies answer 422 and failed authentication answers 401 `E_UNAUTHORIZED`. `GET /workbench/overview/alerts/receipts` lists the retained receipts (at most 200, most recent first), persisted per node as schema 1 `workbench-overview-alert-receipts.json`; every accepted receipt appends a `receipt.recorded` audit event with `receiptStatus`, and the Workbench UI surfaces the receipts panel together with the audit filter and `Receipt status` column.

Alert silence lifecycle mutations are now audited (D-N14d). `overview-alert-audit.ts` adds the `silence.created`, `silence.updated` and `silence.deleted` actions and a `silenceId` field: silence events carry `receiver: null`, `format: null` and a validated silence identifier, while receiver, delivery and receipt events keep their receiver and format and a `null` `silenceId`; `changedFields` names receiver fields for receiver actions, silence fields for silence actions and stays empty for delivery and receipt events. Audit queries accept a `silenceId` filter validated as a silence identifier, `workbenchOverviewAlertSilenceChangedFields` diffs silence snapshots without exposing values, and `workbenchOverviewAlertSilenceMutationAuditInput` maps created, updated and deleted silence snapshots to audit inputs (deleted events have no after snapshot, an empty actor falls back to `silence:<id>`). The gateway forwards the acting principal to the silence writer hooks and parses the `silenceId` query key, `server.ts` records one audit event per completed silence mutation, and `GET /workbench/overview/alerts/audit` returns the retained page even when `overviewAlertNotify` is not configured (an empty page before any event). The Workbench audit panel adds the three actions, a `Silence` filter input, a `Silence` column and `-` placeholders for silence receiver and format cells.

Alert audit events can now be shipped to an external append-only sink (D-N14e). `packages/extensions/workbench/src/overview-alert-audit-sink.ts` validates the `overviewAlertAuditSink` option (`url` over http or https without credentials, query or fragment; optional whitespace-free bearer `token` and HMAC `secret` of at most 512 characters; `timeoutMs` 100..30000, `batchSize` 1..100, `intervalMs` 10..3600000, `baseDelayMs`/`maxDelayMs` 10..600000 with `maxDelayMs >= baseDelayMs`, `jitterMs` 0..60000; malformed input raises 422 `E_VIEW_BAD_INPUT`, wrapped as `ConfigError` at server startup), formats deterministic schema 1 batches `{schema, batchId, events}` ordered by strictly increasing sequence and signs the exact JSON body as `sha256=<hex>` HMAC-SHA256. `packages/node/src/http/workbench-overview-alert-audit-sink.ts` persists the bounded 500-event backlog, counters and retry schedule in `dataDir/workbench-overview-alert-audit-sink.json` (`0600`; malformed, inconsistent or unreadable documents load empty), derives the batch id from the batch content so retries and restarts replay one idempotent request, posts each batch with `x-novadb-audit-batch`, optional `Authorization: Bearer` and `x-novadb-audit-signature`, schedules failed attempts with the shared jittered exponential backoff, evicts and counts the oldest events when the backlog overflows and resumes pending events after a restart. Every recorded audit event (receiver mutations, secret rotation, delivery replay, inbound receipt and silence lifecycle) is enqueued and flushed immediately and on the configured interval; `GET /workbench/overview/alerts/audit/sink` exposes the sanitized view under the alert read roles (never the token or secret) and answers `null` when no sink is configured, and the Workbench audit panel shows the sink status line and error region.

The bounded overview history can now be pruned by inclusive range and exported as a portable document (D-N14f). `packages/extensions/workbench/src/overview-history-retention.ts` parses `DELETE /workbench/overview/history` bounds (`since`/`until` non-negative safe-integer epoch milliseconds; at least one bound required so a bare delete never wipes the ring; inverted windows rejected; 422 `E_VIEW_BAD_INPUT`) and optional export bounds, validates ranges constructed in code (`RangeError`), selects or removes samples for an inclusive window, formats deterministic schema 1 JSON `{schema, exportedAt, range, total, dropped, removed, count, samples}` with validated overview snapshots and non-decreasing timestamps (rejecting invalid counters, ordering or snapshots), and derives `overview-history-<compact ISO>.json` attachment names. `packages/node/src/http/workbench-overview-history.ts` tracks a persisted `removed` counter, keeps the invariant `dropped + removed + samples.length === total` in `workbench-overview-history.json` (documents written before retention load with zero removed), removes matching samples in one splice-and-persist step (a range that matches nothing neither mutates nor writes) and renders exports for a validated range. The gateway adds `GET /workbench/overview/history/export` (closed `since`/`until` keys, JSON attachment with `content-disposition` and `x-workbench-transport: http`, `results: null` when the host exposes no exporter) and `DELETE /workbench/overview/history` (closed `since`/`until` keys, `overviewHistoryRetainRoles` in `x-novadb-roles`, 422 `E_VIEW_BAD_INPUT` when the host cannot retain, `{ removed, range }` on success); `server.ts` wires both hooks and parses `overviewHistoryRetainRoles` at startup. The Workbench history panel adds `Export history JSON` and `Delete history range` buttons, a confirmation dialog for deletion, a dedicated retention status line (`#overview-history-retention-status`) and a history reload after deletion.

Workbench downloads can now be gated by a human-in-the-loop approval (D-N14g). `packages/extensions/workbench/src/download-approvals.ts` defines the closed download kinds (`overview-history-export`, `alarm-activity-export`, `transcript-export`), the persisted states (`pending`, `approved`, `rejected`, `consumed`) plus the clock-derived `expired` state, the `x-novadb-download-approval` request header, `dlv-<16 hex>` approval identifiers, canonical query sorting, a 24-hex SHA-256 fingerprint over `[kind, canonical query pairs]` that binds an approval to one exact download, bounded sanitized subjects, decision parsing (`approve` or `reject` with an optional 1..200-character reason), strict record consistency validation and state projection. The Workbench gateway adds the optional `downloadApproval` interceptor: the overview history export, the extension alarm activity export and the transcript export answer `202` with a pending approval unless the caller holds one of `bypassRoles`; a request carrying an approval identifier validates its shape (422 `E_VIEW_BAD_INPUT`) and redeems it only for the same kind and fingerprint. `GET /workbench/download-approvals` (read roles, `results: null` without a configured interceptor) lists approvals, and `POST /workbench/download-approvals/:approvalId/approve|reject` (approver roles, closed decision body) records a decision. `packages/node/src/http/workbench-download-approvals.ts` persists the bounded ledger in `workbench-download-approvals.json` (`0600`, schema 1, atomic replacement, best-effort writes) with a ttl of 1000..86400000 ms (default 600000), self-approval denied by default, idempotent re-request and re-decision, 404 `E_VIEW_NOT_FOUND`, 403 `E_VIEW_FORBIDDEN` and 409 `E_VIEW_CONFLICT` semantics, terminal-first capacity eviction and restart survival. `server.ts` adds the documented `workbenchDownloadApproval` option (`enabled`, `ttlMs`, `allowSelfApproval`, `bypassRoles`, `approverRoles`, `readRoles`; invalid values raise `ConfigError` at startup). The Workbench page adds a `Download approvals` panel (`#download-approval-pending`, `#download-approval-status`, `#download-approval-rows` with inline Approve/Reject actions plus refresh, retry and clear controls) and routes every export through the approval flow, including the alarm activity CSV link.

Overview history range deletions can now be previewed without mutating anything and every preview or deletion is recorded in a bounded audit trail (D-N14h). `packages/extensions/workbench/src/overview-history-retention.ts` adds `parseWorkbenchOverviewHistoryDryRun`, which treats an absent flag as false and accepts only the exact strings `true` and `false`, rejecting anything else with 422 `E_VIEW_BAD_INPUT`. `packages/extensions/workbench/src/overview-history-audit.ts` defines the closed actions (`history.previewed`, `history.deleted`), a 500-event bound, a default listing limit of 50 (maximum 200), a 128-character actor bound, the `WorkbenchOverviewHistoryAuditEvent` shape (`sequence`, `at`, `action`, `actor`, `since`, `until`, `removed`), strict event validation (unknown keys, malformed sequence or timestamp, unknown action, invalid actor, out-of-range or inverted window, missing bound, negative removed count), bounded list parsing, closed query parsing (`limit`, `before`) and newest-first exclusive-cursor pagination. The workbench gateway adds `overviewHistoryPreview`, `recordOverviewHistoryAudit` and `overviewHistoryAudit`: `DELETE /workbench/overview/history` accepts the closed `dryRun` key while keeping its bound requirement and role gate, answers the preview count without mutating on a dry run and the deleted count otherwise, and records one audit event naming the action, acting principal, window and sample count; `GET /workbench/overview/history/audit` pages the trail and answers `null` without a host reader. `packages/node/src/http/workbench-overview-history-audit.ts` persists the trail in `workbench-overview-history-audit.json` (`0600`, schema 1 `{schema, sequence, events}`, atomic replacement, best-effort writes, corrupt documents load empty, newest 500 events kept) and `WorkbenchOverviewHistoryStore.previewRange` counts a window without mutating samples, counters or the persisted document; `server.ts` wires all three hooks. The Workbench page adds a `Preview range deletion` button (`#overview-history-preview`) and a `Deletion audit` panel (`#overview-history-audit-rows` with Sequence, At, Action, Actor, Since, Until and Samples columns) that refreshes after previews and deletions.
Download approvals can now require a quorum of distinct approvers and expose a filtered, paged history (D-N14i). `packages/extensions/workbench/src/download-approvals.ts` extends every approval record with `requiredApprovals` (1..5, default 1) and an ordered `decisions` list of `{ actor, decision, reason, at }` entries, one per distinct approver inside the approval lifetime; schema 1 records without those two fields load as one-approver records whose single decision is derived from `decidedBy`, `decidedAt` and `reason`. Validation enforces that a pending approval collected fewer than the required approvals and no rejection, an approved or consumed approval collected exactly the required number of distinct approvals, a rejected approval ends with one rejection, and the final decision mirrors the last entry. `parseWorkbenchDownloadApprovalListQuery` validates the closed listing query (`state`, `kind`, `requestedBy`, `limit` 1..200 default 50, `offset`) and `filterWorkbenchDownloadApprovals` returns the matching window with `total`, `limit` and `offset`; `GET /workbench/download-approvals` applies both and answers `{ approvals, total, limit, offset }`, while `POST /workbench/download-approvals/:approvalId/approve|reject` keeps its role gate and closed body. `packages/node/src/http/workbench-download-approvals.ts` writes schema 2 documents (schema 1 still loads), accepts the `requiredApprovals` option, records one decision per approver (a repeated identical decision while pending is idempotent and a reversal answers 409 `E_VIEW_CONFLICT`), keeps the approval pending until the quorum is reached and rejects on the first rejection; redeeming an approval before its quorum answers 403 `E_VIEW_FORBIDDEN`. The Workbench page adds the state filter, an `Approvals` column (`k of n approved`) and a partial-decision status line.
Download approvals expose a derived decision ledger that can be filtered, cursor-paged and exported under the same approval gate (D-N14j). `packages/extensions/workbench/src/download-approval-ledger.ts` derives one `requested` event per approval record and one `approved` or `rejected` event per recorded decision, orders events by timestamp, then approval identifier, then with requests before decisions recorded at the same millisecond while decisions keep their recording order, and numbers the ordered events from 1; the derivation is deterministic under any input order. `GET /workbench/download-approvals/decisions` accepts the closed keys `action`, `actor`, `kind`, `approvalId`, `limit` (1..200, default 50) and `before` (exclusive sequence cursor), answers the read-role-gated page `{ entries, total, nextBefore }` newest first and answers `results: null` when approvals are not configured; unknown query keys answer 400 `E_VALIDATION_FAILED` and malformed filters or bounds answer 422 `E_VIEW_BAD_INPUT`. `GET /workbench/download-approvals/decisions/export` accepts the closed keys `action`, `actor`, `kind` and `approvalId`, opens or redeems a `download-approval-export` approval through the shared download guard (bypass roles still skip it) and answers the attachment `download-approval-decisions-<compact ISO timestamp>.json` carrying `{ schema: 1, exportedAt, count, entries }` with every matching event newest first. The Workbench page adds a `Decision ledger` panel with an action filter, refresh, export, a cursor `Load older decisions` control, status and error lines and an eight-column table; the ledger refreshes after approval refreshes, decisions, pending requests and redemptions.
Download approvals can be withdrawn by their requester while pending (D-N14k). `packages/extensions/workbench/src/download-approvals.ts` adds the persisted and projected `withdrawn` state and `parseWorkbenchDownloadApprovalWithdrawal` (absent body or a closed JSON body with an optional printable `reason` of 1..200 characters); a withdrawn record names its requester as `decidedBy`, keeps a timestamp inside the lifetime and not before its last decision, retains the partial approvals it collected and never carries a rejection or consumption. `packages/extensions/workbench/src/download-approval-ledger.ts` adds the `withdrawn` action and derives one trailing `withdrawn` event per withdrawn approval after any same-millisecond decisions. The gateway adds `POST /workbench/download-approvals/:approvalId/withdraw` returning `{ approval }` and mapping to `novadb.table:write`; the node store writes schema 3 (still accepting schemas 1 and 2), withdraws only for the requester, repeats idempotently and answers 409 for approved, rejected, expired or consumed approvals; a withdrawn approval rejects later decisions with 409 and redemptions with 403. The Workbench page adds a `Withdraw` button on pending approval rows and `withdrawn` in the state and ledger action filters, and clears a matching pending download.
Each guarded download kind can now override the node-wide approval lifetime, quorum, self-approval rule and approver roles (D-N14l). `packages/extensions/workbench/src/download-approvals.ts` exports `WorkbenchDownloadApprovalPolicy` (resolved `{ kind, ttlMs, requiredApprovals, allowSelfApproval, approverRoles }`), `MAX_WORKBENCH_DOWNLOAD_APPROVAL_POLICIES` (4) and `workbenchDownloadApprovalPolicyFor`. `packages/node/src/http/workbench-download-approvals.ts` adds the closed `workbenchDownloadApproval.policies` option (at most four entries, one per kind, each naming at least one override; omitted fields inherit the node-wide defaults; invalid entries raise `ConfigError` at startup) and resolves every policy while parsing. The store persists a policy's lifetime and quorum directly in the record (`expiresAt`, `requiredApprovals`) with schema 3 unchanged, and applies the policy's `allowSelfApproval` when deciding; the gateway requires the approver roles of the policy that owns the decided approval kind (node-wide roles for kinds without a policy and unknown identifiers).
Download approval lifecycle events can now notify an outbound webhook (D-N14m). `packages/extensions/workbench/src/download-approval-notifications.ts` exports `WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_EVENTS` (`requested`, `approved`, `rejected`, `withdrawn`), `buildWorkbenchDownloadApprovalNotification` and the listing query parser and filter. `packages/node/src/http/workbench-download-approvals.ts` adds the closed `workbenchDownloadApproval.notify` option (`url`, `token?`, `maxAttempts?`, `baseDelayMs?`, `timeoutMs?`) and `workbenchDownloadApprovalDeliveryIntervalMs`; `packages/node/src/http/workbench-download-approval-outbox.ts` keeps a bounded atomically replaced schema 1 delivery document, posts each entry with `x-nova-download-approval-delivery` and `x-nova-download-approval-event` headers plus optional `Authorization: Bearer`, retries failures with exponential backoff up to the attempt budget, marks exhausted entries dead and replays dead entries explicitly. The gateway adds `GET /workbench/download-approvals/notifications` and `POST /workbench/download-approvals/notifications/:deliveryId/replay`, and the server enqueues one notification for a newly opened request and for pending-to-approved, pending-to-rejected and pending-to-withdrawn transitions without duplicating idempotent decisions.
The Workbench reference page now surfaces the download approval webhook outbox in a Notification deliveries panel (D-N14n). The listing query of `GET /workbench/download-approvals/notifications` accepts a closed `kind` filter in addition to `state`, `approvalId` and `event`; the parser in `packages/extensions/workbench/src/download-approval-notifications.ts` rejects unknown kinds with 422 `E_VIEW_BAD_INPUT` and the gateway forwards the parameter. The browser page renders newest-first deliveries with state, event and kind filters, twenty-row offset paging through a Load older deliveries control, attempts against the configured budget, last HTTP status, last error and delivery timestamp, and offers an accessible Replay button on dead deliveries that calls the replay route before reloading the first page.
Download approval notifications can fan out to named webhook targets with per-target subscriptions (D-N14o). `workbenchDownloadApproval.notify` accepts an optional `targets` array (1..8 entries) whose `{ id, url?, token?, maxAttempts?, baseDelayMs?, timeoutMs?, events?, kinds? }` fields inherit the top-level `url`/`token`/`maxAttempts`/`baseDelayMs`/`timeoutMs` defaults; top-level `url` becomes optional when every target supplies its own, and without `targets` the node keeps the single implicit `default` target. Identifiers match `[a-z0-9][a-z0-9-]{0,31}` and must be unique, `token: null` clears an inherited token, and `events` and `kinds` are non-empty deduplicated subsets of the closed event and download-kind lists. `packages/extensions/workbench/src/download-approval-notifications.ts` exports `MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TARGETS`, `DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TARGET_ID`, `MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TARGET_ID_LENGTH`, `WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_TARGET_HEADER` and `isWorkbenchDownloadApprovalNotificationTargetId`; entries carry `targetId`, the listing query accepts a validated `target` filter and outbox pages include the sorted configured `targets`. The outbox writes schema 2 (schema 1 documents load as `default` deliveries), enqueues one delivery per subscribed target with that target's URL, bearer token, attempt budget, backoff and timeout, posts the `x-nova-download-approval-target` header and retires deliveries whose target disappeared from the configuration as dead letters. The Workbench panel shows the target of every delivery and offers a target select populated from the listing response.
Download approval notification deliveries can be searched and inspected (D-N14p). `parseWorkbenchDownloadApprovalNotificationListQuery` accepts the optional `q` field (non-empty string of at most `MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SEARCH_LENGTH` = 128 characters; blank or overlong values raise 422 `E_VIEW_BAD_INPUT`) and `filterWorkbenchDownloadApprovalNotifications` matches it case-insensitively against the delivery, target and approval identifiers, event, kind, state, last error and payload body before applying the offset window. `GET /workbench/download-approvals/notifications` accepts and forwards `q`. The Workbench panel adds a search field with a Search button, Enter and native clear handling, a View action on every delivery row, and a Delivery details region that lists the delivery metadata and the pretty-printed notification payload JSON, with a Close action that resets the selection.
Download approval notification deliveries can be signed and rotated (D-N14q). Each configured target resolves an optional HMAC-SHA256 secret from `notify.secret` and its own `secret` (`null` opts out); `previousSecret` with `previousSecretExpiresAt` declares a rotation window that likewise inherits from `notify` and can be cleared per target with `null`. `WorkbenchDownloadApprovalOutbox` sends `x-nova-download-approval-signature: sha256=<hex>` computed over the exact request body whenever the target has a secret and adds `x-nova-download-approval-signature-previous` while the outbox clock is strictly before the rotation expiry; unsigned targets send neither header and a rotation without a signing secret fails startup configuration.
Download approval notification deliveries can be summarized per target and administered (D-N14r). `summarizeWorkbenchDownloadApprovalNotifications` counts pending, delivered, dead and cancelled entries per target over every retained delivery regardless of listing filters, including configured targets without entries and targets that remain only in retained entries; the outbox attaches `summaries` to every listing page. `WorkbenchDownloadApprovalOutbox` gains `cancel(deliveryId)`, which moves a pending delivery to the `cancelled` state and discards any attempt outcome that lands while the request is in flight, `replayDead(target)`, which returns every dead delivery (optionally scoped to one target) to `pending` with a fresh attempt budget and an immediate schedule, and `purge(target)`, which removes delivered, dead and cancelled deliveries (optionally scoped to one target) while keeping pending deliveries. The outbox document schema moves to 3 and still loads schema 1 and 2 documents. Role-gated Workbench routes add `POST /workbench/download-approvals/notifications/:deliveryId/cancel`, `POST /workbench/download-approvals/notifications/replay-dead` and `POST /workbench/download-approvals/notifications/purge`, with the latter two accepting a validated optional `target` query. The Workbench panel renders per-target delivery totals, a Cancel action on pending rows, and Replay dead deliveries and Purge terminal deliveries controls scoped to the selected target filter.

Delivered approval notifications can be acknowledged or rejected by their receiver with a signed inbound receipt (D-N14s). `packages/extensions/workbench/src/download-approval-notifications.ts` adds the closed receipt states `acknowledged` and `rejected`, the `x-nova-download-approval-receipt-timestamp` and `x-nova-download-approval-receipt-signature` headers, a canonical-string HMAC-SHA256 signature over the receipt fields and timestamp, constant-time verification, a 300000 ms accepted clock skew window and a resolver whose outcomes are `accepted`, `duplicate` (a repeated state returns the recorded receipt unchanged) or `conflict` (a different state can never rewrite a recorded receipt). Every delivery entry carries `receipt: WorkbenchDownloadApprovalNotificationReceipt | null`, and free-text search matches the receipt status, actor, note and receive time. `WorkbenchDownloadApprovalOutbox.recordReceipt` finds the delivery, requires its target to hold a signing secret, verifies the signature against the current secret or a previous secret still inside its rotation window, rejects receipts for entries that are not delivered with 409 `E_VIEW_CONFLICT`, answers 404 for unknown deliveries and 401 `E_UNAUTHORIZED` for unsigned, stale or unmatched requests, and persists schema 4 while schema 1-3 documents still load with a `null` receipt and a receipt may only be stored on a delivered entry. `POST /workbench/download-approvals/notifications/:deliveryId/receipt` is authenticated by the target signature rather than by approver roles, answers 201 for a new receipt and 200 for an idempotent duplicate, and the Workbench notification panel shows a Receipt column plus receipt status, actor, note and receive time in the delivery details section.

Signed approval notification deliveries now sign a canonical string of the attempt timestamp, delivery identifier, event and exact body with HMAC-SHA256 (D-N14t). `packages/extensions/workbench/src/download-approval-notifications.ts` adds `WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_TIMESTAMP_HEADER` (`x-nova-download-approval-signature-timestamp`), `MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SIGNATURE_SKEW_MS` (300000 ms), `WorkbenchDownloadApprovalNotificationSignatureInput`, `workbenchDownloadApprovalNotificationSignatureInput`, `workbenchDownloadApprovalNotificationSignature`, constant-time `verifyWorkbenchDownloadApprovalNotificationSignature` and `parseWorkbenchDownloadApprovalNotificationSignatureTimestamp`, which raises 401 `E_UNAUTHORIZED` for missing, malformed, out-of-range or stale instants. `WorkbenchDownloadApprovalOutbox.#deliver` stamps each signed attempt with the outbox clock so retries refresh the instant, computes the current-secret signature over the same canonical string, co-signs a previous secret still inside its rotation window with the same instant and sends no timestamp or signature headers to unsigned targets. The delivery body, outbox schema 4 and Workbench UI are unchanged.

Download approval notification target signing secrets can rotate at runtime (D-N14u). `WorkbenchDownloadApprovalNotifySecretRotationStore` in `packages/node/src/http/workbench-download-approval-notify-rotations.ts` persists at most one rotation per target in a `0600` schema 1 document: the generated secret, the configured secret it replaced, the previous secret and the epoch millisecond instant at which that previous secret stops being accepted. A rotation applies only while the configured target still carries the configured secret it replaced, so editing the configuration supersedes a stale rotation, and expired previous secrets collapse to `null` on read or write. `applyWorkbenchDownloadApprovalNotifySecretRotations` overlays the applicable rotations on the configured targets and `WorkbenchDownloadApprovalOutbox.updateTargets` swaps the in-memory target table so later attempts and inbound receipts use the rotated secret and previous-secret window while pending entries keep their payloads; removing a target turns its pending entries into dead letters on their next attempt. The gateway exposes `POST /workbench/download-approvals/notifications/rotate-secret?target=<id>`, which requires the approver roles, validates a closed JSON body with an optional `windowMs` (60000..604800000, default 86400000), generates a `dlsec_<48 hex>` secret, persists the rotation, refreshes the outbox and returns the new secret exactly once with the ISO end of the previous-secret window. The outbox schema, delivery body and Workbench UI are unchanged.

Download approval notification signing-secret rotations are audited and accept operator-supplied secrets (D-N14v). `packages/extensions/workbench/src/download-approval-notifications.ts` adds `MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_OPERATOR_SECRET_LENGTH` (32), `WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_FINGERPRINT_PREFIX` (`sha256:`), `WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_SECRET_FINGERPRINT_LENGTH` (16), `parseWorkbenchDownloadApprovalNotificationOperatorSecret` (absent yields `null`; anything but a visible ASCII string of 32..512 characters is rejected with 422 `E_VIEW_BAD_INPUT`), `generateWorkbenchDownloadApprovalNotificationSecret` (`dlsec_` plus 192 random bits as 48 hex digits), `workbenchDownloadApprovalNotificationSecretFingerprint` (`sha256:` plus 16 digest hex digits) and `isWorkbenchDownloadApprovalNotificationSecretFingerprint`. The new pure model `packages/extensions/workbench/src/download-approval-notify-audit.ts` defines the `secret.rotated` rotation audit event (sequence, ISO timestamp, target, actor, source `generated` or `operator`, window in milliseconds, new and replaced secret fingerprints and the ISO expiry of the previous-secret window), rejects malformed events and queries with 422 `E_VIEW_BAD_INPUT`, caps a trail at 200 events and filters newest-first pages by target, actor and source with an exclusive sequence cursor and `nextBefore`. `WorkbenchDownloadApprovalNotifyAuditStore` in `packages/node/src/http/workbench-download-approval-notify-audit.ts` persists the trail in one atomically replaced `0600` schema 1 document (`workbench-download-approval-notify-audit.json`), loads malformed documents as empty, trims to the most recent bound and keeps the in-memory trail when a write fails. `POST /workbench/download-approvals/notifications/rotate-secret` accepts `windowMs` and an optional operator `secret` (which must differ from the current signing secret), rotates with source `operator` or `generated`, records one audit event with the acting principal and the fingerprints of the new and replaced secrets (never a secret) and `GET /workbench/download-approvals/notifications/rotations` (read roles, `novadb.view:read`) returns the validated filter and cursor page. The outbox schema, delivery body, targeting and the Workbench UI are unchanged.

Download approval notification targets can deliver Slack Block Kit and PagerDuty Events API v2 payloads (D-N14w). `packages/extensions/workbench/src/download-approval-notifications.ts` adds `WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_FORMATS` (`generic`, `slack`, `pagerduty`), `DEFAULT_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_FORMAT` (`generic`), `isWorkbenchDownloadApprovalNotificationFormat`, `MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SLACK_CHANNEL_LENGTH` (80), `MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SLACK_USERNAME_LENGTH` (80), `MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SLACK_ICON_EMOJI_LENGTH` (64), `MIN_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_PAGERDUTY_ROUTING_KEY_LENGTH` (16) and `MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_PAGERDUTY_ROUTING_KEY_LENGTH` (64). `buildWorkbenchDownloadApprovalNotificationSlackPayload` renders a header naming the event, one section of approval fields (approval, kind, state, subject, requester, actor, expiry and decision count), an optional reason section and a context line, escaping Slack mrkdwn reserved characters and copying channel, username and `icon_emoji` overrides only when present. `buildWorkbenchDownloadApprovalNotificationPagerDutyPayload` renders an Events API v2 envelope: `requested` triggers a warning incident with a summary, `source` `novadb-workbench`, ISO timestamp and the full notification as `custom_details`; every later event resolves the same approval-scoped `dedup_key` without a payload. `renderWorkbenchDownloadApprovalNotificationBody` serializes the stored body of each target in its configured format, and `attachWorkbenchDownloadApprovalNotificationPagerDutyRoutingKey` injects the routing key only into the delivered envelope, so the persisted outbox document and the listing API never expose a routing key. `workbenchDownloadApproval.notify` accepts `format`, `slack` and `pagerduty` at the top level and per target; a target without an explicit `format` inherits the top-level format and its Slack or PagerDuty settings, a target that declares its own format uses only its own Slack or PagerDuty settings (or `null` to disable inheritance), configuring `slack` outside the `slack` format or `pagerduty` outside the `pagerduty` format is rejected at startup, and a `pagerduty`-format target requires a 16..64 alphanumeric routing key. The outbox signs the injected envelope bytes, so signatures verify over the delivered body while the stored body stays free of the routing key. The outbox schema, delivery lifecycle, receipts, listings and the Workbench UI are unchanged.

Replication exchanges expose byte counters, latency histograms and per-seed backoff, and the scrape endpoint carries query and extension metrics (D-N13a). `ClusterReplicationSync` counts JSON body bytes per direction (push merge request bodies and pull `/changes` and `/export` response bodies, reported as `bytes` on each direction result and persisted as `pulledBytes`/`pushedBytes` per peer, resetting only on reload of hand-written state when absent) and records the round-trip time of every pull and push exchange, failures included, into fixed-bucket per-peer `novadb_cluster_replication_sync_exchange_duration_seconds` histograms exposed in configured peer order with `pull` before `push`. `ClusterReplicationPeerDirectory` keeps per-seed state: explicit `refresh()` calls default to `force: true` and contact every configured seed, background rounds use `force: false` and skip seeds still inside their exponential backoff window `min(interval * 2^failures, maxBackoffMs)` without touching round counters or the directory view when every seed is skipped, and any successful seed resets its own streak; `status().seeds` and the metrics export expose failure streaks, skipped flags and next-attempt timestamps. `query-metrics.ts` counts queries in `novadb_query_requests_total{lang,outcome}`, times them in per-language `novadb_query_duration_seconds` histograms shared with `request-metrics.ts` through `duration-histogram.ts` and sums rows for successful queries in `novadb_query_rows_total{lang}`, mapping unknown languages to `unknown`; `extension-metrics.ts` exports slot state, installed version counts, busy flags, approval counters and the next pending approval deadline. `GET /metrics` composes queries and, when extension lifecycle is configured, extensions between HTTP requests and run progress in both the Prometheus and JSON documents.

Cluster replication cursors expire with a `410 Gone` contract and every node exposes one scrape document (D-N12y). The replication ledger remembers the highest revision evicted by its capacity bound as `retainedFrom` (persisted in `cluster-replication.json`, reported by `stats()` and echoed on every change page); overwriting a key never raises it, while evicting one via a write, merge or adopted loser resolution does. A `GET /cluster/replication/changes?since=` below that floor answers `410` with `E_CLUSTER_REPLICATION_CURSOR_EXPIRED` and a problem `context` carrying `retainedFrom`, `cursor` and `epoch`, so a lagging peer knows to reconcile from a full export; the floor itself stays valid. The synchronizer handles `410` by reading the `context.cursor`/`context.epoch` hint, reconciling once from `/cluster/replication/export`, resuming incremental pulls from the supplied cursor and counting the reset per peer in `pullResets`; repeated expiries, missing hints and failed export reconciliations fail the pull without discarding the last committed cursor. `packages/node/src/http/metrics.ts` adds the read-only `GET /metrics` endpoint, which composes the Prometheus exports of cluster replication (when configured), storage events (always) and run progress (when configured) in that fixed order with a single trailing newline, or returns the same sections as a JSON snapshot whose unconfigured parts are `null`; `GET /cluster/replication/metrics` additionally exports `novadb_cluster_replication_retained_from` and `novadb_cluster_replication_sync_peer_pull_resets`.

Cluster replication exposes metrics and background discovery (D-N12x). `ClusterReplicationLedger.stats()` returns frozen counters (`nodeId`, `records`, `capacity`, `conflicts`, `resolutions`, `revision`, `epoch`) without disclosing entries, and `packages/node/src/http/cluster-replication-metrics.ts` serves `GET /cluster/replication/metrics` with `format=json` (default) or `format=prometheus`; the route requires `clusterReplication` (404 otherwise), rejects unknown query keys and other formats (400), keeps `sync` and `directory` sections `null` when those components are absent, and renders the Prometheus text exposition format (version 0.0.4) with stable `novadb_cluster_replication_*` names, `peer`/`mode` labels and Unix-second timestamps. `ClusterReplicationPeerDirectory` makes `refresh()` single-flight (concurrent callers join one seed round), accepts `refreshIntervalMs` (positive integer or `null`) and refreshes itself in the background until `dispose()`, which the server calls on close while passing the synchronizer's `intervalMs`, so discovery follows the synchronization cadence. The Workbench replication panel exposes a `Refresh peers` button that triggers `POST /cluster/replication/peers/refresh` and reports the outcome in its own status line.


`ClusterReplicationLedger` in `packages/node/src/http/cluster-replication.ts` replicates one keyed object-manifest register across nodes in both directions (D-N12s). Every entry carries the writer's cluster clock stamp, its causal floor and the payload digest, and every merge folds peer exports into a join-semilattice over that total version order: stale versions and exact duplicates are ignored, causally dominated versions are overwritten silently, concurrent identical payloads converge without a conflict, and concurrent differing payloads are resolved deterministically by stamp (by payload digest only when a corrupted pair reuses one stamp) and appended to a bounded conflict log so the loser can never replace the winner. Accepted stamps feed the local clock so later local writes causally dominate merged history. `POST /cluster/replication/records` (201), `GET /cluster/replication/records`, `GET /cluster/replication/export`, `POST /cluster/replication/merge` and `GET /cluster/replication/conflicts` serve the register, its full export and its conflicts; state persists to `cluster-replication.json` (schema 1) atomically before in-memory changes and a failed write answers 500 `E_CLUSTER_REPLICATION_STATE_FAILED`. The routes require `clusterClock` and are enabled by the `clusterReplication` server option.

Cross-process snapshot schedule coordination now uses time-bounded run leases (D-N12f). `packages/node/src/http/snapshot-schedule-runs.ts` (re-exported from `packages/node/src/index.ts`) provides `SnapshotScheduleRunLeaseStore`, `parseSnapshotScheduleRunLeaseOptions`, `defaultSnapshotScheduleRunHolderId` and `snapshotScheduleRunLeaseFile`, with lease documents stored under `<dataDir>/snapshot-schedule-runs/<scheduleId>.<encoded tenant>.lease`. `snapshotSchedules.runLease` accepts `leaseMs` (default 15000, range 100 to 600000), `heartbeatMs` (default a third of `leaseMs`) and `holderId` (default sanitized `hostname:pid`). Every due-schedule tick and every capture run acquires the schedule's lease before changing misfire counters, job history or snapshots: local concurrent runs share the claim by reference count, a live foreign claim makes ticks skip with a `schedule.run_skipped` event and manual or retry triggers fail with 409 `E_SNAPSHOT_SCHEDULE_RUN_IN_PROGRESS` naming the holder and remaining lease time. A heartbeat renews the lease with the fencing token while the capture runs; loss of the claim (renewal failure or takeover) discards a captured snapshot by tombstone, records no job, emits a `schedule.run_skipped` event, returns 500 `E_SNAPSHOT_SCHEDULE_STATE_FAILED` for manual or retry triggers and yields no result for automatic runs. Release is idempotent and stale tokens cannot renew or release a newer holder's claim; no new route, event type or persisted field is added.

Storage transports now propagate cancellation through `AbortSignal` (D-N12e). `packages/node/src/http/storage-abort.ts` exports the shared contract (`STORAGE_ABORT_ERROR_CODE = 'ABORT_ERR'`, `StorageAbortError`, `SignalAwareStorageBackend`, `createStorageAbortError`, `isStorageAbortError`, `throwIfStorageAborted`, `linkStorageAbort`, `sleepWithStorageAbort`, `uploadStorageObject`), re-exported by `index.ts`. `FileObjectStoreBackend.upload` rejects pre-aborted signals before touching disk and streams through `stream/promises.pipeline(..., { signal })` when a signal is supplied so aborted copies delete their `.partial` file; `S3ObjectStoreBackend`, `GcsObjectStoreBackend` and `AzureObjectStoreBackend` accept an optional `signal` on `upload`, classify external aborts as `AbortError` (`code: 'ABORT_ERR'`) rather than `ETIMEDOUT`, never retry cancelled uploads, and stop waiting on retry backoff through `sleepWithStorageAbort`. Two-argument `IStorageBackend` implementations remain compatible and ignore the signal. Each HTTP request derives a signal from its response (`res.once('close')` aborts only before `writableEnded`), passes it as `RequestContext.signal`, and upload routes forward it to `storeUploadPart` and `completeUploadSession`: cancelled parts and completions fail with `E_UPLOAD_WRITE_FAILED` and leave sessions and staged parts intact for retry. Snapshot captures under an active deadline give each chunk upload its own `AbortController`; timeouts abort the transport and record `E_SNAPSHOT_SCHEDULE_RUN_TIMEOUT`, and uploads that settle after the timeout trigger a best-effort delete of the chunk key so no orphan object remains; uploads that fail before the deadline still record `E_SNAPSHOT_WRITE_FAILED`.

Editing the retry policy of a snapshot schedule also retimes its job timeline (D-N8f). Inside the same persisted `SnapshotScheduleCatalog.update` mutation, a changed `retryPolicy` re-evaluates that schedule's jobs: pending retries are rescheduled from each job `finishedAt` with `snapshotScheduleRetryDelayMs(newPolicy, attempt)`, pending retries the new policy forbids (`retryPolicy: null` or `attempt > maxRetries`) are cleared and stamped with `retryCancelledAt = max(nowMs, finishedAt)`, and failed jobs that were never pending, never cancelled and are not retried parents are stamped the same way so a later policy edit (including re-enabling retries) never revives them. Cancelled jobs, retried parents and captured jobs are untouched, identical policy values and unrelated edits leave the timeline untouched, and a write failure rolls back both the schedule and the timeline. Loading accepts `retryCancelledAt` under any policy while still requiring a failed job, no pending retry and a cancellation at or after `finishedAt`; this removes a reload failure (`E_SNAPSHOT_SCHEDULE_STATE_CORRUPT`) that occurred after a policy edit. The state stays schema 10 and the event closed set stays at 31 types.
Snapshot schedules can choose what happens to a tick that missed its starting deadline (D-N8e). Schedule state is written as schema 10 with readable schemas `[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]`; schema 1 through 9 documents load with `misfirePolicy: "skip"`, `missedRunCount: 0` and `lastMissedAt: null` and migrate on the next mutation. `SnapshotSchedule` carries `misfirePolicy` (`skip` or `fire-once`, default `skip`), the cumulative `missedRunCount` and `lastMissedAt`, while `POST /snapshots/schedules` and the closed patch body accept the optional `misfirePolicy` field. `evaluateSnapshotScheduleMissedRuns(intervalSeconds, scheduledAtMs, nowMs)` counts the grid points a late tick covers as `ceil((nowMs - scheduledAtMs) / (intervalSeconds * 1000))` (zero at or before the scheduled instant, clamped to `MAX_SNAPSHOT_SCHEDULE_MISSED_RUNS`), and `SnapshotScheduleCatalog.recordMisfire(tenant, scheduleId, missedRuns, missedAtMs, reschedule)` records the count and timestamp in one persisted mutation with rollback. A due tick past the starting deadline records the missed grid points and then follows the policy: `skip` behaves as before (no capture, `nextRunAt` one interval past the tick, `schedule.run_missed`), while `fire-once` records the miss and runs one late capture that still emits `schedule.run_missed` and `schedule.ran`. The storage event closed set stays at 31 types. Load rejects missing, malformed, out-of-range, disagreeing or pre-creation misfire state and cross-version misfire fields as `E_SNAPSHOT_SCHEDULE_STATE_CORRUPT`. Workbench adds `Misfire` and `Missed` columns to the schedule table.
Snapshot schedules can be edited in place (D-N8d). `PATCH /snapshots/schedules/{id}` accepts a closed body (`SNAPSHOT_SCHEDULE_PATCH_BODY_KEYS`) with `intervalSeconds`, `retention`, `retryPolicy`, `successfulJobsHistoryLimit`, `failedJobsHistoryLimit`, `concurrencyPolicy`, `startingDeadlineSeconds` and `activeDeadlineSeconds`; at least one editable field is required and `table`, identifiers, pause state and run outcomes are rejected (400, `E_VALIDATION_FAILED`). Explicit `null` clears `retryPolicy` and both deadlines. `SnapshotScheduleCatalog.update(tenant, scheduleId, patch, nowMs)` edits the record in place: changing `intervalSeconds` recomputes `nextRunAt` as one full new interval after `nowMs`, other edits and a re-applied interval keep the pending `nextRunAt`, pause state is preserved, shrinking a history quota trims that schedule's jobs immediately while pending retries stay protected, and a failed write rolls back both the schedule and the trimmed job timeline. The state document remains schema 9. `schedule.updated` joins the storage event closed set (31 types) and Workbench offers the matching activity filter.
Snapshot schedules can bound the duration of a run with an active deadline (D-N8c). Schedule state is written as schema 9 with readable schemas `[1, 2, 3, 4, 5, 6, 7, 8, 9]`; schema 1 through 8 documents load with `activeDeadlineSeconds: null` and migrate on the next mutation. `SnapshotSchedule` and `SnapshotScheduleCreateRequest` carry `activeDeadlineSeconds` (an integer in `[1, 86400]` or `null`, default `null`), and `POST /snapshots/schedules` accepts the same optional field. A capture that stays active past `startedAtMs + activeDeadlineSeconds * 1000` is aborted: chunk uploads are raced against the remaining deadline, already-uploaded chunks are rolled back, no snapshot descriptor is created, the job is recorded as failed with `E_SNAPSHOT_SCHEDULE_RUN_TIMEOUT` (504, retryable) so the retry policy schedules retries as usual, and `schedule.run_timed_out` joins the storage event closed set (30 types). A run finishing exactly on the deadline still succeeds, and `null` lets a run finish regardless of duration. Load rejects missing, malformed, out-of-range or cross-version active deadlines as `E_SNAPSHOT_SCHEDULE_STATE_CORRUPT`. Workbench adds a `Timeout` column rendering `<seconds> s` or `-` plus the `schedule.run_timed_out` event filter.
Snapshot schedules can enforce a starting deadline for late scheduled runs (D-N8b). Schedule state is written as schema 8 with readable schemas `[1, 2, 3, 4, 5, 6, 7, 8]`; schema 1 through 7 documents load with `startingDeadlineSeconds: null` and migrate on the next mutation. `SnapshotSchedule` and `SnapshotScheduleCreateRequest` carry `startingDeadlineSeconds` (an integer in `[1, 86400]` or `null`, default `null`), and `POST /snapshots/schedules` accepts the same optional field. A due scheduled tick that arrives later than `nextRunAt + startingDeadlineSeconds * 1000` is recorded as missed: the run is skipped, `schedule.run_missed` joins the storage event closed set (29 types), and `SnapshotScheduleCatalog.rescheduleSkippedRun` advances `nextRunAt` one interval past the tick while `lastRunAt`, `lastStatus` and the job ledger stay untouched. A tick exactly on the deadline still starts, and manual runs, manual retries and automatic retries ignore the deadline. Load rejects missing, malformed, out-of-range or cross-version deadline fields as `E_SNAPSHOT_SCHEDULE_STATE_CORRUPT`. Workbench adds a `Deadline` column rendering `<seconds> s` or `-` plus the `schedule.run_missed` event filter.
Snapshot schedules support `allow`, `forbid` and `replace` concurrency policies (D-N8a). Schedule state is written as schema 7 with readable schemas `[1, 2, 3, 4, 5, 6, 7]`; schema 1 through 6 documents load with `concurrencyPolicy: "allow"` and migrate on the next mutation. `SnapshotSchedule` and `SnapshotScheduleCreateRequest` carry `concurrencyPolicy` (default `allow`), and `POST /snapshots/schedules` accepts the same optional field. Admission is evaluated against the runs currently in flight for one schedule: `allow` starts every trigger, `forbid` rejects manual runs and manual retries with 409 `E_SNAPSHOT_SCHEDULE_RUN_IN_PROGRESS` and skips due ticks and automatic retries (recording `schedule.run_skipped`, advancing a skipped scheduled tick with `SnapshotScheduleCatalog.rescheduleSkippedRun`, and keeping a skipped automatic retry pending), and `replace` marks in-flight runs superseded (recording `schedule.run_replaced`) so their captured results are discarded and a replaced manual run or retry answers 409 `E_SNAPSHOT_SCHEDULE_RUN_REPLACED`. Load accepts persisted policies only from the closed set and rejects missing, malformed or cross-version fields as `E_SNAPSHOT_SCHEDULE_STATE_CORRUPT`. Workbench adds a `Concurrency` column and the two new event filters, growing the storage event closed set to 28 types.
Snapshot schedules keep separate successful and failed job history quotas (D-N7z). Schedule state is written as schema 6 with readable schemas `[1, 2, 3, 4, 5, 6]`; schema 1 through 5 documents load with `successfulJobsHistoryLimit: 20` and `failedJobsHistoryLimit: 20` and migrate on the next mutation. `SnapshotSchedule` and `SnapshotScheduleCreateRequest` carry `successfulJobsHistoryLimit` and `failedJobsHistoryLimit` (integers in `[0, 20]`, default 20), and `POST /snapshots/schedules` accepts the same optional fields. After each job the ledger keeps at most the newest quota captured jobs and the newest quota failed jobs per schedule; a failed job with a pending automatic retry is protected from quota trimming, cancelling a pending retry re-applies trimming, and the global cap of 256 jobs still evicts the oldest job first. Loading rejects missing, out-of-range or cross-version quota fields as `E_SNAPSHOT_SCHEDULE_STATE_CORRUPT` and rejects documents over their per-status quotas. Workbench adds a `History` column rendering `<successful> ok / <failed> failed`, and an activity export confirmation can no longer be overwritten by a history reload that raced with it.
Snapshot schedules can now be paused and resumed without catch-up (D-N7y). Schedule state is written as schema 5 with readable schemas `[1, 2, 3, 4, 5]`; schema 1 through 4 documents load with `paused: false` and migrate on the next mutation. `SnapshotSchedule` and `SnapshotScheduleCreateRequest` carry `paused`, and `POST /snapshots/schedules` accepts an optional boolean `paused` field. `due` and `dueRetries` skip paused schedules, so paused schedules neither capture on tick nor drain pending automatic retries, while pending retry records keep their `nextRetryAt`. `POST /snapshots/schedules/{id}/pause` and `/resume` are idempotent, persist atomically with rollback on write failure, emit `schedule.paused` or `schedule.resumed` only on real transitions (26 closed storage event types), and answer 404 for missing or cross-tenant schedules. Resuming a schedule whose next run fell due while paused skips the missed interval: `nextRunAt` becomes one interval after the resume instant, while a still-future `nextRunAt` is preserved. Manual runs and manual retries stay available while paused and keep the paused flag. Workbench adds `State` and `Action` columns with an accessible `Pause`/`Resume` button per schedule and offers both new event types in the activity filter.
Pending snapshot schedule retries can now be cancelled and job timelines are cursor paginated (D-N7x). Schedule state is written as schema 4 with readable schemas `[1, 2, 3, 4]`; schema 1 through 3 documents load with `retryCancelledAt: null` and migrate on the next mutation. `SnapshotScheduleJob` carries `retryCancelledAt`; `DELETE /snapshots/schedules/{id}/jobs/{jobId}/retry` clears a failed job's pending `nextRetryAt`, records `retryCancelledAt`, persists atomically with rollback, keeps the job failed and manually retryable, and answers 409 `E_SNAPSHOT_SCHEDULE_RETRY_NOT_PENDING` when nothing is pending. A cancellation emits `schedule.retry_cancelled`, extending the closed storage event set to 24 types. `GET /snapshots/schedules/{id}/jobs` accepts an exclusive `before=j<n>` cursor together with `limit` and returns `nextBefore` (`null` on the last page); `SnapshotScheduleCatalog.listJobsPage` produces the page while `listJobs` stays as a compatibility wrapper. Loading rejects corrupt cancellation records (`E_SNAPSHOT_SCHEDULE_STATE_CORRUPT`): non-ISO or pre-`finishedAt` timestamps, cancellation on a non-failed or still-pending job, or cancellation beyond the retry policy; cancelled jobs are exempt from the missing-pending-retry invariant and remain eligible for a manual retry child. Workbench adds a `Cancel retry` button for pending jobs, renders `retry cancelled <timestamp>` in the timeline and adds the new event type to the activity filter.
Snapshot schedules now support automatic exponential backoff retries (D-N7w). Schedule state is written as schema 3 (readable schemas `[1, 2, 3]`; schema 1 and 2 documents load with `retryPolicy: null` and `nextRetryAt: null` and migrate on the next write); each schedule carries an optional `retryPolicy: { maxRetries, baseDelaySeconds, maxDelaySeconds } | null` and each job carries `nextRetryAt`. `POST /snapshots/schedules` accepts the optional closed `retryPolicy`; when a job fails under a policy and `attempt <= maxRetries`, `nextRetryAt` is `finishedAt + min(maxDelaySeconds, baseDelaySeconds * 2^(attempt-1))`. Ticks and the background scheduler run due schedules first and then due automatic retries as `trigger: "auto"` jobs linked by `retryOf` with `attempt + 1`; both retry and automatic retry jobs clear the parent's `nextRetryAt` and leave the schedule's `nextRunAt`, `lastRunAt`, `lastStatus` and `lastSnapshotId` untouched. Manual retry consumes a pending automatic retry, deleting a schedule cancels its pending retries, and a pending retry whose parent was already retried is skipped. State loading rejects malformed policies, pending retries without an eligible failed parent, pending retries with a child, and `nextRetryAt` values that disagree with the backoff as `E_SNAPSHOT_SCHEDULE_STATE_CORRUPT`. Workbench exposes retry policy fields in the schedule form, a `Retry policy` column and a `next retry` suffix in the job timeline.
Snapshot schedules now keep a durable job ledger and retry timeline (D-N7v). `snapshot-schedules.json` is written as schema 2 (readable schemas `[1, 2]`; schema 1 files load with an empty ledger and migrate on the next write) and carries `nextJobSequence` plus at most 256 jobs (at most 20 per schedule), each `{ jobId: "j<n>", scheduleId, tenant, table, trigger: "schedule" | "manual" | "retry", attempt, retryOf, status: "captured" | "failed", snapshotId, error, startedAt, finishedAt }`. Scheduled and manual runs advance `nextRunAt` as before; a retry job runs the same capture and retention path for a failed parent (`attempt + 1`, `retryOf` set) and leaves every schedule field untouched. Only failed jobs without an existing retry child and below 10 attempts are retryable; everything else answers `409 E_SNAPSHOT_SCHEDULE_JOB_NOT_RETRYABLE`, and unknown schedules or jobs answer `404 E_NOT_FOUND`. `GET /snapshots/schedules/{id}/jobs` returns jobs newest first with `limit` 1..100 (default 20) and `POST /snapshots/schedules/{id}/jobs/{jobId}/retry` executes a retry; deleting a schedule cascades its jobs. `schedule.ran` activity summaries now name the job id and retry attempt, and Workbench lists recent schedule jobs with a `Retry` button on failed jobs.
Storage activity filters now also accept NATS-style dot-tokenized subject topics (D-N7u). `parseStorageEventSubjectTopicFilter` validates a `subjectTopic` value of 1..256 characters without control characters, separating tokens by `.`: `*` occupies a whole token and matches exactly one token, while `>` may only be the final token and matches one or more trailing tokens (`orders.*` covers `orders.created` but not `orders.created.v1`; `orders.>` covers both but not `orders`; `>` alone covers every non-null subject). Empty tokens, wildcards mixed with literal text, a non-final `>` and malformed values answer 400 `E_VALIDATION_FAILED`; the matcher compares tokens linearly without a regular expression. `subjectTopic` is accepted by `GET /snapshots/events`, `GET /snapshots/events/history` and `GET /snapshots/events/export`, carried on all three request types, passed through `recent`/`after` and live stream delivery, and combined conjunctively with `subject`, `subjectPattern`, `type` and the time bounds; records without a subject identifier never match a topic. `index.ts` re-exports the parser and Workbench exposes a `Subject topic` filter whose history, export and filename handling mirror the existing wildcard pattern flow.

Activity queries can now narrow subjects with wildcard patterns (D-N7s). `GET /snapshots/events`, `/snapshots/events/history` and `/snapshots/events/export` accept `subjectPattern` (1..`MAX_STORAGE_EVENT_SUBJECT_LENGTH` 256 characters without control characters; empty, over-long or control-character values answer 400 `E_VALIDATION_FAILED`). `*` matches any run of characters including separators and `?` matches exactly one character over the whole `subjectId`; the matcher is a linear two-pointer scan with no regular expression, so a user-supplied pattern cannot cause backtracking. `StorageEventStreamRequest`, `StorageEventHistoryRequest` and `StorageEventExportRequest` carry `subjectPattern`; `StorageEventLog.recent` and `after` take it as an optional trailing argument; `subject` (exact) and `subjectPattern` are conjunctive with each other, `type` and `from`/`to`, and a record with `subjectId: null` never matches a pattern. The filter applies uniformly to replay, live SSE frames, forward and backward history pages, NDJSON history/export bodies and the streaming export endpoint. Workbench adds a `Subject pattern` field (`#storage-activity-pattern`), uses the same linear matcher for live rows, sends `subjectPattern` when loading history and exporting, and appends `-pattern-<sanitized>` to exported filenames. Token-segmented topic semantics (NATS-style `*`/`>` tokens) are not implemented separately; `*` is a full-string glob.

Storage activity streams can now be bounded by queued bytes and their lifetime counters survive restarts (D-N7r). `GET /snapshots/events` accepts `queueMaxBytes` (default `DEFAULT_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES` 0 = frame count only, otherwise 256..`MAX_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES` 4194304); `StorageEventStreamRequest` carries `queueMaxBytes` and a value between 1 and 255 or above the maximum answers 400 `E_VALIDATION_FAILED`. While the response is backpressured, `pipeStorageEventStream` queues frames with their UTF-8 byte length and closes the stream with `event: closed` reason `slow_consumer` as soon as either `queueLimit` frames are queued or the next frame would push queued bytes above `queueMaxBytes`; the discarded queued frames plus the overflowing frame and their UTF-8 bytes are reported through `StorageEventLogMetrics.droppedBytes` (and `StorageEventStreamHandle.finish(reason, droppedFrames, droppedBytes)`), drain events release queued bytes as frames flush, and `max_events`/`timeout` closes flush the queue without counting drops. The journal document now stores `streamMetrics` with the seven cumulative counters (`openedStreams`, `maxEventsCloses`, `timeoutCloses`, `slowConsumerCloses`, `disconnectCloses`, `droppedFrames`, `droppedBytes`) but not the transient `activeStreams` gauge; loads validate the object strictly (unknown, missing, negative, fractional or non-numeric values raise `E_STORAGE_EVENT_LOG_CORRUPT`), older documents without it start at zero, and counters resume after a restart with `activeStreams` reset to zero. Metric writes are observational: `beginStream()` and `finish()` persist the snapshot on a best-effort basis so a failed write never fails or closes a stream, and the next successful journal write retries the full snapshot. Workbench extends its metrics label with `dropped bytes` and requests `queueLimit=64&queueMaxBytes=262144` for the live activity stream.

Storage activity retention can now also be bounded by total bytes, swept on a timer and observed through stream counters (D-N7q). `StorageEventLogOptions` accepts `maxBytes` (256..1073741824) and `pruneIntervalMs` (1000..3600000, requires `maxAgeMs`); `GET /snapshots/events/metrics` returns the journal's global stream counters `{activeStreams, openedStreams, maxEventsCloses, timeoutCloses, slowConsumerCloses, disconnectCloses, droppedFrames}`. Byte retention counts each record's UTF-8 JSON size across every tenant and evicts oldest records in append order after age pruning, always keeping the newest record even when it alone exceeds the budget; `record()` appends before pruning so the bound holds after every append and a failed persist restores age evictions, byte evictions, the appended record and its sequence. Loading a persisted journal orders records chronologically before byte pruning without rewriting the file. The optional sweep timer calls `prune()` every `pruneIntervalMs`, swallows a failed sweep (the previous window stays in memory and the next tick retries) and is stopped by an idempotent `close()`, which the server calls during shutdown. `pipeStorageEventStream` accounts stream lifetimes through `log.beginStream()`: the terminal state is counted once; `slow_consumer` closures count the overflowing frame plus dropped queued frames and disconnect closures count dropped queued frames. `limits.storageEventMaxBytes` (default 0, or 256..1073741824) and `limits.storageEventPruneIntervalMs` (default 0, or 1000..3600000, requiring a positive `storageEventMaxAgeMs`) configure the same bounds; Workbench shows `Activity streams: N opened, N active, N slow-consumer closes, N dropped frames.` under the storage activity timeline.

Storage activity can now be narrowed to one affected resource and streamed under explicit backpressure (D-N7p). `GET /snapshots/events`, `/snapshots/events/history` and `/snapshots/events/export` accept `subject`, an exact match against the record's `subjectId` (1..256 characters without control characters; empty, over-long or control-character values answer 400 `E_VALIDATION_FAILED`). `subject` combines with `type` and `from`/`to` on every surface, applies to SSE replay and live frames, and is carried by `StorageEventStreamRequest`/`StorageEventHistoryRequest`/`StorageEventExportRequest`; `StorageEventLog.recent`, `after`, `history` and `matching` accept the optional subject filter and ignore records with a different or missing subject. `GET /snapshots/events` also accepts `queueLimit` (default `DEFAULT_STORAGE_EVENT_STREAM_QUEUE_LIMIT` 64, range 1..`MAX_STORAGE_EVENT_STREAM_QUEUE_LIMIT` 256). `pipeStorageEventStream` writes frames directly while the response accepts them and queues up to `queueLimit` frames once `write` reports backpressure; a `drain` event flushes queued frames oldest first (re-arming the wait when the writer blocks again), frames beyond the bound close the stream with `event: closed` and reason `slow_consumer` after dropping the pending queue, heartbeats are skipped while blocked, and a `max_events` or `timeout` close flushes queued frames before its closed frame; client disconnect clears the queue and stops draining. Workbench adds the `#storage-activity-subject` filter, sends `subject` to history and export, matches live frames client-side and appends `-subject-<subject>` to the exported filename.

Named alarm subscribers now coordinate competing consumers through leases and charge events on a rolling window (D-N6dv). `EXTENSION_APPROVAL_ALARM_SUBSCRIBERS_SCHEMA` is 2: each record carries `lease: {owner, expiresAt} | null` and a `leaseEpoch`, and a schema 1 document migrates in memory (no lease, epoch 0, its fixed window becomes one batch) before rewriting as schema 2. `claim(tenant, name, {owner, ttlMs?})` (ttl 1000..600000, default 30000) grants a fresh lease with `leaseEpoch + 1` to an unclaimed or lapsed subscriber, renews the same owner without shortening an existing longer expiry, and refuses other owners with `E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD` (409, retryable, details `owner`/`expiresAt`/`epoch`); `release(tenant, name, owner)` clears a lease held by `owner` (live or lapsed) and advances the epoch so stale acknowledgments are fenced, while an unclaimed subscriber returns unchanged. `ack` accepts `{cursor, epoch?}`: while another consumer's live lease exists the epoch is required and must equal `leaseEpoch`, and any mismatched epoch is refused. `parseExtensionAlarmSubscriberLeaseBody`, `parseExtensionAlarmSubscriberLeaseOwner` and `parseExtensionAlarmSubscriberEpoch` validate inputs. Event quota usage is stored as timestamped batches (`entries: [{at, count}]`, at most `MAX_EXTENSION_ALARM_SUBSCRIBER_USAGE_BATCHES` 65536) that lapse one by one inside a rolling sixty-second window: a page charges only what it returns, merges batches charged in the same millisecond, and a refusal reports `used` and the `retryAfterSeconds` until enough oldest batches lapse (60 seconds when no batch is active and the page alone exceeds the quota). `quotaStatus.usage.windowResetAt` now reports when the oldest live batch lapses, and `setQuota`/`clearQuota` prune stale batches. `EXTENSION_APPROVAL_ALARM_STREAM_QUERY_KEYS` gains `epoch`; the named SSE route rejects `epoch` without `tenant` and `subscriber`, passes the bound epoch to every automatic acknowledgment so a leased subscriber can resume and advance, and a connection against another consumer's live lease writes its first frame then closes with `commit_failed`. `extension-lifecycle.ts` exposes `claimApprovalAlarmSubscriberLease` and `releaseApprovalAlarmSubscriberLease`; the server adds `POST /control/extensions/lifecycle/approvals/alarms/subscribers/:tenant/:name/lease` and `DELETE .../lease?owner=` beside the subscriber routes, and the ack route accepts the optional `epoch`. `errors.ts` registers `E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD` and `index.ts` exports the new constants, parsers and types.

Alarm journal following now survives watcher failures and slow SSE clients (D-N6dx). When an `fs.watch` watcher cannot start or stops on an error, `ExtensionApprovalAlarmStream` keeps the journal covered by the configured poll interval or a dedicated fallback poll timer and retries the watcher on `watchRetryMs` (default 1000ms, 20..60000), clearing `watchError`, resetting `watchRetries` and stopping fallback polling once healthy; `watchRetries` and `fallbackPolling` are exposed on the stream and in `approvalAlarmFederationStatus().stream`, with `approvalAlarmWatchRetryMs`/`extensionAlarmWatch.retryMs` wired through the lifecycle surface and server. `pipeExtensionApprovalAlarmStream` buffers alarm frames while `write` reports backpressure up to `MAX_EXTENSION_APPROVAL_ALARM_STREAM_PENDING_FRAMES` (256), pauses heartbeats, invokes `onDeliver` only as frames reach the response, flushes on `drain`, closes a stuck client with the `backpressure` reason without acknowledging dropped frames, and flushes queued frames before a `max_events` terminal frame.

Alarm subscribers now support `ack_wait`-style redelivery and burst token-bucket quotas (D-N6dy). `ExtensionApprovalAlarmSubscriberRegistry` accepts `ackWaitMs` (1000..600000): a read page marks returned events in flight for that wait, hides live in-flight events from later pages while reporting them in `inflight` and visible `pending`/`more`, redelivers lapsed entries with incremented delivery counts and a `redelivered` count, clears entries at or below an acknowledged cursor, and abandons them when a lease is taken over, released or a subscriber's filter changes; without `ackWaitMs` reads remain stateless peeks with zeroed counters. Quotas accept an optional `burstEvents` capacity (1..1000000) that replaces the rolling window with a persisted token bucket: the bucket starts full, refills at `eventsPerMinute` with exact millisecond remainders, allows bursts up to capacity and refuses oversized pages with `E_QUOTA_EXCEEDED` reporting `used`, `capacity`, `tokens` and `retryAfterSeconds`; `quotaStatus` adds `bucket: {tokens, capacity}`, `setQuota` refills the previous quota before clamping tokens to a changed capacity, clearing or switching back to rolling batches drops stored buckets, and the registry document schema rises to 3 (schema 1 and 2 documents migrate in memory, schema 3 persists `inflight` entries and `buckets` beside cursors and usage). The lifecycle surface option `approvalAlarmSubscriberAckWaitMs` and server option `extensionAlarmSubscribers.ackWaitMs` pass the wait through, and Workbench quota observations carry optional `burstEvents` and `bucketTokens`.

Named alarm subscribers, their stored leases and tenant quota usage are now observable in the Workbench extension panel (D-N6dw). `packages/extensions/workbench/src/observability.ts` adds `WorkbenchExtensionAlarmSubscriberLeaseObservation` (`owner`, `expiresAt`), `WorkbenchExtensionAlarmSubscriberObservation` (`tenant`, `name`, `cursor`, `types`, `createdAt`, `updatedAt`, `lease`, `leaseEpoch`) and `WorkbenchExtensionAlarmSubscriberQuotaObservation` (`tenant`, `subscribers`, `eventsPerMinute`, `subscriberCount`, `eventsUsed`, `windowResetAt`), extends `WorkbenchExtensionObservation` and `WorkbenchExtensionOverview` with `alarmSubscribers` and `alarmSubscriberQuotas`, and appends both to `EXTENSION_OBSERVATION_FIELDS` so the observation digest and field-level deltas cover them. `sliceExtensionAlarmSubscribers` and `sliceExtensionAlarmSubscriberQuotas` bound both lists by the observation limit while the summary counts the full observation (`alarmSubscribers`, `leasedAlarmSubscribers` and `alarmSubscriberTenants`); legacy restored observations missing the fields project as empty. `quotaStatuses()` on `ExtensionApprovalAlarmSubscriberRegistry` returns one sorted quota status per tenant holding subscribers, a quota override or usage batches, `extension-lifecycle.ts` exposes it as `approvalAlarmSubscriberQuotas()`, and `extension-observation.ts` projects both lists. The Workbench page renders an Alarm subscribers table (tenant, subscriber, cursor, types, lease holder, lease expiry stamped `[active]` or `[expired]` at render time, fencing epoch), a Subscriber quotas table (subscribers used/limit, events window used/limit, window reset) and a summary line.

Approval alarms now carry named, tenant-scoped subscribers with durable cursors and per-tenant quotas (D-N6du). `packages/node/src/http/extension-alarm-subscribers.ts` adds `ExtensionApprovalAlarmSubscriberRegistry` over `EXTENSION_APPROVAL_ALARM_SUBSCRIBERS_SCHEMA` 1 in `extension-alarm-subscribers.json`: each subscriber records `tenant`, `name`, monotonic `cursor`, an optional closed `types` filter and `createdAt`/`updatedAt`; `declare` creates at the supplied cursor or stream head under the tenant subscriber quota (default 32, 1..1024) and refuses excess with `E_QUOTA_EXCEEDED`, while updating an existing subscriber keeps its cursor unless equal and is idempotent for unchanged filters; `read` answers a filtered cursor page (`events`, `count`, `cursor`, `nextAfter`, `earliestSeq`, `latestSeq`, `pending`, `more`) without moving the cursor and charges the tenant fixed 60-second event window (default 600, 1..1000000; a page that would exceed the remaining quota refuses with `E_QUOTA_EXCEEDED` including `retryAfterSeconds` and charges nothing); `ack` advances monotonically up to `latestSeq` and is idempotent at the current cursor; `remove`, `list`, `get`, `quotaStatus`, `setQuota` (merging omitted fields) and `clearQuota` complete the surface. A file-backed registry holds the shared ledger lock around reload and atomic `0600` write-back through a renamed temporary file, starts empty for a missing file, refuses malformed, foreign-schema, duplicate or out-of-range documents with `E_EXTENSION_ALARM_SUBSCRIBER_CORRUPT` and read, write or lock failures with retryable `E_EXTENSION_ALARM_SUBSCRIBER_FAILED`. `extension-alarm-stream.ts` widens the SSE query key set with `tenant` and `subscriber` and adds optional `types` filtering plus an `onDeliver` callback to `pipeExtensionApprovalAlarmStream`; a throwing callback closes the connection with `commit_failed`. `extension-lifecycle.ts` adds `approvalAlarmSubscriberFile` and `approvalAlarmSubscriberQuota`, exposes registry, list, get, declare, read, ack, remove and quota methods, and syncs the alarm journal before subscriber operations. `NovaServerOptions.extensionAlarmSubscribers` (`ExtensionAlarmSubscribersOptions`: `enabled?`, `quota?`) persists subscribers under `<dataDir>/extension-alarm-subscribers.json` by default and `enabled: false` keeps them in memory; the node serves `GET /control/extensions/lifecycle/approvals/alarms/subscribers`, `PUT`/`DELETE .../subscribers/:tenant/:name`, `GET .../subscribers/:tenant/:name/events`, `POST .../subscribers/:tenant/:name/ack` and `GET`/`PUT`/`DELETE .../subscriber-quotas/:tenant`, and the SSE route with `tenant` and `subscriber` resumes from the stored cursor or a valid `Last-Event-ID`, filters by the subscriber's types and acknowledges every delivered frame without moving backwards. `errors.ts` registers `E_EXTENSION_ALARM_SUBSCRIBER_CORRUPT` (500, non-retryable) and `E_EXTENSION_ALARM_SUBSCRIBER_FAILED` (500, retryable), and `index.ts` exports the new constants, registry, parsers and types.

Alarm monitoring is now push-based across processes and nodes (D-N6dt). `ExtensionApprovalAlarmStream` adds `followMode: 'watch'` (with `watchDebounceMs`, default 10ms) which watches the journal directory with `fs.watch`, creates missing parent directories, ignores unrelated entries, coalesces change bursts into one debounced `syncFromJournal` and exposes `followMode`, `watching` and `watchError`; a watcher that cannot start records `watchError` without failing construction. `ExtensionLifecycleSurfaceOptions` gains `approvalAlarmFollowMode` and `approvalAlarmWatchDebounceMs`, and `ExtensionApprovalAlarmFederationStatus` reports the local `stream` watcher state. `ExtensionApprovalAlarmReplicator` adds `mode: 'stream'`, following each configured source's `GET /control/extensions/lifecycle/approvals/alarms/stream` SSE feed with a `Last-Event-ID` cursor, reconnecting after clean closes or failures with `retryMs`, resetting the cursor to zero when the peer answers `409 E_RESUME_UNAVAILABLE`, parsing comments, multi-line `data`, id-less frames and ignoring malformed or non-alarm frames; its `status()` reports `mode` plus per-source `connections` (`sourceId`, `connected`, `reconnects`, `lastEventAt`, `lastError`), and `dispose()` aborts open streams and sleeping reconnects. `server.ts` adds `extensionAlarmWatch` (`enabled` default true, `debounceMs` default 10) so nodes watch their alarm journal by default while `enabled: false` keeps polling only.
Release notification dead letters now back off exponentially, callback failures are parked and replayed under the same policy, and webhook recipients route and format their broadcasts (D-N6di). The automatic redrive policy gains closed `backoffMultiplier` (integer 1..10, default 2) and `maxDelayMs` (integer 0..3600000, default 3600000) fields; `extensionReleaseGateRedriveDelay(policy, spentRedrives)` computes `delayMs * backoffMultiplier ** spentRedrives` clamped to `maxDelayMs` by iterative multiplication, so webhook dead-letter redrives spread out instead of repeating a fixed interval. Reminder and escalation callbacks now park exhausted failures as `reminderDeadLetter` and `escalationDeadLetters` on the approval record instead of leaving only an exhausted retry: each reminder and escalation sweep first clears due dead letters and their retry, spends one bounded redrive unit per due escalation level (`reminderRedrives`, `escalationRedrives`, capped by `maxRedrives`), and keeps not-yet-due escalation levels; a successful escalation delivery at `reached` drops dead letters and the retry at or below the reached level. Record parsing rejects inconsistent letters (wrong attempts, out-of-window timestamps, levels at or below `escalatedLevel`, over-budget redrives, or a parked letter without its exhausted retry). Webhook configuration becomes a recipient descriptor `{ id?, callback, when?, template? }`: `id` defaults to `recipient-<index>` and must be unique, `when` is a release gate condition over the change facts evaluated per record, and `template` is a closed placeholder template (`approvalId`, `slotId`, `action`, `fromVersion`, `fromEntry`, `toVersion`, `toEntry`, `requestedAt`, `expiresAt`, `quorum`, `signoffs`; up to 1024 characters) rendered into `delivery.message` next to `delivery.recipientId`. Dispatch delivers only to matching recipients and marks a record with no matching recipient complete, `releases().gate.webhooks` lists the recipients, observations project the new record and gate state, and Workbench renders the backoff policy, broadcast ids and callback dead letters.
Webhook signing keys now carry a lifecycle without restarting nodes (D-N6dh). Signing key inputs accept an optional integer `expiresAt` epoch and remain a closed shape (`id`, `secret`, `expiresAt`); `parseExtensionReleaseGateSignatureTolerancePolicy` validates the receiver-facing timestamp tolerance as a number, a closed `{ toleranceMs? }` object or `null`/`undefined` (default 300000 ms, maximum 3600000 ms). At dispatch time `selectExtensionReleaseGateSigningKey` walks the rotation list and signs with the first key that is neither revoked nor expired, so an expired active key falls through to its standby; when signing is configured and no key is usable, the sweep delivers nothing rather than downgrading to unsigned. `verifyExtensionReleaseGateWebhook` verifies `{ signature, payload, signing, now, toleranceMs?, revokedKeyIds? }` and answers `{ ok, reason }` in a fixed order: `unsupported-algorithm`, non-integer timestamp `invalid-signature`, `unknown-key`, `key-revoked`, `key-expired`, `future-timestamp`, `stale-timestamp`, then constant-time HMAC `invalid-signature`. Revocations live in the shared atomic ledger `extension-release-signing-revocations.json` (schema 1, manifest-scoped, up to 32 oldest-first `{ keyId, revokedAt, reason? }` records) written through `ExtensionReleaseSigningKeyRevocationStore` under the cross-process ledger lock; `revokeReleaseSigningKey` is permanent and idempotent and refuses unconfigured keys with `E_NOT_FOUND`. `releases().gate` exposes `signingKeys`, `signingRevocations` and `signatureToleranceMs`, `releaseSigningKeys()` serves the same audit view, observations project all three, and Workbench renders `keys <id:status@expiry>`, `revoked ...` and `tolerance ...`.

Outbound release approval webhooks can now be signed with rotating keys and failing recipients are parked in a dead-letter queue for replay (D-N6df). `parseExtensionReleaseGateWebhookSigning` accepts a bare secret, one `{ id?, secret }` key or a rotation list of up to 8 distinct keys whose first key signs and whose secret material is never exposed; `signExtensionReleaseGateWebhook` and `verifyExtensionReleaseGateWebhookSignature` define the hex HMAC-SHA256 over `${timestamp}.${JSON.stringify(payload)}` with constant-time verification. Webhook callbacks receive a second `delivery` argument `{ recipient, attempt, signature? }`, the signature is recomputed with the active key and the current attempt instant, the release gate summary exposes `webhookSigning: { activeKeyId, keyIds }`, and observations and Workbench project the signing key ids and dead letters. Recipients that exhaust their configured attempts record a validated `webhookDeadLetters` entry (`{ recipient, attempts, failedAt }`, matched one-to-one with an exhausted delivery) so operators can see them; `ExtensionUpgradeSurface.replayReleaseGateDeadLetter(approvalId, { recipient })` resets that recipient to `attempts: 0`, clears the dead letter and dispatches immediately, returning `{ approval, delivered }`. The route `POST /control/extensions/releases/approvals/{approvalId}/dead-letters/replay` wraps the same operation and returns `approval`, `delivered` and refreshed `releases`.

Operators can now manage release change-freeze windows at runtime and notifications retry and broadcast across recipients (D-N6de). A new `ExtensionReleaseFreezeWindowStore` (in `release-freeze-windows.ts`, re-exported from `index.ts`) persists at most 64 operator-managed windows per manifest in `extension-release-freeze-windows.json` with schema 1, validates lock budgets like the other extension ledgers, reads tolerantly and performs atomic locked read-modify-write updates; `ExtensionUpgradeSurface` exposes `managedReleaseFreezeWindows()`, `createReleaseFreezeWindow()`, `setReleaseFreezeWindowEnabled()` and `deleteReleaseFreezeWindow()`, and the HTTP routes `GET`/`POST /control/extensions/releases/freeze-windows` plus `PATCH`/`DELETE /control/extensions/releases/freeze-windows/{windowId}` wrap them. Enabled managed windows are merged with the configured static and rule windows when the gate evaluates a change, so they hold an approved upgrade back without blocking sign-offs, and disabling or deleting the window lets the next refresh apply it; duplicate identifiers answer the new `E_EXTENSION_RELEASE_FREEZE_WINDOW_EXISTS` (409), unknown identifiers `E_NOT_FOUND`, and the 65th window `E_VALIDATION_FAILED`. Release gate records now persist `reminderRetry`, `escalationRetry` and per-recipient `webhookDeliveries`, and `releaseGateRetry`/`extensionReleases.retry` configures an exponential backoff budget (`maxAttempts` default 3 within 1..10, `backoffMs` default 1000 within 0..3600000) for reminders, escalations and webhooks; failed attempts wait for their next allowed instant, exhausted deliveries stop, successful ones clear retry state, and reaching a higher escalation level resets attempt accounting. `releaseGateWebhook`/`webhook` accepts up to 8 ordered recipients with independent delivery progress and records `webhookAt` only once every recipient accepted, while `releaseGateCallbackToken`/`callbackToken` accepts up to 8 distinct rotation secrets compared in constant time. Observations expose `retry` and `managedFreezeWindows`, and the Workbench release panel renders both.

Release approval gate records and declaration history can now be shared by several nodes (D-N6dd). `ExtensionReleaseGateStore` and `ExtensionReleaseHistoryStore` accept `lockTimeoutMs`/`lockStaleMs` budgets (defaults 2000 ms / 10000 ms) and expose `update<T>(manifest, mutate)`, a locked read-modify-write over the existing `extension-ledger-lock.ts` file lock: the callback receives the latest records or declarations any node wrote, returns `null` to skip the write or a replacement list to replace the checkpoint atomically (temporary files use a pid-and-sequence suffix, so writers never collide), and a lock timeout or failed replacement raises the retryable `E_EXTENSION_RELEASE_STORE_FAILED` (HTTP 500) without leaving temporary or lock files behind. History entries carry an optional `textDigest` (SHA-256 of the manifest text): text already accepted by another node is skipped without moving its timestamp, semantically equivalent rewritten text with a new digest records a fresh declaration, and legacy entries without a digest reconcile once on first observation. Every release gate transition (evaluation, completion, approve/reject, reminder, escalation, webhook dispatch and expiry sweep) runs through a locked transaction while `releases()` and each evaluation refresh the in-memory declaration journal from the shared history, so nodes sharing the checkpoint pair see consistent approvals, history and `previous` diff, and tolerate records pruned by another node.

Release gate rules can now carry declarative condition expressions (D-N6dc). A rule's optional `condition` is a bounded CEL-style expression over nine change facts (`action`, `slot`, `version`, `fromVersion`, `entry`, `fromEntry`, `major`, `fromMajor`, `majorDelta`): string, decimal number, boolean and `null` literals, non-empty lists of strings or numbers, the string methods `startsWith`, `endsWith` and `contains`, unary `!` and `-`, `*`, `/`, `%`, `+`, `-`, comparisons, `in`, `&&` and `||`, and parentheses. Sources are limited to 512 characters, 128 tokens and 32 list items, and a condition-only rule is a valid rule. The parser checks syntax, fact names, method names and static operand types once at policy load, reporting `ConfigError` at `rules[i].condition`, and compiles the expression into a frozen tree that is evaluated without host evaluation or regular expressions. `null` propagates through arithmetic, unary operators and string methods, ordering comparisons with `null` answer `false`, equality treats `null` as equal only to `null`, and logical operators read `null` as false; the final condition matches only when the expression yields exactly `true`. Matching condition rules widen gating, raise quorum, shorten TTL and scope freeze windows exactly like other rule predicates; the summary carries the source string, observations expose `condition` (or `null`) and the Workbench rule text shows `when <condition>`.

Classic Prometheus histograms can now be aggregated to a quantile (D-N6db). `histogram_quantile(q, v)` consumes an instant vector of `le`-labelled bucket samples, groups them by every label except `__name__` and `le`, and ignores samples whose `le` bound is missing or not a strict decimal number or Go infinity spelling. Each group's buckets are sorted, duplicate upper bounds coalesce by summing counts, cumulative counts are forced monotonic and a `+Inf` bucket is required. The quantile is linearly interpolated inside the bucket that holds `q * observations` using Prometheus' rank rules (`q` NaN yields NaN, `q < 0` yields `-Inf`, `q > 1` yields `+Inf`, a rank beyond the last finite bucket returns the second-highest bound, a first non-positive bound is returned directly, missing observations yield NaN); outputs drop `__name__` and `le`. The parser validates the `(scalar, instant vector)` signature and the function catalogue grows to 64 entries.

Weekly freeze windows can now be evaluated in a named IANA time zone (D-N6cz). A weekly window accepts an optional `timezone` (a trimmed, non-empty IANA identifier of at most 64 characters, validated through `Intl.DateTimeFormat`); the window's `days`, `startMinute` and `endMinute` are then read on that zone's local wall clock, and the window end resolves the local wall-clock end to its epoch instant through a two-pass offset lookup, so spring-forward and fall-back boundaries land on the intended moment. Omitted `timezone` keeps UTC evaluation, dated windows reject a `timezone`, and slot scoping, rule windows, overlap resolution, approvals deferring application and the record-level freeze all inherit the zone unchanged. The summary, observation and Workbench expose `timezone` (`null` for UTC or dated windows) and label weekly windows as `<days> HH:MM-HH:MM <zone>`.

Release freeze windows became dated and scoped (D-N6cy) so change calendars can cover one-off events and individual slots or rules. A freeze window is either weekly (`{ days, startMinute, endMinute }`, UTC) or dated (`{ startAt, endAt }` epoch ms, inclusive start, exclusive end), optionally with a non-empty unique `slots` list that limits the window to those slots. `freezeWindows` remains a policy-level list; each conditional rule may also declare `freezeWindows`, which apply only to changes the rule matches. `extensionReleaseGateFrozenUntil(windows, now, slotId?)` evaluates both shapes, filters slot-scoped windows when a slot is supplied and reports the latest end across overlaps; `extensionReleaseGateRecordFrozenUntil(policy, record, now)` adds matching-rule windows to the policy windows and is the single freeze calculation used by `decideExtensionReleaseGate` and by the approved-record apply path, so an approval that reaches quorum inside any applicable window stays `approved` and applies on the next refresh after the latest window ends. The summary, observation and Workbench expose both shapes and rule windows.

Bidirectional release approval callbacks (D-N6cx) close the gap left by notifications that end at this node. On the outbound side, `dispatchReleaseGateWebhooks()` delivers one `ExtensionReleaseGateWebhook` payload (`{ approvalId, slotId, action, fromVersion, fromEntry, toVersion, toEntry, requestedAt, expiresAt, quorum, signoffs }`) per pending record through the host-supplied `releaseGateWebhook` callback (server option `extensionReleases.webhook`), persists `webhookAt` after success, retries synchronous throws and asynchronous rejections on a later sweep, skips records decided inside the callback, shares one in-flight pass between concurrent calls, returns 0 for reentrant calls, and runs on the release watcher polling interval whenever a deadline or webhook is configured. On the inbound side, `POST /control/extensions/releases/approvals/:approvalId/callback` and `callbackReleaseGate()` require a configured `callbackToken` (server) or `releaseGateCallbackToken` (surface), compare the `x-novadb-callback-token` header in constant time, validate the closed body `{ callbackId, decision, decidedBy?, reason? }`, apply approve/reject through the same path as local sign-offs, persist a `callbackReceipts` entry (up to 10 unique ids), answer replays of a stored `callbackId` with the saved receipt and `replayed: true`, deduplicate concurrent deliveries of one `callbackId`, and answer `E_EXTENSION_RELEASE_CALLBACK_UNAVAILABLE` when no token is configured. The gate observation and Workbench expose `webhookAt` and receipt lists, and pending rows append `[webhook <ISO>]` and `[callback <decision> <ISO>]`.

Escalating release notifications (D-N6cw) close the gap left by a single pre-expiry reminder when nobody acts on the first notice. The release approval policy accepts an optional `escalations` list of one to eight `{ beforeMs }` steps, each an integer in `[1000, 604800000]`, sorted from the earliest threshold (level 1) to the latest. `escalateReleaseGate()` computes the highest level whose `expiresAt - beforeMs` threshold has been reached for each pending record with a deadline, invokes the host-supplied `releaseGateEscalation` callback (server option `extensionReleases.escalation`) with `{ approvalId, slotId, action, toVersion, requestedAt, expiresAt, quorum, signoffs, level, escalateAt, totalLevels }`, and records the durable `escalatedLevel`/`escalatedAt` pair on the record and in the checkpoint. Only the highest reached level is delivered, so levels skipped by a clock jump are not replayed; synchronous throws and asynchronous rejections leave the record unchanged for a later retry, records decided inside the callback are skipped, concurrent sweeps share one in-flight pass, and a synchronous reentrant call from inside a callback returns 0 instead of starting a nested sweep. The release watcher delivers due escalations on its polling interval alongside the reminder and expiry sweeps. The gate summary, observation and Workbench expose `escalations`, `escalatedLevel` and `escalatedAt`.

Pre-expiry release reminders (D-N6cv) close the gap left by approvals that expired silently when nobody acted on them in time. The release approval policy accepts an optional `remindBeforeMs` in `[1000, 604800000]`. A pending record with a captured `expiresAt` becomes due at `expiresAt - remindBeforeMs`; `remindReleaseGate()` walks the due records, invokes the host-supplied `releaseGateReminder` callback (server option `extensionReleases.reminder`) with the record identity and deadline, and records `remindedAt` on the record and in the checkpoint. A record is reminded once: a failed callback leaves `remindedAt` unset for a later retry, while a record decided inside the callback is left untouched; records without a deadline, without a lead time, without a callback, or no longer pending are skipped. The release watcher delivers due reminders on its polling interval, and concurrent sweeps share one in-flight pass. The gate summary, observation and Workbench policy line expose `remindBeforeMs` and the per-record `remindedAt`.

Weekly release freeze windows (D-N6cu) close the gap left by approvals that only bound how long a record stays signable, not when a change is allowed to land. The release approval policy accepts optional `freezeWindows`: up to 16 weekly UTC windows, each listing unique week days `0` (Sunday) to `6` (Saturday), an inclusive `startMinute` and an exclusive `endMinute` greater than `startMinute`. `extensionReleaseGateFrozenUntil` computes the latest end among the windows covering an instant; inside a freeze window a manifest change that would apply (an un-gated change, or an approved/applied/failed record) refuses with 409 `E_EXTENSION_RELEASE_FROZEN` carrying `frozenUntil`. Freeze windows never block the approval process itself: an unapproved gated change still opens or keeps its pending record, duplicate and partial sign-offs still work, and a final sign-off that reaches quorum records `approved` but defers the apply until the next refresh after the window ends; a rejected record keeps refusing, and an expired pending record keeps taking precedence over the freeze. The summary, observation and Workbench policy line expose `freezeWindows`.

Time-bounded release approvals (D-N6ct) close the gap left by approvals that stayed pending forever when nobody signed them: a policy or rule can now bound how long a pending record stays actionable. The gate accepts an optional `ttlMs` on the base policy and on each conditional rule (1 s to 7 days); when a gated record opens it captures `expiresAt = requestedAt + ttlMs`, taking the shortest TTL among the base policy and all matching rules, alongside the captured quorum. Once the clock reaches `expiresAt` a pending record is `expired`: a refresh transitions it and reports the expired outcome, an approve or reject call marks it `expired` and answers 409 `E_EXTENSION_RELEASE_APPROVAL_EXPIRED` without recording the decision, partial sign-offs stay on the record for audit, and the next refresh opens a fresh pending record with a new id and deadline. While the release watcher polls, a deadline sweep on the same polling interval transitions due pending records so the approval list never shows a stale pending record; gates without any TTL do not start the sweep and legacy checkpoints without `expiresAt` keep their previous semantics. The summary exposes policy `ttlMs`, each rule's `ttlMs` and each record's `expiresAt`, projected through the observation and shown in the Workbench release panel.

Conditional release approval rules (D-N6cs) close the gap left by a flat quorum policy, where one number applied to every gated change regardless of how risky the version jump was. A release approval policy now accepts `rules`: declarative predicates over the change kind, slot id, semantic major-version distance and target major floor, each requiring its own quorum. A matching rule can widen the gate beyond the base `actions`/`slots` scope or raise the quorum, and the effective quorum is the highest value among the base gate and every matching rule, snapped onto the pending record when it opens so later policy edits never rewrite an existing decision. Versions that do not parse as strict semantic versions never satisfy version predicates. The resolved rules are returned in `releases().gate.rules`, projected through the observation and shown in the Workbench release panel.

Multi-approver release approval quorum (D-N6cr) closes the gap left by single-sign-off release approvals, where one operator could approve any gated manifest change. A policy now carries `quorum` (1-10, default 1) and every approval record captures the quorum required when it opened plus the list of sign-offs recorded so far. `approveReleaseGate` records one sign-off per distinct actor and refuses a second sign-off from the same actor (the anonymous operator counts as one actor) with `409 E_EXTENSION_APPROVAL_DUPLICATE`; a sign-off that leaves the record below quorum keeps it `pending`, persists the checkpoint and answers the pending record without touching the lease; the sign-off that reaches the quorum approves and applies the target through the same per-slot guard, audit trail and lease checkpoint, so a failed completion keeps every sign-off and stays retryable. A rejection from any pending record preserves the partial sign-offs. Checkpoints written before the quorum existed still read as quorum one with no sign-offs. The Workbench observation projects the gate quorum, per-record quorum and sign-offs, and the release panel shows `pending signed/required` and the signer list.

Release manifest change approval gate (D-N6cq) closes the gap left by a manifest watcher that applied every declared change as soon as it was parsed, leaving no way to stop a risky version bump between reading the manifest and loading the artifact. `packages/node/src/http/release-gate.ts` adds a declarative policy over manifest changes: which change kinds (`added`, `removed`, `updated`) and which slots require approval. The surface evaluates the gate for every manifest-driven upgrade against the structured diff of the current accepted declaration and records one pending approval per `(slotId, toVersion, toEntry)` target, persisting the records in an atomically replaced manifest-scoped checkpoint (`extension-release-gate.json`, schema 1, at most 200 records) with tolerant reads and best-effort writes. A gated change reported as `failed` (`E_EXTENSION_RELEASE_APPROVAL_REQUIRED`) keeps the active lease; a rejected target is refused with `E_EXTENSION_RELEASE_APPROVAL_REJECTED`; an approved target re-enters the same per-slot guard, audit trail and lease checkpoint as a direct upgrade, so an approval either lands as `applied` or fails into a retryable `failed` record with its error. `GET /control/extensions/releases/approvals` lists the records and `POST .../approvals/:approvalId/approve|reject` decides them. The Workbench observation projects `releases.gate`, the summary counts `releaseApprovals` and `pendingReleaseApprovals`, and the release panel renders a Release approvals table.

Persisted release declaration history (D-N6cp) closes the gap left by an in-memory declaration journal, which forgot every accepted declaration on restart so the structured diff reset and the first refresh after a restart looked like a brand-new manifest. `ExtensionReleaseHistoryStore` in `packages/node/src/http/release-history.ts` owns a manifest-scoped atomically replaced JSON checkpoint (`extension-release-history.json`, schema 1) holding at most 32 accepted declarations oldest first. Reading is tolerant: a missing, malformed, foreign-schema or foreign-manifest file answers an empty history and malformed entries are skipped while valid entries survive. Writing never throws: it returns `false` when the destination cannot be replaced. `ExtensionUpgradeSurface` accepts `releaseHistoryFile`, restores the newest entry as the accepted baseline and the second newest as the diff parent on startup, restores the oldest-first history newest first into memory, and appends one `{ acceptedAt, slots }` entry with slot-sorted slots per accepted declaration, trimming to the newest 32 and writing the document oldest first. The first refresh after a restart reconciles the restored baseline with the re-read manifest: an equivalent declaration only refreshes the cached text, so it neither duplicates history nor moves `acceptedAt`, while a moved manifest is accepted and appended normally. `releases().history` is served newest first, the default server wires `dataDir/extension-release-history.json`, the Workbench observation projects `releases.history`, the summary adds `releaseHistory` and the release panel renders an Accepted declarations table.

Structured release manifest declaration diff (D-N6co) closes the gap left by a raw manifest body and flat declared targets, which showed the current declaration but not what the last accepted manifest changed. `ExtensionUpgradeSurface` intercepts the exact manifest text the release watcher reads through its `readFile` hook, parses it with the same rule the watcher uses and journals the last two accepted declarations. `releases().diff` (also served by `GET /control/extensions/releases` and the refresh/start/stop replies) answers `{ manifest, acceptedAt, changed, added, removed, updated, unchanged }`: added and removed declarations come from the two sides, updated slots carry both versions and entries plus `versionChanged`/`entryChanged`, and inputs are sorted by slot id. The comparison is semantic, so a whitespace, key-order or formatting rewrite reports `changed: false` with all slots unchanged; a rejected manifest and a forced replay of identical text leave the journal alone, and `diff` is `null` before the first acceptance. The Workbench observation projects `releases.diff`, the summary counts changed slots in `releaseChanges`, and the release panel renders a Manifest changes table.

Rolling upgrade startup auto-recovery and event trajectory merge (D-N6cn) close the gap left by manual-only recovery, where a restarted node needed an operator to call `POST /control/upgrades/recover` and the continued rollout started a new event trail without the events recorded before the restart. `ClusterUpgradeSurface.autoRecover()` re-drives the newest interrupted plan without throwing and reports `{ attempted, recovered, planId?, skippedNodes?, inheritedEvents?, error? }` (`null` when no journal is configured); a refusal is translated into `{ code, message }` so a node can start even when an old plan no longer validates. Recovered runs prepend the interrupted snapshot's events to the live status returned by `recover`, `status`, `pause`, `resume` and `rollback`, and every persisted snapshot carries the merged trajectory, while a fresh `start` under the same plan id drops the inherited prefix. `ClusterNodeConfig.upgradeAutoRecover` is an opt-in boolean that requires `upgrade` ports, advertises `upgrade-auto-recovery`, and makes `start()` attempt `autoRecover()` after federation starts; `GET /control/upgrades/recovery` returns the last startup report (`null` until attempted or when disabled).

Lifecycle replay of checkpointed extension installs (D-N6cl) closes the gap left by checkpoint-only restores, where a restarted node remembered slot snapshots and events but could not serve the extension until it touched a registry again. `lifecycle-replay.ts` adds a local-only inspection path and a replay-aware downloader adapter that sits in front of the configured downloader. During replay, packages resolve from `<root>/<slot>/<version>` after the same manifest, entry and containment checks the npm downloader applies; every failure is an `ExtensionDownloadError` and no network request is made. `ExtensionLifecycleSurface.replayInstalled()` validates each checkpointed slot first and leaves a slot on its restored snapshot when any installed package is missing or malformed, reporting the failure rather than half-replaying it. Valid slots register every installed version, start the active version (loading a distinct standby afterwards when recorded), load a loaded slot's standby version, append the resulting lifecycle events and persist the merged checkpoint; the result is exposed through `lastReplay()` and the new `GET /control/extensions/lifecycle/replay` route. The node server awaits replay in `listen()` before binding, so a restart restores live extension state offline before the first request arrives.
Durable Workbench replay windows (D-N6ck) keep the stream resume state across gateway restarts. The observation and alarm replay logs export their retained windows and restore them through content validation: alarm records must have strictly increasing positive safe-integer sequences and closed-frame events while the persisted sequence counter never falls below the highest accepted record, and observation records must carry a 64-hex digest that still matches the observation content; capacity eviction applies on restore. `ExtensionReplayStore` keeps both windows in `<dataDir>/extension-replay.json`, replaced atomically through a temporary sibling with mode 0600; identical payloads are skipped and write failures are swallowed, while a missing, corrupt or wrong-schema file restores nothing and malformed records are skipped. The gateway loads the store at registration and persists after every alarm push and every observation record, so after a restart a `Last-Event-ID: alarm-<n>` or digest marker from before the restart still replays the retained frames or delta chain, and new alarm frames continue from the persisted sequence counter.

Bounded replay of Workbench alarm push frames (D-N6cj) makes the push-driven alarm timeline resumable across stream reconnects. The Workbench extension observation stream assigns every forwarded alarm frame a monotonic `alarm-<sequence>` SSE event id from a gateway-scoped `ExtensionAlarmReplayLog` that retains the newest 32 frames by default (up to 128) and keeps sequence numbers increasing past eviction. A reconnecting client may send `Last-Event-ID` as an observation digest (existing delta-chain resume) or as an alarm event id: alarm markers replay the retained frames pushed after the marker in order, spend the stream `maxEvents` budget, and then receive a full snapshot so the observation baseline re-synchronizes; markers whose gap was evicted or was never issued fall back to a snapshot alone. Live pushes continue after the replayed prefix. The reference page tracks the last alarm frame id, clears it when a snapshot or delta arrives, and sends it as the reconnect marker while no observation frame has superseded it; otherwise it keeps sending the digest.

Sequenced alarm activity pages and exports (D-N6ci) make the durable alarm timeline addressable, filterable and downloadable. `extension-approvals.ts` writes schema 11 ledgers whose activity entries carry a monotonic `sequence`; schema 10 ledgers migrate by numbering entries oldest first and older schemas keep reading with an empty timeline. `alarmActivityPage(query)` filters the retained timeline by `activity`, `kind`, `slotId`, `approvalId`, `actor` and inclusive `since`/`until` timestamps, applies exclusive `before`/`after` sequence cursors and a bounded `limit` (default and maximum 500), and answers the page plus cursor metadata (`total`, `hasOlder`, `hasNewer`, `olderCursor`, `newerCursor`) alongside whole-timeline metrics. CSV and NDJSON renderers keep a stable header and RFC 4180 quoting. `server.ts` exposes the filters and cursors on the activity route and adds `/control/extensions/lifecycle/approvals/alarms/activity/export` as a raw attachment. Workbench mirrors the same page and export through `pageExtensionAlarmActivity` and its two gateway routes, and the reference page adds activity/kind filters, a `Load older` cursor button, an export link and sequenced timeline entries with live refresh.

Workbench alarm push frames and quiet windows (D-N6ch) connect the Workbench alarm timeline to the node alarm push channel. `packages/extensions/workbench/src/observability.ts` adds `WORKBENCH_EXTENSION_ALARM_EVENT_TYPES` (a closed seven-name set mirroring the node alarm stream), the `WorkbenchExtensionAlarmEvent` frame (`seq`, `type`, `at`, `approvalId`, `kind`, `deadlineAt`, optional `attempts`, `retryAt`, `snoozedUntil`, `actor`), the `WorkbenchExtensionAlarmEventSource` host contract with one `subscribe(listener)` method answering a detach function, and `projectExtensionAlarmEvent`, which validates every field and projects the event onto the closed frame shape (`E_VIEW_BAD_INPUT` on malformed input). `createWorkbenchGateway` accepts `extensionAlarmEvents`; `server.ts` wires it to `extensionLifecycle.approvalAlarmStream()`. `/workbench/extensions/stream` subscribes after its snapshot or resume work and forwards every pushed event as an `alarm` SSE frame with no `id:` line, then re-reads the observation and emits a delta (or a snapshot when `delta=true` is absent) only when the digest changed. Pushed frames count toward the shared `maxEvents` budget; a malformed push, an observation read failure while refreshing or a throwing `subscribe` ends the stream with `source_error`; `finish` and response close detach the subscription and a throwing detach is swallowed. The reference page adds `#extensions-alarm-events` for the latest 12 pushed events and renders snoozed timeline entries with their quiet window (`quiet <duration> until <ISO> [quiet active|quiet ended]`), so the timeline moves from the push channel instead of only the polling tick.

Approval alarm quiet windows (D-N6cf) let deployments suppress alarm delivery inside
recurring UTC maintenance or off-hours windows. `extensionLifecycle.approvals.alarms.quietWindows`
accepts at most 16 windows shaped `{slot?, days, startMinute, endMinute}`: `slot` scopes a
window to one extension slot (omitted makes it global), `days` lists unique UTC weekdays
in 0-6, minutes are integers in 0-1439 that must differ, an `endMinute` smaller than
`startMinute` wraps past midnight and the end minute is exclusive. Parsing normalises and
freezes the list as `ResolvedExtensionApprovalAlarm.quietWindows` (empty by default), and
`extensionApprovalQuietWindowActive`, `resolveExtensionApprovalQuietWindows` and
`isExtensionApprovalAlarmQuiet` evaluate windows in UTC. `ExtensionApprovalAlarmNotifier`
accepts the same closed `quietWindows` schema, exposes a frozen getter, and suppresses
delivery while a matching window is active without touching ledger markers, consuming
retry attempts or settling outbox entries: queued work stays `queued` and a window whose
retry budget is already spent still settles `dead` during quiet. `ExtensionLifecycleSurface`
exposes `approvalAlarmQuiet(now?)` and the control API adds
`GET /control/extensions/lifecycle/approvals/alarms/quiet` returning `{windows, active}`;
the ledger schema stays 9.

Approval alarm outbox and push stream (D-N6ce) add a durable outbound queue and a live
event channel to the alarm subsystem. `extension-alarm-outbox.ts` defines
`EXTENSION_APPROVAL_ALARM_OUTBOX_FILE` (`extension-alarm-outbox.json`), outbox schema 1,
a bounded entry cap (default 200, range 1-1000) and `ExtensionApprovalAlarmOutbox`, which
keys one entry per `(approvalId, kind, deadlineAt)` window, returns an existing entry
unchanged on re-enqueue, evicts the oldest settled entry at capacity (a queue full of
queued entries answers `429 E_EXTENSION_APPROVAL_LIMIT`), and tracks `queued`,
`delivered`, `dead` and `cancelled` entries. With `file` configured every read reloads the
document and every mutation holds the shared ledger lock around reload and atomic
write-back; corrupt documents answer `E_EXTENSION_APPROVAL_STORE_CORRUPT` and I/O
failures answer `E_EXTENSION_APPROVAL_STORE_FAILED`. `extension-alarm-stream.ts` supplies
the closed seven-type event set (`alarm.enqueued`, `alarm.delivered`, `alarm.failed`,
`alarm.dead`, `alarm.cancelled`, `alarm.acknowledged`, `alarm.snoozed`),
`ExtensionApprovalAlarmStream` with monotonic sequence numbers, a bounded replay window
(default 256, range 1-4096) and isolated subscribers, plus SSE request parsing (closed
keys `maxEvents`, `timeoutMs`, `heartbeatMs`, defaults 100/30000/15000) where
`Last-Event-ID` must name a sequence the stream has already reached or answers
`409 E_RESUME_UNAVAILABLE`. The pipe subscribes before replaying so no event can fall
between replay and live traffic, writes `id:`-stamped `alarm` frames, `: heartbeat`
comments and an id-less `closed` frame carrying `max_events` or `timeout`.
`ExtensionApprovalAlarmNotifier` accepts `outbox` and `stream`: with an outbox it queues
every due window before delivery and drains existing queued entries due for an attempt
(crash leftovers, skipped snoozes, future retries, stale windows, pre-marked deliveries),
settles delivered, deadline-exhausted and cancelled entries from the ledger's markers and
retry budget, and emits one event per transition; the ledger schema stays 9.
`ExtensionLifecycleSurface` accepts `approvalAlarmOutboxFile`, exposes
`approvalAlarmOutbox()` and `approvalAlarmStream()`, and publishes acknowledgement and
snooze events; the control API adds
`GET /control/extensions/lifecycle/approvals/alarms/outbox` (`{entries, stats}`) and
`GET /control/extensions/lifecycle/approvals/alarms/stream` (SSE with `Last-Event-ID`
replay and the same closed frame rules), and a server persists the outbox at
`<dataDir>/extension-alarm-outbox.json`.

Approval alarm acknowledgements and snooze windows (D-N6cc) let operators confirm a
delivered SLA alarm or suppress an undelivered one without weakening the persisted
retry budget. Each approval record gains optional `nearDueAlarmAck`/`expiredAlarmAck`
(`{deadlineAt, acknowledgedAt, acknowledgedBy?}`) and
`nearDueAlarmSnooze`/`expiredAlarmSnooze` (`{deadlineAt, snoozedUntil, snoozedBy?}`).
`ExtensionApprovalLedger.acknowledgeAlarm` accepts one acknowledgement per delivered
window after validating kind, state, exact deadline and delivered marker;
`snoozeAlarm` bounds `snoozeMs` in `[1, 604800000]`, stores `now + snoozeMs`, replaces
an earlier snooze for the same window and refuses an already delivered window. Both
validate their actor at 128 characters, reject a deadline before
`max(requestedAt, escalatedAt ?? 0)` and answer `E_NOT_FOUND` for unknown ids.
`ExtensionApprovalAlarmNotifier.alarmDueNow` skips a window while
`now < snoozedUntil`, ignores snoozes from earlier windows and keeps its retry budget
untouched by an active snooze. Decisions, escalations, deliveries and pending-to-expired
projections clear stale acknowledgements, snoozes and retries together. The lifecycle
surface exposes `acknowledgeApprovalAlarm` and `snoozeApprovalAlarm`; the control API
adds `POST /control/extensions/lifecycle/approvals/{approvalId}/alarms/ack` and
`.../alarms/snooze`, validating closed bodies with `parseExtensionApprovalAlarmAckBody`
and `parseExtensionApprovalAlarmSnoozeBody` and falling back to the request principal
for the actor. `EXTENSION_APPROVAL_STORE_SCHEMA` is 9
(`LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V8` is 8; schemas 1 through 8 still load and
rewrite as 9 on the next mutation); ack and snooze fields are accepted only in schema 9
and malformed entries reject the record as corrupt. Observations and Workbench
`WorkbenchExtensionApprovalObservation` project `nearDueAlarmAcknowledgedAt`,
`nearDueAlarmSnoozedUntil`, `expiredAlarmAcknowledgedAt` and
`expiredAlarmSnoozedUntil`; a pending label appends ` [alarm snoozed]` and
` [alarm ack]` after the retry suffix.

Approval SLA alarm retries and ledger schema 8 (D-N6cb) make alarm delivery
failure-tolerant without turning the ledger into a message broker. A failed
delivery records `nearDueAlarmRetry` or `expiredAlarmRetry`
`{deadlineAt, attempts, retryAt}` on the approval record through
`ExtensionApprovalLedger.markAlarmFailed(approvalId, kind, deadlineAt, retryAt)`:
attempts count failures inside one deadline window starting at one, a failure
for a new window (after an escalation) restarts at one, and an alarmed window
refuses with `E_EXTENSION_APPROVAL_STATE`. Retry state is cleared whenever the
record is marked alarmed, decided, escalated or projected as expired, so a stale
retry can never outlive its window. `extensionLifecycle.approvals.alarms`
extends its closed object with `maxAttempts` (integer in `[1, 10]`, default `3`)
and `backoffMs` (integer in `[0, 3600000]`, default `1000`); the notifier
suppresses a window until `retryAt`, skips it once `attempts` reached
`maxAttempts`, and schedules the next attempt at `now + min(backoffMs * 2 ^
(attempts - 1), 3600000)`. Failures recorded after a concurrent decision or
escalation are swallowed, so one record changing state never rejects a pass.
`EXTENSION_APPROVAL_STORE_SCHEMA` is 8 (`LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V7`
is 7; schemas 1 through 7 still load and rewrite as 8 on the next mutation):
schema 7 ledgers carry no retry state, schema 6 ledgers keep their alarm
markers, and explicit escalation counts are required from schema 6 (schema 5
still derives level one, fixing the schema-6 compatibility regression where a
stored `escalationCount` was rejected). Observations and Workbench
`WorkbenchExtensionApprovalObservation` project `nearDueAlarmAttempts` (0),
`nearDueAlarmRetryAt` (`null`), `expiredAlarmAttempts` (0) and
`expiredAlarmRetryAt` (`null`), and a pending label whose `nearDueAlarmRetryAt`
is a number appends ` [alarm retry <attempts>]` after ` [alarmed]`. Tests:
`extension-approval-alarm-retries.test.ts` adds 7 real tests (settings bounds,
notifier options, ledger retry state with schema-7 migration, schema-6
escalation compatibility and the corrupt retry matrix, the 1000-attempt storage
bound, notifier backoff/budget/expiry retries, concurrent state changes and
surface/observation wiring) with updated schema assertions, observation fixtures
and the browser retry label.

Approval SLA alarm delivery and ledger schema 7 (D-N6ca) move approval SLA alerts out of
the Workbench into an injectable delivery port with durable per-window deduplication.
`ExtensionLifecycleGate` gains an optional `alarm(request, alarm)` port that receives the
original `ExtensionLifecycleApprovalRequest` and a frozen `ExtensionLifecycleApprovalAlarm`
(`{approvalId, kind: 'near-due' | 'expired', requestedAt, deadlineAt, emittedAt, remainingMs}`).
`extensionLifecycle.approvals.alarms` is a closed `{intervalMs?, nearDue?, expired?}` setting
(`intervalMs` integer in `[100, 3600000]` default `30000`; `nearDue` and `expired` booleans
default `true`), rejected under `extensionLifecycle.approvals.alarms` when the configured
gate has no `alarm` function. `ExtensionApprovalLedger.markAlarmed(approvalId, kind,
deadlineAt)` records a delivered window after argument, state and window validation, and
bumps `EXTENSION_APPROVAL_STORE_SCHEMA` to 7 (schema 1 through 6 still load; schema 6 lacks
the alarm markers and is rewritten as 7 on the next mutation): records store optional
`nearDueAlarmDeadlineAt` (at or after `requestedAt`) and `expiredAlarmDeadlineAt` (equal to
`expiredAt`). Because the markers are keyed by deadline, an escalation that moves the
deadline re-arms both alarm kinds for its new window, and duplicate passes in any process
sharing the ledger deliver nothing twice. `ExtensionApprovalAlarmNotifier` (closed options,
injected clock, idempotent `start()`/`stop()`, unref'ed non-overlapping timer) scans the
ledger projection in `alarmDueNow()`: a pending record within `nearDueMs` of its deadline
whose `nearDueAlarmDeadlineAt` differs from the deadline queues `near-due`; an
expired-projected record whose `expiredAlarmDeadlineAt` differs from its deadline queues
`expired`. Successful deliveries mark the window and count; failed deliveries stay unmarked
for the next pass and never change ledger state. `createWebhookExtensionGate.alarm` POSTs
the same request body with `x-nova-approval-id`, `x-nova-approval-alarm` and
`x-nova-approval-deadline` headers. `ExtensionLifecycleSurface` starts and stops the notifier
with the lifecycle (when `alarms` is configured), exposes `deliverApprovalAlarms()` and the
control API adds `POST /control/extensions/lifecycle/approvals/alarms` (no query keys,
`{delivered}`, before `:approvalId`, `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE` without a
lifecycle). Observations and Workbench `WorkbenchExtensionApprovalObservation` carry
`nearDueAlarmDeadlineAt` and `expiredAlarmDeadlineAt` (`null` when unset), and `ui/app.mjs`
appends ` [alarmed]` after ` [due soon]` when the near-due alarm marker equals the deadline.
Tests: `extension-approval-alarms.test.ts` adds 7 real tests (settings, notifier validation,
ledger markers with schema 6 migration and corrupt matrix, delivery windows, timer ticks and
read-failure recovery, a real HTTP webhook and the surface plus control route) with updated
schema assertions, observation fixtures and the browser label.

Approval SLA metrics and near-due alarms (D-N6k) turn each approval deadline into an
operational signal. `ExtensionApprovalSettings` gains `nearDueMs` (closed settings key,
`extensionLifecycle.approvals.nearDueMs`, bounded to `[0, MAX_EXTENSION_APPROVAL_NEAR_DUE_MS]`
= `[0, 604800000]`, default `DEFAULT_EXTENSION_APPROVAL_NEAR_DUE_MS` = 300000), and
`ExtensionApprovalLedger.metrics(nearDueMs)` reads the clock once and builds one
expiry-projected snapshot to return `{total, pending, approved, rejected, failed, expired,
nearDue, nextDeadlineAt, oldestPendingAt, nearDueMs}`. A pending record is near due when
`deadlineAt - now <= nearDueMs` (the deadline uses the same `deadlineAt` derivation as
expiry); `nextDeadlineAt` is the earliest pending deadline and `oldestPendingAt` the
earliest pending `requestedAt`. `ExtensionLifecycleSurface.approvalMetrics()` applies the
configured near-due window, and every approval surface return is now an
`ExtensionApprovalView` — `ExtensionApprovalRecord` plus the derived `deadlineAt`, frozen —
covering the pending gate outcome, approve and reject results, `approvals()`,
`approval(id)`, remind and escalate results and `sweepExpiredApprovals()`. Consequently
the control API exposes `deadlineAt` on every approval response and adds
`GET /control/extensions/lifecycle/approvals/metrics` (no query keys, `{metrics}`,
registered before `:approvalId`, `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE` without a
lifecycle). The ledger still stores no `deadlineAt` and schema stays 6. The observation
projection adds `WorkbenchExtensionApprovalMetricsObservation` as `approvalMetrics`
(`null` without a lifecycle surface), `EXTENSION_OBSERVATION_FIELDS` places
`approvalMetrics` after `summary` so incremental frames report it, and the observation
summary adds `nearDueApprovals`, `nextApprovalDeadlineAt` and `oldestPendingApprovalAt`.
The Workbench summary line renders `(expired N, near due N)` and a pending label whose
remaining time is positive and at most `nearDueMs` appends ` [due soon]` with the
`.approval-due-soon` class. Tests: `extension-approval-sla.test.ts` adds 4 real tests
(near-due configuration and ledger metrics under an injected clock, surface views and
metrics across escalation and rejection, observation projections, and control API
deadlines, metrics, query rejection and `503` without a lifecycle).

Approval deadline metrics and Workbench countdown (D-N6j) expose when each approval's
policy window closes. `ExtensionApprovalLedger.deadlineAt(record)` answers
`(escalatedAt ?? requestedAt) + (ttlMs ?? ledger default TTL)`: the same instant the
ledger's expiry projection uses, so a pending record turns `expired` at exactly its
reported deadline and the `expiredAt` it settles to equals that deadline. Because an
escalation writes the level TTL (including a per-level override from D-N6i) and counts
from `escalatedAt`, the deadline moves with every level. `ExtensionLifecycleSurface`
adds `approvalDeadline(approvalId)` (`null` for unknown ids) and the observation
projection carries `deadlineAt` on every approval — pending, decided or expired —
through `GET /workbench/extensions`, the slot detail and the approvals route. Workbench
`observability.ts` adds the required `deadlineAt: number` field to
`WorkbenchExtensionApprovalObservation`, and `ui/app.mjs` appends
` [due in <Ns|Nm|Nh|Nd>]` to pending approval labels, derived from
`max(0, deadlineAt - Date.now())` and rounded up to the nearest second (no suffix when
the field is absent). Ledger schema stays 6. Tests: `extension-approval-deadline.test.ts`
adds 3 real tests (ledger deadlines with default, explicit, escalation and override TTLs
under an injected clock; surface deadlines across manual escalation and unknown ids;
observation deadlines before and after escalation), `extension-observation.test.ts` and
workbench `extension-observability.test.ts` carry the new field, and the Chromium
browser test asserts the ` [due in ...]` label shape with zero axe violations.

Per-level approval TTL and quorum overrides (D-N6i) let each escalation level change how long
it stays actionable and how many distinct signatures it needs. `extension-approvals.ts` extends
`ExtensionApprovalReminderLevel` with `ttlMs?` and `requiredApprovals?` (`REMINDER_LEVEL_KEYS`
closed to `intervalMs`, `maxAttempts`, `escalateAfterMs`, `ttlMs` and `requiredApprovals`), adds
the `ExtensionApprovalEscalationOverride` type (`Pick` of the two policy fields) and lets any one
of the five fields satisfy a `levels` entry. `ttlMs` is bounded to
`[MIN_EXTENSION_APPROVAL_TTL_MS, MAX_EXTENSION_APPROVAL_TTL_MS]` (`[1000, 604800000]`) and
`requiredApprovals` to `[MIN_EXTENSION_APPROVAL_QUORUM, MAX_EXTENSION_APPROVAL_QUORUM]` (`[1, 5]`),
each rejected with an indexed `ConfigError` path. `ExtensionApprovalLedger.markEscalated` takes
an optional sixth `override` argument, validates its two fields before reading any record, keeps
the level's `ttlMs` as `override.ttlMs ?? policy.ttlMs` and computes the new quorum as the maximum
of the quorum already in force and `override.requiredApprovals ?? policy.requiredApprovals`, so a
lower override never discards signatures already collected. Expiry still counts from the
escalation time, now under the overridden window. `ExtensionApprovalReminder.escalateDueNow()`
and `ExtensionLifecycleSurface.escalateApproval()` forward `levels[nextLevel - 1]` so automatic
and manual hand-offs behave identically, and a legacy `markEscalated` call without a level
applies an override to level one. `index.ts` exports the new type; the ledger schema stays 6.
Tests: `extension-approval-level-policies.test.ts` adds 6 real tests (parsing, options, ledger
overrides with an injected clock and monotonic quorum, automatic reminder levels, manual HTTP
escalation with a quorum-gated execution and Workbench observation, lifecycle forwarding).

Per-level approval reminder cadence and conditional escalation (D-N6h) give every
escalation level its own pace. `extension-approvals.ts` adds
`MAX_EXTENSION_APPROVAL_ESCALATION_AFTER_MS` (`MAX_EXTENSION_APPROVAL_TTL_MS`) and
`ExtensionApprovalReminderLevel` (`intervalMs?`, `maxAttempts?`, `escalateAfterMs?`).
`reminder.levels` holds 1 to chain-length positional overrides for the escalation
levels, requires `escalateTo` or `escalationChain`, rejects non-arrays, empty or
oversize lists, non-object entries, unknown keys, entries without a field and
out-of-range integers with indexed `ConfigError` paths, and resolves to frozen
entries. The reminder options share that parser under `extensionApprovalReminder.levels`
and expose a frozen `levels` getter. Budgets are summed per active level: level 0 uses
the globals, escalation level `i` uses `levels[i - 1]` or inherits, and the stage cap
`min(level, chainLength) + 1` replaces the previous `min(level + 1, chainLength)` so the
final chain template receives its own `maxAttempts` reminders (a one-level `escalateTo`
chain now reminds after its hand-off too). Reminders and escalations use the active
level's `intervalMs`, and automatic escalation into a target level additionally waits
until the request is at least that level's `escalateAfterMs` old, without spending
reminders. The timer ticks at the smallest configured interval and
`extension-lifecycle.ts` forwards parsed levels; `index.ts` exports the constant and
type. Tests: `extension-approval-reminder-levels.test.ts` adds 5 real tests and the
escalation suites adjust to final-level budgets; `npm run verify` exits 0 with 1351
tests (1350 pass, one `psql` skip, zero fail), 159/159 files at or above 95% in every
dimension (129 at 100%; `extension-approvals.ts` 99.97/99.97/100/99.38,
`extension-lifecycle.ts` 99.59/99.59/100/98.85, `extension-observation.ts`, workbench
`observability.ts` and `gateway.ts` all 100/100/100/100, `server.ts`
99.57/99.57/100/98.55), lint clean across 370 modules and layout gate 11 packages with
zero deviations.

Multi-level approval escalation chains (D-N6g) add ordered hand-off tiers to the same
gate. `extension-approvals.ts` bumps `EXTENSION_APPROVAL_STORE_SCHEMA` to 6
(`LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V5` 5, schemas 1 through 5 still readable)
and adds `MAX_EXTENSION_APPROVAL_ESCALATION_CHAIN` (8). `reminder.escalationChain` is
an ordered duplicate-free list of 1 to 8 defined templates, mutually exclusive with
`escalateTo` and validated with the same gate `escalate` requirement; the reminder
options mirror it and expose `escalationChain` plus `escalateTo` (first template).
Records carry optional `escalationCount` beside `escalatedAt` and
`escalatedTemplate`: schema 5 escalations read as level one, schema 6 requires all
three fields together, older schemas reject escalation fields and malformed shapes
are `E_EXTENSION_APPROVAL_STORE_CORRUPT`. `markEscalated` takes an optional `level`
that must be exactly the next level, refuses skipped levels, repeated templates and
timestamps before the last reminder or escalation, keeps the quorum monotonic and
restarts the TTL at `escalatedAt`; without a level the legacy single-escalation
conflict is unchanged. `escalateDueNow()` needs `(level + 1) * maxAttempts` reminders
and one interval since the last reminder, escalation or request before advancing one
level, sending `{approvalId, template, level, attempt, requestedAt, escalatedAt}`
through `gate.escalate`; failures stay at the current level. `remindDueNow()` grants
`maxAttempts` per level (`min(level + 1, chainLength)` stages) and the chain neither
escalates nor reminds after its last template. `ExtensionLifecycleSurface.escalateApproval`
walks the same chain one level per call and answers `409` once exhausted.
`extension-observation.ts`, workbench `observability.ts` and `ui/app.mjs` project
`escalationCount` (zero when never escalated) and append ` #N` to
` [escalated <template>]` when the count exceeds one. Tests:
`extension-approval-escalation-chain.test.ts` adds 5 real tests; `npm run verify`
exits 0 with 1346 tests (1345 pass, one `psql` skip, zero fail), 159/159 files at or
above 95% in every dimension (129 at 100%; `extension-approvals.ts`
99.96/99.96/100/99.35, `extension-lifecycle.ts` 99.59/99.59/100/98.85,
`extension-observation.ts`, workbench `observability.ts` and `gateway.ts` all
100/100/100/100, `server.ts` 99.57/99.57/100/98.55), lint clean across 369 modules
and layout gate 11 packages with zero deviations.

Approval role inheritance, conditional routing and automatic escalation (D-N6f)
complete the approval gate. `extension-approvals.ts` bumps
`EXTENSION_APPROVAL_STORE_SCHEMA` to 5 (`LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V4` 4,
schema 1 through 4 still readable) and stores optional `escalatedAt` (integer at or
after `requestedAt`) and `escalatedTemplate` (a valid template name) together on each
record. `ExtensionApprovalSettings` adds `roles` (at most 16 named `{inherits?,
members?}` definitions, names disjoint from `approverGroups`) and `routing` (at most 32
`{when, template}` rules). `expandApproverRoles` resolves inheritance transitively
with unknown-role and cycle detection (`ConfigError` paths under `<roles>.<name>`),
`mergeApproverRefs` merges expanded roles with `approverGroups` so `@name` resolves
either kind in `approvers`, `policies` and `templates`, and `parseApprovalRouting`
validates closed conditions (`slotId`, `action`, `version`, `requestedBy`; at least one)
whose first full match selects the template. `resolveExtensionApprovalPolicy(settings,
action, slotId?, context?)` tries an explicit `context.template` first (escalated
records), then the matching route, then the slot template, then the global policy;
`ExtensionLifecycleSurface` passes `{version, requestedBy}` from the gate and the
record's `escalatedTemplate` from the decider. `reminder.escalateTo` names a template
and requires `gate.escalate(request, escalation)`; the webhook gate POSTs the same JSON
with `x-nova-approval-id` and `x-nova-approval-escalation: <template>` headers.
`ExtensionApprovalLedger.markEscalated` demands a pending, not-yet-escalated record,
keeps the quorum monotonic, restarts the TTL at `escalatedAt` and writes both fields;
`ExtensionApprovalReminder.escalateDueNow()` escalates records that exhausted
`maxAttempts` and waited `intervalMs`, counting only successful sends, and the timer
runs reminders before escalations. `ExtensionLifecycleSurface.escalateApproval` and
`POST /control/extensions/lifecycle/approvals/{approvalId}/escalate` expose the manual
route, and `extension-observation.ts`, workbench `observability.ts` and `ui/app.mjs`
project the two fields and append ` [escalated <template>]`. Tests:
`extension-approval-escalation.test.ts` adds 4 real tests and
`extension-approvals-policies.test.ts` 4 more, with schema-5 updates across the
approval suites; `npm run verify` exits 0 with 1341 tests (1340 pass, one `psql` skip, zero fail), 159/159 files at or above 95% in every dimension (129 at 100%; `extension-approvals.ts` 100/100/100/99.39, `extension-lifecycle.ts` 99.59/99.59/100/98.84, `extension-observation.ts`, workbench `observability.ts` and `gateway.ts` all 100/100/100/100, `server.ts` 99.57/99.57/100/98.55), lint clean across 368 modules and layout gate 11 packages with zero deviations.

Nested approver groups, slot-scoped approval templates and approval timeout reminders (D-N6e)
let one gate express richer approval flows without a new dependency. `extension-approvals.ts`
bumps `EXTENSION_APPROVAL_STORE_SCHEMA` to 4 (`LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V3`
3, schema 1/2/3 still readable) so records may carry `reminders` (integer in `[1, 1000]`)
and `lastRemindedAt` (integer at or after `requestedAt`), both present together. Approver
groups can reference other groups as `@name`: `expandApproverGroups` expands them
recursively with a cache and cycle detector and answers `ConfigError` for an unknown
reference, a cycle or an expansion past 64 actors; group, template and slot lookups use
`Object.hasOwn`. `ExtensionApprovalSettings` adds `templates` (at most 16 closed
`{requiredApprovals?, approvers?, ttlMs?, forbidSelfApproval?, policies?}` templates),
`slotTemplates` (the closed seven slot ids mapped to template names) and `reminder`
(`{intervalMs?, maxAttempts?}`, default interval 300000 ms in `[100, 86400000]`, default
3 attempts in `[1, 10]`, requiring a gate with a `remind` function).
`resolveExtensionApprovalPolicy(settings, action, slotId?)` tries the mapped slot's
template first (the template's action policy, then its defaults inheriting the global
policy) and otherwise the global policy, and `ExtensionLifecycleSurface` passes the
record's `slotId` from both the gate and the decider. `ExtensionLifecycleGate` adds
optional `remind(request, reminder)` with
`ExtensionLifecycleApprovalReminder {approvalId, attempt, requestedAt, remindedAt}`; the
built-in webhook gate POSTs the same JSON with `x-nova-approval-id` and
`x-nova-approval-reminder: <attempt>` headers and the same bearer token and timeout.
`ExtensionApprovalLedger.markReminded(approvalId, remindedAt)` requires a pending record
(else `409 E_EXTENSION_APPROVAL_STATE`), enforces the 1000 cap
(`429 E_EXTENSION_APPROVAL_LIMIT`) and `remindedAt >= (lastRemindedAt ?? requestedAt)`
and writes the counters under the ledger lock. `ExtensionApprovalReminder` runs an
unref'd timer (`start()`/`stop()` idempotent) and `remindDueNow()` delivers due pending
records below `maxAttempts` through `extensionApprovalRequestFromRecord`, counting only
successful sends so failures retry on the next tick and a concurrent decision never
resurrects a record. `ExtensionLifecycleSurface.remindApproval(approvalId)` and
`POST /control/extensions/lifecycle/approvals/{approvalId}/remind` expose the same
delivery (`404` unknown, `409` non-pending, `502 E_EXTENSION_APPROVAL_GATE_FAILED` for a
missing or failing `remind` with the record unchanged). `extension-observation.ts`
projects `reminders` (default 0) and `lastRemindedAt` (default `null`), and the Workbench
label prints ` [reminded Nx]` when `reminders > 0`. Tests:
`extension-approval-reminders.test.ts` adds 4 real tests and
`extension-approvals-policies.test.ts` 4 more (nested groups, slot templates, validation
matrices, slot-template policy through the surface), with a Chromium/axe assertion for
`[reminded 1x]`; `npm run verify` exits 0 with 1333 tests (1332 pass, one `psql` skip,
zero fail), 159/159 files at or above 95 percent in every dimension (129 at 100 percent;
`extension-approvals.ts` 100/100/100/99.59, `extension-lifecycle.ts` 100/100/100/99.18,
`extension-observation.ts`, workbench `observability.ts` and `gateway.ts` all
100/100/100/100, `server.ts` 99.57/99.57/100/98.55), lint clean across 367 modules and
layout gate 11 packages with zero deviations.

Durable lifecycle checkpoint for restored slot snapshots and event trails (D-N6d)
makes the upstream lifecycle manager's in-memory state survive a restart.
`packages/node/src/http/lifecycle-checkpoint.ts` adds
`EXTENSION_LIFECYCLE_CHECKPOINT_FILE` (`extension-lifecycle.json`),
`EXTENSION_LIFECYCLE_CHECKPOINT_SCHEMA` 1, `MIN_EXTENSION_LIFECYCLE_CHECKPOINT_SCHEMA`
1, `MAX_EXTENSION_LIFECYCLE_CHECKPOINT_EVENTS` (500),
`EXTENSION_LIFECYCLE_CHECKPOINT_STATES` (`absent`, `installed`, `loaded`, `active`),
`EXTENSION_LIFECYCLE_CHECKPOINT_EVENT_TYPES` and
`ExtensionLifecycleCheckpointStore`. The store replaces the file atomically through a
sibling temporary file (mode 0600) and reads strictly: a missing, non-JSON,
wrong-schema, non-object or invalid-`savedAt` file restores nothing; malformed slot
entries are skipped (key and `slotId` must agree, the slot must be one of the seven
closed families, `state` must be in the closed set, versions must match
`EXTENSION_VERSION_PATTERN`, `updatedAt` must be a non-negative safe integer);
malformed events are dropped (closed event type, non-negative safe timestamp, closed
slot, bounded non-empty `nodeId` and `version`, plain-object `details`); and only the
newest 500 events are kept. `ExtensionLifecycleSurface` adds
`ExtensionLifecycleSlotStatus` (`ExtensionLifecycleSnapshot & {restored: boolean}`) and
two options: `lifecycleFile` and `lifecycleEventTtlMs` (a positive safe integer, else
`ConfigError`). Every lifecycle action and every approved action checkpoints the slot
snapshots and the merged event trail; a failed write never fails the action. `status()`
returns live slots first in first-touch order with `restored: false`, then checkpointed
slots that this process has not touched in closed slot-id order with `restored: true`,
`busy: false` and no resources; `snapshot(slotId)` falls back to the restored entry and
answers `null` only when neither source knows the slot; `events(limit)` merges the
restored trail with fresh manager events without duplicates, applies the TTL and keeps
the newest `limit`; `close()` flushes. `server.ts` wires the checkpoint to
`<dataDir>/extension-lifecycle.json`, `extension-observation.ts` projects `restored`
into `WorkbenchExtensionSlotObservation.restored` and the Workbench table prints
`<state> (restored)`. Tests: `extension-lifecycle-checkpoint.test.ts` adds 5 real
tests, the Chromium/axe suite 1 restart test, and the observation and Workbench
observability fixtures carry `restored`; `npm run verify` exits 0 with 1325 tests
(1324 pass, one `psql` skip, zero fail), 159/159 files at or above 95 percent in every
dimension (130 at 100 percent), lint clean across 366 modules and layout gate 11
packages with zero deviations.

Lease history checkpoints, interactive timelines and server activity histogram (D-N6c)
let the lease checkpoint carry history and make the Workbench timelines interactive.
`packages/node/src/http/upgrade-lease.ts` bumps `EXTENSION_UPGRADE_LEASE_SCHEMA` to 3
(exporting `LEGACY_EXTENSION_UPGRADE_LEASE_SCHEMA_V2` 2 and
`MIN_EXTENSION_UPGRADE_LEASE_SCHEMA` 1), adds
`EXTENSION_LEASE_HISTORY_OUTCOMES` (`replaced`, `retired`),
`MAX_EXTENSION_LEASE_HISTORY` (32) and `parseLeaseHistory`. A slot's `history` is a
closed list of `{version, outcome, since, until}` entries where `since` is `null` or
a non-negative safe integer, `until` is a non-negative safe integer and lists longer
than 32 keep the newest 32; an absent `history` reads as `[]`, while a non-array or
any malformed entry skips the whole slot, and `history` is only written when
non-empty so schema-1 and schema-2 checkpoints stay readable. `ExtensionUpgradeSurface`
adds `ExtensionLeaseView.history` and records every version that leaves the
active/retiring pair with its observed start and the mutation time: `replaced` for
upgrade, rollback and release passes, `retired` for `retire`. A rollback swap and a
retirement that only drains the retiring version record nothing; restored history
keeps accumulating across restarts and `lease()` answers `history: []` when no entry
exists. `WorkbenchExtensionLeaseObservation.history` carries the projected entries.
`packages/extensions/workbench/src/observability.ts` adds
`extensionObservationHistogram(observation, query)` with
`DEFAULT_EXTENSION_HISTOGRAM_BUCKET_MS` (60000), minimum 1, maximum 86400000 and
`MAX_EXTENSION_HISTOGRAM_BUCKETS` 240. The closed query is
`{bucketMs, since?, until?, slotId?}`; events count on `timestamp`, audits on
`timestamp` (with failed audits counted separately), approvals on `requestedAt` and
release events across all targets (or the selected `slotId`). The inclusive window
selects sources first; an empty result keeps the bounds with no buckets, otherwise
buckets run from `floor(since / bucketMs) * bucketMs` to `floor(until / bucketMs) *
bucketMs`, zero-filled, and more than 240 buckets answer `E_VIEW_BAD_INPUT`.
`gateway.ts` adds `GET /workbench/extensions/histogram` with closed query keys
`bucketMs` (default 60000), `since`, `until` and non-empty `slotId` on
`novadb.view:read`; an unconfigured surface answers `available: false`. The
reference page draws grey history bars (`lease-bar-history lease-bar-<outcome>`),
adds lease zoom (1-8), pan and reset controls and activity panning with a centred
window, and renders the server histogram as an SVG with `rect.histogram-bar`,
`Histogram: N buckets, M entries.` / `Histogram: no activity` /
`No activity histogram.` / `Histogram: unavailable` states guarded by a
stale-request token. Tests: `extension-lease-history.test.ts` adds 5 tests,
`extension-observability.test.ts` 4, the browser suite 1 real Chromium/axe test and
`extension-upgrade-durability.test.ts`, `extension-observation.test.ts` and
`workbench-extensions-http.test.ts` assert schema 3 and history; `npm run verify`
exits 0 with 1319 tests (1318 pass, one `psql` skip, zero fail), 158/158 files at or
above 95 percent in every dimension (130 at 100 percent), lint clean across 364
modules and layout gate 11 packages with zero deviations.

Approver groups, per-action approval policies and per-record TTL (D-N6bz) make
approval governance action-aware. `extensionLifecycle.approvals` accepts
`approverGroups`, a map from a group name (`^[A-Za-z][A-Za-z0-9._-]{0,63}$`, at most
32 groups) to a non-empty duplicate-free actor list of at most 64 actors that may not
reference other groups. `approvers` entries starting with `@` expand to that group's
members; overlapping groups merge, while unknown groups, literal duplicates, empty
lists and lists expanding past 64 actors raise `ConfigError`. `policies` maps a gated
lifecycle action to a policy overriding any of `requiredApprovals` (`[1, 5]`),
`approvers`, `ttlMs` (`[1000, 604800000]`) and `forbidSelfApproval`, inheriting every
omitted field from the globals; `resolveExtensionApprovalPolicy(settings, action)`
answers the materialised policy and falls back to the globals for an unscoped action
or `null`. `ExtensionLifecycleSurface` opens pending records with the action's quorum
and TTL, and enforces that action's expanded allowlist, self-approval guard and quorum
when deciding; approvals without a known record or surfaces without a gate use the
global policy. Approval records accept an optional `ttlMs` so expiry projection,
`expiredAt` and `sweepExpired()` use `requestedAt + (record.ttlMs ?? ledger ttlMs)`;
the ledger store writes schema 3 while still reading schema-1 and schema-2 documents,
and rejects a corrupt `ttlMs`. No new error codes are introduced.

Shared extension approval ledger, durable expiry sweep and background sweeper (D-N6by).
`packages/node/src/http/extension-ledger-lock.ts` extracts the cross-process ledger lock
now shared by the rollout and approval ledgers: `parseExtensionLedgerLockBudget`,
`withExtensionLedgerLock`, defaults 2000 ms timeout and 10000 ms stale window (maxima
60000/600000 ms), an exclusive `0600` `<file>.lock` carrying the holder pid, parent
directory creation, lock waiting, stale/dangling-symlink reclamation and caller
supplied retryable store error codes. `extension-approvals.ts` adds the matching
`DEFAULT/MAX_EXTENSION_APPROVAL_LOCK_TIMEOUT_MS`, `DEFAULT/MAX_EXTENSION_APPROVAL_LOCK_STALE_MS`,
sweep bounds (`DEFAULT_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS` 60000, minimum 100,
maximum 3600000), `ExtensionApprovalSweeper` (`start`/`stop` idempotent, unref'd
interval, `sweepNow` reporting to `onError` or ignoring failures) and
`sweepExpired()`. A durable approval ledger now reloads
`<dataDir>/extension-approvals.json` on every read and holds the shared lock from
reload through atomic `0600` temp-file write-back on every mutation, so processes
share records and serialize quorum signatures; reads never take the lock, and failed
lock acquisition, reads or writes answer `E_EXTENSION_APPROVAL_STORE_FAILED` or
`E_EXTENSION_APPROVAL_STORE_CORRUPT` while keeping the previous document intact.
Stored records now accept `version: ""` for slot-less restart requests so a persisted
pending restart no longer reads back as corrupt. `sweepExpired()` writes only when a
pending record changed, settling all expired pending records as `expired` with
`expiredAt = requestedAt + ttlMs`. `ExtensionLifecycleSurfaceOptions` adds
`approvalSweepIntervalMs`; the surface exposes `sweepExpiredApprovals()` and `close()`,
the node server starts the default sweeper, stops it on close and registers
`POST /control/extensions/lifecycle/approvals/sweep` returning `{swept, approvals}`;
`packages/node/src/index.ts` exports the sweeper, constants and types. Tests:
`extension-approvals-shared.test.ts` adds 6 real-file tests and
`extension-approvals.test.ts` grows to 30; `npm run verify` exits 0 with 1304 tests
(1303 pass, one `psql` skip, zero fail), 158/158 files at or above 95% in every
dimension (130 at 100%; `extension-approvals.ts`, `extension-ledger-lock.ts`,
`extension-lifecycle.ts` and `extension-rollout-ledger.ts` 100/100/100/100,
`server.ts` 99.57/99.57/100/98.55), lint clean across 362 modules and layout gate 11
packages with zero deviations.
Durable shared extension rollout ledger (D-N6bx).
`packages/node/src/http/extension-rollout-ledger.ts` adds `ExtensionRolloutLedger`, an
upstream `IExtensionRolloutCoordinator` persisted to `<dataDir>/extension-rollouts.json`
(schema 1) and shared by every process pointing at that file. Mutations hold a sibling
exclusive `.lock` from reload through write-back and replace the document atomically
through a per-process temporary file; `verdict` and `list` reload on every call. Stored
verdicts replay through a fresh upstream coordinator at load time, so policy, phase
transitions, failure reasons and `E_ROLLOUT_*` refusals match the in-process default
while restart recovery and cross-node visibility are new. The lock waits for
`lockTimeoutMs` (default 2000 ms), reclaims locks older than `lockStaleMs` (default
10000 ms) or a dangling lock symlink, and reports `E_EXTENSION_ROLLOUT_STORE_FAILED` or
`E_EXTENSION_ROLLOUT_STORE_CORRUPT` for unreadable, invalid or unreplayable documents;
a failed write leaves the previous document intact.
`ExtensionLifecycleSurfaceOptions.rolloutFile` opts the surface into the ledger unless a
custom coordinator is configured, and the node server wires it by default. Tests:
`extension-rollout-ledger.test.ts` adds 8 real-file tests and
`extension-lifecycle.test.ts` grows to 11; `npm run verify` exits 0 with 1298 tests
(1297 pass, one `psql` skip, zero fail), 157/157 files at or above 95% in every
dimension (129 at 100%; the ledger and lifecycle files at 100/100/100/100), lint clean
across 360 modules and layout gate 11 packages with zero deviations.
Workbench extension lease timeline Gantt with activation and retirement timestamps (D-N6bw).
`packages/node/src/http/upgrade-lease.ts` bumps the checkpoint to schema 2 and adds
optional `activeSince`/`retiringSince` epoch-ms fields to `ExtensionSlotLease`; schema 1
files stay readable through `MIN_EXTENSION_UPGRADE_LEASE_SCHEMA` and restore both
timestamps as unknown, while malformed timestamp values skip the slot entry like any
other damaged lease. `ExtensionUpgradeSurface` accepts an optional `now` clock, tracks
the observed active/retiring versions with `#refreshLeaseTimes`, and commits them with
`#commitLease`: a changed active or retiring version records the current clock, an
unchanged lease keeps its timestamp across refusals and idempotent replays, and a
vanished state clears it. `ExtensionLeaseView` and the Workbench projection
`WorkbenchExtensionLeaseObservation` expose `activeSince` and `retiringSince` through
overview leases and slot detail. The reference page renders a **Lease timeline** Gantt
below the Upgrade leases table: one row per slot, blue active bars and amber retiring
bars from `since` to now, tooltips naming the version and state, ISO axis labels, a
`Lease timeline: N bars across M slots.` live status, an accessible SVG label and a
`No lease history.` empty state. Tests: `extension-upgrade-durability.test.ts` grows to
10 tests; `npm run verify` exits 0 with 1288 tests (1287 pass, one `psql` skip, zero
fail), 156/156 files at or above 95% in every dimension (128 at 100%), lint clean
across 358 modules and layout gate 11 packages with zero deviations.

Workbench extension audit cursor pagination and durable history browsing (D-N6bv).
`packages/node/src/http/upgrade-audit.ts` adds `ExtensionUpgradeAuditCursorQuery`,
`ExtensionUpgradeAuditCursorPage`, `resolveExtensionUpgradeAuditCursorQuery` and
`ExtensionUpgradeAuditLog.page(slotId | null, query)`, which walks the durable
audit trail in ascending sequence order with exclusive `before`/`after` cursors,
optional inclusive `since`/`until` bounds and a page of `[1, 1000]` entries
(default 100); bidirectional pages return `hasOlder`, `hasNewer`, `olderCursor`
and `newerCursor`. `GET /control/extensions/{slotId}/audit` accepts `before` and
`after` beside `limit`, rejects `after >= before` with `400 E_VALIDATION_FAILED`
and returns the legacy `audit` beside a `page` summary. The node observation
adds `observeExtensionAuditPage` for durable pages, and
`GET /workbench/extensions/audits` accepts closed `before`/`after` keys, answers
`{available, audits, page}`, and uses an injected durable page source when the
node configures one while falling back to `pageExtensionAudits` over the bounded
observation window. The reference panel pages the Upgrade audit table five
entries at a time with Newer audits and Older audits buttons, a live
`Showing N of M audits (seq A-B).` readout, server-side slot filtering and
disabled boundary states; a live update refreshes the latest page only when the
newest observed audit changes.

Workbench extension activity timeline time window and zoom controls (D-N6bu).
`packages/extensions/workbench/src/observability.ts` adds the inclusive
`WorkbenchExtensionTimeWindow` (`{since, until}`, a `null` bound leaves that side
open) and `extensionWithinTimeWindow(timestamp, window)`, so timestamps at either
bound are kept and a zero-width window selects the exact instant. The events,
approvals (by `requestedAt`) and audits (by the audit timestamp) slices accept an
optional window after their existing filters and tail limit, and
`extensionObservationOverview(observation, limit, window)` forwards it to those
three collections while `summary`, `slots`, `rollouts`, `leases` and `releases`
still describe the full observation. `packages/extensions/workbench/src/gateway.ts`
accepts closed `since` and `until` query keys on `GET /workbench/extensions`,
`/workbench/extensions/events`, `/workbench/extensions/approvals` and
`/workbench/extensions/audits`; each is a non-negative safe-integer epoch
millisecond, malformed, negative, exponent or unsafe values and `since > until`
answer `422 E_VIEW_BAD_INPUT`, and unknown keys stay `400 E_VALIDATION_FAILED`.
The reference panel adds Zoom in, Zoom out and Reset window buttons with a live
`role="status"` readout under Activity timeline. Zoom doubles or halves between
1 and 8 around the marker mid-range; only in-window markers render, the axis and
time labels keep the window bounds, an empty window draws `No markers in window.`,
the SVG `aria-label` reports the visible markers across visible lanes, zoom-in
disables at 8 and zoom-out/reset disable at 1, on a single timestamp or without
markers, and the active zoom survives refresh and live updates.

Workbench extension release targets and drift views (D-N6bt). `packages/node/src/http/extension-observation.ts`
adds `EXTENSION_OBSERVATION_MANIFEST_PARSE_LIMIT` (65536), the `ExtensionReleaseTargets`
shape and `parseExtensionReleaseTargets(text, path, currentVersion)`, which reuses
`parseExtensionReleaseManifest` from `@agentix-e/db-node/extension` so the observation
agrees with the release watcher's own parser. `projectReleases` reads the manifest once
and projects `targets` sorted by slot id (`slotId`, declared `version`, resolved
absolute `entry`, and `currentVersion` from the slot's active lease, `null` when no
slot is active or the declaration names a slot outside the closed slot set) together
with `targetsValid` (`false` when the text is unreadable, over the parse limit or
rejected by the parser). A manifest between the 4096-character body preview window and
the parse limit keeps its truncated preview and still yields targets. The Workbench
observation adds `WorkbenchExtensionReleaseTargetObservation`,
`WORKBENCH_EXTENSION_RELEASE_TARGET_STATES` (`satisfied`, `out-of-sync`,
`not-installed`), `extensionReleaseTargetState` and `releaseTargets`/`releaseDrift`
summary fields, and the reference page renders a Release targets table (`Slot`,
`Target`, `Current`, `State`, `Entry`) with `in sync`, `pending` and `not installed`
states, `No release targets.` when unconfigured or empty and
`Release manifest is not a valid slot declaration.` for invalid manifests. Tests:
`extension-observation.test.ts` grows to 5 tests, `extension-observability.test.ts` to
23 and the existing Chromium/axe test covers the three states and the invalid state on
a real server.

Workbench extension stream heartbeat, replay buffer and Last-Event-ID delta
replay (D-N6bs). `packages/extensions/workbench/src/observability.ts` adds
`DEFAULT_EXTENSION_STREAM_HEARTBEAT_MS` (15000), minimum 50 and maximum 60000,
`DEFAULT_EXTENSION_REPLAY_CAPACITY` (16), `MAX_EXTENSION_REPLAY_CAPACITY` (64),
`WorkbenchExtensionReplayRecord` and `ExtensionObservationReplayLog`: `record`
stores an observation under its content digest, collapses consecutive equal
digests and drops the oldest record past capacity, while `since(digest)` returns
the retained record through the newest (including the base record) or `null`
when the digest is unknown or evicted. `packages/extensions/workbench/src/gateway.ts`
accepts `heartbeatMs` in `[50, 60000]`, sets `x-accel-buffering: no`, writes
`: heartbeat` comment frames whenever no frame was written for `heartbeatMs`
(comments keep the digest and do not count toward `maxEvents` and stop when the
stream finishes or the client closes), and records every sampled observation in
one replay log per gateway. When `delta=true` and `Last-Event-ID` names a
retained digest, the stream replays the retained transitions as chained `delta`
frames before going live (each frame's `from` is the digest the client last
received; replay frames count toward `maxEvents`), while an unknown or evicted
digest and `delta=false` still answer a full `snapshot`. A hidden change outside
the requested limit slice no longer advances the emitted delta baseline, so the
next visible delta chains from the digest the client still holds.

Workbench extension activity timeline and release manifest body (D-N6br).
`packages/node/src/http/extension-observation.ts` adds
`EXTENSION_OBSERVATION_MANIFEST_BODY_LIMIT` (4096) and
`readExtensionReleaseManifest(path)`, which reads the configured release
manifest text bounded to 4096 characters, returns `{manifestBody: null,
manifestTruncated: false}` when the file cannot be read and slices oversize text
with `manifestTruncated: true`. `projectReleases` carries `manifestBody` and
`manifestTruncated`, audit projection sorts strictly by monotonic `seq`, and
`WorkbenchExtensionReleaseObservation` adds both fields. The reference page
renders an accessible Activity timeline SVG over lifecycle events, successful
and failed upgrade audits and release events: one lane per slot (`node` for
slotless release events), a fixed 640-unit viewBox with `role="img"` and a
marker/lane summary label, a bounded time axis with ISO endpoints, per-marker
`<title>` tooltips and an explicit `No activity timeline.` empty state. A
Release manifest body `<pre>` shows the bounded manifest text, appends
`... (truncated)` when truncated, and prints `No manifest body available.` when
absent or unconfigured.

Workbench extension upgrade audit, release watcher and rollout progress views (D-N6bq).
`packages/extensions/workbench/src/observability.ts` adds the
`WorkbenchExtensionAuditObservation` shape (`seq`, `slotId`, `action`,
`timestamp`, `ok`, `errorCode`, `events`) and the
`WorkbenchExtensionAuditEventObservation` shape (`type`, `timestamp`,
`version`), extends the observation and overview with `audits`, appends
`audits` to the frozen nine-field `EXTENSION_OBSERVATION_FIELDS` closed set,
adds `audits` and `failedAudits` to the observation summary, adds
`sliceExtensionAudits(observation, limit, slotId?)` and includes the slot's
audit entries in `extensionSlotDetail`. `GET /workbench/extensions/audits`
accepts only `limit` in `[1, 200]` and an optional non-empty `slotId` (an empty
value answers `422 E_VIEW_BAD_INPUT`), and `GET /workbench/extensions/slots/:slotId`
now also returns `audits`. `packages/node/src/http/extension-observation.ts`
reads the newest `EXTENSION_OBSERVATION_AUDIT_LIMIT` (20) entries per closed
slot from `ExtensionUpgradeSurface.audit` and sorts them by timestamp, slot id
and sequence, so the durable audit trail written by upgrade, rollback and
retire operations is visible through the same observation and delta stream.
The reference page adds Rollout progress bars (confirmed, failed and missing
segments with counts), an Upgrade audit table (`Seq`, `Slot`, `Action`, `Time`,
`Result`, `Events`) with a slot filter, and a Release watcher summary with its
event list; each section has an explicit empty state. `npm run verify` exits 0
with 1273 tests, 156/156 files at or above 95 percent in every dimension (128
at 100 percent), lint clean across 358 modules and layout gate 11 packages with
zero deviations; `npm run verify:sparql` readback is unchanged.

Workbench extension observation stream resume and field deltas (D-N6bp).
`packages/extensions/workbench/src/observability.ts` adds the frozen
`EXTENSION_OBSERVATION_FIELDS` closed set (`available`, `summary`, `slots`,
`rollouts`, `events`, `approvals`, `leases`, `releases`), the
`WorkbenchExtensionObservationField` type, the content-addressed
`EXTENSION_OBSERVATION_EVENT_ID_PATTERN` (`/^[0-9a-f]{64}$/`) with
`isExtensionObservationEventId`, the `WorkbenchExtensionStreamDelta` shape
(`{from, digest, changed, patch}`) and `extensionObservationDelta(previous, next)`,
which compares each top-level field canonically and returns `null` when nothing
changed. `packages/extensions/workbench/src/gateway.ts` adds the `delta` query
key to `GET /workbench/extensions/stream` (only `true` or `false`; anything else
answers `422 E_VIEW_BAD_INPUT`), validates a `Last-Event-ID` header as a 64-hex
digest and refuses anything else with `409 E_RESUME_UNAVAILABLE` (detail names
the resume marker, context carries `lastEventId`), and uses the observation
digest as every data frame's SSE `id` instead of a monotonic sequence. A resume
marker equal to the current initial digest suppresses the first frame until the
observation changes, while a stale well-formed digest still gets a full
`snapshot`; later changes emit `event: delta` carrying only changed fields when
`delta=true` or a full snapshot otherwise, `closed` frames remain id-less and
`maxEvents` counts only emitted data frames. The stream calls the optional
`flushHeaders` hook right after `writeHead` so a suppressed-first-frame resume
completes its headers before the next change. The reference page
(`packages/extensions/workbench/ui/`) adds Rollouts (seven columns), Upgrade
leases (four columns) and Recent events (`ISO | slotId | type | version |
nodeId`) views, shared `renderExtensionTable` empty rows (`No slots.`,
`No rollouts.`, `No upgrade leases.`, `No recent events.`) and keyboard-focusable
table wrappers; Live mode requests `delta=true`, tracks digest and overview,
merges a delta only when `payload.from` equals the local digest (otherwise it
reloads through `GET /workbench/extensions`), reconnects in a loop with
`last-event-id` while not aborted and parses JSON error envelopes into
`code: detail`. Tests: `extension-observability.test.ts` grows to 18 tests,
`workbench-extensions-http.test.ts` to 8 real HTTP tests and the two-test
Chromium suite now exercises the new views, a form-driven rolling update, a
delta-pushed pending approval, a forced reconnect carrying a 64-hex
`last-event-id` and axe with zero violations at 420px; `npm run verify` exits 0
with 1272 tests (1271 pass, one `psql` skip, zero fail), 156/156 files at or
above 95 percent in every dimension (128 at 100 percent), lint clean across 358
modules and layout gate 11 packages with zero deviations.

Workbench extension lifecycle action routes and panel form (D-N6bo).
`packages/extensions/workbench/src/extension-lifecycle.ts` adds the neutral
`WORKBENCH_EXTENSION_LIFECYCLE_ACTIONS` closed set (`install`, `load`, `start`,
`stop`, `unload`, `restart`, `uninstall`, `rolling-update`), the
`WorkbenchExtensionLifecycleAction` type, `WorkbenchExtensionLifecycleControlResult`
(`status: 'pending' | 'completed'`, `results`) and the
`WorkbenchExtensionLifecycleControl` port (`act(slotId, action, body, actor?)`).
The Workbench extension still never imports the node package: the composition root
injects the port through `WorkbenchGatewayOptions.extensionLifecycleControl`.
`packages/extensions/workbench/src/gateway.ts` registers
`POST /workbench/extensions/slots/:slotId/{action}` for all eight actions with the
closed no-query-key rule, returns `202` with `results.approval` when the host reports
`pending` and `200` with `results.snapshot` (lifecycle actions) or
`results.rollout` (`rolling-update`) when it completes, and maps every action path,
like the approval routes, to `novadb.table:write` while leaving unknown actions on
`novadb.view:read` and `404`. Without an injected port every action answers `503
E_EXTENSION_LIFECYCLE_UNAVAILABLE`. `packages/node/src/http/server.ts` adds
`WORKBENCH_LIFECYCLE_RUNNERS` and `createWorkbenchLifecycleControl`, bridging the port
to the real `ExtensionLifecycleSurface` with `ctx.principal` as the actor so the same
validation, approval gate, durable ledger and error catalogue apply; `rolling-update`
maps to `lifecycle.rollingUpdate`. The reference page at `/workbench/ui/` adds a
lifecycle action form (slot select for the seven slot ids, action select for the eight
actions, optional version, optional comma-separated rollout nodes) that reloads the
panel and prints `Approval requested: <id>.` on `202`, `Action <action> on <slot>
completed.` on `200` and `Extensions action failed.` with the inline error detail on
refusal. Tests: `extension-observability.test.ts` grows to 15 tests,
`workbench-extensions-http.test.ts` to 6 real HTTP tests (pending install approved
through the Workbench route, eight actions, pending and completed `rolling-update`,
error and `503` paths) and the two-test Chromium suite drives the form through pending,
approve, start and a validation failure with zero axe violations; `npm run verify`
exits 0 with 1267 tests (1266 pass, one `psql` skip, zero fail), 156/156 files at or
above 95 percent in every dimension (128 at 100 percent), lint clean across 358 modules
and layout gate 11 packages with zero deviations.

Durable extension approval ledger with TTL expiry (D-N6bm).
`packages/node/src/http/extension-approvals.ts` adds `EXTENSION_APPROVAL_FILE`
(`extension-approvals.json`), `EXTENSION_APPROVAL_STORE_SCHEMA` (1),
`DEFAULT_EXTENSION_APPROVAL_TTL_MS` (86400000), `MIN_EXTENSION_APPROVAL_TTL_MS` (1000),
`MAX_EXTENSION_APPROVAL_TTL_MS` (604800000), `ExtensionApprovalStore`,
`ExtensionApprovalLedgerOptions` and the `expired` approval state with `expiredAt`.
Approval settings accept a closed `ttlMs`; `ExtensionLifecycleSurface` takes
`ExtensionLifecycleSurfaceOptions.approvalFile` and the server passes
`<dataDir>/extension-approvals.json`, so pending requests and the full decision
history survive restarts. Every mutation is written as a schema-1 JSON document
through a mode-`0600` temporary file renamed into place before memory changes; a
write failure leaves the ledger untouched and answers `500
E_EXTENSION_APPROVAL_STORE_FAILED`, a missing file starts empty, an unreadable file
answers the same failed code, and malformed JSON, a wrong schema, duplicate ids or
any record that breaks the closed key set, slot/action/version shape, failure-code
catalogue or state invariants answers `500 E_EXTENSION_APPROVAL_STORE_CORRUPT`.
Pending records past `requestedAt + ttlMs` project as `expired` with `expiredAt =
requestedAt + ttlMs`; they refuse approve, reject, complete and fail with `409
E_EXTENSION_APPROVAL_STATE` (`context.state: "expired"`) and count as evictable at
the record cap, and the next mutation materialises the expired state into the file.
The Workbench observation adds `expired` to `WORKBENCH_EXTENSION_APPROVAL_STATES`,
`expiredAt` to each approval record and `expiredApprovals` to the summary; the
reference-page summary prints the expired count. Tests: `extension-approvals.test.ts`
grows to 19 tests, including real HTTP restart, TTL and write-failure scenarios;
`npm run verify` exits 0 with 1260 tests, 155/155 files at or above 95 percent in
every dimension (127 at 100 percent), lint clean across 357 modules and layout gate
11 packages with zero deviations.

Workbench extension controls and live observation stream (D-N6bl).
`packages/extensions/workbench/src/observability.ts` adds the stream bounds
(`DEFAULT_EXTENSION_STREAM_INTERVAL_MS` 1000, `MIN_EXTENSION_STREAM_INTERVAL_MS` 50,
`MAX_EXTENSION_STREAM_INTERVAL_MS` 60000, `DEFAULT_EXTENSION_STREAM_TIMEOUT_MS` 30000,
`MIN_EXTENSION_STREAM_TIMEOUT_MS` 1, `MAX_EXTENSION_STREAM_TIMEOUT_MS` 120000,
`DEFAULT_EXTENSION_STREAM_MAX_EVENTS` 10, `MAX_EXTENSION_STREAM_MAX_EVENTS` 100), the
decision limits (`MAX_EXTENSION_APPROVAL_DECIDER_LENGTH` 128,
`MAX_EXTENSION_APPROVAL_REASON_LENGTH` 1024), the closed decision parser
`parseWorkbenchExtensionApprovalDecision`, the canonical digest pair
`canonicalExtensionObservation` / `extensionObservationDigest`, the shared payload
builders `extensionObservationOverview` / `extensionObservationStreamSnapshot` and the
`WorkbenchExtensionApprovalDecision`, `WorkbenchExtensionApprovalControl`,
`WorkbenchExtensionOverview` and `WorkbenchExtensionStreamSnapshot` types.
`WorkbenchGatewayOptions.extensionControl` is an optional host port the composition root
wires to `ExtensionLifecycleSurface.approve` (returning the resolution) and `reject`
(returning `{approval}`), so the Workbench extension still never imports the node
package. `POST /workbench/extensions/approvals/{approvalId}/approve` and `/reject` parse
the closed body `{decidedBy?, reason?}`, answer `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE`
without a control, propagate lifecycle errors unchanged and map to `novadb.table:write`
in `dataPlaneOperation` while read routes stay `novadb.view:read`.
`GET /workbench/extensions/stream` is a closed-query SSE stream (`limit`, `intervalMs`,
`timeoutMs`, `maxEvents`; unknown keys `400 E_VALIDATION_FAILED`, out-of-range values
`422 E_VIEW_BAD_INPUT`) that writes an initial `event: snapshot` framed with `id: 1` and
`{digest, overview}`, emits again only when the digest changes, and ends with
`event: closed` carrying `{reason}` in `max_events`, `timeout` or `source_error`. The
Workbench reference page adds Approve/Reject buttons to every pending approval and a
`Live updates` toggle (`aria-pressed`) that consumes the stream with `fetch` streaming
and renders every pushed snapshot. `packages/extensions/workbench/src/errors.ts` mirrors
`E_EXTENSION_LIFECYCLE_UNAVAILABLE`, `E_EXTENSION_APPROVAL_DENIED`,
`E_EXTENSION_APPROVAL_GATE_FAILED`, `E_EXTENSION_APPROVAL_LIMIT` and
`E_EXTENSION_APPROVAL_STATE`. Tests: `extension-observability.test.ts` (14 tests),
`workbench-extensions-http.test.ts` (5 real HTTP tests) and
`workbench-extensions-browser.test.ts` (2 real Chromium tests with axe-core zero
violations, in-panel approve/reject and a live push without refresh); `npm run verify`
exits 0 with 1252 tests (1251 pass, one `psql` skip, zero fail), 155/155 files at or
above 95 percent in every dimension (127 at 100 percent), lint clean across 357 modules
and layout gate 11 packages with zero deviations.

Extension observability on the Workbench (D-N6bk). `packages/extensions/workbench/src/observability.ts`
defines the neutral `WorkbenchExtensionObservation` contract (node id, closed slots with
state, versions, installed versions, busy flag and tracked resources, rollout verdicts,
events, approval records, upgrade leases and release-watcher state) and the pure
projections `summarizeExtensionObservation`, `sliceExtensionEvents`,
`sliceExtensionApprovals` and `extensionSlotDetail`, together with
`DEFAULT_EXTENSION_OBSERVATION_LIMIT` (50) and `MAX_EXTENSION_OBSERVATION_LIMIT` (200).
`WorkbenchGatewayOptions.extensionObservation` is an optional host source, so the
Workbench extension still never imports the node package. Four read-only routes are
added: `GET /workbench/extensions` (availability, summary, every slot and rollout, the
newest `limit` events and approvals, leases and releases), `GET
/workbench/extensions/slots/{slotId}` (one slot with its events, approvals, lease and
last recorded rollout; unknown slots answer `404 E_NOT_FOUND`), `GET
/workbench/extensions/approvals` (`state` in `pending`/`approved`/`rejected`/`failed`
plus `limit`) and `GET /workbench/extensions/events` (`limit`). `limit` must be an
integer in `[1, 200]`; unknown query keys answer `400 E_VALIDATION_FAILED`, a bad
`limit` or `state` answers `422 E_VIEW_BAD_INPUT`, and a host without a source answers
`available: false` with empty collections. `packages/node/src/http/extension-observation.ts`
adds `observeExtensionLifecycle`, which projects the lifecycle surface (every closed
slot, untouched ones as `absent`, up to 500 events, rollout verdicts and approval
records) and the upgrade surface (seven leases and release-watcher state) while
omitting approval `details`; the composition root injects the projector into
`createWorkbenchGateway` and `packages/node/src/index.ts` exports it. The Workbench
reference page renders an Extensions panel (auto-loaded and refreshed on demand) with a
summary line, a five-column slot table and a pending-approval list. Tests:
`packages/extensions/workbench/test/extension-observability.test.ts` (7 tests),
`packages/node/test/extension-observation.test.ts` (3 tests),
`packages/node/test/workbench-extensions-http.test.ts` (3 real HTTP tests over a real
local npm registry, a real installed extension and a real upgrade surface) and
`packages/node/test/workbench-extensions-browser.test.ts` (2 real Chromium tests with
axe-core zero violations and a 420px viewport check); `npm run verify` exits 0 with
1243 tests (1242 pass, one `psql` skip, zero fail), 155/155 files at or above 95
percent in every dimension (127 at 100 percent; `extension-observation.ts`,
`workbench/observability.ts` and `workbench/gateway.ts` 100/100/100/100, `server.ts`
99.55/99.55/100/98.49), lint clean across 357 modules and layout gate 11 packages with
zero deviations.

Extension lifecycle approval gates (D-N6bj). `packages/node/src/http/extension-approvals.ts`
adds human-in-the-loop and external-system approval gates for all eight lifecycle
actions. `ExtensionLifecycleSettings.approvals` is a closed `{gate, actions?}` object
whose `gate.authorize(request)` returns `{decision: "allow" | "deny" | "pending",
reason?}`; `actions` defaults to `EXTENSION_LIFECYCLE_ACTIONS` (the eight upstream
actions) and narrows which actions are gated. `ExtensionLifecycleSurface` consults the
gate before any manager call, so a pending install downloads nothing; `allow` runs the
action, `deny` answers `403 E_EXTENSION_APPROVAL_DENIED` with `context.reason`,
`pending` opens a record in `ExtensionApprovalLedger` and answers `202` with
`{approval}`, and a throwing or malformed answer answers `502
E_EXTENSION_APPROVAL_GATE_FAILED` with `context.gateError`. Action methods return
`{status: "completed", value}` or `{status: "pending", approval}`. Four new routes
under `/control/extensions/lifecycle/approvals` list records, read one, approve and
reject: approval replays the deferred action through the same closed-body parsers and
returns `{approval, snapshot}` or `{approval, rollout}`, storing `approved` with
`executedAt` or `failed` with `failureCode`; rejection stores `rejected`; a second
decision answers `409 E_EXTENSION_APPROVAL_STATE`. `createWebhookExtensionGate({url,
token?, timeoutMs?, fetch?})` adapts an external HTTP system: it POSTs the approval
request as JSON, sends `token` only as a bearer header, aborts after `timeoutMs`
(default 10000, at most 60000) and accepts only a closed decision. The ledger keeps at
most 500 records, evicting the oldest decided record and refusing new pending work with
`429 E_EXTENSION_APPROVAL_LIMIT` when all are pending. Tests:
`packages/node/test/extension-approvals.test.ts` (11 real tests, no mocks) covers parser
matrices, ledger bounds, a pending install making zero registry requests until
approved, allow/deny/malformed/throwing gates, a real webhook server with
timeout/invalid/HTTP failures, every action deferring and replaying, action filtering,
503/404/400 matrices and failed-execution records; `npm run verify` exits 0 with 1228
tests (1227 pass, one `psql` skip, zero fail), 153/153 files at or above 95 percent in
every dimension (125 at 100 percent; `extension-approvals.ts`, `extension-lifecycle.ts`
and `errors.ts` 100/100/100/100, `server.ts` 99.55/99.55/100/98.49), lint clean across
351 modules and layout gate 11 packages with zero deviations.

Extension lifecycle control (D-N6bi). `packages/node/src/http/extension-lifecycle.ts`
wraps the upstream 3.3.0 `ExtensionLifecycleManager` with a closed settings object
(`ExtensionLifecycleSettings {nodeId?, rootDirectory?, registries?, defaultRegistry?,
maxTarballBytes?, fetch?, downloader?, coordinator?}`) validated by
`parseExtensionLifecycleSettings`: `nodeId` (default `node`) and `rootDirectory`
(default `<dataDir>/extensions`) are materialised, registries are validated including
bearer/basic auth, and either non-empty `registries` or a custom downloader is required,
while `defaultRegistry` and `maxTarballBytes` are accepted only with the default
downloader. `ExtensionLifecycleSurface` constructs the `NpmExtensionDownloader` or uses
the injected one, builds the hook context with `createExtensionContext({host:
EXTENSION_HOST_IDENTITY})` and the optional custom rollout coordinator, keeps the closed
seven-slot set and closed request bodies, and translates lifecycle, loader and downloader
refusals into the catalogue codes `E_EXTENSION_LIFECYCLE_UNKNOWN_SLOT`,
`E_EXTENSION_LIFECYCLE_UNKNOWN_VERSION`, `E_EXTENSION_LIFECYCLE_STATE`,
`E_EXTENSION_LIFECYCLE_IN_PROGRESS`, `E_EXTENSION_LIFECYCLE_HOOK_FAILED`,
`E_EXTENSION_LIFECYCLE_ROLLOUT_FAILED`, `E_EXTENSION_LOAD_FAILED` and
`E_EXTENSION_DOWNLOAD_FAILED`, keeping the upstream code in context.
`NovaServerOptions.extensionLifecycle` is validated before `Engine.open`, advertises the
`extension-lifecycle` capability and registers eleven routes under
`/control/extensions/lifecycle`: `GET` status, `GET events` (closed `limit` in `[1, 500]`,
default 100), `GET {slotId}/snapshot` and `POST {slotId}/{install|load|start|stop|unload|
restart|uninstall|rolling-update}`; without settings every route answers `503
E_EXTENSION_LIFECYCLE_UNAVAILABLE`. Lifecycle state is process-local (installed
directories under the root survive a restart, loaded modules, resources and the rollout
ledger do not). Tests: `packages/node/test/extension-lifecycle.test.ts` (10 real tests, no
mocks) uses a local npm-compatible registry server, real tarballs and real extension
modules on real NovaDB servers and covers contracts, the 503 matrix, the full lifecycle
with resources and events, every refusal class, auth, fetch, custom root, custom
downloader and coordinator, policy-gated and failed rollouts, concurrent-action
conflicts and event limits; `npm run verify` exits 0 with 1217 tests (1216 pass, one
`psql` skip, zero fail), 152/152 source files at or above 95 percent in every dimension
(124 at 100 percent; `extension-lifecycle.ts` and `errors.ts` 100/100/100/100,
`server.ts` 99.55/99.55/100/98.48), lint clean across 349 modules and layout gate 11
packages with zero deviations.

Bounded rolling upgrade journal (D-N6bh). The durable journal from D-N6bf grew without
bound and repeated the full event list in every snapshot; `packages/cluster/src/upgrade-journal.ts`
now exposes `ClusterUpgradeJournalSettings {maxPlans?, compactBytes?, fsync?}` and
`parseUpgradeJournalSettings`, with defaults 100 plans, one MiB and no fsync
(`CLUSTER_UPGRADE_JOURNAL_DEFAULT_MAX_PLANS`, `CLUSTER_UPGRADE_JOURNAL_DEFAULT_COMPACT_BYTES`;
bounds 1-1000 plans and 128 bytes-16 MiB). Once an append leaves the journal above
`compactBytes` or holding more than `maxPlans` plans, the file is rewritten atomically
through a temporary file and rename to one `plan` record plus the latest `status`
snapshot per retained plan: the newest `maxPlans` plans survive, older plans and orphan
snapshots are dropped, and retained records keep their `seq` values so numbering stays
monotonic (and continues from the highest retained record after a restart). A failed
rewrite, for instance a directory occupying `<file>.tmp`, leaves the appended line in
place and retries on the next append; `fsync` syncs the file after every append and syncs
the replacement file and its directory around a compaction through `nodeDurableFileSystem`.
`ClusterUpgradeSurfaceOptions.journalSettings` and `ClusterNodeConfig.upgradeJournal`
carry the settings, validated when the node config is parsed. Tests:
`packages/cluster/test/cluster-upgrade-journal-retention.test.ts` (8 real tests, no mocks)
cover parser and constructor bounds, snapshot compaction under accumulated events, eviction
and orphan dropping, reused plan ids, rewrite failure and recovery, fsync including an
unsyncable target, surface pass-through and node routes after eviction and restart;
`npm run verify` exits 0 with 1207 tests (1206 pass, one `psql` skip, zero fail), 151/151
source files at or above 95 percent in every dimension (123 at 100 percent;
`upgrade-journal.ts` and `upgrade.ts` 100/100/100/100, `node.ts` 98.62/98.62/98.86/99.2),
lint clean across 347 modules and layout gate 11 packages with zero deviations.

Declarative extension release manifest (D-N6bg). `ExtensionUpgradeSurfaceOptions.releaseManifest`
turns on the upstream 3.3.0 `ExtensionReleaseWatcher` over a JSON manifest
`{slots: {slotId: {version, entry}}}`, with `releasePollMs` bounding the poll interval to
`[1, 60000]`; `NovaServerOptions.extensionReleases` exposes the same through
`{manifest, pollMs?}` and is validated before `Engine.open` (it requires
`extensionUpgrades` ports, and invalid input raises `ConfigError` without touching
`dataDir`). Every manifest slot upgrade is routed through the surface's per-slot guard,
audit trail and lease checkpoint exactly like an HTTP upgrade, and the manifest `entry`
reaches the host `load` port as the optional third argument; unknown or unconfigured slots
and malformed versions fail that slot before any lease moves, already-active slots are
skipped, an unchanged manifest is a no-op until `force` is asked, and a failed slot leaves
the previous active version serving. The server registers `GET /control/extensions/releases`
(`{manifest, running, events}`), `POST /control/extensions/releases/refresh` (optional
closed body `{force}`), `POST /control/extensions/releases/start` and `POST
/control/extensions/releases/stop`; all four answer `503 E_UPGRADE_UNAVAILABLE` without
ports, `404 E_NOT_FOUND` when no manifest is configured, `400 E_VALIDATION_FAILED` for
unknown query keys or invalid bodies, and an unreadable or invalid manifest answers `400
E_EXTENSION_MANIFEST_INVALID` through the new catalogue code. Closing the server stops
polling. Tests: `packages/node/test/extension-releases.test.ts` (9 real HTTP and unit
tests, no mocks) cover parsers, error translation, option validation, route matrices,
refresh/skip/failure/retiring flows with audit and lease checkpoints, manifest errors,
real polling with start/stop, mutual exclusion with HTTP upgrades and pre-engine config
validation; `npm run verify` exits 0 with 1199 tests (1198 pass, one `psql` skip, zero
fail), 151/151 source files at or above 95 percent in every dimension (123 at 100 percent;
`extension-upgrades.ts` and `errors.ts` 100/100/100/100, `server.ts`
99.53/99.53/100/98.42), lint clean across 346 modules and layout gate 11 packages with
zero deviations.

Durable rolling upgrade plan journal and db-stack 3.3.0 (D-N6bf). The db-stack runtime
line moves to the published 3.3.0 release across the node, cluster, federation, mqs and
workbench manifests, `upstream.lock.json`, `pnpm-workspace.yaml` release-age exemptions
and `pnpm-lock.yaml`; the 3.3.0 changelog is additive for the consumed surfaces and the
upstream rolling-upgrade orchestrator now resets its previous run before validating a new
plan. The cluster rolling-upgrade surface gains a durable plan journal:
`packages/cluster/src/upgrade-journal.ts` appends JSON lines to
`<dataDir>/cluster-upgrade-journal.jsonl` carrying either the validated plan with host
callbacks stripped (`kind: "plan"`) or a `RollingUpgradeStatus` snapshot (`kind:
"status"`), with `schema`, monotonic `seq` and `at`. Snapshots are captured whenever a
wrapped host callback, hook, health check, probe or sleep observes a changed state, and a
settle hook captures both the terminal snapshot and the failure of a refused plan;
identical snapshots are deduplicated and a journal that cannot be written never blocks a
rollout. Reads tolerate a missing or unreadable file and skip malformed, non-object,
wrong-schema, invalid-`seq`/`at`, unknown-kind, malformed-record and duplicate-`seq` lines.
`ClusterUpgradeSurfaceOptions.journalFile` enables the journal, `ClusterNodeConfig.
upgradeJournalFile` overrides its path or disables it with `null`, `status(planId)` falls
back to the durable snapshot after a restart, `plans()` lists durable summaries, and the
node registers `GET /control/upgrades` (six `/control/upgrades` routes in total; `503
E_UPGRADE_UNAVAILABLE` without ports). `pause`, `resume` and `rollback` remain live-only
and answer `404 E_NOT_FOUND` for a durable-only plan. Tests:
`packages/cluster/test/cluster-upgrade-journal.test.ts` (7 real HTTP and unit tests, no
mocks) cover plan projection, journal round trips, malformed/duplicate/out-of-order lines,
write-failure tolerance, automatic terminal and refused-plan capture, restart durability,
force-stop capture, config validation and the list route; `npm run verify` exits 0 with
1190 tests (1189 pass, one `psql` skip, zero fail), 151/151 source files at or above 95
percent in every dimension (123 at 100 percent; `upgrade-journal.ts` and `upgrade.ts`
100/100/100/100, `node.ts` 98.61/98.61/98.86/99.19), lint clean across 345 modules and
layout gate 11 packages with zero deviations.

Durable extension lease checkpoint, audit rotation and lease read endpoint (D-N6be).
Extension upgrade leases now survive a restart. `packages/node/src/http/upgrade-lease.ts`
adds `ExtensionUpgradeLeaseStore` over `<dataDir>/extension-upgrade-leases.json`: writing
replaces the file through a temporary sibling with mode `0600` and never throws, reading
treats a missing or malformed checkpoint as empty and drops malformed slot entries, and
`ExtensionUpgradeSurface` restores a slot's active and retiring lease on startup only when
the host `configuredVersion` still names the checkpoint's active version, so a deployment
whose configuration moved on never restores a stale lease. Every successful upgrade,
rollback and retire snapshots the committed two-version lease; failed loads are not
committed. A restored lease makes an upgrade replay answer `already-active` without
calling `load`, and lets a pending rollback or retire complete after a restart. The
control surface exposes the current lease per known slot through
`GET /control/extensions/:slotId/lease` (`{slotId, active, retiring, revoked}`; `404` for
ids outside the seven-slot set, `503` without ports). The audit trail in
`packages/node/src/http/upgrade-audit.ts` is now bounded: before an append would push the
active file past `maxBytes` (one MiB by default, up to 16 MiB), the active file is gzipped
to `<file>.1.gz`, existing archives shift, archives beyond `keepArchives` (three by
default, up to sixteen) fall off, and the active file restarts empty; a failed rotation
falls back to appending in place so an entry is never lost. Reads scan every retained
archive plus the active file, skip corrupt archives, deduplicate by `seq` and continue
sequence numbering from the highest readable archived entry. Tests:
`packages/node/test/extension-upgrade-durability.test.ts` (9 real HTTP and unit tests,
no mocks) cover rotation, retention, archive scanning, corrupt and missing files,
best-effort fallbacks, lease store validation, restart restore of active/retiring leases,
idempotent replay, rollback across restarts, uncommitted failed loads, skipped restores
on a throwing probe, and the portless lease route; `npm run verify` exits 0 with 1183
tests (1182 pass, one `psql` skip, zero fail), 150/150 source files at or above 95 percent
in every dimension (122 at 100 percent; `upgrade-audit.ts`, `upgrade-lease.ts` and
`extension-upgrades.ts` 100/100/100/100, `server.ts` 99.52/99.52/100/98.39), lint clean
across 343 modules and layout gate 11 packages with zero deviations.

Durable extension upgrade audit trail (D-N6bd). The extension-upgrade control routes now
record every completed or refused operation in a JSON-lines file under the node data
directory (`<dataDir>/extension-upgrade-audit.jsonl`) through
`packages/node/src/http/upgrade-audit.ts`. `ExtensionUpgradeAuditLog` appends one line per
upgrade, rollback or retire carrying the next `seq` (continued across restarts from the
highest readable entry), integer `timestamp`, `action`, `slotId`, `ok`, `outcome`, an
optional structured `error {code, message, details?}` and the orchestrator's `events`
trail; writes are best effort so an unreadable audit path never fails the upgrade it
describes, and reads skip malformed or truncated lines, sort by sequence and return the
newest `limit` entries for one slot oldest-first with the slot's total. The surface records
after body validation and single-flight admission, so invalid bodies, in-flight `409`
conflicts and unknown slots leave the audit unchanged; a failed load records
`ok: false` with the translated `E_EXTENSION_LOAD_FAILED` error and its automatic-rollback
events before the error is rethrown. `GET /control/extensions/:slotId/audit` accepts the
closed query key `limit` (integer in `[1, 1000]`, default 100) and answers `{audit:
{slotId, total, entries}}` with the applied LSN; a known slot answers even when no longer
configured or when persistence is disabled, an id outside the seven-slot set answers `404
E_NOT_FOUND`, a malformed limit answers `400 E_VALIDATION_FAILED` and a server without
ports answers `503 E_UPGRADE_UNAVAILABLE`. Leases and revoked history remain in memory and
are still forgotten on restart; only the audit trail is durable.

Persistent shared SERVICE slice cache and adaptive pushdown (D-N6ag). `federation.cache.directory`
persists every frozen SERVICE slice as a JSON file keyed by `sha256(endpoint + query)`: the write
goes through a unique temp file with mode `0600` and an atomic rename inside a `0700` directory,
and a reloading process rebuilds the same slice, `bodyDigest` and `fetchSnapshotDigest`, so TTL
hits and `If-None-Match` revalidation work across independent processes or nodes mounting the
same directory. `maxEntries` prunes the oldest files by mtime; malformed or mismatched entries are
ignored and overwritten by the next fetch; filesystem errors degrade to process-local memory
caching without failing the query; with the cache disabled no directory is created or read.
`federation.pushdown.adaptive: true` enables an EWMA per-endpoint cost model over latency,
returned rows and error rate. Risk is `min(1, max(latencyP95Ms / timeoutMs, avgRows /
maxPathNodes, errorRate))` and chunk rows become `max(1, ceil(maxRows * max(0.25, 1 - risk)))`
while `maxChunks` stays the configured cap; the configured values remain upper bounds and are
used before the first sample. The latency term uses the nearest-rank p95 of the retained
window since D-N6az, so sporadic slow responses bound pushed rows even when the EWMA average
is low. Each endpoint also retains a sliding window of the last 64 raw
latency samples (`SERVICE_COST_LATENCY_WINDOW`); `ServiceFederationCostStats` and the exported
`ServiceFederationClient.costStats()` report nearest-rank `latencyP50Ms`, `latencyP95Ms` and
`latencyP99Ms` pooled over every retained endpoint sample (D-N6ax). The cost model only shrinks
chunk rows, never the seed cap, and requests still fail closed on quota, timeout, malformed
payloads and poison row counts.

External graph references (D-N6ac). `FROM <iri>` and `FROM NAMED <iri>` resolve a named graph
locally first; when the graph is absent and the IRI is `http(s)`, the node dereferences it through
`RemoteGraphClient` under the `federation` configuration block. The IRI must match an entry of
`federation.allow` by `${origin}${pathname}`, and the allowlist is re-checked on every redirect
hop; a refusal is `422 SERVICE_IRI_NOT_ALLOWED` (`context.allowKey`) before any network I/O. The
GET request sends `Accept: application/n-triples, text/turtle;q=0.9, application/rdf+xml;q=0.8`
plus `authorization: Bearer <federation.authToken>` when configured, follows up to five
`301`/`302`/`303`/`307`/`308` redirects (loops, missing or invalid `Location` and the hop limit
fail with `503 FEDERATED_REMOTE_FAILED` and a `redirect-*` reason), parses N-Triples, Turtle or
RDF/XML (an absent or empty content type defaults to Turtle) relative to the final URL or a valid
`Content-Location`, caps the document at `federation.maxPathNodes` triples (`422
SPARQL_POISON_GRAPH`) and stores it in a per-process cache governed by `federation.cache`
(`enabled`/`maxEntries`/`ttlMs`): a TTL hit returns without network or quota, an expired entry is
revalidated with `If-None-Match` or `If-Modified-Since`, a `304` keeps `bodyDigest` while
advancing `fetchLsn` and recomputing `fetchSnapshotDigest`, an ETag mismatch on `304` is `422
BAD_FEDERATED_RESPONSE` (`etag-mismatch`) and an uncached `304` is `503 FEDERATED_REMOTE_FAILED`;
entries without validators are only cached when `ttlMs > 0`, entries beyond `maxEntries` are
evicted least-recently-used and failures are never cached. `401` maps to `400
SERVICE_UNAUTHORIZED`, timeouts to `503 SERVICE_TIMEOUT` and other non-2xx statuses to `503
FEDERATED_REMOTE_FAILED`; an unsupported media type is `415 SPARQL_UNSUPPORTED_MEDIA_TYPE` and
malformed RDF is `422 SPARQL_PARSE_ERROR`. Local graphs always win and produce no network
request; a missing non-HTTP IRI contributes an empty graph without federation marking. Protocol
dataset parameters (`default-graph-uri`/`named-graph-uri`) override `FROM`/`FROM NAMED` and skip
dereferencing. Each remote graph is standardized apart by relabeling its blank nodes with
`rg<index>_`, and `RemoteGraphClient` shares one `FederationOutboundState` (sliding one-minute
`federation.quotaPerMinute` window and `fetchLsn` sequence) with `ServiceFederationClient`, so a
`FROM` graph fetch and a `SERVICE` fetch consume the same quota. A query whose dataset includes a
remote graph is marked `federated: true`, `verdict: "UNVERIFIED"`, carries one anchor per remote
graph in `anchors[]` (followed by any `SERVICE` anchors) and appends `FEDERATED_INSTANT_BOUNDARY`
to `boundary.uncovered`, even when the query has no `SERVICE` clause.

SPARQL 1.1 Protocol clients reach the same evaluator through `/sparql`, `/sparql/dataset` and `/sparql/graph` (D-N6v, D-N6x, D-N6z).
`GET /sparql?query=...` and `POST /sparql` (with an `application/sparql-query` body or an
`application/x-www-form-urlencoded` form carrying `query=`) execute the query through the same
transaction, tenant, authorization and `SERVICE` federation pipeline as `POST /queries`, but serialize
the complete term-level result multiset captured before envelope pagination: SELECT answers
`application/sparql-results+json` (default), `application/sparql-results+xml`,
`application/sparql-results+tsv`, `text/tab-separated-values` or `text/csv`; ASK answers
`{"head":{},"boolean":...}` or SPARQL Results XML; CONSTRUCT and DESCRIBE answer deterministic
deduplicated N-Triples (`application/n-triples`), Turtle (`text/turtle`) or RDF/XML (`application/rdf+xml`). Accept negotiation
honours q-values, range specificity and earliest client range, returns `406 SPARQL_NOT_ACCEPTABLE`
when nothing matches and `415 SPARQL_UNSUPPORTED_MEDIA_TYPE` for an unsupported request media type,
and every `/sparql` response (success or error) carries `x-novadb-route: novadb/sparql`. Bare
`GET /sparql` with no query parameters returns an `sd:Service` Service Description (Turtle by
default, N-Triples or RDF/XML on request) describing supported languages (`SPARQL11Query`, `SPARQL11Update`) and formats (RDF/XML is
listed among the result formats), `sd:BasicFederatedQuery`, conditional `sd:DereferencesURIs`,
the request-selectable entailment features (`ent:RDFS`, `ent:OWL-Direct`, `ent:OWL-RDF-Based`,
`prof:RL`) and the default/named graph triple counts; `HEAD /sparql` mirrors either response with an exact `Content-Length` and no body.
`GET`/`HEAD /sparql/dataset` export the tenant dataset as N-Quads (default) or TriG, with
`OPTIONS` advertising `GET, HEAD, OPTIONS`. `default-graph-uri` and `named-graph-uri` select the
protocol dataset and override query `FROM`/`FROM NAMED` clauses; an absent selected graph fails with
`404 E_NOT_FOUND`. SPARQL 1.1 Update is served by `POST /sparql` when the request is an
`application/sparql-update` body or a form with an `update=` field (D-N6y); the query channels stay
strict and refuse `application/sparql-query` update-keyword text (including `WITH` prefixes), form
`update=`/`query=` fields and `?update=` on GET with `422 WRITE_STATEMENT_REJECTED`.
`sparqlProtocolOperation` classifies a request as `query` or `update`, and
`resolveSparqlUpdateRequest` resolves the update text plus optional `using-graph-uri` and
`using-named-graph-uri` dataset selections; non-POST update requests fail with
`405 E_METHOD_NOT_ALLOWED` advertising `POST`, mixing URL and form parameters or carrying query
fields fails with `400 E_VALIDATION_FAILED`, non-string or empty updates fail with
`400 E_VALIDATION_FAILED`, and unsupported media types fail with
`415 SPARQL_UNSUPPORTED_MEDIA_TYPE` advertising `[application/sparql-update,
application/x-www-form-urlencoded]`. Update requests require `novadb.table:write` (readers get
`403`, write-only roles succeed with both body forms) and commit as one `graphstore` revision with
the exact applied LSN and `Idempotency-Key` replay (`409 E_IDEMPOTENCY_CONFLICT` on a conflicting
body). `applySparqlUpdate` evaluates a parsed update program over the merged dataset in one
snapshot: `INSERT DATA` and `DELETE DATA` (`GRAPH <g> {}` does not create an empty graph; DELETE
DATA rejects variables and blank nodes), `DELETE`/`INSERT ... WHERE` and `DELETE WHERE`
(delete-before-insert, fresh blank nodes per solution, ground delete templates, `WITH` as the
default graph for templates and `WHERE`, `USING`/`USING NAMED` defining the `WHERE` dataset), `LOAD [SILENT] IRI [INTO GRAPH IRI]`, `CLEAR`, `CREATE`,
`DROP`, `COPY`, `MOVE` and `ADD` with `[SILENT]` and `DEFAULT`/`NAMED`/`ALL`/`GRAPH` targets.
Multi-operation programs are separated by `;` and are atomic: any failure aborts the request
before the engine commits. `LOAD` sources are pre-fetched by `collectSparqlUpdateLoads` through
`createSparqlGraphLoader` over the `federation` allowlist (non-allowlisted IRIs fail before any
network I/O with `422 SERVICE_IRI_NOT_ALLOWED`; accepted endpoints receive a GET with RDF accept
headers, the optional bearer token and the federation timeout; non-2xx answers raise
`409 SPARQL_UPDATE_FAILED` with `status`; unsupported response media types raise
`415 SPARQL_UNSUPPORTED_MEDIA_TYPE`; transport timeout and errors raise `409 SPARQL_UPDATE_FAILED`
with `reason` `timeout` or `network`). Graph-management and transfer failures (`missing` or
`exists`), unavailable or failed loaders and conflicting `USING` graphs raise `409
SPARQL_UPDATE_FAILED` with `operation` and `graph`/`iri` context; `SILENT` suppresses those
failures, and an absent protocol `using` graph raises `404 E_NOT_FOUND`. Per W3C SPARQL 1.1
Update, a request with zero operations (for example only comments, `BASE` or `PREFIX`) succeeds
as an empty program and commits the unchanged dataset; blank-node labels inside one `INSERT DATA`
operation share one fresh blank node across multiple `GRAPH` blocks, while reusing a label across
two `INSERT DATA` operations in one request is refused as `422 SPARQL_PARSE_ERROR` (D-N6z). `GET`/`HEAD /sparql/graph?default` and
`?graph=<iri>` return the merged default graph or one persisted named graph (`404 E_NOT_FOUND`
when absent), while `PUT`/`POST`/`DELETE`/`PATCH /sparql/graph` write the tenant dataset
(D-N6x): PUT replaces the target graph, POST merges into it, DELETE empties the default graph or
tombstones a named graph (a missing named graph is `404 E_NOT_FOUND`), and PATCH applies one
`INSERT DATA` or `DELETE DATA` block to the target graph (other update forms or graph blocks fail
with `422 SPARQL_UPDATE_UNSUPPORTED`/`422 SPARQL_PARSE_ERROR`). Payload media types are
N-Triples, Turtle, RDF/XML or, for quad input, N-Quads/TriG restricted to the target graph (any
other graph label fails with `400 E_VALIDATION_FAILED`; unsupported types fail with
`415 SPARQL_UNSUPPORTED_MEDIA_TYPE`). `POST /sparql/graph` also accepts
multipart container bodies — `multipart/form-data` (D-N6z), `multipart/related` and
`multipart/mixed` (D-N6am) — parsed incrementally by `createGraphStoreMultipartStream`
(D-N6ao): the container type, query parameters and each part header are validated when the
header terminator arrives, so a malformed header answers `400` before the part body or the
request completes, and the server hashes the raw body while streaming for idempotency instead
of buffering the whole request; every leaf part is one RDF document whose part name
(`Content-Disposition` `name` on `form-data`, `attachment` or `inline` parts) selects the
target — an absolute graph IRI or `default` (also an absent or empty name) — and the part media
type is the part `Content-Type` or, when absent, is inferred from a `filename` suffix
(`.ttl` Turtle, `.nt` N-Triples, `.nq`/`.nquads` N-Quads, `.trig` TriG, otherwise RDF/XML); an
unsupported part media type is `415 SPARQL_UNSUPPORTED_MEDIA_TYPE`, a relative or
query-carrying target and malformed multipart framing are `400 E_VALIDATION_FAILED`, and
malformed RDF is `422 SPARQL_PARSE_ERROR`. Part bodies are decoded before parsing: the
`Content-Type` `charset` parameter selects UTF-8 (default), UTF-16LE/BE, ISO-8859-1,
Windows-1252 or US-ASCII with fatal decoding (an unsupported charset is `415`, invalid bytes
are `400`), and `Content-Transfer-Encoding` selects identity (`7bit`/`8bit`/`binary`), strict
padded `base64` or `quoted-printable` with soft line breaks (unsupported encodings are `415`,
malformed encodings are `400`). Each leaf part body is decoded incrementally through
its transfer encoding, charset and RDF parser (incremental `TurtleStreamParser`,
`TrigStreamParser`, `NTriplesStreamParser`, `NQuadsStreamParser` and `RdfXmlStreamParser` in
`ontology/semantics`; the RDF/XML tokenizer holds character data inside one text node until the
next markup token so entities and literals stay exact while still reporting malformed markup,
entities, namespaces and RDF/XML constructs as soon as the offending token arrives), so malformed
body content fails as soon as
the offending bytes arrive before the part or request completes (D-N6as, D-N6au); nested multipart
containers stream recursively through per-container frames with their own boundary state,
inherited target graph and base, transfer decoding and depth cap, so nested leaves also fail as
soon as they arrive, and only final ordering and blank-node separation wait for `finish`
(D-N6at). Part header fields may be folded across lines; parameter values
decode RFC 2231 charset/language extended values (`name*=charset'lang'percent-encoded`) and
continuation sections (`name*0=...; name*1=...`), and `name`/`filename` decode RFC 2047 `B`/`Q`
encoded words, with the extended form winning over a plain parameter. Raw non-ASCII header
octets decode per CRLF line as strict UTF-8 (RFC 6532) with an ISO-8859-1 fallback for
legacy Latin-1 bytes, so raw UTF-8 and Latin-1 `name`/`filename` values survive verbatim
instead of becoming U+FFFD (D-N6av). Raw NUL, other C0 control octets except HTAB and DEL
inside a part header line are rejected with `400 E_VALIDATION_FAILED` before decoding
(D-N6aw). A `multipart/related`
container requires a `type` parameter, uses it as the default media type of its root part and
moves the part selected by its `start` parameter (matched against the part `Content-ID`) to the
front, and its optional RFC 2387 `start-info` parameter must be a media type with valid nested
parameters (rejected on other container types, D-N6as); `attachment`/`inline` dispositions are accepted in `related`/`mixed` containers. Part
`Content-ID` values are validated, and a part `Content-Location` (absolute or relative to the
request URL, inherited by child parts) is the base IRI for relative references; an empty,
non-HTTP or malformed `Content-Location` is `400`. A part whose media type is `multipart/mixed`,
`multipart/form-data` or `multipart/related` is recursively split and its children are flattened
in document order; children inherit the enclosing target graph and base IRI unless they name
their own, other nested multipart subtypes are `415`, and nesting deeper than eight containers
or a missing nested boundary is `400` (D-N6ab, D-N6am, D-N6at). Every leaf part is parsed
before anything is applied, blank nodes are standardized apart per leaf part
(`mp<index>_<label>`), each leaf merges into its target graph (RDF merge, never replace) and all
parts commit as one `graphstore` revision through `Engine.editOntologyGraphs`, so a late parse
failure leaves the dataset and LSN unchanged; a multipart request with no parts answers `204`
without a write. Writes are committed revisions of the reserved `graphstore`
rule set carrying ownership (`ownedNamedGraphs`) and tombstone (`deletedNamedGraphs`) state:
owned graphs shadow every loaded rule set for GET, dataset export and SPARQL evaluation, and
deleted named graphs stay hidden from merged reads until re-created. Writes require
`novadb.table:write` authorization, honor `Idempotency-Key`, return the applied LSN and honor
tenant isolation; `OPTIONS /sparql/graph` advertises
`GET, HEAD, POST, PUT, DELETE, PATCH, OPTIONS`, and ontology loads refuse the reserved
`graphstore` rule set id.

## 5. Tenancy and governance

Two levels of administration:

- **Super Admin** creates tenants and assigns Tenant Admins. This is the only platform-level
  operation set, and it is a closed vocabulary no tenant can name.
- **Tenant Admin** manages roles, bindings, policies, quotas, and data inside its tenant.

Authorization uses a closed tenancy vocabulary: host extensions inject resource types via
`defineTenancyVocabulary({resourceTypes})`; the operation set is derived as
`${type}:${verb}`. Every data-plane request is checked and appended to an audit chain that
carries the digest of the previous entry. Hosts may inject custom policies, but the
platform vocabulary cannot be extended by tenants.

The single-node implementation realizes the governance model end to end: each tenant carries
a monotonic governance epoch that stamps every role, binding, quota and grant change; roles
and bindings are content-addressed; quotas form a subtree bounded by the tenant root; and
both a tenant chain and a platform chain hash-link every governance mutation. A tenant owns
its data key space: tables, items, views, manifests, jobs and queries carrying
`X-Nova-Tenant` are isolated per tenant, data-plane routes consult the tenant record and
refuse suspended, archiving or deleted tenants by name, and every request is authorized
against membership and the route operation (platform, tenant admin, `ALLOW` bindings, with
`DENY` taking precedence). The root quota (`rows`, `bytes`, `concurrency`) is enforced
atomically before the WAL append, the gateway rate-limits per `(tenant, principal)` with
`limits.requestsPerMinute`, and both refusals answer `429` with `Retry-After`. Revoking the
last tenant admin is refused, and rejected mutations touch neither the governance epoch nor
either audit chain.
The role operation catalog is derived by the linked `@agentix-e/db-node` tenancy vocabulary
primitive from host-declared resource types, and the same upstream package supplies the
canonical JSON, SHA-256 chain digest, monotonic clock and durable file-sync primitives used
by the engine, so those mechanisms have a single implementation across both repositories.

## 6. Unified AI extension

The AI extension is a first-class kernel projection, not a sidecar service. It unifies
three surfaces behind one assembly and one contract:

| Surface | Direction | What it does |
|---|---|---|
| Ontology learning | Bottom-up | Learns candidate concepts and relations from data and proposals, gated by confidence and review |
| Ontology grounding | Top-down | Maps logical ontology terms onto physical tables, columns, and paths |
| Inference and Q&A planning | Both | Uses the ontology and grounded mappings to plan queries and explanations |

Supporting properties:

- **Provider-agnostic model boundary.** LLM and embedding calls go through a provider
  interface. Any provider (DeepSeek, Zhipu GLM, a local model, or a user-supplied adapter)
  can be injected; nothing in the kernel depends on a specific vendor endpoint or key.
- **Deterministic core, model-assisted edges.** Learning and mapping are split into a
  deterministic algebraic core and model-assisted proposal steps. The core is pure and
  replayable; model output is always a proposal subject to a gate.
- **Human-in-the-loop review.** Proposals move through an explicit state machine and are
  reviewed as diffs. Approval and rejection are recorded as part of the audit chain.
- **Two-layer authorization.** Tenant vocabulary checks (db-stack style) and policy
  decisions (Operon style) both apply; an action needs both to succeed.
- **Agent and skill runtime.** An agent loop runs plan → act → observe with a closed set of
  tools; skills pass four gates (eligibility, contract, execution, evidence) before they can
  run, and their retrieval is evidence-driven.

### 6.1 Abstract persistence over NovaDB

Model-facing state (agent memory, proposal journals, skill registries) is stored through a
nine-method `StoragePort` abstraction rather than through provider-specific stores:

```
append, read, position, fold, checkpoint, fence, mirror, view, promote
```

The port has a closed error vocabulary aligned with the published Operon specification:
`E_STORAGE_IDEMPOTENCY_CONFLICT`, `E_STORAGE_EPOCH_FENCED`,
`E_STORAGE_POSITION_CONFLICT`, `E_STORAGE_READ_ONLY`, `E_STORAGE_SCHEMA`,
`E_STORAGE_UNSUPPORTED`, and `E_STORAGE_NOT_FOUND`. Three NovaDB-backed implementations
are defined — single-node, clustered over mTLS RPC, and dual-datacenter federated
(`active-active` or `primary-standby`) —
all exposing identical semantics. The write order is fixed: idempotent fold → epoch fence →
compare-and-swap.

### 6.2 Implemented provider plane

The design surfaces in this section describe the full ontology, agent and skill
architecture. The concrete product endpoints implemented in this repository for the
provider plane are the model boundary and its cost controls: `POST /llm/chat`,
`POST /llm/chat/stream`, `POST /embedding/embed`, `GET /ai/usage` and the six
`/admin/llm/*` and `/admin/embedding/*` capability, resolve and registration routes
described in [section 3.8](#38-ai-extension-provider-plane), plus `/v1/llm/*` and
`/v1/embedding/*` prefix aliases, plus the OpenAI-compatible client facade on
`POST /v1/chat/completions`, `POST /v1/embeddings` and `GET /v1/models` (official `openai`
SDK interop, including assistant tool calls, tool results and streamed tool deltas, is
tested as a dev-only dependency; the runtime imports no external AI SDK). The
`llm`, `embedding` and `ai` startup
configuration blocks validate provider endpoints, credentials references, headers,
priorities, retries, budgets, tier routing, cache scope, semantic cache settings and state
persistence; runtime registries, token ledgers, embedding caches and the semantic response
cache are persisted to `ai-state.json` under the
data directory (mode `0600`, never containing API keys) by default and restored with schema
validation on restart, while `ai.persistence.enabled: false` keeps them in process memory.
Streams answer `text/event-stream` and are not persisted or resumable. The workbench
session layer similarly persists per-tenant link buses, audit chains, view descriptors and
cached result sets to `workbench-state.json` (atomic replace, mode `0600`, schema version 2)
when `workbench.persistence.enabled` is true and validates them on restart (D-N9c). The
ontology-learning, grounding, agent, skill and memory method surface listed earlier remains
the extension contract.

## 7. Deployment topology

Supported topologies are defined by the number of consensus groups and their placement.
All topologies use the same public contract; no path encodes the topology.

| Topology | Description |
|---|---|
| Single node | One process hosting control plane, data plane, and local groups; intended for development and edge |
| Cluster | Three or more nodes; Multi-Raft groups with quorum commit, fencing, snapshots and real-TCP transport (single-cluster runtime implemented) |
| Federated | Two or more data centers linked by asynchronous `active-active` or `primary-standby` federation with HLC-stamped immutable envelopes, durable outboxes, version 2 idempotent inbox ledgers, `(origin, group, lsn)` and `(dc, uri, watermark)` deduplication, LWW convergence with digest tie-break, Merkle-bucket anti-entropy repair, read-only standby watermark subscriptions, `FANOUT_SUM_REJECTED` fan-out `SUM` refusal and optional mTLS peer transport over `TcpSecureTransport`; each DC can host its own three-replica Raft group set with a federating gateway, exercised through leader loss, peer loss, retry-budget exhaustion, dead letters and restart recovery |

Container images and Helm charts are **not** supported and no installable packaging is
published yet. The first supported distribution will be npm packages for the Node runtime.

## 8. Explicit non-goals

- No cross-resource atomic transactions.
- No online OWL 2 DL tableau reasoning; DL classification is an offline job producing a
  frozen entailment set.
- No second commit path through external queues or object stores.
- No silent degradation: unavailable projections return a named error with a job or cause
  handle.

## 9. Relationship to other repositories

NovaDB is assembled from independently versioned packages. The governing constraint is
that the kernel does not depend on agent-specific distribution packages; the extension
depends on stable interface packages only. Detailed package coordinates and internal
contract registries are maintained in the working documentation repository and are not
duplicated here.

# Design conformance audit and remediation

This document records the gap between the frozen NovaDB design and the current
implementation, and the order in which the gaps are closed. It is deliberately explicit:
a feature is reported as conforming only when the implementation, package boundary, wire
format and tests all match the design. The authority is the NovaDB white paper and the
technical design and implementation plan maintained in the documentation repository; the
public summary of the target architecture is [overview.md](overview.md).

## Audit result at the start of remediation (D-N8a)

The earlier README title "Design Documentation and Single-Node Implementation" and its
descriptions of the cluster and federation runtimes did not match the frozen design. The
implementation had advanced along local vertical slices and the README had been written to
describe those slices instead of the design. The following deviations were confirmed by
reading the repositories and the documentation set.

| Area | Frozen design | State found at audit | Severity |
|---|---|---|---|
| Deployment packages | Three installable packages `@agentix-e/novadb-node`, `@agentix-e/novadb-cluster` and `@agentix-e/novadb-federation` in the one-way chain `node <- cluster <- federation`; cluster builds on `@agentix-e/db-cluster`, federation on `@agentix-e/db-federation` | Cluster and federation runtimes live in `packages/node/src/cluster`; no cluster or federation workspace package exists; the published `@agentix-e/db-cluster@3.2.0` and `@agentix-e/db-federation@3.2.0` packages are not dependencies | P0 |
| Upstream primitive reuse | Consensus, transport, WAL, snapshots, fencing, idempotency, sharding, CDC, anti-entropy and retention algorithms are taken from the base packages and wrapped with authority boundaries, not reimplemented | The in-package runtime reimplements Raft, storage, envelopes, outbox, anti-entropy and quota; the base packages are not imported | P0 |
| Cluster-to-engine relationship | One commit chain and one write authority serve the table, item, job, query and tenancy surfaces; consensus groups are the fault-domain unit of the same kernel | The cluster profile is a separate deterministic KV runtime that does not share state with the single-node table, item, view and tenancy engine | P0 |
| Federation topology and protocol | Independent Raft groups per data center, asynchronous exchange of immutable object references, dual deduplication on `(origin, lsn)` and `(dc, uri, watermark)`, mTLS transport, active-active and primary/standby topologies, no cross-DC sum | One-way home-to-mirror envelope replication; mirror refuses local writes with `E_FEDERATION_READ_ONLY`; no DC-scoped URI/watermark key, no mTLS transport, no dual-active topology | P0 |
| Cluster wire frame | 4-byte big-endian length prefix followed by the 30-byte self-describing header `magic 'SCDB' | layout u16 | shardId u32 | index u64 | term u64 | CRC32 u32` and then the payload; validation order length, magic, layout, shard, CRC32 | Was a 4-byte length, a 4-byte CRC32 and a JSON payload with no magic, layout, shard, u64 index or term header | P1, fixed in D-N8a |
| README and external documentation | Describes the three-package deployment model, the single commit chain and the federation contract without claiming conformance that does not exist | Title said single-node implementation; federation was described as if it were the target design | P1, fixed in D-N8a |

## D-N8a corrections

- The README now states the target architecture first and labels the in-package cluster and
  federation runtimes as open P0 conformance debt instead of presenting them as the target
  design.
- The cluster TCP frame now uses the frozen layout. The encoder writes a 4-byte length
  prefix, the 4-byte `SCDB` magic, `layout` (`1`), `shardId`, unsigned 64-bit `index`,
  unsigned 64-bit `term`, CRC32 over the payload, and the UTF-8 JSON envelope. The decoder
  validates in the documented order and rejects a shard id that disagrees with the
  envelope's group id. Tests cover exact byte offsets, deterministic re-encoding, the
  `2^32 + 9` index value, term preservation, every derivable Raft message shape, and named
  rejection of malformed length, magic, layout, shard, CRC, JSON and envelope values.

## D-N8b corrections (package boundary and base-dependency restoration)

The first P0 item is closed; the runtime replacement items are not.

- `packages/cluster` (`@agentix-e/novadb-cluster`) and `packages/federation`
  (`@agentix-e/novadb-federation`) exist as workspace packages. `packages/node` no longer
  contains or exports the cluster and federation runtime; `@agentix-e/novadb-node` depends on
  `@agentix-e/db-node@3.2.0` only.
- Dependency edges follow the frozen chain: `novadb-cluster` depends on the npm-registered
  `@agentix-e/db-cluster@3.2.0` and lower delivery packages, and `novadb-federation` depends
  on the npm-registered `@agentix-e/db-federation@3.2.0` and `@agentix-e/novadb-cluster`.
  `packages/cluster/test/package-boundaries.test.ts` scans declarations and source imports to
  refuse upward edges and to prove each package reaches its mapped base package.
- The cluster layer defines the federation extension port (`src/extension.ts`): the cluster
  hosts routes, auth hook, applied-entry hook, read-only role, summary, lifecycle and host
  capabilities through an injected `ClusterFederationFactory`. The federation package supplies
  `createFederationExtension(config)`; the cluster never imports federation. The
  `novadb-cluster` CLI runs a plain cluster and the `novadb-federation` CLI attaches the
  federation extension.
- Runtime base usage is real and tested: cluster frame CRC32 is computed by
  `db-cluster`'s `crc32.unsigned`, and the federation duplicate fast path uses
  `db-federation`'s `DedupRing` while the durable inbox ledger remains authoritative.
- Verified by 360 real tests, 60 source files at or above 95 percent in all four coverage
  dimensions (51 at 100 percent), lint clean across 136 modules, and the documentation gate.
  Cost is CNY 0 (local processes, no external model calls).

## D-N8c corrections (cluster consensus runtime on db-cluster)

The consensus/storage/transport/snapshot/fencing runtime of `packages/cluster` now delegates
to the npm-installed `@agentix-e/db-cluster@3.2.0` primitives instead of the previous
in-package implementation (the first half of P0-2):

- `RaftGroup` (`packages/cluster/src/raft.ts`) constructs a base `RaftGroup` with the base
  `RaftAdapter` consensus runtime over a base `SqliteStorage` per group
  (`<dataDir>/cluster-raft/group-<groupId>.sqlite`). Term, vote, commit index, log suffix and
  snapshot metadata are owned by the base storage/runtime; NovaDB keeps `KvReplica` as the
  deterministic `IReplica` state machine, the idempotent outcome ledger (`cachedOutcome`),
  command validation, the per-term election NOOP barrier, group forwarding and the HTTP
  surface.
- The old self-authored Raft timer/election/vote/append-entries/install-snapshot protocol,
  round state and snapshot chunking were deleted. Base Raft wire messages travel inside the
  frozen SCDB frames through `ClusterRaftTransport`
  (`packages/cluster/src/raft-transport.ts`): numeric member identity mapping, per-shard
  routing, per-(group, peer) partition filtering and Buffer preservation for snapshot chunks.
  Snapshots are captured and transferred by the base runtime (chunked, offset-validated,
  one in-flight transfer per peer); NovaDB's snapshot payload is versioned with boundary
  index, KV state and state digest validated on restore.
- Fencing admission uses the base `mintFencingToken`/`FencingTokenGuard`; reads use the base
  `readBarrier()` lease/absence proof mapping, and `readIndex` orders a real NOOP proposal
  through the base runtime. Stale terms and stale token coordinates are refused with
  `E_STORAGE_EPOCH_FENCED`.
- Storage durability: groups use `synchronous = FULL`, so SQLite fsyncs the WAL on every
  commit. A `SqliteStorage` subclass replaces the base per-write `wal_checkpoint(TRUNCATE)`
  plus main-database fsync with an explicit WAL fsync barrier (a cheap no-op right after
  SQLite's own commit sync), because the per-write checkpoint blocked the node event loop
  for tens of milliseconds per entry and starved heartbeats past the election timeout in
  three-node/three-process tests. WAL compaction is left to SQLite autocheckpoint and the
  checkpoint performed by `close()`; this trade-off is stated rather than hidden.
- Config knobs that the base runtime owns (`snapshotChunkBytes`, `maxAppendEntries`) were
  removed from `RaftConfig` and the cluster/federation CLIs instead of being silently ignored.
- Verified by 365 real tests (including the spawned three-process E2E leader-kill/restart
  catch-up test, repeated runs and concurrent-process stress), 61 source files at or above
  95 percent in all four coverage dimensions (52 at 100 percent; `cluster/raft.ts`,
  `cluster/raft-transport.ts`, `cluster/state.ts`, `cluster/protocol.ts` at 100 percent),
  lint clean across 138 modules, and the documentation gate. Cost is CNY 0.

## D-N8d corrections (symmetric HLC federation contract)

The first stage of the P0-3 federation contract replacement is implemented on the
npm-installed `@agentix-e/db-federation@3.2.0` HLC primitives:

- **Topology contract.** `FederationConfig` replaces the `home`/`mirror` role with a
  `topology` (`active-active` or `primary-standby`, default `primary-standby`) and an
  `acceptLocalWrites` flag (default `true`). `active-active` requires local writes, a
  read-only node requires a non-empty `allow` list, `allow` defaults to the configured peer
  cluster ids, and a writable node without outbound peers is refused. (D-N8d rejected
  outbound peers on read-only nodes; D-N8e below supersedes that by treating read-only
  `peers` as watermark subscription targets.) `FederationStatus` and
  `FederationSyncSummary` report `topology`, `acceptLocalWrites` and `subscriptions`;
  the `novadb-federation` CLI exposes `--federation-topology` and
  `--federation-accept-local-writes` instead of the removed `--federation-role`.
- **HLC stamps and envelopes.** Each envelope carries a canonical HLC `stamp` produced by the
  base `HLC` clock (`hlcToKey`/`keyToHlc`/`compareHLC`/`makeHLC`); the digest covers the
  stamp, and an entry envelope must be stamped by its `origin` while a repair envelope may be
  stamped by the repairing node. The runtime persists and restores the HLC clock in the
  inbox ledger and advances it with `observe` on each ingested batch.
- **Inbox ledger version 2.** The durable inbox state records applied envelope ids and
  digests, log-entry positions keyed by `(origin, groupId, lsn)`, per-key watermarks
  `{stamp, origin, version, valueDigest}` keyed by `[groupId, key]`, the HLC clock and the
  applied/duplicates/stale counters. Conflicting digests for an existing position or
  envelope identity fail with `E_FEDERATION_ENVELOPE_CONFLICT`; an applied entry replayed
  through command idempotency is reported as a duplicate.
- **LWW convergence and relay suppression.** A key watermark compares envelopes by HLC stamp
  first and, on equal stamps, by value digest with tombstones (`null`) ordered first. Older
  orders answer `stale`, newer orders win and update the watermark, and equal orders are
  idempotent duplicates. Entries whose request id uses the `fed:`/`fed-ae:` prefix are not
  re-broadcast, and read-only nodes neither dispatch nor record local writes.
- **Anti-entropy repair stamps.** Reconciliation snapshots each group's state, values and
  per-key stamps together; a key without a local stamp uses a deterministic genesis stamp
  without advancing the local clock. This fixes a convergence bug where a freshly minted
  fallback stamp was newer than the peer's watermark on every round, causing active-active
  peers to keep pushing ever-newer repairs at each other forever.
- **Evidence.** In-process node tests cover two-way active-active convergence with zero
  relays over ten sync rounds, equal-stamp digest/tombstone tie-break, inbox-v2 persistence
  and fresh-inbox command-idempotent duplicate handling; two independent `novadb-federation`
  processes converge bidirectional writes, stop relaying ingested entries and report
  `deadLetters: 0`. Verified by 370 real tests, 61 source files at or above 95 percent in all
  four coverage dimensions (52 at 100 percent; the four federation runtime source files at
  100 percent in all dimensions), lint clean across 138 modules, and the documentation gate.
  Cost is CNY 0.

## D-N8e corrections (standby watermark subscriptions and fan-out SUM refusal)

- **Read-only standby watermark subscriptions.** A read-only node (`acceptLocalWrites:
  false`) may declare outbound `peers`; they are subscription targets, not replication
  links, and `allow` defaults to those peer ids when omitted. `POST /federation/watermark`
  validates `{origin}` against the federation bearer token, `x-novadb-federation: 1`, the
  origin allowlist and the per-origin quota, and returns `{origin, clock, groups}` with
  `groups[] = {groupId, appliedIndex, commitIndex, term, role}` and `clock` from the
  persisted inbox HLC clock. Read-only nodes dispatch nothing and run no anti-entropy
  (`peers: []` in status), poll every subscription target on `dispatchIntervalMs` and once
  from `POST /federation/sync`, strictly validate replies (`parseWatermarkResult`, peer
  `origin` equality, known groups) and report `subscriptions[] = {clusterId, url, rounds,
  remoteApplied, localApplied, lag, lastError}` where `remoteApplied` is the maximum peer
  `appliedIndex` in D-N8e (D-N8f below narrows it to the peer-originated `exportedIndex`
  stream and fixes the resulting permanent-lag defect), `localApplied` is the highest
  ingested `(origin, group, lsn)` inbox position, `lag = max(0, remoteApplied -
  localApplied)`, and failures preserve the last
  good readings while naming the error. The `novadb-federation` CLI now omits `allow` when
  `--federation-allow` is absent so the documented peer-id default applies (this fixed a
  `403 E_FEDERATION_FORBIDDEN` on standby subscription polls); a read-only CLI process may
  pass `--federation-peer` as its subscription target.
- **Cross-DC fan-out SUM refusal.** The deterministic SPARQL evaluator records variable
  names bound by successfully joined `SERVICE` slices and refuses any `SUM` aggregate over
  group members carrying one of those variables with `422 FANOUT_SUM_REJECTED`
  (`context: {function: "SUM", federatedVariables, boundary}`). Local `SUM` and non-`SUM`
  aggregates remain available. Regressions cover a local `SUM`, a direct evaluator refusal
  with a frozen slice, and a real HTTP `SERVICE` fan-out returning `422
  FANOUT_SUM_REJECTED` while `COUNT` over the same slice succeeds.
- **Evidence.** Two independent `novadb-federation` CLI processes exercise the
  `primary-standby` subscription end to end: the read-only mirror reports `peers: []`, one
  `subscriptions[]` entry for `home` with `remoteApplied === localApplied`, `lag: 0`,
  `lastError: null` and `rounds >= 1`, while `home`'s default `allow` equals `['mirror']`.
  Verified by 375 real tests, 61 source files at or above 95 percent in all four coverage
  dimensions (51 at 100 percent; all five federation source files at 100 percent in all
  dimensions), lint clean across 138 modules, and the documentation gate. Cost is CNY 0.

## D-N8f corrections (mTLS federation transport and exported-index watermarks)

- **mTLS federation transport.** `FederationConfig` adds optional `transportNodeId` and
  `tls: {cert, key, ca, host?, port}` (`FederationTlsConfig`), peers add optional
  `transportNodeId`, and `FederationStatus` adds `transport: "http" | "mtls"`. When `tls`
  is configured, configuration parsing validates certificate/key/CA PEM material
  (`X509Certificate`, `checkPrivateKey`), the listen host/port, `https`-only peer URLs
  without paths, and unique numeric wire ids in `[1, 2147483647]` taken from an explicit
  `transportNodeId` or the first decimal run of the cluster id. `FederationSecureTransport`
  wraps the base `TcpSecureTransport` from `@agentix-e/db-federation/transport` (TLS 1.3,
  peer certificates CA-verified with CN `raft-node-<n>`), binds the listener and reconnects
  peers from `FederationRuntime.startTransport()`, and exchanges JSON RPC frames
  `{protocol: 1, kind: "request" | "reply", id, path, authorization, header, body}` with
  per-call timeouts. Requests retain the federation bearer token and `x-novadb-federation:
  1`; the receiver applies the same auth and admission then dispatches
  `/federation/envelopes`, `/federation/digest`, `/federation/bucket-keys` and
  `/federation/watermark`, mapping handler failures to named federation errors through
  `remoteStatusError`. The cluster extension `start()` may return a promise and
  `ClusterNode.start()` awaits it before arming outbound timers. With TLS configured the
  four HTTP peer routes answer `403 E_FEDERATION_FORBIDDEN`, while `/federation/status`,
  `/federation/sync` and `/federation/retry` stay on HTTP. The `novadb-federation` CLI adds
  `--federation-transport-node-id` and `--federation-tls-cert|key|ca|port|host`, rejecting
  partial material or missing ports.
- **Standby watermark `exportedIndex`.** Watermark groups now carry `exportedIndex`, the
  highest applied index of an entry minted by that node and published to outbox peers
  (derived from durable outbox cursors; entries applied on behalf of a foreign origin are
  not re-broadcast and never advance it). Read-only standby subscriptions compute
  `remoteApplied` from the peer's `exportedIndex` instead of its total Raft `appliedIndex`.
  Previously a standby of an active-active primary whose log also applied foreign-origin
  entries reported a permanent positive lag even after anti-entropy converged its state;
  now lag tracks the peer-originated export stream while foreign-origin state arrives
  through Merkle repair, verified by a three-node mTLS test where dc1 is active-active with
  dc2 and also replicates to read-only dc3.
- **Evidence.** `packages/federation/src/secure-transport.ts` and
  `packages/federation/test/federation-mtls.test.ts` (with `mtls-fixtures.ts`) provide the
  in-process mTLS tests covering config validation matrices, request/reply
  framing and error mapping, malformed inbound and outbound frames, rogue-CA rejection,
  runtime status/lifecycle dispatch, a three-node `ClusterNode` mTLS active-active plus
  standby topology that refuses the HTTP bridge with `403`, replicates both ways, repairs
  foreign-origin state to the standby and reports zero subscription lag, plus CLI flag
  validation and a spawned mTLS CLI node; config and runtime changes live in
  `packages/federation/src/{federation,federation-runtime,extension}.ts`,
  `packages/cluster/src/{extension,node}.ts`, `packages/specs/src/core/federation.ts` and
  `packages/federation/bin/novadb-federation.ts`. Verified by 383 real tests, 62 source
  files at or above 95 percent in all four coverage dimensions (52 at 100 percent),
  lint clean across 141 modules, and the documentation gate. Cost is CNY 0.

## D-N8g corrections (per-DC group sets, object CDC watermarks and fault-recovery evidence)

- **CDC ledger `(dc, uri, watermark)`.** `packages/federation/src/federation.ts` adds
  `cdcObjectUri(groupId, key)` (`novadb://<groupId>/<encodeURIComponent(key)>`) and
  `cdcChangeDigest(dc, uri, watermark, op, value)`, a SHA-256 over canonical JSON with the
  canonical HLC `stamp` as the watermark. The inbox ledger persists `cdcWatermarks` as a
  record keyed by `(dc, uri)` (`federation-store.ts` validates every entry: federation id,
  `novadb://` URI, canonical stamp and 64-hex digest; missing maps default to `{}`).
  During ingest, an entry at an already recorded `(origin, group, lsn)` position with
  another digest now fails with `E_FEDERATION_ENVELOPE_CONFLICT` before CDC dedup. For
  SET/DELETE envelopes the CDC record is checked first: a lower stamp is `stale`; an equal
  stamp with the same digest is a duplicate (or re-applies a repair whose value drifted); an
  equal stamp with a different digest fails with `409 E_FEDERATION_CDC_CONFLICT` for `entry`
  envelopes, while equal-stamp `repair` envelopes keep the documented value-digest and
  tombstone tie-break (a higher digest applies and replaces the recorded digest, a lower one
  is `stale`). `FederationStatus` adds `cdc: {tracked}`; `GET /federation/cdc` (same
  federation bearer and `x-novadb-federation: 1` admission as the control routes) returns
  `{origin, tracked, watermarks[]}` sorted by origin and object URI. The new named error
  `E_FEDERATION_CDC_CONFLICT` (409, non-retryable) joins the catalog.
- **Design bugs found and fixed during implementation.** An initial ledger watermark used
  the numeric version, which rejected legitimate equal-version repairs with differing
  content and contradicted the frozen equal-stamp digest/tombstone contract; the watermark
  is now the canonical HLC stamp, and equal-stamp conflicts are split between entry
  conflicts and repair tie-breaks as described above. The `coverage-gate.mjs` runner also
  hit Node's default 1 MiB `spawnSync` buffer once the new node-log-heavy multi-replica
  test pushed c8 output past the limit; the gate now uses a 64 MiB buffer so large but
  passing suites are not truncated into a false failure. Aggressive polling fixtures in the
  federation E2E/mTLS tests could exhaust the default per-origin quota and flake; fixtures
  set an explicit high `quotaPerMinute`, and tests allocate stable non-ephemeral listener
  ports so concurrently spawned clusters cannot steal `freePort()` results.
- **Independent per-DC group sets and multi-process recovery evidence.**
  `packages/federation/test/federation-multi-replica.test.ts` runs two independent
  three-node `ClusterNode` group sets (dc1 a1-a3, dc2 b1-b3) with two groups each, only
  each DC's first node carrying the federation extension: both DCs elect local leaders,
  writes commit through each DC's majority and cross the gateway to every replica of the
  other DC in both directions, killing a non-gateway replica that led a group still leaves
  a two-replica majority that commits and propagates new writes, the other DC keeps its
  group terms, and the killed replica restarts on its original port/data directory and
  catches up through snapshots/logs while both gateways report reciprocal CDC watermarks.
  `packages/federation/test/federation-e2e.test.ts` adds a two-process dual-DC active-active
  scenario: after a write propagates, one process is killed, the survivor commits offline
  writes locally, its outbox exhausts `maxAttempts` into dead letters with an
  `E_FEDERATION_UNAVAILABLE` `lastError`, the peer restarts on the same port/data dir,
  `POST /federation/retry` requeues and drains the dead letters, the restarted peer catches
  up, and post-recovery writes flow both ways with reciprocal CDC entries.
- **Evidence.** `packages/federation/test/federation-cdc.test.ts` (four tests) covers
  admit/duplicate/stale/conflict/repair/tombstone transitions, drift re-application,
  position-conflict precedence, reload persistence and the authenticated HTTP route;
  `cluster-federation.test.ts` adds digest determinism tests and invalid persisted-ledger
  cases; `federation-cdc.test.ts`, `cluster-federation-node.test.ts` and
  `federation-multi-replica.test.ts` supply the unit/in-process coverage. Source changes
  live in `packages/federation/src/{federation,federation-store,federation-runtime,extension,index}.ts`,
  `packages/specs/src/core/federation.ts`, `packages/specs/src/index.ts` and
  `packages/node/src/errors.ts`; `scripts/coverage-gate.mjs` raises the child output buffer.
  Verified by 390 real tests, 62 source files at or above 95 percent in all four coverage
  dimensions (51 at 100 percent), lint clean across 143 modules, and the documentation gate.
  Cost is CNY 0.

## D-N8h corrections (shared commit chain for the engine data plane)

- **Engine replica, staging planner and deterministic snapshot.** `Engine`
  (`packages/node/src/store/engine.ts`) gains three construction surfaces: `Engine.open`
  (the unchanged file-backed WAL path), `Engine.openReplica({limits, epoch?})` (an in-memory
  replica state machine with no WAL that advances only through `applyCommitted(record)` and
  refuses local commits with `E_INTERNAL`), and `Engine.openStaging({limits, epoch?})` (a
  leader-side planner that validates and applies writes in memory while capturing every
  committed record in order instead of writing a WAL). `applyCommitted` validates the record
  epoch and contiguous lsn, folds a replayed record whose idempotency key already exists
  (same digest returns the stored outcome as `duplicate`, another digest throws), applies
  the mutations and updates the idempotency ledger. `exportReplicaSnapshot`,
  `restoreReplicaSnapshot` and `decodeReplicaSnapshot` serialize and strictly validate the
  complete deterministic data plane (tables and items with versions/lsns, views, jobs,
  tenants with admins/roles/bindings/quotas, support grants, audit chains, manifests,
  ontologies, usage, the idempotency ledger, lsn and governance epoch).
- **Consensus log, snapshot and digest share the engine.** `KvReplica`
  (`packages/cluster/src/raft.ts`) embeds `Engine.openReplica` and accepts two replicated
  payload shapes through `parseReplicatedPayload` (`packages/cluster/src/state.ts`): the
  existing `{command, requestId?}` KV command and a new `{record}` engine record validated
  for lsn, epoch, mutation type and idempotency shape. Engine records are applied with
  `applyCommitted`, recorded per log index as resource outcomes, and reported to
  `onApplied` through the discriminated `RaftLogEntry` union (`RaftKvLogEntry |
  RaftResourceLogEntry`). Group snapshots bump to `formatVersion: 2` and carry both `state`
  and `engine`, with the digest computed over the pair (`replicaDigest`); data size, digest
  and restore cover both planes. Federation ignores resource entries when minting KV
  reference envelopes and watermarks.
- **Leader execution through the same commit chain.** `RaftGroup.executeResource` runs a
  typed single-node engine operation (`OperationResult<T>` or `TenantMutationResult`) on a
  leader-side `Engine.openStaging` planner, resynchronises the planner from the
  authoritative replica whenever its applied state diverges, proposes each captured record
  with `{record}` data through the base Raft group, waits for application, records the
  fencing token and returns `{result, duplicate, lsn, index}`. `RaftGroup.resourceEngine()`
  exposes the locally applied replica engine for reads. Operations are serialised so
  concurrent calls never reuse a record lsn.
- **Design bugs found and fixed during implementation.** Concurrent `executeResource`
  calls could interleave around `await` and stage the same lsn with different mutations
  while reusing the same `resource-<lsn>` proposal id; calls are now serialised through a
  leader queue. Comparing only the staging lsn was also insufficient after a leader switch:
  a stale planner could hold the same lsn as a replica that applied a different committed
  record, so the planner would silently diverge; `KvReplica` now exposes a monotonic
  `engineRevision()` incremented on every engine apply/restore and the planner restores
  whenever either lsn or revision differs. The new discriminated log-entry union required
  existing federation callers and tests to narrow KV entries explicitly.
- **Evidence.** `packages/node/test/engine-replica.test.ts` proves a replica engine rebuilt
  from the single-node WAL is snapshot-identical to the single-node engine and applies
  subsequent records identically, that staging captures one bounded record per write and
  suppresses duplicates/no-ops, that local commits and invalid records are refused, and
  that malformed snapshots are rejected for every field family.
  `packages/cluster/test/cluster-resource.test.ts` proves table, item (with idempotency),
  view and tenant writes commit through the shared single-node group log with contiguous
  record lsns, concurrent operations serialise, a snapshot/restart restores the engine data
  plane with an identical digest, three-node followers converge through resource entries
  and a new leader continues from the converged engine state; `cluster-protocol.test.ts`
  covers snapshot v2 and replicated payload validation and `federation-cdc.test.ts` proves
  resource entries stay out of KV envelopes. Verified by 400 real tests, 63 source files at
  or above 95 percent in all four coverage dimensions (51 at 100 percent), lint clean
  across 145 modules, and the documentation gate. Cost is CNY 0.

## D-N8i corrections (cluster HTTP engine data plane)

- **Declarative engine requests and explicit group routes.** `ClusterNode`
  (`packages/cluster/src/node.ts`) registers `/engine/:groupId/...` routes from the
  `ENGINE_GATEWAY_ROUTES` table owned by the new
  `packages/cluster/src/engine-gateway.ts` module. A request crosses the cluster boundary as
  a JSON-serializable `EngineForwardRequest` (`method`, group-relative `path`, raw `search`,
  a whitelisted subset of headers and an optional body) and returns an `EngineForwardReply`
  (`status`, `results`, `applied`, optional `duplicate`, `headers` and `readBarrier`), so a
  follower never ships executable closures to the leader. The routes cover tables (create
  job, patch, list, detail with optional diagnostics, diagnostics), items (batch write,
  scan and conditional put/patch/delete with `ETag`, `If-Match`, `If-None-Match` and
  `Idempotency-Key`), views (create, list, get, delete), jobs (create, list, get),
  manifests (list, get) and tenants (create, list, get, patch). Validation, response shapes,
  query key checks, request digests and error codes mirror the single-node gateway; the
  routes name their group explicitly and engine reads report `readBarrier: LEASE_READ`.
- **Leader execution and forwarding.** `ClusterNode.engineRequest` resolves and validates
  the route, applies the federation read-only guard, executes locally when the node is the
  group leader and otherwise forwards a `forwardEngine` message to the leader (reporting
  `E_NOT_LEADER` or `E_NO_QUORUM` when the leader is unknown or partitioned). On the leader
  `executeEngineRoute` first takes a leader read proof (`leaseRead` with `readIndex`
  fallback) and serves reads from `group.resourceEngine()`, or runs the route handler on
  the `RaftGroup.executeResource` staging planner and commits every captured record through
  the shared group log, returning the committed engine lsn and duplicate flag. Reads and
  writes both pass the single-node tenant gate (`authorizeDataPlane` with the table or view
  operation and `enterTenant` concurrency reservation). Envelope
  `checks.idempotentDuplicate` now reflects engine duplicates. A third `executeResource`
  overload accepts union-typed planner operations.
- **Design bugs found and fixed during implementation.** Forwarded engine failures were
  first mapped with the KV error mapper, which collapses unknown codes to `E_NO_QUORUM`;
  the gateway would have turned catalog errors such as `E_ITEM_NOT_FOUND` or
  `E_TENANT_MISMATCH` into `E_NO_QUORUM`. `packages/node/src/errors.ts` now exports
  `isNovaErrorCode` and `forwardedNovaError` preserves catalog codes while keeping the
  transport fallback. The first handler set also skipped the single-node tenant
  authorization and concurrency gate, which would have served cross-tenant data; every
  engine read and write now runs through the tenant gate. During leader failover a
  forwarded write can surface `E_NO_QUORUM` until the new leader confirms quorum, matching
  the KV path; the failover test retries inside that election window instead of masking a
  state divergence.
- **Evidence.** `packages/cluster/test/engine-gateway.test.ts` covers the exported header,
  limit, item-key and batch-body parsers; a single-node HTTP matrix for tables, items,
  views, jobs, manifests and tenants including pagination links, conditional and
  idempotent writes, duplicate flags, tenant isolation, suspended tenants, malformed
  headers and malformed request paths; federation read-only refusal; and a three-node
  cluster test proving forwarded reads and writes, catalog error preservation, convergence,
  partition refusal and continuation after leader loss. `packages/node/test/errors.test.ts`
  covers `isNovaErrorCode`, and the capability assertions in `cluster-node.test.ts` and
  `cluster-federation-node.test.ts` include the new capabilities. Verified by 406 real
  tests, 64 source files at or above 95 percent in all four coverage dimensions (52 at 100
  percent; `engine-gateway.ts` at 100 percent in all four), lint clean across 148 modules,
  and the documentation gate. Cost is CNY 0.

## D-N8j corrections (cluster engine queries, transactions and tenancy administration)

- **Remaining engine routes exposed.** The table-driven gateway
  (`packages/cluster/src/engine-gateway.ts`) now registers 41 routes (19 reads and 22
  writes): `POST /queries` (local SQL, Cypher and SPARQL evaluation on the applied replica
  under the `novadb.query:execute` data-plane operation), `POST /barriers` (consistency
  level validation returning the read-proof barrier result), `POST /transactions`
  (single-group atomic multi-operation commits with idempotency and `READ_INDEX` barrier),
  `DELETE /jobs/:jobId` (job cancellation errors mirror the single node) and the complete
  tenancy administration surface: `GET /tenants/:tenant/roles`,
  `GET /tenants/:tenant/roles/:roleId`, `GET /tenants/:tenant/quotas`,
  `GET /tenants/:tenant/audit`, `PUT`/`DELETE /tenants/:tenant/admins/:principal`,
  `PUT`/`DELETE /tenants/:tenant/roles/:roleId`,
  `PUT`/`DELETE /tenants/:tenant/bindings/:principal/:roleId` (optional `bindingId` query),
  `PUT /tenants/:tenant/quotas/:scope`,
  `POST /tenants/:tenant/support-grants` and
  `DELETE /tenants/:tenant/support-grants/:grantId`.
- **Tenancy envelope parity.** `EngineForwardReply` and `ClusterReply` now carry optional
  `via` and `extraChecks` fields. Tenancy reads and writes return `via: tenancy` plus
  `tenant`, `epoch`, `authorizedBy` and `chain` (`engine.auditHead(tenantId)`) checks;
  write-side checks are finalised against the applied replica engine after the shared-log
  commit, and tenancy reads report the tenant governance epoch as `applied`. Transaction
  replies preserve `readBarrier: READ_INDEX` and duplicate flags across the forwarding hop.
- **Evidence.** `packages/cluster/test/engine-gateway.test.ts` adds a full single-node HTTP
  matrix for queries, barriers, transactions, job cancellation and all tenancy
  administration routes (idempotent duplicates, validation failures, query-key rejection,
  reserved roles, binding revocation by `bindingId`, quota ceilings, audit writer escape,
  support grant revocation and tenant data-plane refusal), and extends the three-node real
  TCP test with follower-forwarded queries, tenant creation, role definition and audit
  reads. Verified by 407 real tests, 64 source files at or above 95 percent in all four
  coverage dimensions (52 at 100 percent; `engine-gateway.ts` at 100 percent in all four),
  lint clean across 148 modules, and the documentation gate. Cost is CNY 0.

## D-N8l corrections (kernel ontology projection inside the node package with dual worker bins)

- **Package placement corrected.** The separate `@agentix-e/novadb-core-ontology` package was
  removed by user decision; the kernel ontology projection is a node-local module owned by
  `@agentix-e/novadb-node`. The files moved with history into
  `packages/node/src/ontology/{semantics,algebra,reasoning,shacl,federation,support}` with
  `register.ts` and `index.ts`; the SHACL validation split, the shared RDF derivation index
  and the `SERVICE` federation client split are kept. `packages/core` is deleted, the
  `pnpm-workspace.yaml` entry, root and node TypeScript references and the node dependency
  on the removed package are gone, and `@agentix-e/novadb-core-ontology` is no longer a
  delivery package.
- **Single error catalogue.** The 22-code error subset, the structural `Symbol.hasInstance`
  override on the node `NovaError` and the cross-package parity test were removed. Ontology
  modules import `NovaError` from `packages/node/src/errors.ts`; the error test covers all 22
  ontology codes against the product catalogue and asserts that ordinary errors and forged
  objects are rejected by `instanceof NovaError`.
- **Two bins, disjoint import graphs.** `packages/node/package.json` exports three bins:
  `novadb` (`./dist/bin/novadb.js`), `ontology-worker` (`./bin/ontology-worker.mjs`) and
  `federated-worker` (`./bin/federated-worker.mjs`). `src/ontology/register.ts` holds the
  closed capability set and `planOntologySpawns`, which rejects unknown capabilities with
  `E_VALIDATION_FAILED` and returns `{capability, worker, entry}` records. The ontology
  worker serves `ping`, `parse-turtle`, `evaluate-sparql` (default `maxPathSteps` 1024) and
  `evaluate-assessment`; the federated worker serves `ping`, `normalize-service-endpoint`
  and `fetch-sparql`. Both speak JSON Lines over stdio with one response per request, and
  malformed input lines are answered with a structured `E_VALIDATION_FAILED` error instead of
  crashing the process. Tests assert the two runtime import graphs are disjoint
  (`ontology-worker` never reaches `src/ontology/federation/`, `federated-worker` never
  reaches `src/ontology/algebra/` or `src/ontology/semantics/`).
- **Layout gate and deviation ledger.** `scripts/layout-gate.mjs` verifies the four
  documented delivery packages (`packages/specs`, `packages/node`, `packages/cluster`,
  `packages/federation`), the node ontology module directories
  (`src/ontology/{algebra,semantics,reasoning,shacl,federation}`), the three node bins and
  the two worker entry files, the disjoint worker import graphs, the rule that ontology
  modules only import inside `src/ontology` or `src/errors.ts`, and the absence of a
  `packages/core` directory, of the removed package dependency or import, and of the removed
  workspace entry. The gate also fails when a recorded deviation has been fixed but not
  removed from the ledger. Four deviations remain recorded: `workbench-in-node` (the
  Workbench backend and UI live in `packages/node` and the node gateway registers 27
  `/workbench/*` routes unconditionally), `ai-in-node` (the AI provider plane lives in
  `packages/node/src/ai` and the node gateway registers 8 AI routes), `extensions-not-created`
  (`packages/extensions` and the Workbench, AI, Monitor, AWS, GCP, MQS and Virtualization
  packages do not exist yet) and `ontology-grounding-missing`
  (`packages/node/src/ontology/grounding` has not been created).
- **Evidence.** `packages/node/test/ontology-workers.test.ts` spawns both bins as real child
  processes over stdio and covers the full operation matrix, negative argument and JSON
  handling, SPARQL error status mapping, the federated worker against a real local HTTP
  SPARQL endpoint with ETag anchor, allowlist refusal, digest checks, the import-graph
  disjointness assertions, the three-entry node bin manifest and the `planOntologySpawns`
  matrix. `packages/node/test/ontology-worker-errors.test.ts` covers every ontology code in the catalogue (22 at this step, 21 after D-N6o removed `FEDERATED_SILENT_REJECTED`),
  `toProblem()` and `instanceof` rejection of ordinary or forged errors. Verified by 413 real
  tests, 69 source files at or above 95 percent in all four coverage dimensions (57 at 100
  percent), lint clean across 158 modules, the layout gate (4 packages, 4 known deviations)
  and the documentation gate. Cost is CNY 0.
- **Why the module stays in node.** The two-bin requirement is about two independent worker
  processes with disjoint runtime import graphs and a closed spawn plan, not about a separate
  package directory. Keeping the module in `packages/node` preserves both bins and the
  deterministic/federation isolation while removing the cross-package error special case,
  the duplicated error catalogue and the parity test.

## D-N8m corrections (Workbench and AI extension packages)

The Workbench and AI planes moved out of the single-node package into their frozen
extension package locations, closing two P0 layout deviations.

- **Workbench extension package.** `packages/extensions/workbench`
  (`@agentix-e/novadb-extension-workbench`) now owns the 16 backend source modules moved
  from `packages/node/src/workbench`, the four browser assets moved from
  `packages/node/ui/workbench` to `ui/`, and one JSON-Lines stdio bin
  `bin/workbench-gateway.mjs` (`ping`, `spawn-plan`, `validate-descriptor`,
  `chart-contract`, `compile-chart`, `transport-catalog`, `negotiate-transport`). Its
  manifest exposes `"."`, `"./ui"` and `"./ui/*"` with `types`/`development`/`import`
  conditions, and declares only `@agentix-e/db-node@3.2.0`,
  `@agentix-e/novadb-specs`, and the three directly imported chart kernel packages
  `@agentix-e/nl2charts-{core,openui,spec}@1.0.0` (`@agentix-e/nl2charts-chart` is
  transitive). `register.ts` defines the closed `workbench` capability bit and
  `planWorkbenchSpawns`; `gateway.ts` creates the service and registers every
  `/workbench/*` route plus the UI assets through a host adapter, and maps data-plane
  operations to `novadb.query:execute` / `novadb.view:read`. The package owns its
  catalogued `NovaError` class (64 Workbench codes plus the four base codes) and never
  imports the node or AI packages.
- **AI extension package.** `packages/extensions/ai`
  (`@agentix-e/novadb-extension-ai`) now owns the nine provider-plane source modules
  moved from `packages/node/src/ai`, with no bin, an empty runtime `dependencies` object,
  four export entries (`"."`, `"./llm"`, `"./embedding"`, `"./ontology"`), and the five
  capability bits `ai.llm`, `ai.embedding`, `ai.ontology.learning`, `ai.ontology.grounding`
  and `ai.ontology.sync`. `normalizeAiCapabilities` validates the closed set and collapses
  duplicates; `gateway.ts` registers the ten AI routes, the `/v1/llm/*` and
  `/v1/embedding/*` aliases and the OpenAI-compatible facade with the same host adapter;
  the package owns its catalogued `NovaError` class (21 `E_AI_*` codes plus the four base
  codes) and never imports the node or Workbench packages. Its runtime import graph
  contains only relative modules and `node:` builtins.
- **Composition-root injection and capability switches.** `UserConfig.extensions` adds
  `{ workbench: boolean; ai: boolean }` (both default `true`). The node HTTP composition
  root constructs `createWorkbenchGateway` / `createAiGateway` only for enabled
  capabilities and registers them through host adapters (`add`, `addStaticAsset`, `lsn`,
  `engine`), so a disabled capability removes its routes, static assets, OpenAI facade
  and `/capabilities` entry (the endpoint answers `404 E_NOT_FOUND`). The node package no
  longer contains `src/workbench`, `src/ai` or `ui/`, no longer depends on any
  `@agentix-e/nl2charts-*` package, and no longer inlines extension route literals; it
  depends on the two extension packages via `workspace:*` as the composition root.
- **Cross-package error identity.** Both extension error classes implement the same
  structural `Symbol.hasInstance` contract as the node catalogue (an `Error` carrying a
  catalogued string code, numeric status, string title, boolean retryable and
  `toProblem()` function), so `instanceof NovaError`, problem status/title/context and
  OpenAI error formatting keep working across package boundaries without importing the
  node package. A shared `support/primitives.ts` supplies `isPlainObject` and (for
  Workbench) `canonicalJson`.
- **Evidence.** New real tests live in `packages/extensions/workbench/test/workbench-extension.test.ts`
  (manifest/bin/UI/exports, capability plan, error catalogue, gateway host registration
  and static assets, and a real spawned `workbench-gateway.mjs` process covering every
  operation, malformed JSON, non-object requests and unknown ops) and
  `packages/extensions/ai/test/ai-extension.test.ts` (manifest/zero-dependency/import
  isolation, capability validation, ontology projection, error catalogue, primitives).
  `packages/node/test/extensions.test.ts` starts real HTTP servers with both extensions
  enabled and disabled and asserts the `/capabilities` list, live endpoints, static
  assets and `404 E_NOT_FOUND` after disabling; `packages/node/test/config.test.ts`
  covers the new configuration block and its error paths; `packages/node/test/errors.test.ts`
  covers structural cross-package recognition. Verified by 429 real tests, 80 source files
  at or above 95 percent in all four coverage dimensions (68 at 100 percent), lint clean
  across 174 modules, the layout gate (6 documented packages, 2 known deviations) and the
  documentation gate. Cost is CNY 0.

## D-N8n corrections (Monitor, AWS, GCP, MQS and Virtualization packages)

The five remaining frozen-layout packages were created with their initial control-plane
slices, reducing the layout gate ledger from two deviations to one.

- **Packages and manifests.** `packages/extensions/{monitor,aws,gcp,mqs}` (named
  `@agentix-e/novadb-extension-{monitor,aws,gcp,mqs}`) and `packages/extensions/dvs`
  (`@agentix-e/novadb-extension-dvs`, relocated from `packages/virtualization` by D-N8s) each declare `dependencies: {}` and
  `@agentix-e/novadb-specs` as a workspace dev dependency, export only `.` with
  `types`/`development`/`import` conditions, ship no bin, and contain no runtime imports
  outside relative modules and `node:` builtins.
- **Composition-root switches and error identity.** `UserConfig.extensions` adds boolean
  switches `monitor`, `aws`, `gcp`, `mqs` and `virtualization` (all default `true`; any
  non-boolean value including `null` fails with `extensions.<name>: must be a boolean`). The
  node HTTP composition root creates each gateway only for enabled switches and registers
  them through host adapters; disabled packages answer `404 E_NOT_FOUND` and disappear from
  `/capabilities`. The node catalogue and `NovaErrorCode` union add the extension codes
  (`E_MONITOR_BAD_PAYLOAD`, `E_AWS_BAD_CREDENTIALS`, `E_GCP_BAD_CREDENTIALS`,
  `E_CAPABILITY_UNSUPPORTED`, `E_MQS_BAD_REQUEST`, `E_RESOURCE_NOT_FOUND`,
  `E_RESOURCE_CONFLICT`, `E_INVALID_POLICY`, `E_VIRTUALIZATION_BAD_REQUEST`,
  `E_CONNECTOR_KIND_UNKNOWN`, `E_CONNECTOR_CONFLICT`), and each package carries its own
  catalogued `NovaError` class whose structured problem shape the node error conversion
  recognises across the package boundary.
- **Initial surfaces.** Monitor registers five ingest routes, adapts OTLP-shaped payloads
  into observation tables created on first use, derives SHA-256 item ids, and commits
  through `engine.batchWrite` with the idempotency key and content digest (replays set
  `checks.idempotentDuplicate`). AWS and GCP expose credential descriptor admin routes with
  closed provider sets and refuse embedded secret fields at validation time, and describe
  connector direction capabilities. MQS keeps an in-memory topic/subscription/snapshot/policy
  /principal plane with validated names, range checks, patch whitelists, quotas and conflict
  errors behind twelve routes. Virtualization provides a deterministic connector registry
  with built-in and `x-*` kinds, ordering by kind, priority and id, conflict and unknown-kind
  errors behind three control routes.
- **Gate.** `scripts/layout-gate.mjs` now documents all eleven delivery packages, verifies
  the node dependency and tsconfig references for every extension package, checks the
  new packages' manifests, single export condition set, absence of bins, empty runtime
  dependencies, specs dev dependency and import isolation, and leaves one ledger entry:
  `ontology-grounding-missing`.
- **Evidence.** New tests live in `packages/extensions/{monitor,aws,gcp,mqs}/test/*.test.ts`,
  `packages/extensions/dvs/test/virtualization.test.ts` and
  `packages/node/test/extension-packages-http.test.ts`; they start real HTTP servers with
  the packages enabled and disabled and exercise every route, error path, idempotency replay
  and capability bit. `packages/node/test/config.test.ts` covers the five new switches and
  their invalid-value errors. Verified by 455 real tests, 101 source files at or above 95
  percent in all four coverage dimensions (87 at 100 percent), lint clean across 201 modules,
  the layout gate (11 documented packages, 1 known deviation) and the documentation gate.
  Cost is CNY 0.

## D-N8o corrections (kernel grounding module)

`packages/node/src/ontology/grounding` closes the last layout gate ledger entry.

- **Module.** Four files implement the deterministic grounding face without imports outside
  `src/ontology` and `src/errors.ts`: vocabulary normalization and mention grounding
  (`vocabulary.ts`), catalog/vocabulary validation, compilation, term resolution, rebinding
  and bridge enumeration (`model.ts`), and drift detection (`drift.ts`). Every closed reason
  set is exhaustively typed and every compiler rejection is reported rather than dropped.
- **Errors and routes.** `NovaErrorCode` and the node catalog add `E_ONTOLOGY_BAD_QUERY`
  (422), `E_ONTOLOGY_UNKNOWN_IRI` (404) and `E_MAPPING_UNKNOWN_TERM` (422). The HTTP gateway
  adds `POST`/`GET /ontology/grounding/:model` (storage entries; `POST` is an out-of-contract
  storage entry recorded here and in the API manual), `POST /ontology/grounding/:model/rebind`
  and the data-plane routes `POST /v1/ontology/grounding/{ground,resolve,bridges}`. Models
  are stored per tenant in the `novadb_grounding_models` table; rebinding persists the new
  locations. Data-plane authorization maps each route to
  `novadb.ontology.grounding:{ground,resolve,read}` and envelopes carry
  `explain.projection: "ontology"`, with `checks.bridges` and `checks.catalogDigest` on the
  corresponding routes.
- **Gate.** `scripts/layout-gate.mjs` requires the `grounding` module directory and the
  known-deviation ledger is now empty: 11 documented packages checked, 0 known deviations.
- **Defect found by tests.** Normalized documents emitted explicit `table: null`/`column:
  null` bindings that the parser rejected on re-entry (`compileModel` re-parses its input);
  the parser now accepts explicit nulls for absent bindings and an idempotency test pins
  `parseGroundingDocument(parseGroundingDocument(doc))` equality.
- **Evidence.** New tests are `packages/node/test/grounding.test.ts` (10 unit tests covering
  every parser rejection, grounding reason, resolution outcome, rebind branch, all eight
  bridge reasons and deterministic drift sorting) and
  `packages/node/test/grounding-http.test.ts` (4 real HTTP server tests covering model
  storage, rebind with unbound reporting, grounding/resolve/bridges with and without
  published models, unknown models, malformed bodies and foreign-tenant refusal). Verified
  by 469 real tests, 105 source files at or above 95 percent in all four dimensions (93 at
  100 percent, including all four grounding files and server.ts lines/statements/functions),
  lint clean across 207 modules, the layout gate (11 documented packages, 0 known
  deviations) and the documentation gate. Cost is CNY 0.

## D-N8p corrections (third-projection query, reasoning and document faces)

`packages/node/src/ontology/projection` exposes the third projection's query, reasoning and
document faces over committed ontology records, with an `ontology` startup block.

- **Projection kernel.** `projection.ts` builds a tenant snapshot from `ONTOLOGY_LOAD`
  records ordered by `ruleSetId` (epoch summed from committed closure epochs, canonical
  asserted triples merged, shape ids sorted, document fingerprint and per-regime closure
  digest chained through SHA-256), resolves the closed entailment set `none`/`rdfs`/`rl`,
  fences a requested `epoch` (`409 E_ONTOLOGY_EPOCH_FENCED`, retryable, with the published
  epoch in `context`), materialises `rdfs`/`rl` closures under `closure.maxIterations`
  (stopping at budget with `reachedFixpoint: false`), evaluates SPARQL through the existing
  algebra with mapped refusals (`422 E_ONTOLOGY_BAD_QUERY`), evaluates entailment,
  validation and traversal reports, and constructs the class/property document view.
- **HTTP surface.** Five routes are registered by the node composition root when
  `ontology.projection.enabled` is true: `POST /v1/ontology/query`,
  `POST /v1/ontology/reasoning/entail`, `POST /v1/ontology/reasoning/validate`,
  `POST /v1/ontology/reasoning/traverse` and `GET /v1/ontology/documents/current`. Each
  answers a five-key envelope with `barrier: "READ_YOUR_WRITES"`,
  `explain.projection: "ontology"`, route-specific `checks` and `explain.face`. Body keys
  are closed; unknown keys, malformed `epoch`, malformed `data` and invalid traversal input
  answer `422 E_ONTOLOGY_BAD_QUERY`. The grounding routes are gated by the same switch, and
  `dataPlaneOperation` stops mapping the five faces and the grounding routes when it is
  false. `ontology.grounding.maxMentions` is now read from configuration (default 256) and
  passed to mention grounding.
- **Configuration and vocabulary.** `packages/specs/src/core/config.ts` declares
  `OntologyProjectionConfig`, `OntologyGroundingConfig`, `OntologyMappingSyncConfig` and
  `OntologyConfig`; the node parser validates the closed key sets, ranges and frozen values
  (`epochFence: true`, `caseFold: true`, `autoPublish: false`). `TENANCY_VOCABULARY` gains
  `novadb.ontology.document`, `novadb.ontology.projection`, `novadb.ontology.grounding`,
  `novadb.ontology.binding` and `novadb.ai.provider`; the delegated operation set grows from
  13 to 30 operations.
- **Errors.** `NovaErrorCode` and `CATALOG` add `E_ONTOLOGY_EPOCH_FENCED` (409),
  `E_ONTOLOGY_UNKNOWN_PROJECTION` (404), `E_MAPPING_BASE_MISMATCH` (412),
  `E_MAPPING_TYPE_INCOMPATIBLE` (422), `E_LEARNING_DANGLING_REFERENCE` (422),
  `E_LEARNING_DUPLICATE_ENTITY` (409) and `E_HITL_ILLEGAL_TRANSITION` (409); D-N9k adds
  `E_ONTOLOGY_LEARNING_DISABLED` (404) and `E_CANDIDATE_NOT_FOUND` (404); D-N9l adds
  `E_GROUNDING_MODEL_EXISTS` (409) and `E_INTERRUPT_UNKNOWN` (404). The projection epoch
  fence, the D-N9k learning routes and the D-N9l grounding/resume routes
  (`E_ONTOLOGY_LEARNING_DISABLED`, `E_CANDIDATE_NOT_FOUND`, `E_LEARNING_DUPLICATE_ENTITY`,
  `E_HITL_ILLEGAL_TRANSITION`, `E_GROUNDING_MODEL_EXISTS`, `E_INTERRUPT_UNKNOWN`) are
  emitted by live handlers; `E_ONTOLOGY_UNKNOWN_PROJECTION`, `E_MAPPING_BASE_MISMATCH`,
  `E_MAPPING_TYPE_INCOMPATIBLE` and `E_LEARNING_DANGLING_REFERENCE` remain catalogued.
- **Honest coverage.** `OWL2RL_IMPLEMENTED_RULES` lists the 17 rules the in-kernel
  materialiser applies, `OWL2RL_FALSE_HEADED_IMPLEMENTED` the single false-headed rule,
  and `OWL2RL_COVERAGE` reports 17/78 and 1/17 in every entailment and validation response;
  complete RL coverage requires the Cortex `materializeRl` runtime, which is not published
  to npm and therefore not linked.
- **Defects found by tests.** The HTTP test initially expected `explain.operators` to list
  `PROJECT` for a pure SELECT BGP; the evaluator emits `["BGP"]` for a plain BGP, and the
  expectation was corrected rather than the reported operators. The document-view test
  found that a literal object of `rdfs:domain` still contributes its subject to the property
  set; the behaviour is intentional (a property is collected from any domain/range subject)
  and the test now asserts the subject is present with `domain: null`. Traversal input
  validation rejects a missing or non-string `start` and a negative or non-integer `hopCap`
  with `422 E_ONTOLOGY_BAD_QUERY`.
- **Gate.** `scripts/layout-gate.mjs` now also requires the `projection` module directory:
  11 documented packages checked, 0 known deviations.
- **Evidence.** New tests are `packages/node/test/projection.test.ts` (16 unit tests over
  snapshot ordering and digests, the entailment set, epoch fencing, three regimes and
  budget stop, inconsistency reporting, SPARQL query and error mapping, validation over the
  closure, document views, traversal admissibility and census, invalid traversal input and
  the coverage constants), `packages/node/test/projection-http.test.ts` (6 real HTTP server
  tests over the five faces, epoch fencing, malformed bodies and read-only refusals,
  inconsistency and budget-stop reporting, tenant authorization through real role bindings,
  the disabled switch and the `maxMentions` wiring), plus two new cases in
  `packages/node/test/config.test.ts` and the widened vocabulary assertion in
  `packages/node/test/upstream.test.ts`. Verified by 490 real tests, 107 source files at or
  above 95 percent in all four dimensions (94 at 100 percent; `projection.ts` lines,
  statements and functions 100 percent, branches 96.96 percent), lint clean across 211
  modules, the layout gate (11 documented packages, 0 known deviations) and the
  documentation gate. Cost is CNY 0.

## D-N8q corrections (SQS-compatible MQS surface)

- **Modules.** `packages/extensions/mqs/src/wire.ts` owns both wire codecs and
  `sqs.ts` owns the queue action plane; `gateway.ts` gains a thirteenth route
  (`POST /`) that reads the target header, parses either encoding, dispatches the shared
  action table and converts thrown `SqsActionError`/`SqsWireError`/other failures into
  protocol-native JSON or XML errors. `packages/node/src/http/server.ts` now parses
  `application/x-www-form-urlencoded` request bodies into a flat record for Query input.
- **Protocol parity.** AWS JSON 1.0 responses and errors mirror the shapes official
  `@aws-sdk/client-sqs` expects (`__type` with the SQS namespace, `message`/`Message`,
  `x-amzn-query-error`, `x-amzn-requestid`); Query/XML responses emit
  `<ActionResponse>`/`<ActionResult>`/`<ResponseMetadata>` and `<ErrorResponse>`, with
  `<Attribute>`, `<MessageAttribute>`, `<Tag>` and list member entries.
- **Plane behavior.** One per-tenant in-memory message log serves both encodings:
  closed queue attributes with bounds and computed ARN/timestamps/counts, send/receive/
  delete/visibility actions and their batch variants, delayed and retained message
  expiry, purge cooldown, 50-tag cap, 10-entry batch validation, MD5 digests for body,
  message attributes and system attributes, receipt handles bound to tenant/queue/
  sequence/attempt/deadline, and FIFO groups with explicit or content-based deduplication
  and 20-digit sequence numbers.
- **Defects found while implementing.** The first XML encoder special-cased map fields by
  the parent element name, so nested `Messages[].Attributes` and
  `Messages[].MessageAttributes` serialized as plain maps instead of SQS
  `<Attribute><Name>..</Name><Value>..</Value></Attribute>` and
  `<MessageAttribute><Name>..</Name><Value>..</Value></MessageAttribute>` entries; the
  encoder was rewritten to dispatch on field name. Dead fallbacks for always-present queue
  attributes and a dead dedup sequence fallback were removed, and the first duplicate
  identify-failure in the Query decoder test (numeric batch entry ordering) and a stale
  receipt handle expectation exposed by tests were corrected as test defects, not
  product changes. One early raw-HTTP fixture used `GetQueueUrl` with a `QueueUrl`
  parameter instead of `QueueName` and correctly received `InvalidParameterValue`.
- **Evidence.** `packages/extensions/mqs/test/sqs.test.ts` (11 tests covering wire
  parsing, XML/JSON encoding, every action and rejection matrix, visibility/delay/
  retention/purge/tags/batches/FIFO/dedup and the gateway error paths) plus updated
  `mqs-extension.test.ts`, and `packages/node/test/mqs-sqs-http.test.ts` (3 real HTTP
  tests: official `@aws-sdk/client-sqs@3.1195.0` end-to-end interop, raw Query/XML plus
  JSON cross-encoding shared state and tenant isolation, and `extensions.mqs: false`
  404). Verified by 504 real tests, 109 source files at or above 95 percent in all four
  dimensions (96 at 100 percent; new `wire.ts` and `sqs.ts` at 100 percent in all four),
  lint clean across 215 modules, the layout gate (11 documented packages, 0 known
  deviations) and the documentation gate. Cost is CNY 0.
- **Honest gaps.** The SQS plane is in-memory per process (no WAL persistence or CDC),
  receives validate `WaitTimeSeconds` without long polling, `/` and `/mqs/*` remain outside
  `dataPlaneOperation` authorization like the other new extension slices, and Kafka wire
  plus Pub/Sub subscription-control REST are still open.

## D-N8r corrections (MQS shared queue store, named subscriptions, seek and persistence)

- **Modules.** New `packages/extensions/mqs/src/store.ts` owns the shared tenant/project
  queue store (queues, named subscriptions, messages, leases, snapshots, versioned JSON
  persistence) and `filter.ts` compiles `attributes.<name>=<value>` filters joined by
  `&&`; `plane.ts` is rewritten to manage subscriptions, snapshots, seek, pull,
  acknowledge and deadline changes over that store, `sqs.ts` moves its queue log onto the
  same store and adds the `Seek` action, and `gateway.ts` dispatches the
  `:seek`/`:pull`/`:acknowledge`/`:modifyAckDeadline` custom methods by path suffix on the
  existing subscription route (no new route). `errors.ts` adds
  `E_MQS_SEEK_BEYOND_RETENTION` (422) and `E_MQS_SNAPSHOT_NOT_FOUND` (404), mirrored in
  `packages/node/src/errors.ts`; `packages/node/src/http/server.ts` passes
  `statePath: join(config.dataDir, MQS_STATE_FILENAME)` to `createMqsGateway`.
- **Subscription semantics.** A named subscription compiles its filter, starts its
  watermark at the queue tail, and keeps independent acknowledged sets, leases (attempt,
  deadline, handle), first-receive timestamps and retention. `visibleFor` excludes
  acknowledged, delayed, retained-out, leased and filtered-out messages, auto-acknowledging
  filter misses; contiguous acknowledgements advance the watermark; delivery handles bind
  tenant, project, queue, subscription, sequence, attempt and deadline. Seek accepts one of
  offset, time (seconds) or snapshot, prunes expired messages first and returns
  `seekedTo`/`replayableAcked`; out-of-retention targets raise
  `E_MQS_SEEK_BEYOND_RETENTION` and foreign or unknown snapshots raise
  `E_MQS_SNAPSHOT_NOT_FOUND`. Purge resets messages, dedup, per-subscription acked sets,
  leases and attempts and moves watermarks to the new tail.
- **Persistence.** `save()` serializes a version-1 document (queues, subscriptions with
  filters and watermarks, messages, leases, snapshots with acknowledged sequences) through
  `<statePath>.tmp` plus rename; construction restores it when the file exists and
  recompiles filters. The SQS plane shares the store with the default plane, so a single
  restart resumes both SQS visibility state and Pub/Sub subscriptions.
- **Defects found while implementing.** `store.ack` originally added the sequence to the
  acknowledged set without deleting its lease, so a deleted receipt handle still matched
  `findLease` and a repeated delete raised `ReceiptHandleIsInvalid` instead of succeeding;
  `ack` now deletes the lease. The two new extension error codes were not registered in
  the node error catalogue, so the node `NovaError[Symbol.hasInstance]` shape check
  rejected them and the HTTP layer answered `500 E_INTERNAL`; both codes are now in
  `NovaErrorCode` and `CATALOG`. Test-fixture corrections: `Seek.Time` is expressed in
  seconds (the implementation multiplies by 1000), an immediate redelivery after
  `modifyAckDeadline(0)` issues a new handle because the attempt increments, and a
  restart test had to assert visibility counts before expecting the still-leased message
  to be hidden.
- **Evidence.** New `packages/extensions/mqs/test/subscriptions.test.ts` (6 tests:
  filter compiler grammar and matching, store scopes and persistence, plane validation
  matrix, independent fan-out/leases/seek/snapshots, SQS seek/retention/out-of-order dedup,
  gateway suffix dispatch) and `packages/node/test/mqs-subscriptions-http.test.ts` (2 real
  HTTP tests: Pub/Sub and SQS sharing one queue log with independent fan-out, snapshots
  and seek, and full queue/subscription/snapshot/lease survival across a server restart).
  Verified by 512 real tests, 111 source files at or above 95 percent in all four
  dimensions (98 at 100 percent; all eight MQS sources at 100 percent), lint clean across
  219 modules, the layout gate (11 documented packages, 0 known deviations) and the
  documentation gate. Cost is CNY 0.
- **Honest gaps.** Queue state is still not integrated with the commit-chain WAL and has no
  CDC; `WaitTimeSeconds` does not long-poll; `/` and `/mqs/*` remain outside
  `dataPlaneOperation` authorization; Kafka wire and `AddPermission`/`RemovePermission`
  remain open.

## D-N8s corrections (DVS extension relocation)

- **Package relocation.** The virtualization extension moved from `packages/virtualization`
  (`@agentix-e/novadb-virtualization`) to `packages/extensions/dvs`
  (`@agentix-e/novadb-extension-dvs`) so every optional extension lives under
  `packages/extensions/*`. The package manifest name and description, its tsconfig base and
  project references, the root and node tsconfig references, the node composition-root
  dependency and import, `pnpm-lock.yaml`, the layout gate inventory and dependency checks,
  and the manifest-name test assertion were updated together. The runtime contract is
  unchanged: the `extensions.virtualization` switch, the `virtualization` capability name,
  the three `/control/connectors*` routes, and the `E_VIRTUALIZATION_*`/`E_CONNECTOR_*`
  error codes keep their published names.
- **Evidence.** `npm run verify` passes with the same 512 real tests, 111 source files at
  or above 95 percent in all four dimensions (98 at 100 percent), lint clean across 219
  modules, the layout gate (11 documented packages, 0 known deviations) and the
  documentation gate. Cost is CNY 0.

## D-N8t corrections (SQS queue permissions and policy projection)

- **Modules.** `packages/extensions/mqs/src/store.ts` stores a per-queue labeled ACL map in
  the shared store and serializes it in `mqs-state.json` (legacy files without the field
  load with an empty map); `sqs.ts` validates `AddPermission`/`RemovePermission` input,
  enforces the documented statement, principal, action and 8192-byte policy limits, and
  projects statements into the computed `Policy` attribute; `wire.ts` maps Query
  `AWSAccountId.N`/`ActionName.N` parameters onto `AWSAccountIds`/`Actions` and consumes the
  flat keys. The route count stays at 117 and the SQS action surface reaches 20 of 20.
- **Behavior.** Labels must be 1-80 characters from `[A-Za-z0-9_-]`; `AWSAccountIds`
  carries 1-50 twelve-digit account ids; `Actions` carries 1-7 distinct names from the
  closed SQS action set including `*`; repeat labels replace their statement in place.
  `GetQueueAttributes` returns `Policy` only when statements exist and answers an empty
  attribute map when `Policy` alone is requested without one; `RemovePermission` is
  idempotent for unknown labels and updates `modifiedAtMs` only when a statement is
  removed.
- **Defects found while implementing.** The Query decoder previously left
  `AWSAccountId.N`/`ActionName.N` as flat stray parameters, so Query-encoded
  `AddPermission` requests would have failed validation; both indexed families are now
  decoded and consumed. Persisted legacy state without the new ACL field initially left a
  branch uncovered; loading a legacy document is now asserted rather than exempted.
- **Evidence.** Extended `packages/extensions/mqs/test/sqs.test.ts` (permission validation
  matrix, policy projection and replacement, statement-count and policy-size `OverLimit`
  ceilings, Query decoding and empty permission replies), extended
  `packages/extensions/mqs/test/subscriptions.test.ts` (permission persistence, removal
  across restarts and legacy state compatibility), extended
  `packages/node/test/mqs-sqs-http.test.ts` (official `@aws-sdk/client-sqs` permission flow
  and Query/XML `AddPermission`/`RemovePermission`) and the real restart HTTP test
  asserting a surviving `Policy`. Verified by 515 real tests, 111 source files at or above
  95 percent in all four dimensions (98 at 100 percent; all eight MQS sources at 100
  percent), lint clean across 219 modules, the layout gate (11 documented packages, 0 known
  deviations) and the documentation gate. Cost is CNY 0.
- **Honest gaps.** Statements are stored and projected but cross-account IAM evaluation and
  `SetQueueAttributes` policy upload are not implemented; the queue plane still lacks WAL
  integration/CDC, true long polling and data-plane governance bindings, and the Kafka wire
  remains open.

## D-N8u corrections (MQS Kafka binary wire, mTLS and SASL PLAIN)

- **Modules.** New `packages/extensions/mqs/src/kafka.ts` owns the non-flexible Kafka frame
  codec (length-prefixed `apiKey`/`apiVersion`/`correlationId` headers, nullable client id,
  magic-1 message sets with CRC32), eight ApiKey handlers (Produce, Fetch, ListOffsets,
  Metadata, SaslHandshake, ApiVersions, CreateTopics, SaslAuthenticate), the SASL PLAIN
  session state and the plaintext/TLS 1.3 listeners. `store.ts` gains
  `MQS_DEFAULT_PROJECT` and a shared `append()` used by both `sqs.ts` and the Kafka
  producer so message ids, MD5 digests, sequence numbers and persistence are identical;
  `sqs.ts` exports `isValidQueueName` for topic validation; `gateway.ts` exposes the
  shared `store` and `index.ts` re-exports the listener. `packages/specs` adds
  `MqsKafkaConfig`/`MqsKafkaTlsConfig`/`MqsKafkaUserRecord` types, `config.ts` parses and
  validates `mqs.kafka.*` (defaults stay disabled on `127.0.0.1:9092`, TLS port 9093,
  tenant `default`, empty users), and the node composition root builds the listener only
  when `extensions.mqs` and `mqs.kafka.enabled` are both true, starting and closing it
  together with HTTP and PostgreSQL and returning the bound `kafka` ports from
  `NovaServer.listen()`.
- **Behavior.** Passwords are converted at parse time to SHA-256 hex digests and plaintext
  is never retained; usernames follow `[A-Za-z0-9][A-Za-z0-9_.@-]{0,47}` with duplicates
  rejected; the TLS block requires PEM key/cert/CA, checks that the key matches the
  certificate and that CA parses as X.509, and fails as `invalid TLS material` otherwise;
  `requireSasl` or a TLS block requires a non-empty user table. The listener advertises
  exact ApiVersion ranges and rejects out-of-range versions with code 35; unknown topics
  and non-zero partitions answer code 3; invalid topic names answer 42; SASL PLAIN uses
  constant-time digest comparison, answers 33 for non-PLAIN mechanisms, 34 for business
  requests before SASL, and 58 for malformed, unknown or wrong-password credentials. A
  successful authentication switches the session to the user's tenant while unauthenticated
  plaintext sessions use the configured tenant. The TLS 1.3 listener requires client
  certificates signed by `mqs.kafka.tls.ca` and always requires SASL. Produce appends
  records through the shared store (record timestamp becomes `sentAtMs`, zero uses server
  time) and saves; Fetch returns at most 100 records from the requested offset with the
  high watermark; ListOffsets returns `nextSeq - 1` for `-1`; CreateTopics creates and
  persists queues, including `.fifo` detection.
- **Defects found while implementing.** Three issues surfaced and were corrected without
  relaxing any gate. First, a Kafka record produced with a 1970 timestamp became
  immediately invisible to SQS and subscription consumers because `visibleFor` applies the
  queue retention window to `sentAtMs`; the cross-protocol test now produces with the
  current time, and the CreateTime-to-`sentAtMs` mapping (zero → server time) is documented
  as the contract rather than silently clamped. Second, Node's TLS 1.3 server rejects a
  missing or wrong-CA client certificate after the client has already emitted
  `secureConnect` (post-handshake alert), so an assertion expecting the connect promise
  itself to reject passed nothing; verification now listens for `error`/`close` and
  confirms the server never attaches a session to the rejected socket. Third, the exported
  `NovaServer.listen()` interface did not yet expose the `kafka` binding returned by the
  implementation, so the real wire tests failed type-checking until the contract was
  updated to report `{host, port, tls?}` for the Kafka listener.
- **Evidence.** New `packages/extensions/mqs/test/kafka.test.ts` (5 tests: ApiVersions and
  version gates, pipelined and fragmented frames, malformed and oversize framing, full
  Metadata/CreateTopics/Produce/Fetch/ListOffsets/SASL matrix, SASL gating across API
  versions, malformed record sets, bind failure, TLS failure and clean socket teardown),
  new `packages/node/test/mqs-kafka-wire.test.ts` (2 real TCP/TLS 1.3 server tests with
  generated CA, server and client certificates covering mTLS rejection of missing and
  foreign-CA certificates, TLS-side SASL gating and tenant switch, both cross-protocol
  directions and restart recovery) and an extended `packages/node/test/config.test.ts`
  (defaults, full valid configuration with SHA-256 password hashing, TLS mismatch and
  malformed material, validation matrix and the `extensions.mqs` dependency). Verified by
  523 real tests, 112 source files at or above 95 percent in all four dimensions (98 at
  100 percent; `kafka.ts` branches 99.52 percent), lint clean across 222 modules, the
  layout gate (11 documented packages, 0 known deviations) and the documentation gate.
  Cost is CNY 0.
- **Honest gaps.** Records are single-record magic-1 message sets without compression,
  v2 record batches, transactions, idempotent producers or consumer groups; each queue
  maps to one logical partition; the listener maps authenticated identities and
  certificates to tenants but does not yet evaluate per-resource governance authorization
  (no broker error code 29 path) and has no public-client matrix or throughput benchmark
  yet; the queue plane still lacks WAL/CDC integration, true long polling, `SetQueueAttributes`
  policy upload and cross-account IAM evaluation.

## D-N8v corrections (MQS governance plane and per-request authorization)

- **Modules.** New `packages/extensions/mqs/src/governance.ts` defines the closed MQS
  vocabulary contract (`MQS_QUEUE_TYPE`, `MQS_SUBSCRIPTION_TYPE`, ten queue operations,
  eight subscription operations, shared and type attributes, four combining algorithms,
  default and root principals), the governed-resource id helpers
  (`queueResourceId`, `subscriptionResourceId`), the `MqsAuthzPrimitives` port and the
  `createMqsGovernance(store, primitives)` document store: resource registration with
  catalog validation and derived integrity digests, all-or-nothing operation-set
  bindings, XACML-style policies, super-admin grant/revoke, `decide`/`enforce` with a
  `prevDigest`-linked decision chain, `auditChainValid`, `validate` and `summary`.
  `store.ts` persists a per-tenant `governance` map inside `mqs-state.json` (legacy files
  without the field load empty) through `governanceStates`/`setGovernanceStates`.
  `sqs.ts` authorizes every action before state changes and maps queue/subscription
  operations; `plane.ts` registers governed resources on topic/subscription creation,
  unregisters them on delete and exposes `locateSubscription` for index-level checks;
  `gateway.ts` requires `MqsGatewayOptions.authorization`, mounts the governance plane
  (`/control/mqs/{quotas,policies,principals,resources,bindings,decisions,validate,summary}`)
  and guards every project route; `kafka.ts` evaluates Produce (`mqs.queue:send`) and
  Fetch (`mqs.subscription:receive`) and answers error code 29. `packages/node/src/mqs-authz.ts`
  binds `MQS_VOCABULARY` and the port to the installed `@agentix-e/db-node@3.2.0`
  `auth`/`audit` primitives, and `server.ts` injects it together with the Kafka governance
  reference. `packages/node/src/errors.ts` and the extension catalogue add the sixteen
  governance error codes plus `E_ESCALATION_REFUSED`. The extension keeps
  `dependencies: {}`; only a `devDependencies` entry on `@agentix-e/db-node@3.2.0` backs
  the test adapter `packages/extensions/mqs/test/authz-harness.ts`.
- **Behavior.** Resource ids encode project, queue and subscription segments reversibly
  (lowercase letters, digits, `.` and `-` stay literal; everything else becomes `_xx`
  UTF-8 hex). Registration validates the shape, rejects duplicate ids with
  `409 E_ALREADY_REGISTERED`, validates attributes against the host vocabulary
  (`E_ATTRIBUTE_UNKNOWN`, `E_RESOURCE_TYPE_UNKNOWN`), accepts `host`/`extension` sources
  only and records a catalog-derived integrity digest when omitted. `POST
  /control/mqs/bindings` requires `items`, validates each entry (`roleId` pattern,
  resource id pattern, existing resource, operation-set array, `allow`/`deny` effect,
  optional condition object and mask list, optional `grantorOperations`), judges whole
  operation sets before assignment and materializes nothing when any entry fails
  (`E_UNKNOWN_UNIT`, `E_MISSING_UNITS`, `E_CONDITION_INVALID`, `E_ESCALATION_REFUSED`),
  then replaces bindings per `(roleId, resourceId)`. Policy declarations accept
  `{id?, combining?, rules}` with closed rule keys and validate effects
  (`E_INVALID_EFFECT`) and non-empty string selectors; the default id is
  `policy-<digest[:12]>`. Evaluation short-circuits on matching `deny`
  (`E_POLICY_DENY`) and `indeterminate` (`E_INDETERMINATE_DENY`) rules, then collects
  the principal's bindings for the resource and delegates to
  `checkTenancyAccessWith` (`E_NOT_GRANTED`, `E_EXPLICIT_DENY`, `E_CONDITION_UNMET`,
  masked properties); super admins short-circuit with `SUPERADMIN`. `enforce` appends a
  canonical-JSON digest entry linked to the previous digest (genesis `sha256:genesis`),
  and `auditChainValid` recomputes every link and digest. The fourteen governance routes
  require a super admin (`403 E_SUPERADMIN_REQUIRED`), and every authorization decision,
  data-plane or governance, records an audit entry. Pub/Sub writes map to
  `mqs.queue:create`, `mqs.subscription:create`, `:filter`, `:delete` and `:snapshot`,
  reads filter listings by `:describe`, and subscription custom methods map `:seek`,
  `:pull`/receive, `:acknowledge`/`:modifyAckDeadline` to their subscription operations;
  SQS maps CreateQueue/Describe/Delete/Purge/Tag/ACL/Attributes/Send onto queue
  operations and Receive/Delete/Visibility/Seek onto the default subscription, returning
  protocol `AccessDenied` (HTTP 403) in JSON (with `x-amzn-query-error`) or XML; Kafka
  Produce/Fetch return error code 29. `createMqsGateway` without the authorization port
  answers `422 E_MQS_BAD_REQUEST`.
- **Defects found while implementing.** Three issues surfaced and were corrected without
  relaxing any gate. First, a circular type import between `governance.ts` and `store.ts`
  hid the `MqsGovernanceState` export and cascaded into implicit-`any` diagnostics; the
  state interface now lives in `governance.ts` and `store.ts` imports it type-only.
  Second, db-stack `judgeOperationSet`/`assignOperationSets` expect namespaced operation
  ids (`mqs.queue:send`), not bare verbs (`send`), which first surfaced as
  `E_UNKNOWN_UNIT` in the binding tests and a Kafka SASL denial; the governance contract,
  tests and documentation now use the namespaced ids consistently, and a SASL identity
  inherits no implicit grants (`producer` is denied with code 29 until a binding is
  declared). Third, `E_ESCALATION_REFUSED` from `assignOperationSets` was not catalogued
  and would have surfaced as HTTP 500; it is now a `422` entry in both catalogues, and
  the `chainDigest` format (64 lowercase hex characters with no `sha256:` prefix) is
  asserted explicitly rather than assumed. The principal pattern
  `[A-Za-z0-9][A-Za-z0-9_.@-]{0,47}` also rejects colons, so the migrated tests use
  `u.ada` and `producer` identities. The API document specifies the
  `x-novadb-principal` header while `server.ts` only read `x-nova-principal`; the resolver
  now accepts `x-novadb-principal` first and falls back to `x-nova-principal`, and the
  real HTTP test covers the documented spelling.
- **Evidence.** New `packages/extensions/mqs/test/governance.test.ts` (10 tests covering
  id encoding, registration validation and catalog forwarding, binding validation and
  all-or-nothing batches, escalation refusal, policy evaluation and fail-closed effects,
  decision chain persistence and tamper detection, validation reports, super-admin
  toggling, governance route 403s, project-plane filtering and denials, SQS per-action
  authorization and wire error shapes), new `packages/extensions/mqs/test/authz-harness.ts`
  (real db-stack primitives with no mocks), an extended
  `packages/extensions/mqs/test/kafka.test.ts` (governance bindings gating Produce/Fetch
  with code 29 and the successful bound path), new
  `packages/node/test/mqs-governance-http.test.ts` (2 real HTTP tests: the full
  `mqs-authz.ts` primitive contract against the installed db-stack vocabulary, and a
  governance HTTP lifecycle with resource/binding/policy/principal changes, SQS 403 and
  200 paths, Pub/Sub 403 and filtered listings, decision chain replay and restart
  recovery), plus migrated `mqs-extension.test.ts`, `sqs.test.ts`,
  `subscriptions.test.ts`, `extension-packages-http.test.ts` and `mqs-kafka-wire.test.ts`.
  Verified by 536 real tests, 114 source files at or above 95 percent in all four
  dimensions (99 at 100 percent; `governance.ts` branches 99.66 percent, `kafka.ts`
  branches 99.54 percent), lint clean across 227 modules, the layout gate (11 documented
  packages, 0 known deviations) and the documentation gate. Cost is CNY 0.
- **Honest gaps.** Kafka Metadata, ListOffsets and CreateTopics are not yet authorized;
  policy `combining` is recorded and validated but evaluation always applies the same
  deny/indeterminate short-circuit followed by binding evaluation; `decisions` reads the
  whole chain and returns the latest twenty entries without pagination; the SQS
  queue URL shape still differs from the design-document address form, the
  `dataPlaneOperation` engine mapping does not cover `/mqs/*`, and `SetQueueAttributes`
  policy upload, cross-account IAM evaluation, true `WaitTimeSeconds` long polling and
  WAL/CDC integration remain open.

## D-N8w corrections (MQS policy combining, decision pagination and Kafka control-plane authorization)

- **Modules.** `packages/extensions/mqs/src/governance.ts` adds `combinePolicy` and the
  per-algorithm evaluation used by `decide`, plus `MqsDecisionsQuery`, `MqsDecisionPage`,
  `decisionsPage`, `MQS_DECISIONS_DEFAULT_LIMIT` (20) and `MQS_DECISIONS_MAX_LIMIT` (100).
  `gateway.ts` parses the `limit`, `before` and `replay` query parameters through
  `decisionPageNumber` and returns `page: {limit, before, hasMore, nextBefore}` with the
  entries. `kafka.ts` centralises governance checks in `isAuthorized` and authorizes
  Metadata (filtering requested and listed topics by `mqs.queue:describe`), ListOffsets
  (`mqs.queue:describe`, error code 29 with offset `-1`) and CreateTopics
  (`mqs.queue:create`, error code 29 with message `not authorized`).
- **Behavior.** Matching policy rules are combined with the declared algorithm:
  `deny-overrides` orders deny, indeterminate, permit; `permit-overrides` orders permit,
  indeterminate, deny; `first-applicable` takes the first matching rule in declaration
  order; `only-one-applicable` takes the single matching rule's effect and yields
  indeterminate when more than one rule matches. A combined deny or indeterminate returns
  `E_POLICY_DENY`/`E_INDETERMINATE_DENY` with `plan: {policyId, ruleId}`; permit and
  not-applicable outcomes continue to resource binding evaluation. Decision pages select
  entries with `seq < before` when given, keep at most `limit` newest matches in ascending
  order, report `hasMore` and set `nextBefore` to the oldest returned `seq` only when more
  entries precede the page; `limit` must be an integer in 1-100, `before` a positive
  integer, and malformed query values answer `422 E_MQS_BAD_REQUEST`. In Kafka, Metadata
  omits topics the principal cannot describe (including unknown topics for non-super
  admins), ListOffsets keeps the unknown-topic code 3 check before authorization and
  answers code 29 for an authorized-namespace denial, and CreateTopics keeps the invalid
  queue-name check (42) before the `mqs.queue:create` check (29) and neither creates nor
  registers state when denied. Super-admin and unbound listener behavior is unchanged.
- **Defects found while implementing.** The D-N8v implementation validated and echoed the
  stored `combining` algorithm but evaluated rules with a fixed declaration-order
  deny/indeterminate short-circuit, so an earlier indeterminate masked a later deny under
  `deny-overrides` and `permit-overrides` behaved like `deny-overrides`; `combinePolicy`
  now evaluates every matching rule under the declared algorithm. `GET
  /control/mqs/decisions` returned only the latest twenty entries from the full chain
  with no way to read older pages and now exposes a `before` cursor. Kafka Metadata,
  ListOffsets and CreateTopics bypassed governance and now evaluate per-request
  authorization. A first ListOffsets wire assertion expected offset 0 while the queue
  already held two records; the expected latest offset (`nextSeq - 1 = 2`) was corrected
  in the test rather than changing the defined ListOffsets `-1` semantics.
- **Evidence.** `packages/extensions/mqs/test/governance.test.ts` gains a combining matrix
  across all four algorithms (deny, indeterminate, permit, not-applicable and
  rule-order interactions) and a decision-page test covering default limit, cursor walk,
  empty pages, tamper-free chain totals and validation errors; its gateway test covers
  malformed `limit`/`before` queries and a `limit=5&before=10` page. A new
  `packages/extensions/mqs/test/kafka.test.ts` test covers unauthenticated and
  authorized Metadata/ListOffsets/CreateTopics flows, the name-check precedence and the
  pre-registered resource plus `mqs.queue:create` binding path; `packages/node/test/mqs-kafka-wire.test.ts`
  extends the mTLS/SASL flow with Metadata/ListOffsets/CreateTopics denials before
  binding, describe-bound Metadata and ListOffsets success, and HTTP-governance-declared
  resource/create bindings through CreateTopics. Verified by 539 real tests, 114 source
  files at or above 95 percent in all four dimensions (99 at 100 percent; `governance.ts`
  branches 99.7 percent, `kafka.ts` branches 99.55 percent), lint clean across 227
  modules, the layout gate (11 documented packages, 0 known deviations) and the
  documentation gate. Cost is CNY 0.
- **Honest gaps.** `decisions` paginates backwards from the tail with a `before` cursor
  and has no forward `after` cursor; Kafka Metadata omits unauthorized topics instead of
  returning a per-topic error code; the Kafka listener still supports only single-record
  magic-1 message sets (no compression, v2 record batches, transactions, idempotent
  producers or consumer groups) and one logical partition per queue; the SQS queue URL
  shape still differs from the design-document address form; `SetQueueAttributes` policy
  upload, cross-account IAM evaluation, true `WaitTimeSeconds` long polling, WAL/CDC
  integration and the `/mqs/*` `dataPlaneOperation` mapping remain open.

## D-N8x corrections (MQS forward decision paging, true SQS long polling and per-topic Kafka Metadata errors)

- **Modules.** `packages/extensions/mqs/src/governance.ts` extends `MqsDecisionsQuery` and
  `MqsDecisionPage` with `after`, `after` and `nextAfter`, and implements forward/range
  paging over the decision chain. `gateway.ts` parses `after` through `decisionPageNumber`
  and returns `page: {limit, before, after, hasMore, nextBefore, nextAfter}`; its SQS root
  route stays synchronous when `dispatch` returns a value and returns a promise only when
  a long poll is pending, while `MqsGatewayHost` accepts either return shape and the node
  composition root awaits it in `packages/node/src/http/server.ts`. `sqs.ts` resolves the
  wait from `WaitTimeSeconds` or the queue's `ReceiveMessageWaitTimeSeconds` and awaits
  visible messages in 25 ms steps with a monotonic deadline. `kafka.ts` emits per-topic
  Metadata error codes for explicit topic requests while keeping the filtered `-1`
  listing.
- **Behavior.** `after` must be a non-negative integer (`0` includes the first entry);
  `after` pages select `seq > after` (intersected with `seq < before` when both cursors
  are supplied) and return the earliest `limit` entries in ascending order with
  `nextAfter` set to the last returned `seq` while more remain; `after >= before`,
  negative or fractional values, limits outside 1-100 and non-integer limits answer
  `422 E_MQS_BAD_REQUEST`. Short polls and immediate hits return synchronously; pending
  long polls wait until a message becomes visible or the deadline passes and return
  `{Messages: []}` on timeout; explicit `WaitTimeSeconds: 0` overrides a non-zero queue
  attribute, and a queue attribute absent from legacy state is treated as `0`. Kafka
  Metadata evaluates existence before authorization for explicit topics: missing topics
  answer `3` with zero partitions, unauthorized existing topics answer `29` with zero
  partitions, authorized topics answer `0` with one partition replica, and the `-1`
  listing still omits unauthorized queues.
- **Defects found while implementing.** A queue state missing
  `ReceiveMessageWaitTimeSeconds` produced a `NaN` wait deadline that would have spun the
  long-poll loop without sleeping; the resolver now falls back to `0`. The first gateway
  design made every `POST /` reply asynchronous, which broke synchronous host adapters;
  the route now returns a plain reply for immediate results and a promise only for
  pending long polls, and the node host awaits both shapes.
- **Evidence.** `packages/extensions/mqs/test/governance.test.ts` extends the decision
  page test with forward, exhausted, range and validation cases plus gateway
  `after` page/error assertions; `packages/extensions/mqs/test/sqs.test.ts` gains a
  long-poll test covering queue-attribute wait, explicit zero override, delayed message
  delivery, timeout and legacy missing-attribute fallback; `kafka.test.ts` and
  `packages/node/test/mqs-kafka-wire.test.ts` assert per-topic Metadata error codes before
  and after binding; `packages/node/test/mqs-governance-http.test.ts` walks forward pages
  over real HTTP and rejects `after=-1`; `packages/node/test/mqs-sqs-http.test.ts`
  exercises a real official `@aws-sdk/client-sqs@3.1195.0` long poll over HTTP. Verified
  by 541 real tests, 114 source files at or above 95 percent in all four dimensions (99 at
  100 percent; `governance.ts` branches 99.71 percent, `kafka.ts` branches 99.55 percent,
  `server.ts` branches 99.48 percent), lint clean across 227 modules, the layout gate
  (11 documented packages, 0 known deviations) and the documentation gate. Cost is CNY 0.
- **Honest gaps.** Queue WAL integration and CDC, cross-account IAM evaluation,
  `SetQueueAttributes` policy upload, the design-document queue URL shape, the `/mqs/*`
  `dataPlaneOperation` mapping and Kafka v2 record batches/compression/transactions/
  idempotent producers/consumer groups/multiple partitions remain open.

## D-N8y corrections (MQS queue resource policy upload and cross-account IAM evaluation)

- **Modules.** New `packages/extensions/mqs/src/policy.ts` (eleventh source file, zero
  runtime dependencies) parses and evaluates AWS-shaped queue resource policies;
  `store.ts` persists an optional `policy` string beside `acl` and restores it through
  `parseQueuePolicy` (corrupt documents are ignored so no grant survives);
  `sqs.ts` accepts `Policy` in `SetQueueAttributes`, exposes it through
  `GetQueueAttributes`, and passes each action name plus the effective statements into
  the governance decision; `governance.ts` extends `MqsDecisionInput` with a resource
  policy verdict and short-circuits explicit denies; `packages/node/src/http/server.ts`
  extends `resolvePrincipal` to accept IAM ARN principals.
- **Behavior.** `Policy` must be a JSON object with optional `Version`
  (`2012-10-17` default or `2008-10-17`), optional non-empty `Id` and a `Statement`
  object or non-empty array. Statements accept only `Sid`, `Effect`, `Principal`,
  `Action` and `Resource`: unknown fields (including `Condition`), unsupported
  principals (only `*`, twelve-digit accounts and
  `arn:aws:iam::<account>:(root|user/<name>|role/<path>)`), unknown `SQS:` actions and
  non-ARN resources answer `InvalidAttributeValue`; over 8192 bytes answers `OverLimit`
  and `CreateQueue` rejects `Policy` with `InvalidAttributeName`. Evaluation combines
  uploaded statements with `AddPermission` ACL statements and matches principal (account
  id or `:root` covers the whole account; exact ARNs match exactly), action name
  (case-insensitive `SQS:<Action>`/`SQS:*`/`*`) and the queue ARN (exact, `*` or a
  trailing-`*` prefix). An explicit `Deny` wins (`E_RESOURCE_POLICY_DENY`, overriding
  permitted bindings), otherwise bindings are checked and a matching `Allow` permits a
  caller without bindings (`RESOURCE_POLICY_ALLOW`); governance XACML
  deny/indeterminate and super-admin short-circuits keep precedence and the audit plan
  records `resourcePolicy: {effect, sid}`. `ListQueues` stays binding-filtered and
  Pub/Sub and Kafka paths remain binding-authorized.
- **Defects and ambiguities resolved.** Uploading a policy whose `Statement` referenced
  a tenant ARN did not match a differently scoped tenant in the first HTTP draft; the
  real server tenant (`default`) is now asserted in
  `packages/node/test/mqs-governance-http.test.ts`. `SetQueueAttributes` originally
  routed `Policy` through the generic attribute map, which would have persisted an
  unvalidated document and returned it through `QueueAttributes`; `Policy` is now
  parsed, size-checked and stored on the queue state only. Missing `Statement` is
  rejected as a document-level error instead of being misread as a per-statement
  object failure.
- **Evidence.** `packages/extensions/mqs/test/policy.test.ts` (4 tests) covers valid
  documents, defaults, malformed/unsupported fields and evaluation precedence;
  `packages/extensions/mqs/test/sqs.test.ts` adds upload validation, persistence,
  corrupt and legacy state loading, cross-account allow, explicit deny, ACL combination
  and audit codes; `packages/node/test/mqs-governance-http.test.ts` adds a real HTTP
  lifecycle (binding permit, uploaded deny overriding the binding, cross-account IAM
  ARN send/receive, partner delete denial, decision codes). Verified by 548 real tests,
  115 source files at or above 95 percent in all four dimensions (99 at 100 percent;
  `policy.ts` 100 percent, `sqs.ts` branches 99.78 percent, `governance.ts` branches
  99.72 percent, `server.ts` branches 99.49 percent), lint clean across 229 modules,
  the layout gate (11 documented packages, 0 known deviations) and the documentation
  gate. Cost is CNY 0.
- **Honest gaps.** Resource policies evaluate SQS actions only and do not support
  `Condition`, `NotAction` or `NotPrincipal`; queue WAL/CDC integration, the
  design-document queue URL shape, the `/mqs/*` `dataPlaneOperation` mapping and Kafka
  v2 record batches/multiple partitions/transactions/consumer groups remain open.

## D-N8z corrections (MQS queue resource policy conditions, NotPrincipal and NotAction)

- **Modules.** `packages/extensions/mqs/src/policy.ts` parses and evaluates `NotPrincipal`
  and `NotAction` statement forms plus an optional strict `Condition` block;
  `packages/extensions/mqs/src/sqs.ts` builds per-request policy context from the request
  clock, caller account/ARN and queue tags and passes it into `evaluateQueuePolicy`.
- **Behavior.** A statement requires exactly one of `Principal`/`NotPrincipal` and exactly
  one of `Action`/`NotAction`; both alternatives accept the same validated principal and
  SQS-action values and negate the resulting match. `Condition` is a non-empty object of
  supported operators (`StringEquals`, `StringNotEquals`, `StringEqualsIgnoreCase`,
  `StringNotEqualsIgnoreCase`, `StringLike`, `StringNotLike`, `Bool`, `NumericEquals`,
  `NumericNotEquals`, `NumericLessThan`, `NumericLessThanEquals`, `NumericGreaterThan`,
  `NumericGreaterThanEquals`, `ArnEquals`, `ArnNotEquals`, `ArnLike`, `ArnNotLike`,
  `DateEquals`, `DateNotEquals`, `DateLessThan`, `DateLessThanEquals`,
  `DateGreaterThan`, `DateGreaterThanEquals`, `Null`) mapped to valid keys and scalar or
  array values; unknown or modified operators (including `ForAnyValue:`, `ForAllValues:`
  and `IfExists`), empty condition blocks, invalid keys, non-finite numeric values,
  malformed dates/ARNs and non-boolean `Bool`/`Null` values answer
  `InvalidAttributeValue`. Operators and keys are ANDed; positive operators match on any
  policy value, negated operators require no policy value to match, missing context keys
  fail positive operators and pass negated operators, `Null` tests presence, and type
  mismatches fail closed. `StringLike`/`ArnLike` use a linear greedy `*`/`?` matcher, not
  a regular expression. SQS context supplies `aws:PrincipalAccount`, `aws:PrincipalArn`
  (a bare twelve-digit account synthesizes its `:root` ARN), `aws:CurrentTime`,
  `aws:EpochTime` and `aws:ResourceTag/<key>` for every queue tag, so later requests see
  `TagQueue` changes; other AWS keys are absent and documented as a limit. Raw policies
  persist unchanged and `GetQueueAttributes` returns them verbatim.
- **Defect corrected during the iteration.** The first wildcard implementation compiled
  policy patterns (`StringLike`/`ArnLike`) into a regular expression; because policy
  patterns and queue tag/principal values are user-controlled, that carried a
  backtracking/ReDoS risk. It was replaced with a linear two-pointer wildcard matcher and
  covered by consecutive-star, `?`, literal-metacharacter and backtracking tests.
- **Evidence.** `packages/extensions/mqs/test/policy.test.ts` grows to 10 tests covering
  every condition operator, parser rejection matrices, `NotPrincipal`/`NotAction`, missing
  keys, multi-key/multi-operator AND, type-mismatch fail-closed and wildcard backtracking;
  `packages/extensions/mqs/test/sqs.test.ts` adds a live condition/tag/time integration
  test plus `NotPrincipal`/`NotAction` evaluation and audit plan assertions; the node
  `mqs-governance-http.test.ts` adds a real HTTP lifecycle where account, tag and time
  conditions allow, wrong account/tag deny, tag updates take effect and an unsupported
  operator answers 400. Verified by 556 real tests, 115 source files at or above 95
  percent in all four dimensions (99 at 100 percent; `policy.ts` 100 percent,
  `governance.ts` branches 99.72 percent, `sqs.ts` branches 99.78 percent, `server.ts`
  branches 99.49 percent), lint clean across 229 modules, the layout gate (11 documented
  packages, 0 known deviations) and the documentation gate. Cost is CNY 0.
- **Honest gaps.** Policy context does not include `aws:SourceArn`, `aws:SourceIp`,
  `aws:SecureTransport` or other service-supplied AWS keys, condition set modifiers are
  rejected rather than implemented, resource policies still evaluate SQS actions only,
  and queue WAL/CDC integration, the design-document queue URL shape, the `/mqs/*`
  `dataPlaneOperation` mapping and Kafka v2 record batches/compression/transactions/
  idempotent producers/consumer groups/multiple partitions remain open. During
  documentation synchronization the previous status table had accidentally merged the
  D-N8y and Public release rows on one Markdown line; the rows were separated again.

## D-N9a corrections (MQS queue URL URN contract, condition modifiers and request context)

- **Modules.** `packages/extensions/mqs/src/sqs.ts` emits and parses the design-document
  queue URN and normalizes HTTP request facts into policy context;
  `packages/extensions/mqs/src/policy.ts` parses and evaluates IAM `ForAnyValue:`/
  `ForAllValues:` prefixes and the `IfExists` suffix; `packages/extensions/mqs/src/gateway.ts`
  and `packages/node/src/http/server.ts` forward the caller address, transport security
  and user agent into SQS dispatch.
- **Behavior.** `CreateQueue`, `GetQueueUrl` and `ListQueues` return
  `urn:novadb:mqs:<queueName>:<subscriptionId>` (currently `urn:novadb:mqs:<queue>:default`).
  Parsing validates that URN form, keeps accepting bare queue names and the legacy
  `http(s)://<host>/mqs/<tenant>/<queueName>` path, and answers `InvalidAddress` for
  malformed or unknown-scheme URNs. Condition operators may carry one set prefix and the
  `IfExists` suffix; `ForAnyValue:` passes when some context value satisfies the operator,
  `ForAllValues:` when every value does (and for absent keys or empty value lists),
  `IfExists` passes absent keys, invalid context values fail the comparison, and any
  modifier on `Null` is rejected. SQS context now includes `aws:SourceIp` (normalized),
  `aws:SecureTransport` (`false` on the plain HTTP listener) and `aws:UserAgent` alongside
  the existing principal, clock and tag keys.
- **Defect corrected during the iteration.** The federation end-to-end recovery test read
  the CDC ledger immediately after polling the replicated KV dump and intermittently raced
  the watermark publication under concurrent test load; the test now polls the CDC endpoint
  for the recovered watermark before asserting its format, keeping the same strict
  assertions without weakening coverage. No production behavior changed.
- **Evidence.** `packages/extensions/mqs/test/policy.test.ts` grows to 14 tests covering
  modifier parsing, rejection of malformed modifiers and `Null` modifiers, set quantifiers
  including negated operators and invalid values, `IfExists` combinations and multi-key
  AND; `packages/extensions/mqs/test/sqs.test.ts` adds URN address-contract and
  request-context/modifier integration tests and updates existing queue URL expectations;
  the node HTTP tests update queue URL expectations to the URN form, exercise
  `aws:SourceIp`, `aws:SecureTransport`, `aws:UserAgent` and `ForAnyValue:` over real HTTP,
  and verify the official `@aws-sdk/client-sqs` client against URN queue URLs. Verified by
  562 real tests, 115 source files at or above 95 percent in all four dimensions (99 at
  100 percent; `policy.ts` and `gateway.ts` 100 percent, `sqs.ts` branches 99.79 percent,
  `governance.ts` branches 99.72 percent, `kafka.ts` branches 99.55 percent, `server.ts`
  branches 99.49 percent), lint clean across 229 modules, the layout gate (11 documented
  packages, 0 known deviations) and the documentation gate. Cost is CNY 0.
- **Honest gaps.** Queue persistence is still a node-local JSON file rather than the
  commit-chain WAL and has no CDC integration; resource policies cover SQS actions only;
  service-supplied keys such as `aws:SourceArn` remain absent; the plain HTTP listener
  can never report `aws:SecureTransport: true`; and Kafka v2 record batches, compression,
  transactions, idempotent producers, consumer groups and multiple partitions remain open.

## D-N9b corrections (MQS Kafka record batches, compression and multi-version wire)

- **Modules.** `packages/extensions/mqs/src/kafka-records.ts` is the twelfth MQS source
  file and owns Kafka record codecs: `decodeKafkaRecordSet`, `encodeKafkaRecordBatch`,
  `encodeKafkaLegacyMessageSet`, `crc32`, `crc32c`, `KafkaRecordSetError` and the
  `KafkaLogRecord` shape. `packages/extensions/mqs/src/kafka.ts` replaces its embedded
  magic-1 codec with this module and extends the wire surface to the version ranges
  below; the node composition layer consumes the listener through its existing server
  wiring.
- **Behavior.** Legacy message sets (magic 0/1, CRC32) and magic-2 record batches
  (CRC32C over attributes onward, zigzag varint/varlong records, control batches
  skipped, log-append timestamps, gzip and zstd decompression capped at 16 MiB) decode
  and encode; corrupt lengths, CRCs, varints, magic bytes or truncated payloads raise
  `KafkaRecordSetError` with error code 2, while snappy, lz4 and unknown codecs raise
  error code 76. The advertised ApiVersions table is Produce 0-7, Fetch 0-5, ListOffsets
  0-3, Metadata 0-4, SaslHandshake 0, ApiVersions 0-2, CreateTopics 0 and
  SaslAuthenticate 0; unsupported versions still answer 35, and SASL-gated errors are
  shaped to the requesting API version. Metadata carries rack and `isInternal` (v1+),
  cluster id (v2+), throttle (v3+) and ignores the trailing v4 auto-topic-creation flag. Produce
  accepts the v3+ transactional id, honors `acks=0` by returning no frame, reports
  `logStartOffset` (v5+) and `logAppendTime`/throttle fields per version. Fetch parses
  the v3+ max-bytes and v4+ isolation-level fields, enforces per-partition `maxBytes`
  (default 1 MiB, first record always emitted), caps results at 100 records, answers
  `OFFSET_OUT_OF_RANGE` (1) for negative offsets or offsets past the high watermark,
  emits magic-2 batches from v4 with `lastStableOffset` and empty aborted transactions,
  emits `logStartOffset` at v5, and long-polls (up to `maxWaitMs` capped at 5 s,
  polling every 25 ms) without blocking pipelined frames on the same socket.
  ListOffsets supports v0-v3, resolves `-1` to the high watermark, `-2` to 0 and other
  timestamps to the first record at or after the timestamp (or `-1`), and frames
  `isolationLevel` and throttle for v2/v3. Produce v0-v7 and Fetch v0-v5 writes commit
  once per changed request.
- **Defect corrected during the iteration.** The first record encoder wrote
  `body.length` instead of `9 + body.length` into the magic-2 batch length field and
  the hand-written decoder mixed up varint cursor positions; cross-checking against
  `kafkajs`' own `RecordBatch` encoder exposed the off-by-nine length, and rewriting the
  codec around a strict `Cursor` made both `kafkajs` and the local decoder agree on
  CRC32C and offsets. A test-only `ListOffsets` v1 parser in `mqs-kafka-wire.test.ts`
  wrongly read a throttle field that v1 does not carry and a `Metadata` parser missed
  the v1 rack string; both were corrected against observed `kafkajs` frames. Fetch on
  an offset past the high watermark previously succeeded with an empty set; it now
  returns error code 1 as Kafka specifies.
- **Evidence.** New `packages/extensions/mqs/test/kafka-records.test.ts` (9 tests) covers
  CRC vectors, record-batch round trips, compressed gzip and zstd batches and legacy
  wrappers, and malformed batch/legacy matrices; `kafka.test.ts` grows to 11 tests with
  multi-version Metadata/Fetch/Produce round trips, long polling, `acks=0`, pipelined
  ordering and the 100-record/byte budgets; new
  `packages/node/test/mqs-kafka-client.test.ts` drives a real `kafkajs` admin/producer
  against the server and reads the produced gzip batch back through SQS. Verified by
  575 real tests, 116 source files at or above 95 percent in all four dimensions (100
  at 100 percent; `kafka-records.ts` 100 percent, `kafka.ts` branches 99.29 percent),
  lint clean across 232 modules, the layout gate (11 documented packages, 0 known
  deviations) and the documentation gate. Cost is CNY 0.
- **Honest gaps.** No transactions, idempotent-producer sequence tracking, consumer-group
  coordinator, snappy/lz4 decompression or multiple partitions per queue; queue
  persistence remains node-local JSON rather than the commit-chain WAL with no CDC.

## D-N9c corrections (Workbench view and result-set persistence)

- **Modules.** `packages/extensions/workbench/src/state.ts` raises the state schema to
  version 2, still accepts version 1 files and normalises them to version 2;
  `packages/extensions/workbench/src/service.ts` persists per-tenant view descriptors and
  cached result sets with the existing link buses and audit chains and validates restored
  state strictly before serving traffic.
- **Behavior.** `POST /workbench/views`, `POST /workbench/layouts` and
  `POST /workbench/charts/compile` now write the tenant's views (descriptors in insertion
  order) and cached result sets (`{queryRef, columns, rows}`) into
  `workbench-state.json` atomically (mode `0600`) along with links and audit entries.
  Restoration validates every view through `validateViewDescriptor` (duplicate `viewId`
  and `maxViewsPerTenant` violations are corrupt), validates result entries for closed
  keys, unique non-empty `queryRef` and columns, plain JSON rows, finite numbers and the
  configured result/row caps, and rejects unknown tenant keys while still requiring
  `links` and an `audit` array. After a restart the stored views, layouts, data-by-reference
  rows and audit replay are available without re-posting descriptors; disabling
  persistence keeps the previous in-memory-only behaviour and writes that fail answer
  `500 E_WORKBENCH_STATE_PERSIST_FAILED` while retaining memory state.
- **Defect corrected during the iteration.** Previously the service persisted only link
  buses and audit chains, so `POST /workbench/replay` after a restart failed with
  `E_VIEW_NOT_FOUND` unless every referenced descriptor was stored again, and
  `GET /workbench/data/:queryRef` returned not-found for rows compiled before shutdown;
  the restart test previously masked this by re-posting the view, and now asserts the
  view list, cached rows and replay directly after restart. The state version check also
  hard-rejected any file whose version was not the current constant, which would have
  stranded existing version 1 files; version 1 is now accepted and normalised.
- **Evidence.** `packages/node/test/workbench-persistence.test.ts` grows from 6 to 7 tests:
  schema version 2 writing, version 1 migration, strict corruption matrices for tenant
  views and result sets (type, duplicate, cap, column, row-object and finite-number
  cases), layout round trip, restart without re-posting with data and replay assertions,
  and persistence-disabled/write-failure retention. Verified by 576 real tests, 116 source
  files at or above 95 percent in all four dimensions (100 at 100 percent;
  `workbench/state.ts` and `workbench/service.ts` 100 percent), lint clean across 232
  modules, the layout gate (11 documented packages, 0 known deviations) and the
  documentation gate. Cost is CNY 0.
- **Honest gaps.** No cross-process file lock for two servers sharing one data directory;
  persisted result sets are snapshots taken at compile time and are not re-queried on
  restore; view deletion and result-cache eviction are still implicit.

## D-N9d corrections (Workbench reference page embedded AG-UI stream client)

- **Modules.** `packages/extensions/workbench/ui/index.html`, `app.mjs` and `style.css`
  add the Event stream panel; `packages/node/test/workbench-browser.test.ts` adds the
  browser evidence.
- **Behavior.** The reference page opens `GET /workbench/stream?viewId=...` with the
  `x-nova-tenant` header, parses SSE frames into `{id, name, data}` records, renders each
  event as a list item carrying `data-event-type`, its sequence and a human-readable
  summary, concatenates `TEXT_MESSAGE_CONTENT.delta` into the transcript paragraph, and
  remembers the last seen id so "Resume from last event" repeats the request with
  `Last-Event-ID` and reports whether new events arrived. Empty and unknown view ids show
  `E_VIEW_BAD_INPUT` and `E_VIEW_NOT_FOUND` in an alert while clearing the list, transcript
  and resume button; an in-flight request is aborted when a new one starts.
- **Defect corrected during the iteration.** Earlier reference-page tests were run without
  `--conditions=development`, so module resolution loaded stale `dist/` JavaScript whose
  `../ui/` assets path does not exist and every asset route answered `500 E_INTERNAL`; the
  documented test command sets `--conditions=development`. The initial assertion expected
  an unnegotiated `chart-board` renderer while the server stream names the negotiated
  `chart-server`, and the test now asserts the server-selected renderer text.
- **Evidence.** `workbench-browser.test.ts` grows from 3 to 4 tests: empty submission error,
  eight-event stream order and transcript, stream resume with `last-event-id: 8`, zero
  axe-core violations at desktop and 420×900 mobile widths, and `E_VIEW_NOT_FOUND` for a
  missing view with no page errors. Verified by 577 real tests, 116 source files at or above
  95 percent in all four dimensions (100 at 100 percent), lint clean across 232 modules,
  the layout gate (11 documented packages, 0 known deviations) and the documentation gate.
  Cost is CNY 0.
- **Honest gaps.** Transcript export to a file is still design-only; the browser client
  performs one-shot requests and explicit resume rather than an automatic reconnecting SSE
  subscription.

## D-N9e corrections (Workbench view deletion, cache eviction, state lock)

- **Modules.** `packages/extensions/workbench/src/{gateway.ts,service.ts,state.ts,errors.ts}`
  and `packages/node/src/errors.ts`; evidence in `packages/node/test/workbench.test.ts`,
  `workbench-http.test.ts` and `workbench-persistence.test.ts`.
- **Behavior.** `DELETE /workbench/views/{viewId}` removes a stored descriptor, rejects
  unknown views with 404 `E_VIEW_NOT_FOUND` and query strings with 400, and returns
  `{removed, evictedQueryRefs}`: a `queryRef` found anywhere in the deleted payload is
  evicted from the tenant cache only when no surviving view (layouts embed panel descriptors
  and are scanned recursively) still references it. `DELETE /workbench/data/{queryRef}`
  explicitly evicts one cached result set and returns `{evicted, rows}` or 404 `E_NOT_FOUND`.
  `WorkbenchStateStore` now takes an exclusive lock file (`workbench-state.json.lock`,
  pid and timestamp) around the temporary-file write and rename, waits up to a bounded
  timeout and answers 409 `E_WORKBENCH_STATE_LOCKED` while another process holds a fresh
  lock, reclaims locks older than the stale window or carrying malformed/non-finite
  payloads, and always releases the lock. The new error code is registered in the node
  catalog so structured cross-package recognition keeps working.
- **Defects corrected during the iteration.** The first cross-process lock test failed
  because extension errors are only recognised by the node `NovaError` through the
  structured code catalogue; adding `E_WORKBENCH_STATE_LOCKED` to both catalogues fixed
  the five-point structured recognition. The lock-holding child left its lock file behind
  on `SIGTERM`, so the test child now unlinks the lock on termination.
- **Evidence.** Three new tests: service deletion/eviction branch matrix (shared nested
  reference, non-string `queryRef`, uncached ref, absent data table), HTTP delete routes
  with a layout preserving a shared cache entry until the layout is deleted, and a real
  second process holding the lock until killed followed by stale/malformed lock reclamation
  and long-path/parent-file persistence failures. Verified by 580 real tests, 116 source
  files at or above 95 percent in all four dimensions (99 at 100 percent), lint clean
  across 232 modules, the layout gate (11 documented packages, 0 known deviations) and the
  documentation gate. Cost is CNY 0.
- **Honest gaps.** The lock serializes writes but does not merge separate processes'
  in-memory tenants (last writer replaces the file); transcript export to a file, automatic
  reconnecting subscriptions, real OpenUI host rendering end-to-end, real control-plane
  action execution and table column widths/server-side sorting remain open.

## D-N9f corrections (Workbench transcript export and stream reconnection)

- **Modules.** `packages/extensions/workbench/src/{agui.ts,service.ts,gateway.ts}` and
  `packages/extensions/workbench/ui/{index.html,app.mjs}`; evidence in
  `packages/node/test/workbench-session.test.ts`, `workbench.test.ts`,
  `workbench-http.test.ts` and `workbench-browser.test.ts`.
- **Behavior.** `summarizeAgUiEvent` gives a deterministic one-line summary per AG-UI event
  type, and `formatTranscriptText` renders a Markdown transcript (view header, event table
  with pipe-escaped summaries, then concatenated `TEXT_MESSAGE_CONTENT.delta` text).
  `GET /workbench/transcript?viewId=...` answers `text/markdown; charset=utf-8` with
  `cache-control: no-store` and an attachment filename whose view id is sanitized to
  `[A-Za-z0-9._-]`, records a `view.transcript` audit entry, and replay recomputes the same
  transcript so drift detection still applies. The reference page adds an Export transcript
  button that fetches the endpoint with the tenant header and saves a download, and retries
  failed stream requests up to three attempts (25 ms then 50 ms backoff), sending
  `Last-Event-ID` once an event id has been seen and reporting retry counts in
  `data-reconnects`.
- **Evidence.** All-event-type summary and transcript branch matrix; audited service
  transcript with replay alongside a stream entry; HTTP gateway transcript assertions
  including filename sanitization for a colon-bearing view id and the 422/404/400 error
  paths; a headless Chromium test that aborts the first stream request, asserts the retry
  status and reconnects attribute, downloads the transcript through the browser and checks
  its bytes, then asserts three failed attempts surface an error with no events or export
  button. Verified by 583 real tests, 116 source files at or above 95 percent in all four
  dimensions (99 at 100 percent), lint clean across 232 modules, the layout gate (11
  documented packages, 0 known deviations) and the documentation gate. Cost is CNY 0.
- **Honest gaps.** Reconnection is bounded per request and the stream is still a finite
  compiled-view stream, so a long-lived incremental subscription, real OpenUI host rendering
  end-to-end, real control-plane action execution and table column widths/server-side
  sorting remain open.

## D-N9g corrections (Workbench table column widths and server-side sorting)

- **Modules.** `packages/specs/src/core/workbench.ts` (`DataSortRequest`, `DataSort`),
  `packages/extensions/workbench/src/{sort.ts,service.ts,gateway.ts,errors.ts,index.ts}`,
  `packages/node/src/errors.ts`, and
  `packages/extensions/workbench/ui/{renderers.mjs,app.mjs,style.css}`; evidence in
  `packages/node/test/workbench.test.ts`, `workbench-http.test.ts` and
  `workbench-browser.test.ts`.
- **Behavior.** `GET /workbench/data/{queryRef}` accepts optional `sort` and `order`
  (`asc` or `desc`, default `asc`). The read returns a deterministically ordered copy of the
  cached rows and leaves the cache untouched: numbers compare numerically, other values by
  their textual form, missing values (`null`/absent) always sort last and ties keep their
  original relative order, matching the browser comparator; the resolved ordering is echoed
  as `sort: {column, order}`. Malformed requests (an `order` without `sort`, an empty
  `sort`, an unknown `order` value) answer 409 `E_DATA_SORT_MALFORMED` and a column absent
  from the result set answers 409 `E_DATA_SORT_UNKNOWN_COLUMN`; both codes are registered in
  the workbench and node catalogues so structured cross-package recognition keeps working.
  The browser `table-board` renderer validates `payload.columnWidths` (an object mapping
  listed columns to integer pixel widths between 32 and 1200; malformed maps, unknown
  columns and out-of-range values fail closed with `E_UI_BAD_COLUMN_WIDTHS`), renders a
  fixed-layout `colgroup`, exposes the starting width as `data-width` on the header and
  `aria-valuenow` on an accessible vertical separator (`role="separator"`), and resizes a
  column by pointer drag or `ArrowLeft`/`ArrowRight` (16 px steps, clamped to the same
  bounds, session-only and never written to the descriptor). With `payload.serverSort: true`
  (a boolean, otherwise `E_UI_BAD_SERVER_SORT`), header clicks delegate to the runtime row
  loader, request `GET /workbench/data/{queryRef}?sort=<column>&order=<asc|desc>`, render
  the returned rows, echo the ordering in `data-sort-column`/`data-sort-order`, reset to the
  first page, restore the original rows on the third click and report failures in a
  `role="alert"` message while keeping the previous ordering.
- **Defects corrected during the iteration.** The `serverSort` guard that requires a
  `queryRef` payload field is unreachable on the server path because `table-board`
  negotiation already requires `queryRef` (`E_DESCRIPTOR_SCHEMA_MISMATCH`); the browser test
  asserts the descriptor-level refusal instead of inventing a renderer path that cannot
  exist. The first drag test moved the mouse to a point below the default 1280x720 viewport,
  so no pointer event hit the separator; the test now scrolls the handle into view before
  computing pointer coordinates.
- **Evidence.** Service-level sort matrix (query parsing, column validation, numeric,
  textual, object, missing-value and stability orderings, cache immutability), HTTP gateway
  assertions for `sort`/`order` success and the four refusal paths, and a headless Chromium
  test covering resizable columns (drag and keyboard), delegated server sorting requests,
  reset to original rows, viewport overflow and axe-core at desktop and 420x900 mobile
  viewports, plus the failing sort alert path. Verified by 585 real tests, 117 source files
  at or above 95 percent in all four dimensions (99 at 100 percent), lint clean across 233
  modules, the layout gate (11 documented packages, 0 known deviations) and the
  documentation gate. Cost is CNY 0.
- **Honest gaps.** Column widths and drag resizing are browser session state and are not
  persisted; server sorting covers the cached snapshot (no re-execution against the store),
  and a long-lived incremental subscription, real OpenUI host rendering end-to-end,
  real control-plane action execution and multi-process state merging remain open.

## D-N9h corrections (benchmark provider 429 retry hardening and pacing)

- **Modules.** New `.github/scripts/retry_policy.py` and `.github/scripts/test_retry_policy.py`;
  rewritten `.github/scripts/check_embedding.py` and `.github/scripts/run_benchmark.py`;
  updated `.github/workflows/ci.yml` (`py_compile` includes the new scripts) and
  `.github/workflows/sota-benchmarks.yml` (bounded retry/pacing environment);
  `packages/node/test/benchmark-scripts.test.ts` and the rate-limit section of
  `docs/benchmarks/evaluation-protocol.md`.
- **Behavior.** `RetryPolicy` bounds attempts (`max_attempts`, default 5), exponential
  base/cap, wall-clock retry budget, per-attempt timeout and minimum request interval.
  `parse_retry_after` accepts delta-seconds (clamped at zero) or an HTTP date relative to
  a supplied clock and rejects NaN/infinite/malformed values. `backoff_seconds` honors
  `Retry-After` when present and otherwise uses capped exponential backoff with
  decorrelated full jitter in `[raw/2, raw]`. `RequestPacer` enforces the minimum interval
  on a monotonic clock, and `request_with_retry` retries HTTP 429/500/502/503/504 and
  transport failures up to the attempt limit and inside the wall-clock budget before
  raising `ProviderFailure` with attempts, status, retry-after hints, detail and a
  `rate_limited` flag. Persistent 429 responses are reported as `rate_limited` (embedding
  exit 1 with attempts/status/retry-after; benchmark exit 4 and a partial report), never
  as `quota_exhausted` or a balance/top-up diagnosis. Benchmark reports add
  `request_attempts` and the effective `retry_policy`; budget stops exit 3; API keys never
  appear in reports, summaries or stderr.
- **Defects corrected during the iteration.** The previous benchmark runner used a fixed
  `2*(attempt+1)` sleep with no `Retry-After`, jitter, pacing or wall-clock budget, and the
  embedding probe had no retry at all while recording HTTP 429 as a degraded
  quota-exhausted result. Both now share one bounded policy, and a stale duplicated
  return/dead assignment in the rewritten scripts was removed. The document wording that
  treated a 429 as evidence of an exhausted balance was retracted.
- **Evidence.** 11 deterministic Python unit tests in `test_retry_policy.py` (injected
  opener/clock/sleep/rng: policy validation, `Retry-After` seconds and HTTP dates,
  jitter bounds, pacer spacing, 429+500 retry success, persistent 429 `rate_limited`,
  non-retriable 4xx, budget stop before sleeping, transport-failure retry) run via a
  subprocess from `benchmark-scripts.test.ts`, alongside 4 real local-HTTP Node tests
  (embedding 429/429/200 -> attempts 3 and dimension/cost, persistent 429 report without
  quota wording, benchmark 429 retry success with `request_attempts=3`, persistent 429
  exit 4 and budget stop exit 3, no API key in reports). Verified by 591 real tests, 117
  source files at or above 95 percent in all four dimensions (99 at 100 percent), lint
  clean across 235 modules, the layout gate (11 documented packages, 0 known deviations)
  and the documentation gate. Cost is CNY 0.

## D-N9i corrections (Workbench long-lived incremental subscription)

- **Modules.** `packages/extensions/workbench/src/{service.ts,gateway.ts}` and
  `packages/node/test/workbench-follow.test.ts`.
- **Behavior.** `GET /workbench/stream?viewId=...&follow=true&maxEvents=&timeoutMs=`
  opens a long-lived SSE subscription. The response starts with the seven open view
  snapshot events (`RUN_STARTED`, `STEP_STARTED`, `STATE_SNAPSHOT`, text start/content/end,
  `STEP_FINISHED`), resumed after `Last-Event-ID` when supplied, and then emits one
  `CUSTOM workbench.link` event for each tenant link publish
  (`{kind: "publish", channel, value, linkSeq, delivered, skipped, errors}`) or epoch
  rebase (`{kind: "rebase", from, epoch, cleared, linkSeq}`). Subscriptions are scoped by
  tenant; `maxEvents` (1-100, default 10) and `timeoutMs` (1-120000, default 30000) bound
  the lifetime. Reaching the limit, timing out, deleting the view or calling the returned
  close handle writes `RUN_FINISHED` and ends the stream; a client disconnect removes the
  subscriber without a finish frame; closing is idempotent. Invalid `follow`, limits
  without `follow=true`, non-integer or out-of-range limits answer 422
  `E_VIEW_BAD_INPUT`; missing views (404), non-SSE negotiation (409) and invalid resume
  markers (409) fail before headers are written because the gateway writes the response
  head lazily on the first frame. Each subscription audits `view.subscribe` with the
  initial open-stream digest and replay recomputes it.
- **Defects corrected during the iteration.** Writing the SSE response headers before
  validating the view/transport would have turned a validation failure into a
  headers-already-sent crash; the gateway now opens the response lazily on the first
  sink write. A mapping-table view was initially used as the second view in the
  service test and correctly failed closed with `E_NO_RENDERER`; the test now compiles a
  second chart view.
- **Evidence.** Two new tests: a service-level lifecycle test (missing view, non-SSE
  negotiation, invalid resume marker, initial 7 events, tenant isolation, publish/rebase
  payloads, maxEvents close, hidden publish after close, idempotent explicit close,
  timeout close, client disconnect, resume from `Last-Event-ID`, deletion of a view
  closing its subscribers while an unrelated view stays open, `view.subscribe` audit and
  replay) and a real `createNovaServer` HTTP test using fetch streaming (initial frames,
  `POST /workbench/link` publish and rebase delivered live, maxEvents end with
  `RUN_FINISHED`, timeout + `Last-Event-ID` resume, client cancel, audit/replay and the
  422/404/409 error matrix). Verified by 591 real tests, 117 source files at or above 95
  percent in all four dimensions (99 at 100 percent; workbench `service.ts` and
  `gateway.ts` 100 percent), lint clean across 235 modules, the layout gate (11
  documented packages, 0 known deviations) and the documentation gate. Cost is CNY 0.
- **Honest gaps.** The subscription is a tenant-scoped link feed (events are not filtered
  per view), there is no multi-process subscriber merge, and real OpenUI host rendering
  end-to-end and real control-plane action execution remain open.

## D-N9j corrections (Workbench control-plane action execution)

- **Modules.** `packages/specs/src/core/workbench.ts` (`ActionExecutionResult`,
  `ActionDispatchResult.execution`, exported from the package index);
  `packages/extensions/workbench/src/{actions.ts,service.ts,gateway.ts,errors.ts}`;
  `packages/node/src/{errors.ts,http/control-plane.ts,http/server.ts}`; new tests
  `packages/node/test/workbench-action-execute.test.ts` and
  `packages/node/test/control-plane.test.ts`; updated
  `packages/node/test/workbench-control-http.test.ts`.
- **Behavior.** `forwardRequest` derives the whitelisted target and returns its request body
  with the path-addressing field (`candidateId`/`model`) removed. The gateway registers a
  `controlPlane` port on `WorkbenchService` when the host exposes `invoke`;
  `executeAction` calls the port and records one `action.dispatch` audit entry after the
  call succeeds (the recorded digest stays `{accepted, actionId}` so replay stays
  deterministic), while `dispatchAction` retains the planning-only synchronous contract.
  `POST /workbench/actions` answers `200` with `forwarded` and `execution: {status,
  results}` (results omitted when the target returns none). The node host implements
  `invoke` through `resolveControlPlaneRoute` and `executeControlPlaneRoute`, which reuse
  the host router, build a request context from the caller's tenant/principal/headers and
  answer `404 E_ACTION_TARGET_UNAVAILABLE` when the path is unregistered or the method does
  not match. Consequently `rebind` really executes `/ontology/grounding/{model}/rebind`
  (rebound locations persist and are visible on `GET /ontology/grounding/{model}`);
  `approve`/`reject`/`edit` refuse with `E_ACTION_TARGET_UNAVAILABLE` because the candidate
  review target is not registered, and control-plane validation errors
  (`E_NOT_FOUND`, `E_ONTOLOGY_BAD_QUERY`) propagate as problem+json. Refused or failed
  actions write no accepted audit entry.
- **Defects corrected during the iteration.** The first execution attempt forwarded the raw
  action payload including `model` to the control-plane handler, which rejected the unknown
  body field with `400`; `forwardRequest` now strips addressing fields. Branch coverage in
  `gateway.ts` and `node/http/server.ts` dropped below 100 percent because the
  `headers ?? {}` fallback and the `'allowed' in matched` route guard were unreachable;
  the fallback moved into `WorkbenchActionExecutionRequest` (headers are always present)
  and the router guard was extracted to `node/http/control-plane.ts` with dedicated unit
  tests.
- **Evidence.** `workbench-action-execute.test.ts` (2 tests: `forwardRequest` matrix and
  `executeAction` with an injected port covering success, headers/principal propagation,
  no-target actions, control-plane failure propagation, missing/unknown actions, a
  results-less reply, a configured-but-absent control plane, and
  `E_ACTION_FORWARDING_DISABLED`), `control-plane.test.ts` (2 tests: route resolution for
  matched, mismatched-method and missing paths; handler awaiting and results omission),
  and the rewritten HTTP test (approve -> 404 `E_ACTION_TARGET_UNAVAILABLE` with no audit
  entry, rebind executing the real grounding route and persisting the rebound location,
  a payload without `model` skipping execution, missing model -> 404, empty `prefixMap`
  -> 422, drilldown without a target, audit counts and replay, parameter validation).
  Verified by 595 real tests, 118 source files at or above 95 percent in all four
  dimensions (99 at 100 percent; workbench `service.ts`/`gateway.ts` and
  `node/http/control-plane.ts` at 100 percent), lint clean across 238 modules, the layout
  gate (11 documented packages, 0 known deviations) and the documentation gate. Cost is
  CNY 0.
- **Honest gaps.** The ontology candidate review control-plane route was not implemented by
  D-N9j, so `approve`/`reject`/`edit` failed closed; D-N9k registers the review route and
  makes those actions execute. Internal control-plane invocations reuse the caller's
  tenant-scoped tables without re-running `dataPlaneOperation` authorization (none of the
  current whitelisted targets are mapped to a data-plane operation); real OpenUI host
  rendering and multi-process state merging remain open.

## D-N9k corrections (Ontology learning control plane and candidate review)

- **Modules.** `packages/specs/src/core/config.ts` (`OntologyLearningConfig` under
  `OntologyConfig.learning`, exported from the specs index); `packages/node/src/config.ts`
  (closed `ontology.learning.*` parsing and freezing); `packages/node/src/errors.ts`
  (`E_ONTOLOGY_LEARNING_DISABLED` 404, `E_CANDIDATE_NOT_FOUND` 404);
  `packages/node/src/ontology/learning/{axioms.ts,learner.ts,candidates.ts,index.ts}`;
  `packages/node/src/ontology/index.ts`; `packages/node/src/service/ontology-learning.ts`;
  `packages/node/src/http/server.ts` (six routes);
  `packages/extensions/workbench/src/actions.ts` (review actions write the action id as the
  authoritative `decision`); tests
  `packages/node/test/{ontology-learning-units.test.ts,ontology-learning-service.test.ts,ontology-learning-http.test.ts}`
  and updated `config.test.ts`, `workbench-action-execute.test.ts` and
  `workbench-control-http.test.ts`.
- **Behavior.** Learning is deterministic and model-free: `axioms.ts` parses closed
  `class`/`property`/`term` axioms with provenance (`property` requires a table, duplicate
  IRIs answer `409 E_LEARNING_DUPLICATE_ENTITY`), `learner.ts` extracts and folds n-gram
  term axioms (`stopwords`, `minCount`, `maxWords`, `minCohesion`) and composes a candidate
  from the requested tables only (coverage rounded to four decimals, missing tables
  reported), and `candidates.ts` owns the candidate record shapes, SHA-256 `sha256:<hex>`
  digest, deterministic `cand-<12hex>` id, `ZERO_LEARNING_STATS` (`llmCalls: 0`) and the
  review state machine. `OntologyLearningService` accepts a validated learn request with an
  optional 1..128 character `Idempotency-Key` (same digest replays the same job with
  `duplicate: true`; different digest `409 E_IDEMPOTENCY_CONFLICT`), returns `202` with
  `{jobId, state}` and `Location: /ontology/jobs/{jobId}`, completes the job on a queued
  microtask (`RUNNING -> SUCCEEDED`, or `FAILED` with `{code, detail}`; non-Nova errors
  normalise to `E_INTERNAL`), creates `novadb_learning_candidates` on first completion and
  persists the candidate. `GET /ontology/jobs/{jobId}`, `GET /ontology/candidates`
  (`cursor`/`limit` over ordinals), `GET /ontology/candidates/{id}`,
  `POST /ontology/candidates/{id}/review` and `GET /ontology/candidates/{id}/stream` expose
  the plane. Review accepts `IN_REVIEW` only: `approve` stores `APPROVED`/`provisional:
  false` with epoch equal to the tenant approved count plus one; `reject` stores `REJECTED`;
  `edit` requires `editedAxioms`, writes a new `IN_REVIEW` candidate and marks the old one
  `SUPERSEDED` through one `batchWrite` with `VERSION_EQ`/`NOT_EXISTS` conditions while
  `approve`/`reject` use `putItem` `ifMatch`; conditional-check failures map to
  `409 E_HITL_ILLEGAL_TRANSITION`. The candidate stream emits seven dense AG-UI events
  (`RUN_STARTED`, `STEP_STARTED learning`, one `connector.pull` tool-call pair per learned
  table, `STEP_FINISHED learning`, `STATE_SNAPSHOT`, `CUSTOM on_interrupt`) as SSE frames.
  Workbench `approve`/`reject`/`edit` actions now inject their action id as `decision`, so
  the D-N9j control-plane execution reviews the candidate for real. Learning is disabled by
  default (`ontology.learning.enabled: false`): every route answers
  `404 E_ONTOLOGY_LEARNING_DISABLED` until enabled.
- **Defects corrected during the iteration.** `composeCandidate` initially let learned
  tables that were not requested leak into the composed axioms and coverage; it now filters
  learned samples to the requested set (unit evidence asserts the stray table is excluded,
  coverage 0.6667 and `missingTables: ["t"]`). `extractTermAxioms` had an unreachable
  `shorter.length > longer.length` guard in `containsSequence` and an unreachable
  `rarest === 0` branch; the guard was removed and the unigram/multi-word passes were merged
  into one loop, with a folding test (`["a b c","x y"]`) covering the longest-match fold.
  Review concurrency failures from the engine (`E_CONDITIONAL_CHECK_FAILED`,
  `E_PRECONDITION_FAILED`) were initially unwrapped; they now map to
  `409 E_HITL_ILLEGAL_TRANSITION`.
- **Honest gaps.** Learning jobs and idempotency keys are process-local (not durable across
  restarts or shared across processes); candidate listing scans the tenant candidate table
  without a secondary index; `maxRepair` is accepted and recorded in job parameters but no
  automatic re-proposal loop is wired; the candidate stream is a replayed snapshot rather
  than a live subscription; `POST /ontology/runs/{runId}/resume` and `POST /ontology/ground`
  remain unrouted; `E_LEARNING_DANGLING_REFERENCE`,
  `E_ONTOLOGY_UNKNOWN_PROJECTION`, `E_MAPPING_BASE_MISMATCH` and
  `E_MAPPING_TYPE_INCOMPATIBLE` remain unemitted by any handler.
- **Evidence.** 15 new tests: `ontology-learning-units.test.ts` (7 tests over
  tokenisation, field/string collection and IRI encoding; `parseLearnRequest` matrix;
  `parseAxioms`/`parseReviewRequest` closed sets and error matrix; `composeCandidate` and
  `extractTermAxioms` boundaries, folding and filtering; candidate records, digests and
  review transitions; AG-UI sequence and SSE frames with plain-text sequences),
  `ontology-learning-service.test.ts` (6 tests over disabled fail-closed routes, job
  lifecycle and candidate persistence, idempotent replay/conflict and tenant isolation,
  cursor paging across engine scans, approve/reject/edit with epoch accumulation and
  concurrency-conflict mapping, and completion-failure `FAILED` jobs), and
  `ontology-learning-http.test.ts` (2 real HTTP tests over the six routes, the duplicate
  key `checks.idempotentDuplicate` envelope, SSE frame sequence, review state machine,
  Workbench action execution with audit subject `approve`, tenant isolation, error matrix
  and disabled routes), plus the updated config and Workbench action tests. Verified by
  610 real tests, 123 source files at or above 95 percent in all four dimensions (104 at
  100 percent; `ontology/learning/{axioms,candidates,index,learner}.ts` and
  `service/ontology-learning.ts` at 100 percent in all four dimensions, worst file 96.25
  percent branches), lint clean across 246 modules, the layout gate (11 documented packages,
  0 known deviations) and the documentation gate. Cost is CNY 0.

## D-N9l corrections (Ontology grounding jobs and HITL resume)

- **Modules.** `packages/node/src/ontology/learning/grounding.ts` (`parseGroundRequest`,
  `composeGroundingDocument`, `groundingLocation`, `GROUND_COMPILERS`);
  `packages/node/src/ontology/learning/candidates.ts` (`parseResumeRequest`,
  `resumeStreamEvents`, `learningRunId`, `candidateInterruptId`, `formatAgUiStream`, and
  `on_interrupt` now carries `runId` and `interruptId`); `packages/node/src/ontology/
  grounding/model.ts` exports `GROUNDING_MODEL_TABLE` (shared with `http/server.ts`);
  `packages/node/src/service/ontology-learning.ts` adds `ground`, `resume`, paginated
  table listing and row scanning; `packages/node/src/errors.ts` adds
  `E_GROUNDING_MODEL_EXISTS` (409) and `E_INTERRUPT_UNKNOWN` (404);
  `packages/node/src/http/server.ts` registers `POST /ontology/ground` and
  `POST /ontology/runs/{runId}/resume`; tests
  `packages/node/test/ontology-learning-grounding.test.ts` and added cases in
  `ontology-learning-units.test.ts` and `ontology-learning-http.test.ts`.
- **Behavior.** `POST /ontology/ground` validates the closed body `{ontologyRef,
  connectorId, model?, compiler?, metrics?}`, requires an `APPROVED` candidate (other
  states answer `409 E_HITL_ILLEGAL_TRANSITION`), defaults `model` to the candidate id,
  closes `compiler` to `ossie`, accepts unique `{name, expression, grain?}` metrics,
  refuses existing models with `409 E_GROUNDING_MODEL_EXISTS` and answers `202` with
  `{jobId, state}` plus `Location: /ontology/jobs/{jobId}`. The `ONTOLOGY_GROUND` job
  scans learned tables across scan cursors, infers column names and JSON types (mixed
  columns join sorted names with `|`), copies the primary key (partition key plus optional
  sort key), sets locations to `novadb://<connectorId>/<table>`, composes terms from
  candidate axioms (bound and unbound `property` terms, `class` and `term` axioms as
  unbound `class` terms) and persists the document in `novadb_grounding_models` after
  `compileModel`; compiler rejections stay on the stored model and are returned with
  `GET /ontology/grounding/{model}`. `POST /ontology/runs/{runId}/resume` validates
  `interruptId` against `int-{candidateId}` for `learn-{candidateId}` runs, applies the
  review state machine (`approve`/`reject`/`edit`), answers `404 E_INTERRUPT_UNKNOWN` for
  unknown runs, candidates or interrupts, `409 E_HITL_ILLEGAL_TRANSITION` when the
  candidate is no longer in review, and streams six dense SSE frames (`RUN_STARTED`,
  `CUSTOM on_interrupt_resolved`, `STEP_STARTED hitl`, `STATE_DELTA` replacing
  `/reviewState` and `/epoch`, `STEP_FINISHED hitl`, `RUN_FINISHED`).
- **Defects corrected during the iteration.** Tenant table listing in the learning service
  previously read only the first `limits.maxPageSize` page, so tenants with more tables
  (including the candidate table) were missed; `#tableNames` now paginates across table
  cursors and `#scanRows` paginates scan cursors for both learning samples and grounding
  samples. Grounding table creation and model lookup share `GROUNDING_MODEL_TABLE` from
  the grounding module instead of duplicating the literal in the HTTP server.
- **Honest gaps.** Grounding jobs, resume interrupts and learning jobs share the same
  process-local job registry (not durable or shared across processes); candidate and model
  tables depend on deterministic names (`model` defaults to the candidate id) with no
  secondary index for listing; compiler support is limited to `ossie`; foreign keys are
  not inferred from dynamic tables; `POST /ontology/ground` has no `Idempotency-Key`;
  grounding datasets expose connector binding as a URI prefix rather than resolved
  connector metadata; the HITL interrupt is one per candidate and cannot be addressed
  independently of the review state machine.
- **Evidence.** 9 new tests: added `parseGroundRequest` matrix, `composeGroundingDocument`
  inference and term mapping, `parseResumeRequest`, `resumeStreamEvents` and helper tests
  in `ontology-learning-units.test.ts`; four new tests in
  `ontology-learning-grounding.test.ts` cover disabled routes, grounding validation and
  persisted compiled models (including rejections for missing columns and tables),
  approve/reject/edit resume streams with tenant isolation, and paginated table/row scans
  plus job failure and retry; `ontology-learning-http.test.ts` adds one real HTTP test over
  ground, rebound model reads, conflict/validation errors, candidate stream interrupt
  advertisement, resume SSE frames and error matrix, and extends the disabled-route test.
  Verified by 619 real tests, 124 source files at or above 95 percent in all four
  coverage dimensions (104 at 100 percent; `ontology/learning/{axioms,grounding,index,
  learner}.ts` and `service/ontology-learning.ts` at 100 percent in all four dimensions,
  worst file 96.25 percent branches), lint clean across 248 modules, the layout gate
  (11 documented packages, 0 known deviations) and the documentation gate. Cost is CNY 0.

## Remaining remediation sequence

1. **P0 package and base-dependency restoration — DONE (D-N8b).** Workspace packages exist,
   base packages are npm dependencies with real runtime imports, node no longer exports the
   upper runtimes, and the one-way chain is enforced by tests.
2. **P0 cluster runtime replacement and shared commit chain — DONE (D-N8c and D-N8h).**
   Consensus, storage, transport bridging, snapshots and fencing run on
   `@agentix-e/db-cluster@3.2.0` primitives, and consensus groups now embed the same
   deterministic table, item, view, job and tenancy engine data plane used by
   `@agentix-e/novadb-node`: engine records travel through the group Raft log, snapshots and
   replica digest alongside KV commands. Exposing the cluster HTTP gateway routes for those
   engine surfaces is tracked in the P1 protocol-surface item below, not as a commit-chain
   gap; D-N8i closed the core table, item, view, job, manifest and tenant HTTP routes and
   D-N8j closes queries, read barriers, transactions, job cancellation and the tenancy
   administration routes.
3. **P0 federation contract replacement — DONE (D-N8d, D-N8e, D-N8f and D-N8g).**
   Symmetric `active-active`/`primary-standby` topologies, HLC stamps and restorable HLC
   clock, immutable reference envelopes, dual deduplication on `(origin, group, lsn)`
   positions, per-group key watermarks and `(dc, uri, watermark)` CDC watermarks with
   digest tie-break, durable outbox and inbox v2, relay suppression, bounded anti-entropy
   repair, read-only standby watermark subscriptions over the peer-originated
   `exportedIndex` stream, `FANOUT_SUM_REJECTED` refusal of `SUM` over `SERVICE` fan-out
   rows, mTLS peer transport over the base `TcpSecureTransport`, independent per-DC
   three-replica Raft group sets with gateway federation and multi-process peer-loss,
   dead-letter and retry-recovery evidence are implemented and tested.
4. **P1 transport and topology evidence.** Cluster consensus transport mTLS and runtime
   credential rotation with revocation lists are DONE in D-N11a and D-N11b; federation
   peer mTLS is DONE in D-N8f and its runtime credential rotation in D-N11c; HTTP gateway
   TLS with optional client certificates is DONE in D-N11d; long-running
   public nemesis/Jepsen-style partition-heal reports and cross-DC latency/throughput
   measurements per the evaluation protocol remain open.
5. **P0 package layout remediation — DONE (D-N8l, D-N8m, D-N8n, D-N8o).**
   The kernel ontology projection is a node-local module with two worker bins and is gated
   by `scripts/layout-gate.mjs`. D-N8m moved the Workbench backend and browser assets into
   `packages/extensions/workbench` (one `workbench-gateway` bin, `./ui` exports) and the AI
   provider plane into `packages/extensions/ai` (five capability bits, empty runtime
   dependency closure), removed all 27 Workbench and 8 AI routes, the UI assets and the
   nl2charts dependencies from `packages/node`, and added the `extensions` capability
   switches. D-N8n created the Monitor, AWS, GCP, MQS and Virtualization packages with their
   initial control-plane slices and switches. D-N8o implemented
   `packages/node/src/ontology/grounding` and deleted the last ledger entry, leaving the
   ledger empty (11 documented packages, 0 known deviations).
6. **P1 remaining protocol surfaces.** Cross-group atomic coordinator, OWL 2 DL offline
   classification and frozen entailment sets, remaining PostgreSQL wire features and the
   remaining extension surfaces listed in the README status table are still open; the
   cluster engine HTTP routes were completed by D-N8i and D-N8j, the SQS-compatible MQS
   protocol surface by D-N8q, and the shared queue store, Pub/Sub subscription control REST,
   seek and snapshot persistence by D-N8r, the virtualization extension was relocated to
   `packages/extensions/dvs` as `@agentix-e/novadb-extension-dvs` by D-N8s, and SQS queue
   permissions (`AddPermission`/`RemovePermission`, the `Policy` attribute and Query
   permission parameter mapping) by D-N8t, the Kafka non-flexible binary wire with
   TLS 1.3 mTLS and SASL PLAIN by D-N8u, and the MQS governance plane with per-request
   authorization on Pub/Sub, SQS and Kafka by D-N8v and D-N8w, the long-polling SQS
   receive and per-topic Metadata error codes by D-N8x, queue resource policy upload
   with cross-account evaluation by D-N8y, resource policy `Condition` operators plus
   `NotPrincipal`/`NotAction` by D-N8z, and the queue URL URN contract, condition set
   modifiers (`ForAnyValue:`/`ForAllValues:`/`IfExists`) plus HTTP request context keys by
   D-N9a, Kafka magic-2 record batches, gzip/zstd compression and multi-version
   Metadata/Produce/Fetch/ListOffsets framing with bounded long polling by D-N9b, and
   Workbench view and result-set persistence on state schema version 2 by D-N9c, the
   Workbench reference page embedded AG-UI stream client by D-N9d, Workbench view
   deletion, cache eviction and cross-process state file locking by D-N9e, and Workbench
   transcript export with bounded stream reconnection by D-N9f, table column widths with
   server-side sorting by D-N9g, benchmark provider retry hardening by D-N9h, long-lived
   incremental subscriptions by D-N9i, Workbench control-plane action execution by D-N9j,
   the ontology learning control plane with candidate review by D-N9k, ontology
   grounding jobs with HITL resume by D-N9l, and durable control-plane jobs with grounding
   idempotency by D-N9m, the embedding-backed semantic response cache for
   non-streaming chat with restart persistence and usage reporting by D-N9n, its
   streaming replay/collection support by D-N9o, and Workbench multi-process state
   merging under the write lock by D-N9p (WAL integration/CDC, transactions, consumer
   groups, snappy/lz4, service-supplied condition keys, cross-process shared learning
   claims, pair ablation against real external LLM endpoints, official framework
   component renderers and richer grounding compilers remain open).

## D-N9p corrections (Workbench multi-process state merge)

- **Gap.** D-N9e serialized whole-file writes with an exclusive lock file, but each writer
  still replaced the file with its own in-memory snapshot, so two live processes sharing
  one data directory lost each other's views, result sets, link publishes and audit
  entries; an audit-disabled process even wiped a persisted audit chain.
- **Implementation.** `WorkbenchStateStore.save(state, merge?)` now reads and validates
  the persisted document while holding the lock and passes it to the merge callback,
  returning the persisted state; corrupt current files fail with
  `E_WORKBENCH_STATE_CORRUPT` without being overwritten. `WorkbenchService` records
  pending link operations (publish/rebase), view and result-set sets/deletes and audit
  appends since the last successful write; the merge replays only those onto the on-disk
  tenant records (links on a restored bus, audit entries re-chained onto the persisted
  head, views and data re-bounded by `maxViewsPerTenant`, `maxCachedResultsPerTenant` and
  `maxCachedRowsPerTenant`) and adopts the merged state back into memory. Lock release and
  stale-lock reclamation use `rmSync(..., { force: true })`, removing untestable empty
  catch blocks while keeping the missing-file race harmless.
- **Defects corrected.** The audit-disabled wipe recorded by the D-N9e-era test became a
  real merge defect: the old assertion expecting `audit: []` after a quiet process wrote
  was corrected to expect the preserved hash-chained entry. An oversized single result
  set previously evicted every cached entry before returning; `#cacheRows` now returns
  before eviction when `rows.length > maxCachedRows`.
- **Evidence.** Four new tests: store merge under lock/corrupt-file/merge-failure cases
  (real temp files), stale pair merging views, data, links, audit chains and rebases
  including bound enforcement, corrupt concurrent tenant rejection and result-count
  eviction, and a real two-process test where a child process holding a stale snapshot
  merges onto changes written by the parent and converges in memory and on disk.
  636 real tests pass, 125/125 source files stay at or above 95 percent in all four
  coverage dimensions with 106 at 100 percent (`workbench/src/service.ts` and
  `workbench/src/state.ts` both at 100 percent in all four dimensions), lint is clean
  across 250 modules, the layout gate reports 11 documented packages with 0 deviations
  and the documentation gate passes. Cost is CNY 0.
- **Honest remaining.** State is still a single JSON file rewritten per mutation (no
  cross-process in-memory synchronization between writes: a stale process only converges
  on its next write); a concurrent rebase can make a previously valid pending publish
  apply at the newer epoch; real OpenUI host rendering end-to-end remains open.

## D-N9q corrections (Workbench OpenUI host rendering)

- **Gap.** D-N8m's `openui` adapter emitted a bare `Nl2Chart(queryRef, alt)` call. The
  official `@openuidev/lang-core` parser treats a program without a `root =` assignment as
  zero statements with a null root, so the compiled program could not be rendered by a
  real OpenUI host; earlier tests asserted the program text rather than parsing it.
- **Implementation.** `packages/extensions/workbench/src/charts.ts` now prefixes the
  program with `root = `, keeping positional string arguments and the optional title.
  `packages/extensions/workbench/test/openui-host.test.ts` defines the `Nl2Chart` component
  with the official `defineComponent`/`createLibrary`/`createParser` APIs and asserts a
  single resolved `Nl2Chart` root with string props and no numeric props, both with and
  without a title, plus the rootless negative control. `packages/node/test/workbench-openui-host.test.ts`
  drives a real headless Chromium host page that loads `@openuidev/lang-core` and `zod/v4`
  through an import map, parses the program returned by `POST /workbench/compile`, fetches
  rows from `GET /workbench/data/{queryRef}`, renders the `Nl2Chart` component as a captioned
  chart table and reports `E_VIEW_NOT_FOUND` for a missing view.
- **Dependency boundary.** `@openuidev/lang-core@1.4.1` is a root test-only devDependency;
  its postinstall telemetry script is disabled through `allowBuilds` in
  `pnpm-workspace.yaml`. No file under `packages/**/src` imports `@openuidev/*` and the
  Workbench runtime dependency set is unchanged.
- **Evidence.** 640 real tests pass (636 to 640), 125/125 source files stay at or above 95
  percent in all four coverage dimensions with 106 at 100 percent, lint is clean across 252
  modules, the layout gate reports 11 documented packages with 0 deviations and the
  documentation gate passes. Cost is CNY 0.
- **Honest remaining.** The test host renders `Nl2Chart` with a small DOM component and
  imports the official parser locally; official framework component libraries
  (`@openuidev/react-lang`/`react-ui`) and streaming program assembly are not wired into the
  product page, and the Workbench reference page still uses its own manifest renderers.

## D-N9r corrections (AI state cross-process merge)

- **Gap.** `ai-state.json` writes were serialized by nothing at all: each AI plane rewrote
  the whole file with its own in-memory snapshot, so two servers sharing one data
  directory silently lost each other's usage ledger increments, embedding/semantic cache
  entries and runtime provider registrations.
- **Implementation.** `packages/extensions/ai/src/state.ts` adds an exclusive
  `ai-state.json.lock` file (pid/timestamp record, stale locks older than 30 s reclaimed,
  lock timeout answers 409 `E_AI_STATE_LOCKED`, other lock errors map to
  `E_AI_STATE_PERSIST_FAILED`) and `AiStateStore.save(state, merge?)` re-reads and
  validates the persisted document under the lock, running the merge callback before the
  atomic temporary-file rename; corrupt or unreadable current state fails with
  `E_AI_STATE_CORRUPT` without overwriting the file. `budget.ts`, `embedding.ts` and
  `semantic-cache.ts` track pending deltas since the last successful persist (additive
  LLM/embedding/run counters and cost, LRU entry sets with touch order and hit/miss/saved
  counters) and expose `exportPendingState`, `clearPending` and a merge function/state
  method. `service.ts` merges ledger, embedding cache, semantic cache and provider
  registrations (deduplicated by id, last definition wins) under the lock, re-bounds cache
  entries, adopts the merged state back into memory and clears pending deltas only after
  a successful write; failed persists retain deltas for the next write. `E_AI_STATE_LOCKED`
  is registered in both the extension and node error catalogues.
- **Evidence.** 649 real tests pass (640 to 649), 125/125 source files stay at or above 95
  percent in all four coverage dimensions with 106 at 100 percent (`budget.ts`,
  `embedding.ts`, `semantic-cache.ts`, `service.ts` and `state.ts` are all at 100 percent),
  lint is clean across 253 modules, the layout gate reports 11 documented packages with 0
  deviations and the documentation gate passes. Cost is CNY 0.
- **Test fixture correction.** The pre-existing write-failure test placed a directory at
  the state file path to fail the rename; with merge reads this is an unreadable state file
  and correctly answers `E_AI_STATE_CORRUPT`, so the fixture now blocks the temporary path
  to exercise the write-failure path it intends to assert.
- **Honest remaining.** Cross-process visibility still converges on the stale process's next
  successful write (no live in-process synchronization or file watching), the state file is
  still rewritten whole on each persist (write amplification; resolved by D-N9u), and pair ablation against
  real external LLM endpoints remains open pending Runner credentials.

## D-N9s corrections (Workbench streaming OpenUI program and React renderer)

- **Gap.** D-N9q verified parsing and rendering through `@openuidev/lang-core`, but the
  compiled OpenUI program was only available as one whole JSON string from
  `POST /workbench/compile`, and no official framework component renderer consumed it.
  The design calls for streaming generative-UI output whose host renders progressively as
  deltas arrive.
- **Implementation.** `packages/extensions/workbench/src/charts.ts` adds
  `splitOpenUiChunks(program, chunkChars = 24)` with strict program and chunk-size
  validation; `agui.ts` adds `AguiStream.textParts(parts)` emitting one
  `TEXT_MESSAGE_START`, one `TEXT_MESSAGE_CONTENT` delta per non-empty part and one
  `TEXT_MESSAGE_END` sharing one message id (`text(content)` now delegates to it); `service.ts`
  adds `compileStream(tenant, viewId, adapter)` which rejects non-text adapters with
  `E_ADAPTER_UNSUPPORTED`, slices the text program and wraps the deltas in `RUN_STARTED`,
  `STEP_STARTED compile`, message events, `STEP_FINISHED` and `RUN_FINISHED`;
  `gateway.ts` registers `GET /workbench/compile/stream` with closed query keys
  (`viewId`, `adapter`), pre-header validation (`422 E_VIEW_BAD_INPUT`, `400
  E_VALIDATION_FAILED`, `404 E_VIEW_NOT_FOUND`, `409 E_ADAPTER_UNSUPPORTED`) and an SSE
  response (`x-workbench-adapter`, `cache-control: no-store`) that writes each frame on a
  separate event-loop turn.
- **Evidence.** `packages/extensions/workbench/test/openui-stream.test.ts` (5 tests) covers
  chunk reassembly/bounds/invalid inputs and `textParts`/`text` event shapes and guards.
  `packages/node/test/workbench-openui-stream.test.ts` (2 tests) exercises the real HTTP
  stream (deterministic bytes, sequence numbers, message ids, error matrix and 405) and
  bundles the official `@openuidev/react-lang@1.4.1` `Renderer` with `react@19.3.1` /
  `react-dom@19.3.1` via `esbuild@0.28.2` into a real headless Chromium page that
  assembles SSE deltas while `isStreaming` is true, renders the injected `Nl2Chart`
  component from `GET /workbench/data/{queryRef}` rows, reports a final `Nl2Chart` parse
  result and surfaces `E_VIEW_NOT_FOUND`. 656 real tests pass, 125/125 source files stay
  at or above 95 percent in all four coverage dimensions with 106 at 100 percent, lint is
  clean across 255 modules, the layout gate reports 11 documented packages with 0
  deviations and the documentation gate passes. Cost is CNY 0.
- **Dependency boundary.** `@openuidev/react-lang@1.4.1`, `react@19.3.1`,
  `react-dom@19.3.1` and `esbuild@0.28.2` are root test-only devDependencies (esbuild
  postinstall allowed for its binary; no product source imports `@openuidev/*`, `react`,
  `react-dom` or `esbuild`); the Workbench runtime dependency set is unchanged. D-N9x
  reuses those devDependencies through `scripts/build-ui-vendor.mjs` to generate the
  committed browser bundle `ui/openui-runtime.js`; server sources still never import them.
- **Honest remaining.** The Workbench reference page still uses its own manifest renderers
  and does not ship an OpenUI React runtime; `@openuidev/react-ui` prebuilt component
  libraries and its chat surface are not wired in because `Nl2Chart` comes from the
  nl2charts host contract; chunking was fixed-slice rather than syntax-aware and there was
  no resumable compile stream (`Last-Event-ID`; both resolved by D-N9v), and live
  multi-process state sync, state rewrite amplification (resolved by D-N9u),
  external-endpoint pair ablation and the remaining P1/extension data-plane items stay open.

## D-N9t corrections (AI and Workbench state refresh on external change)

- **Gap.** After D-N9r and D-N9p, concurrent writers merged their pending deltas under the
  lock, but long-lived planes and services only converged when they wrote: reads such as
  `GET /ai/usage`, semantic/embedding cache lookups, budget checks and Workbench view, data,
  link and audit reads kept serving the in-memory snapshot from startup (or last persist),
  so another process's writes were invisible until the next local mutation.
- **Implementation.** `AiStateStore` and `WorkbenchStateStore` track the signature
  (`dev:ino:size:mtimeMs`) of the file they last read or wrote and add `snapshot()`, which
  returns parsed state only when the on-disk signature changed (absent files clear the
  observation, stat failures other than `ENOENT` skip the refresh, unreadable changed files
  fail with the existing corrupt error and leave the observation untouched so a later read
  recovers). `load()` and `save()` record the observed signature. `AiPlane.#syncState()` runs
  before `chat`, `chatStream`, `embed`, `usage`, `llmCapabilities`, `embeddingCapabilities`,
  `resolveLlm`, `resolveEmbedding` and `openAiModels`, merges pending deltas onto the loaded
  state and adopts it; provider registration keeps the persist-time merge so an id already
  active stays a duplicate error. `WorkbenchService.#syncState()` runs before every
  tenant-scoped public method (views, data, links, audit, replay, stream, follow, transcript,
  compile, actions), applying the merged state; a stale `linkRebase` now fails with
  `E_LINK_STALE_EPOCH` instead of being silently skipped during merge.
- **Evidence.** `packages/node/test/state-refresh.test.ts` (7 tests) covers both stores'
  snapshot matrix (disabled, absent, unchanged, external save, own save, load observation,
  recreated file, directory read failure, `ENOTDIR` skip), cross-plane budget exhaustion
  with `E_AI_BUDGET_EXCEEDED`, semantic and embedding cache hits from another process,
  corrupt/removed files, Workbench cross-process views, result sets, link state, audit,
  replay and deletion, merge-time result-cache re-bounding and malformed base tenants, and
  two real subprocess tests (an AI child writes once and the parent serves the hit without a
  provider call; a Workbench child observes views and links written after startup). Updated
  `ai-state-merge.test.ts` (2 tests) and `workbench-persistence.test.ts` (1 test) encode the
  new convergence semantics (cached hits across processes, shared ledger counts, stale
  rebase refusal). 663 real tests pass, 125/125 source files stay at or above 95 percent in
  all four coverage dimensions with 106 at 100 percent, lint is clean across 256 modules,
  the layout gate reports 11 documented packages with 0 deviations and the documentation
  gate passes. Cost is CNY 0.
- **Honest remaining.** Refresh is opportunistic per call and not push-based: a request that
  arrives between another process's rename and the local stat still reads the prior snapshot,
  and a corrupt file makes the next read naming the corrupt error instead of serving stale
  memory. Embedding-cache LRU order from other processes is not replayed (only entries and
  counters), writes still rewrote the whole state file at D-N9t (resolved by D-N9u), and
  external-endpoint pair ablation plus the remaining P1/extension data-plane items stay open.

## D-N9u corrections (AI and Workbench state delta journal)

- **Gap.** Every persisted AI usage/cache change and every Workbench view, result-set,
  link or audit mutation rewrote the whole `ai-state.json` / `workbench-state.json`
  through a temporary file and atomic rename, so sustained high-frequency embedding or
  session traffic paid full-file write amplification under the lock (recorded as open
  in D-N9r/D-N9p and the honest remaining lists).
- **Implementation.** `AiStateStore` and `WorkbenchStateStore` store a
  `journal: {id, seq}` lineage in the base snapshot and write ordinary mutations with
  `append(delta)`: under the existing exclusive lock the base and matching journal
  records are materialized, the new state is computed through the delta applier, and a
  single `{seq, id, delta}` JSON line is appended to `ai-state.json.journal` /
  `workbench-state.json.journal` (mode `0600`). Once the journal reaches
  `journalCompactBytes` (default 64 KiB) the state is folded into a fresh base snapshot
  (temporary file and atomic rename, writing the lineage) and the journal is removed; a
  failed compaction keeps the durable journal record and is retried by the next write.
  Readers replay contiguous records of the matching lineage with `seq > base.seq` and
  skip records already folded into the base, so compaction is idempotent. An
  unterminated tail record is dropped and the journal is rewritten cleanly on the next
  append, a journal of another lineage is ignored and cleaned, an orphan journal without
  a base is discarded, a legacy base without lineage is upgraded on first append, and
  `save()` still writes an atomic base snapshot without journal metadata and deletes the
  journal. `snapshot()` signatures combine both stat signatures (`b:<sig|->;j:<sig|->`).
  `AiPlane.#persist()` and `WorkbenchService.#persist()` call `append(#pendingDelta())`;
  delta records are validated with closed key sets and field types (`AiStateDelta`:
  ledger/cache/semanticCache/providers; `PersistedWorkbenchDelta`: tenants with
  links/views/data/audit) and malformed records fail with `E_AI_STATE_CORRUPT` /
  `E_WORKBENCH_STATE_CORRUPT`. Pending merges validate pending ledgers and caches
  (`parseLedgerState`, strict cache parsing) before combining.
- **Evidence.** New `packages/node/test/state-journal.test.ts` (10 tests) and
  `packages/node/test/workbench-journal.test.ts` (11 tests) cover disabled/missing
  appliers, 40 appends without base rewrites, journal mode `0600`, lineage metadata,
  threshold compaction and blocked-rename compaction failure with recovery, torn tails,
  foreign lineages, legacy upgrade, orphan journals, sequence windows, malformed journal
  lines and conflict deltas, unreadable journal paths, `save()` materialization and
  merge callbacks, real-plane and real-service journal writes replayed across restarts,
  malformed delta matrices for every AI and tenant field, valid delta replay, and
  service-level torn-journal cleanup. Updated `ai-persistence.test.ts`,
  `ai-state-merge.test.ts`, `state-refresh.test.ts` and `workbench-persistence.test.ts`
  for the journal layout (combined state readers, directory-path corrupt errors, a
  dangling journal symlink for persist-failure retries, lineage stripping on restored
  bases and public-API readback). 684 real tests pass, 125/125 source files stay at or
  above 95 percent in all four coverage dimensions with 104 at 100 percent (AI service
  100 percent across all four, AI state branches 99.5 percent, Workbench service 100
  percent across all four, Workbench state branches 99.47 percent, worst branches
  `cluster/src/transport.ts` at 96.25 percent), lint is clean across 258 modules, the
  layout gate reports 11 documented packages with 0 deviations and the documentation
  gate passes. Cost is CNY 0.
- **Honest remaining.** Compaction runs synchronously under the write lock and rewrites
  the base once the journal threshold is reached (amortized, journal bounded by
  `journalCompactBytes`, default 64 KiB) rather than in a background compactor; each
  append materializes and replays the journal segment since the base, so cost grows with
  the segment length until compaction; there is no push/watch notification (read
  refresh stays opportunistic); the compile stream slice and resume gaps were closed by
  D-N9v; and external-endpoint pair ablation plus the remaining P1/extension data-plane
  items stay open.

## D-N9v corrections (Workbench compile stream token slicing and resume)

- **Gap.** `splitOpenUiChunks` cut the OpenUI Lang program into fixed character windows,
  so chunks could split identifiers, numbers or string literals in half; and
  `GET /workbench/compile/stream` emitted `id:` lines without honoring the SSE
  `Last-Event-ID` request header, so an interrupted compile stream had to restart from
  `RUN_STARTED` instead of resuming (recorded as honest remaining in D-N9s).
- **Implementation.** `charts.ts` computes token boundaries in one scan over the program
  (positions after whitespace or punctuation that lie outside double-quoted string literals,
  honoring backslash escapes and treating the closing quote as punctuation) and each chunk
  ends at the last boundary inside the `chunkChars` window, falling back to a hard cut only
  when a single token exceeds the window; concatenation still equals the program and
  repeated streams are byte-identical. `service.ts` adds `StreamCompileOptions` and
  `compileStream(tenant, viewId, adapter, {lastEventId})`, which rebuilds the deterministic
  events and slices them with `resumeFrom`, preserving original sequence numbers; a marker
  naming the final event yields no events (empty 200 stream) and a malformed or absent
  marker throws `E_RESUME_UNAVAILABLE` with `hint: resend-snapshot`. `gateway.ts` reads the
  lowercased `last-event-id` request header and forwards it only when present, so resume
  errors surface as `409 E_RESUME_UNAVAILABLE` problem responses before SSE headers.
- **Evidence.** `packages/extensions/workbench/test/openui-stream.test.ts` adds one test
  covering syntax-aware chunk boundaries (punctuation and newline edges, escaped quotes,
  long-token fallback, 1-character chunks and an unclosed string) and updates the fixed
  expectation. `packages/node/test/workbench-openui-stream.test.ts` adds one real HTTP test
  resuming after an interior event (suffix sequence numbers, delta reassembly, final-event
  marker returning an empty 200 stream and `409 E_RESUME_UNAVAILABLE` for `abc`, `0`,
  `9999` and an empty header). 686 real tests pass, 125/125 source files stay at or above
  95 percent in all four coverage dimensions with 104 at 100 percent (`charts.ts`,
  `service.ts` and `gateway.ts` are 100 percent across all four, worst branches
  `cluster/src/transport.ts` at 96.25 percent), lint is clean across 258 modules, the layout
  gate reports 11 documented packages with 0 deviations and the documentation gate passes.
  Cost is CNY 0.
- **Honest remaining.** Slicing and resume are deterministic per compiled program: a marker
  from an older program still resumes by sequence number because event ids are positional,
  so a changed view between connections yields the suffix of the new program rather than
  the bytes of the old one (clients that need byte-exact resumption must pin the view
  revision); a single token longer than `chunkChars` is still hard-cut at the window; the
  reference page did not drive the streamed compile endpoint until D-N9w; external-endpoint
  pair ablation and the remaining P1/extension data-plane items stay open.

## D-N9w corrections (Workbench reference page compiled program stream)

- **Gap.** The reference page could open the session `GET /workbench/stream` AG-UI stream
  and export transcripts (D-N9d/D-N9f), but it did not drive
  `GET /workbench/compile/stream`, so the streamed OpenUI Lang program could only be
  consumed by tests or external clients (recorded as honest remaining in D-N9v).
- **Implementation.** `ui/index.html` adds a Compiled program stream section with
  `#compile-stream-form` (compiled view id and adapter, `openui` by default), a hidden
  `#compile-stream-resume` button, `#compile-stream-status` (live region),
  `#compile-stream-error` (alert), a `role="region"` `#compile-stream-program` pane and an
  `#compile-stream-events` list. `ui/app.mjs` extracts the shared SSE retry loop into
  `readSseWithRetry` (tenant header, `Last-Event-ID` on resume and reconnect attempts, at
  most 3 attempts with 25 ms linear backoff for network errors and 429/5xx responses,
  immediate failure for other 4xx problem responses, and server `context.hint` appended to
  the failure message) and uses it from both `requestStream` and the new
  `requestCompileStream`. Each `TEXT_MESSAGE_CONTENT` delta is appended to the program
  pane as a text node as it arrives, events are listed with their type and sequence
  summary, Resume compile stream replays from the last seen event id, and a real 409
  `E_RESUME_UNAVAILABLE` (for example a stale marker from a longer program) shows
  `(hint: resend-snapshot)` without retrying. `ui/style.css` styles the status, error and
  wrapping monospace program pane.
- **Evidence.** `packages/node/test/workbench-browser.test.ts` adds two headless Chromium
  tests: one opens the compile stream for a long-title chart, compares the assembled
  program with `POST /workbench/compile`, checks the event list, axe-core zero violations
  at desktop and 420x900 viewports, resumes with the `Last-Event-ID` header showing
  `Compile stream resumed: up to date.` without duplicating text, and then resumes a
  shorter view with the stale marker to assert the real 409 `E_RESUME_UNAVAILABLE` hint
  and that the conflict is not retried; the other aborts the first stream request and
  asserts a bounded automatic reconnect that completes the same program with
  `data-reconnects="1"`. 688 real tests pass, 125/125 source files stay at or above 95
  percent in all four coverage dimensions with 104 at 100 percent, lint is clean across
  258 modules, the layout gate reports 11 documented packages with 0 deviations and the
  documentation gate passes. Cost is CNY 0.
- **Honest remaining.** The panel is a plain DOM program viewer: it does not parse or
  render the streamed OpenUI Lang program with a React/OpenUI runtime and does not use
  `@openuidev/react-ui` components (the `Nl2Chart` component still comes from the host
  nl2charts contract; rendering resolved by D-N9x, mark fidelity resolved by D-N9y); event ids remain positional, so
  resuming against a changed view yields the suffix of the new program; a single token
  longer than the chunk window is still hard-cut; external-endpoint pair ablation and the
  remaining P1/extension data-plane items stay open.

## D-N9x corrections (Workbench reference page OpenUI runtime streaming render)

- **Gap.** D-N9w's Compiled program stream panel was a plain DOM viewer, and the official
  `@openuidev/react-lang` `Renderer` plus its `Nl2Chart` component only existed inside
  headless Chromium tests (D-N9s), so a browser user could watch the OpenUI Lang program
  arrive but could not see the rendered chart or table.
- **Implementation.** `ui/openui-runtime.mjs` defines the browser host: it creates the
  `Nl2Chart` component from the nl2charts host props (`queryRef`, `alt`, optional `title`),
  fetches rows from `GET /workbench/data/{queryRef}` with the tenant header, renders a
  heading, an accessible SVG bar chart (`role="img"`, `aria-labelledby` title, one `rect`
  per row, labels and values) and a captioned data table inside `div.table-wrap`, and
  surfaces data failures as `role="alert"` text. `mountOpenUiHost({container, tenant})`
  renders the official `Renderer` inside a tenant context and returns
  `update(program, streaming)`, `setTenant(tenant)` and `dispose()`; the container exposes
  `data-openui-state`, `data-openui-streaming`, `data-openui-updates`,
  `data-openui-statements`, `data-openui-errors` and `data-openui-root`. The hooks are
  called unconditionally (`ChartFigure` and `ChartTable` are real components, so `useId`
  stays in the hook order) after a real bug where calling a plain helper that used
  `useId` conditionally caused element-error-boundary remount loops. `scripts/build-ui-vendor.mjs`
  bundles the module with React 19, react-dom, `@openuidev/react-lang@1.4.1` and zod into
  the committed same-origin asset `ui/openui-runtime.js`, served by `assets.ts` at
  `/workbench/ui/openui-runtime.js` (`text/javascript`, no-store, nosniff, the existing
  `script-src 'self'` CSP) so the server still never imports `@openuidev/*`.
  `ui/index.html` adds `#compile-stream-render` (`aria-pressed`), the live region
  `#compile-stream-render-status` and the `#compile-stream-view` container; `ui/app.mjs`
  splits frame parsing into `parseSseFrame`, reads SSE bodies incrementally with
  `readSseBody` (fallback to buffered parsing when no body stream exists), updates the
  renderer on every `TEXT_MESSAGE_CONTENT` delta while `compileStreaming` is true and once
  more with streaming false when the stream completes or fails. The retry loop now
  distinguishes the last seen event id (always returned to callers) from the resume id
  used for mid-stream reconnects (only advanced when frames are delivered to an `onEvent`
  consumer), which preserves the existing session stream's complete replay on failure and
  still lets a partially consumed compile stream resume from the last delivered frame.
  Toggling the button lazy-imports the bundle once, stops by disposing React and hides the
  container, and republishes the render status; opening another stream keeps the toggle
  active and swaps the rendered program.
- **Evidence.** `packages/node/test/workbench-openui-page.test.ts` adds 4 real tests:
  completed-stream rendering through the toggle (heading, figcaption, three bars, table
  rows and headers, dataset attributes, stop toggle, axe-core zero violations at desktop
  and 420x900, mobile overflow check), streaming updates (toggle enabled before the stream;
  `data-openui-updates` equals deltas plus mount, start and completion updates; resume up
  to date, view switch re-render and a stale-marker 409 keep the rendered view), a data
  error rendered inside `Nl2Chart` (`E_NOT_FOUND` alert, zero bars), and the asset response
  headers plus bundle markers. `packages/node/test/workbench.test.ts` asserts the asset
  loader entry. 692 real tests pass, 125/125 source files stay at or above 95 percent in
  all four coverage dimensions, lint is clean across 261 modules, the layout gate reports
  11 documented packages with 0 deviations and the documentation gate passes. Cost is
  CNY 0.
- **Honest remaining.** `@openuidev/react-ui` prebuilt component libraries and its chat
  shell are still not wired in; the runtime bundle is a single ~787 KB minified asset with
  no code splitting or lazy component chunks; `Nl2Chart` only drew bar charts and tables
  (mark-aware bar, line, pie and scatter rendering resolved by D-N9y); opening a
  new stream while the runtime toggle is on clears the rendered view and re-renders from
  the first delta of the new program; event ids remain positional; a single token longer
  than the chunk window is still hard-cut; external-endpoint pair ablation and the
  remaining P1/extension data-plane items stay open.

## D-N9y corrections (Workbench mark-aware chart rendering across both renderers)

- **Gap.** The chart kernel chooses `bar`, `line`, `pie` or `scatter` and records it as
  `payload.mark`, but the framework-free manifest renderer only distinguished `line` from
  bars and the D-N9x React `Nl2Chart` component always drew bars: a server-chosen pie or
  scatter (and a line view rendered through the OpenUI runtime) silently looked like a bar
  chart, and a hand-written descriptor with an unknown mark rendered the same way without
  telling anyone which mark was requested.
- **Implementation.** `ui/chart-shape.mjs` is a pure browser module shared by both
  renderers: `buildChartShape({mark, rows, columns, alt, titleId})` normalises the mark
  (`normalizeChartMark`, unknown marks fall back to `bar`), returns an accessible `<title>`
  plus a flat list of SVG shape descriptions and a `note` when there is nothing to plot.
  Bars produce `rect.bar`, lines add `polyline.line` with `circle.point` markers, pie slices
  become arc `path.slice` elements with a six-colour palette (a full-circle slice is drawn
  with two arcs), and scatter picks the first two numeric columns (rather than treating a
  leading text column as the x axis, a real bug found by the new test) and draws points,
  labels and both axes. `renderFigure` in `renderers.mjs` maps shapes to DOM nodes and keeps
  `data-mark` (requested) while adding `data-chart` (drawn); the React `ChartFigure` maps the
  same list through a small attribute adapter, reads the mark from `MarkContext` and sets
  `data-openui-chart`. `mountOpenUiHost({container, tenant, mark})` exposes `setMark(mark)`
  (no row refetch, no `data-openui-updates` bump) and publishes `data-openui-mark`. The
  reference page resolves the mark from `GET /workbench/views/{viewId}` before opening a
  compile stream, calls `setMark` when the runtime is mounted, and restores the previous
  mark when a stream fails. `assets.ts` serves `/workbench/ui/chart-shape.mjs` under the
  same security headers and the vendor bundle inlines it. No product source imports
  `@openuidev/*`; the runtime dependency set is unchanged.
- **Evidence.** `packages/node/test/workbench-openui-page.test.ts` adds one real browser
  test that compiles bar, line, pie and scatter views against seeded tables, renders each
  through the streaming OpenUI runtime and then through the manifest `Render view` panel,
  asserts the mark attributes, element counts per shape class and table rows, axe-core zero
  violations, and stores a `mark: "radar"` descriptor to prove unknown marks fall back to
  bars while reporting `radar` as the requested mark. `workbench.test.ts` asserts the
  shared asset and `buildChartShape` wiring; the extension and layout gates require the new
  asset. 693 real tests pass, 125/125 source files stay at or above 95 percent in all four
  coverage dimensions with 104 at 100 percent, lint is clean across 262 modules, the layout
  gate reports 11 documented packages with 0 deviations and the documentation gate passes.
  Cost is CNY 0.
- **Honest remaining.** `@openuidev/react-ui` prebuilt component libraries and its chat
  shell are still not wired in; the runtime bundle is a single ~790 KB minified asset with
  no code splitting or lazy component chunks; marks outside the four the compile kernel
  recommends (radar, treemap, sankey, heatmap, gauge and the rest of the 24-mark host set)
  fall back to bars rather than drawing; scatter draws a single series and does not label
  axes with units; opening a new stream while the runtime toggle is on clears the rendered
  view and re-renders from the first delta of the new program; event ids remain positional;
  a single token longer than the chunk window is still hard-cut; external-endpoint pair
  ablation and the remaining P1/extension data-plane items stay open.

## D-N9z corrections (MQS Kafka classic consumer groups and committed offsets)

- **Gap.** The Kafka wire listener covered records, metadata, offsets lookup and SASL,
  but had no consumer-group coordinator and no committed offsets, so real Kafka consumers
  could not join a group, receive assignments or resume after a restart.
- **Implementation.** New `packages/extensions/mqs/src/groups.ts` owns a classic
  (non-flexible) coordinator: `createKafkaGroupCoordinator({ now?, rebalanceGraceMs? })`
  returns `join`, `sync`, `heartbeat`, `leave`, `validateCommit`, `describe`, `list` and
  `close` over tenant-scoped `Empty` / `PreparingRebalance` / `CompletingRebalance` /
  `Stable` groups. Anonymous members get `<clientId or member>-<16 hex>` ids; empty
  protocol lists, mismatched protocol types and unknown member ids return the matching
  Kafka codes (23/25); the first joined member is leader and `pickProtocol` chooses the
  first protocol in the leader's candidate list that every member offers; each completed
  round increments the generation and relays the leader's assignments via `SyncGroup`
  (followers wait until the leader syncs or their rebalance timeout elapses; a duplicate
  follower sync resolves the earlier one with `REBALANCE_IN_PROGRESS`); a rebalance grace
  timer (`rebalanceGraceMs`, default 5000 ms) drops known members that did not rejoin;
  `sweep` expires sessions by `sessionTimeoutMs`, and `close` resolves waiters. `kafka.ts`
  advertises 17 ApiKeys and implements OffsetCommit 8 (v0-2, generation/member checks via
  `validateCommit`, per-partition error 3 for unknown topics or non-zero partitions),
  OffsetFetch 9 (v0-2, requested partitions or every committed offset for the group,
  group-level error in v2), FindCoordinator 10 (v0-1, error 24 for an empty key),
  JoinGroup 11 (v0-2), Heartbeat 12 (v0-2), LeaveGroup 13 (v0-1), SyncGroup 14 (v0-2),
  DescribeGroups 15 (v0-1, `Dead` for unknown groups) and ListGroups 16 (v0-1); the
  SASL-unauthenticated path shapes error 34 for every group API version. The wire
  listener's previous serial `drain` awaited each response before decoding the next
  frame, so a suspended JoinGroup or SyncGroup blocked later requests on the same
  connection; `attachSocket` now dispatches each frame concurrently and writes responses
  as they resolve (correlation ids keep client matching intact) and destroys the socket
  when an async frame cannot be decoded. `store.ts` adds `MqsCommittedOffset`,
  `commitOffset`, `groupOffsets` and an optional `offsets` array in `mqs-state.json`
  (omitted when empty) sorted by topic then partition, persisting offsets across
  restarts.
- **Evidence.** `packages/extensions/mqs/test/groups.test.ts` adds 15 tests covering a
  full single-member lifecycle, rejection matrix, multi-member rebalance and leader
  handoff, sync errors and follower timeout, grace-window stragglers, session sweeps in
  stable and rebalancing states, protocol mismatch reset, leave during rebalance, close
  cleanup, every wire API version (including SASL error 34 shapes for all versions and
  malformed async frame socket destruction), and store persistence;
  `packages/node/test/mqs-kafka-client.test.ts` adds real `kafkajs@2.2.4` tests for a
  single consumer committing offsets and resuming after a full server restart, and a
  two-member group rebalancing and handing off the partition after one leaves (3 tests
  total). 710 real tests pass, 126 source files are at or above 95 percent in all four
  dimensions with 104 at 100 percent (`groups.ts` lines/statements 98.27, branches
  97.48, functions 100; `kafka.ts` branches 99.24; `store.ts` 100), lint is clean across
  264 modules, the layout gate reports 11 documented packages with 0 deviations and the
  documentation gate passes. Cost is CNY 0.
- **Honest remaining.** Classic non-flexible protocol versions only (no flexible
  compact encodings or `group.instance.id` static membership); group membership is
  in-memory per listener and lost on restart while committed offsets persist; assignments
  are opaque client metadata with no server-side validation; queue storage still has one
  logical partition per queue; there are no OffsetDelete/DeleteGroups APIs; group control
  APIs are gated by SASL but are not yet evaluated against governance resource bindings;
  and transactions/idempotent producers remain open.

## D-N10a corrections (Monitor Prometheus remote-write and OpenMetrics ingestion)

- **Gap.** The Monitor extension accepted OTLP-shaped JSON only, so a Prometheus server,
  Grafana Agent, OpenTelemetry Collector or exporter could not push metrics using the
  Prometheus Remote-Write 1.0 protocol or the text/OpenMetrics exposition formats, and the
  node HTTP reader parsed every body as JSON.
- **Implementation.** New `packages/extensions/monitor/src/prometheus.ts` adds a pure
  TypeScript raw Snappy block decoder (literal lengths with 1-3 extra bytes, copy tags with
  1/2/4-byte offsets and byte-wise overlapping copies, 16 MiB declared-length cap, framed
  Snappy magic rejected), a protobuf `prometheus.WriteRequest` decoder for
  `TimeSeries`/`Label`/`Sample` that skips unknown fields, rejects wire types 3/4/6, field
  number zero, truncated fields and negative int64 timestamps, and a Prometheus text and
  OpenMetrics parser (comments, `# EOF` must be terminal and is required for
  `application/openmetrics-text`, label escapes `\\`, `\n`, `\"`, optional millisecond
  timestamps, UTF-8 BOM and CRLF accepted). Both formats canonicalise label order and hash
  name, labels, nanosecond timestamp and value into a deterministic `obs_metrics:<digest>`
  id, so replays and cross-format duplicates collapse to one row; non-finite samples
  (including the stale NaN marker) are skipped while the batch succeeds. `gateway.ts` mounts
  `POST /ingestion/prometheus/remote-write` (requires `Content-Encoding: snappy`,
  `Content-Type: application/x-protobuf`, `X-Prometheus-Remote-Write-Version: 0.1.0`; answers
  `204` with that version header) and `POST /ingestion/prometheus/text`
  (`text/plain`/`application/openmetrics-text`, `200`). `errors.ts` adds
  `E_MONITOR_BAD_PROMETHEUS` (`400`) and `E_MONITOR_UNSUPPORTED_MEDIA` (`415`), mirrored in
  `packages/node/src/errors.ts` so `NovaError` cross-package shape recognition keeps status
  and code; the closed capability list adds `monitor.ingest.prometheus`. The node reader now
  returns raw `Buffer` bodies for `application/x-protobuf`, `application/openmetrics-text`,
  `text/plain` and `application/octet-stream`.
- **Evidence.** `packages/extensions/monitor/test/prometheus.test.ts` adds 11 tests with
  wire vectors generated by an independent Python encoder (single/multi-series, omitted
  proto3 defaults, long literal headers, unsorted labels, unknown fields), copy-tag and
  malformed Snappy/protobuf/text matrices, header and media enforcement, cross-format id
  equality and non-finite drops. `extension-packages-http.test.ts` exercises real HTTP writes
  (204 replay, deduped `obs_metrics` row, text ingestion, 415/400 paths); gateway route and
  capability lists are updated. 721 real tests pass, 127 source files are at or above 95
  percent in all four dimensions with 105 at 100 percent (`prometheus.ts` and `gateway.ts` at
  100 percent in all four dimensions), lint is clean across 266 modules, the layout gate
  reports 11 documented packages with 0 deviations and the documentation gate passes. Cost is
  CNY 0.
- **Honest remaining.** Remote-Write 1.0 only (no 2.0 or framed Snappy), no PromQL
  instant/range query API (queries still run over the `obs_metrics` table through `/queries`),
  no TSBS or high-cardinality throughput numbers, classic Prometheus metric/label name
  regexes (no UTF-8 names), non-finite samples are dropped instead of being retained as
  markers, and one JSON row per sample is stored in `obs_metrics`.

## D-N10b corrections (Monitor PromQL query API)

- **Gap.** D-N10a made Prometheus ingestion possible, but there was no Prometheus query
  surface: Grafana, `promtool` or any PromQL client could not read `obs_metrics`, and the
  Monitor extension could only write rows.
- **Implementation.** New `packages/extensions/monitor/src/promql.ts` tokenizes and parses
  the documented PromQL subset (label matchers with directly compiled anchored regexes and
  the non-empty matcher rule, range selectors, `offset`, precedence-correct unary/binary
  arithmetic and comparisons with `bool`, one-argument functions, aggregations with leading
  or trailing `by`/`without`), `promql-eval.ts` converts tenant-scoped `obs_metrics` rows to
  series (string, finite number and boolean attributes, skipping malformed rows) and
  evaluates selectors, five-minute instant lookback, left-open/right-closed range windows,
  Prometheus counter-reset and boundary extrapolation for `rate`/`increase`/`delta`,
  over-time reductions, aggregations and one-to-one binary matching that ignores `__name__`,
  and `query.ts` implements the HTTP parameter and JSON response contracts. `gateway.ts`
  mounts `GET`/`POST` for `/api/v1/query`, `/api/v1/query_range`, `/api/v1/labels`,
  `/api/v1/label/{name}/values` and `/api/v1/series`; responses use the Prometheus JSON
  envelope (`status`/`data`, or `status`/`error`/`errorType` `bad_data` with status `400`)
  through the existing raw reply path rather than the NovaDB envelope. Query paths map to
  the `novadb.table:read` data-plane operation, the capability list adds
  `monitor.query.promql`, `errors.ts` adds `E_MONITOR_BAD_PROMQL` (`400`) mirrored in
  `packages/node/src/errors.ts`, and the node composition root supplies a host `read` that
  treats a missing table as empty and scans all pages up to `limits.maxPageSize`.
- **Evidence.** `packages/extensions/monitor/test/promql.test.ts` covers grammar, malformed
  inputs, escapes, matchers, selectors, extrapolation boundaries, aggregations and binary
  operators; `promql-query.test.ts` covers all five endpoints, parameter validation, POST
  form merging, error bodies and pagination-free formatting; `extension-packages-http.test.ts`
  adds real HTTP instant/range/metadata queries, a POST form query, error mapping, a
  non-object row and a 1,001-row paginated table read. Coverage-gate result: 746 real tests,
  130 source files at or above 95 percent in all four dimensions with 108 at 100 percent
  (`promql.ts`, `promql-eval.ts`, `query.ts` and `gateway.ts` all 100 percent in every
  dimension), lint clean across 271 modules, layout gate 11 documented packages with 0
  deviations, documentation gate passing; cost CNY 0.
- **Honest remaining.** The Prometheus query API implements a documented subset only: no
  subqueries, `@` modifier, set operators, vector matching modifiers, string functions,
  `Inf`/`NaN` literals, Remote-Write 2.0 or framed Snappy (the `@` modifier, set operators,
  vector matching modifiers and `Inf`/`NaN` literals were subsequently closed by D-N10d);
  each query scans all rows of `obs_metrics` through the host reader rather than an index;
  and no TSBS, high-cardinality or Prometheus compatibility-differential benchmark numbers
  have been recorded yet.

## D-N10c corrections (Monitor Remote-Write 2.0 ingestion)

- **Gap.** D-N10a implemented Prometheus Remote-Write 1.0 only, so a Prometheus 3.x sender
  configured with `protobuf_message: io.prometheus.write.v2.Request` (the protocol's
  forward message with interned strings, metadata and exemplars) could not deliver data,
  and the deprecated-message route forced operators to downgrade their senders.
- **Implementation.** The wire layer was split into `wire.ts` (raw Snappy block decoder,
  protobuf primitives `readVarint`/`readKey`/`readDelimited`/`skipField`, Content-Type
  parameter parsing for `proto`/`mode`, snappy encoding requirement and media errors) and
  `series.ts` (shared label validation, deterministic `obs_metrics:` ids, non-finite sample
  skipping and within-batch de-duplication). `remote-write.ts` routes
  `POST /ingestion/prometheus/remote-write` by the `Content-Type` `proto` parameter only:
  `io.prometheus.write.v2.Request` selects 2.0; absent or `prometheus.WriteRequest` selects
  1.0, which still requires `X-Prometheus-Remote-Write-Version: 0.1.0` so a 2.0 payload
  cannot be decoded under the wrong schema (the specification notes that mis-decoding yields
  an empty message). `remote-write-v2.ts` decodes `symbols` (non-empty table must start with
  an empty string; strict UTF-8), `labels_refs` in packed or unpacked form (even length,
  uint32 range, symbol bounds, name/value pairs), `samples` (double value, non-negative
  int64 timestamps and `start_timestamp`), `exemplars` (label references, value bounds and
  non-negative timestamps, counted and validated but not persisted), and `metadata` (`type`,
  `help_ref`, `unit_ref` with bounds checks), while skipping unknown fields for forward
  compatibility and requiring at least one sample or exemplar per `TimeSeries`. Native
  histograms are rejected explicitly with `400 E_MONITOR_BAD_PROMETHEUS`; accepted modes are
  `none`, `stateless` and `stateless-st` and anything else is `415`. Successful 2.0 writes
  answer `204` with `X-Prometheus-Remote-Write-Samples-Written` (admitted finite samples),
  `X-Prometheus-Remote-Write-Histograms-Written: 0`,
  `X-Prometheus-Remote-Write-Exemplars-Written: 0` and `Accept-Encoding: snappy`; 1.0
  responses keep `X-Prometheus-Remote-Write-Version: 0.1.0`.
- **Evidence.** `packages/extensions/monitor/test/remote-write-v2.test.ts` covers symbol and
  reference validation, packed/unpacked and interleaved fields, metadata and exemplar
  decoding, unknown-field skipping, malformed payload matrices, non-finite/duplicate sample
  filtering, Content-Type/mode/encoding negotiation and the 1.0 routing boundary;
  `monitor-extension.test.ts` and `extension-packages-http.test.ts` exercise the v2
  protocol end to end over real HTTP including response headers, an immediate PromQL read of
  the written sample, a 415 unsupported-mode rejection and a 400 histogram rejection.
  Coverage gate result: 754 real tests, 134 source files at or above 95 percent in all four
  dimensions with 112 at 100 percent (all 13 monitor sources 100 percent in every
  dimension), lint clean across 276 modules, layout gate 11 documented packages with 0
  deviations, documentation gate passing; cost CNY 0.
- **Honest remaining.** Framed Snappy remains rejected because the specification mandates
  block format; native histograms, exemplars and metadata have no storage table; the
  PromQL subset is unchanged in D-N10c (extended by D-N10d); no TSBS, high-cardinality or
  Prometheus compatibility-differential benchmark numbers have been recorded yet.

## D-N10d corrections (Monitor PromQL vector matching, set operators and `@` modifier)

- **Gap.** The D-N10b subset rejected set operators (`and`/`or`/`unless`), vector matching
  modifiers (`on`/`ignoring`/`group_left`/`group_right`), the `@` modifier and
  `Inf`/`NaN` literals, so common production expressions such as
  `errors / ignoring(code) group_left requests` failed with `E_MONITOR_BAD_PROMQL`.
- **Implementation.** `promql.ts` adds `PromqlSetExpr`, `PromqlVectorMatching` (`mode`,
  `labels`, `group`, `include`) and `PromqlAtModifier` (`timestamp`, `start`, `end`). It
  parses `or`/`and`/`unless` with Prometheus precedence, accepts `on(...)`/`ignoring(...)`
  after arithmetic and comparison operators, optional `group_left(...)`/`group_right(...)`
  include lists (parse errors when `on` and the group list name the same label, when a
  group modifier is used without `on`/`ignoring`, or for set operators), selector `@`
  suffixes in either order with `offset` (duplicate `@` or `offset` rejected; `@`
  timestamps bounded by signed 64-bit milliseconds), and case-insensitive `Inf`/`NaN`
  literals. `promql-eval.ts` adds `PromqlQueryBounds`, resolves `@` timestamps and
  `start()`/`end()`, evaluates set operators over signature sets, implements one-to-one
  and grouped vector matching with Prometheus label-drop/keep/include rules plus duplicate
  diagnostics and result-label collision detection, and `query.ts` forwards range bounds
  for `@ start()`/`@ end()` and rejects `@` in `match[]`.
- **Evidence.** `packages/extensions/monitor/test/promql-matching.test.ts` adds 8 tests
  whose expected results and error diagnostics were verified by differential queries
  against a real Prometheus 3.17.0 binary (`prometheus-3.17.0.linux-amd64`, revision
  `09044a3c117f4690a75518ae0ef591a9c7181939`, 2026-12-23) loaded with the same
  OpenMetrics fixture; `promql-query.test.ts` adds an end-to-end endpoint test for `@`,
  set operators and `group_left`, plus the `match[]` `@` rejection. Coverage gate result:
  763 real tests, 134 source files at or above 95 percent in all four dimensions with 112
  at 100 percent (`promql.ts`, `promql-eval.ts` and `query.ts` all 100 percent in every
  dimension), lint clean across 277 modules, layout gate 11 documented packages with 0
  deviations, documentation gate passing; cost CNY 0.
- **Honest remaining.** Subqueries remain unsupported; string literals and string
  functions (`label_replace`, `label_join`, trigonometric and bitwise operators) remain
  unsupported; negative `offset` remains rejected even though Prometheus accepts it in
  some positions; scalar-operand type errors for matching modifiers and set operators
  surface at evaluation time rather than parse time; each query still scans all
  `obs_metrics` rows.

## D-N10e corrections (Monitor PromQL subqueries and string functions)

- **Gap.** The D-N10d subset rejected subqueries and string literals/string functions, so
  production expressions such as `max_over_time(rate(x[5m])[1h:1m])` and
  `label_replace(up, "host", "$1", "instance", "(.*):.*")` failed with
  `E_MONITOR_BAD_PROMQL`.
- **Implementation.** `promql.ts` adds `PromqlSubqueryExpr`, `PROMQL_DEFAULT_SUBQUERY_STEP_MS`
  (60,000 ms) and the `PROMQL_LABEL_FUNCTIONS` catalogue, parses `expr[range:step]` as a
  postfix on any expression after `#parsePrimary` (selectors skip their own range parse
  when the bracket is followed by a duration and a colon), parses subquery `offset`/`@`
  modifiers in either order with duplicate and negative-offset diagnostics, and parses
  string arguments directly inside `label_replace`/`label_join` calls. It validates
  argument counts, string argument types, classic destination/source label names and
  label_replace regexes (anchored, dotall, `(?P<` translated to `(?<`, 256-character cap)
  at parse time. `promql-eval.ts` adds `atAnchorMs` shared by selectors and subqueries,
  `evalSubquery` (aligned grid, 11,000-point cap, scalar/matrix operand diagnostics,
  per-label buckets with grid timestamps), `evalLabelReplace` with Go-style replacement
  expansion (`$n`, `${n}`, `$name`, `${name}`, `$$`), `evalLabelJoin`, and label-set
  uniqueness enforcement. Label functions keep the metric name, delete an empty
  destination label, and reject duplicate result label sets.
- **Evidence.** `packages/extensions/monitor/test/promql-subquery-labels.test.ts` adds 10
  tests and `promql-query.test.ts` adds an end-to-end endpoint test; expectations and
  error messages were verified by differential queries against a real Prometheus 3.17.0
  binary (`prometheus-3.17.0.linux-amd64`, revision `09044a3c117f4690a75518ae0ef591a9c7181939`,
  2026-12-23) loaded with the same OpenMetrics fixture. Subquery checks cover independent
  grid alignment, default step, empty grids, multiple series and parentheses, `@`/`offset`
  combinations, `@ start()`/`@ end()` range bounds, `rate` feeding and malformed inputs;
  label-function checks cover anchored matching, missing source labels, empty deletion,
  `__name__` rewriting, all replacement template forms, collisions, argument validation
  and composition with aggregates and subqueries. Coverage gate result: 774 real tests,
  134 source files at or above 95 percent in all four dimensions with 112 at 100 percent
  (`promql.ts`, `promql-eval.ts` and `query.ts` all 100 percent in every dimension),
  lint clean across 278 modules, layout gate 11 documented packages with 0 deviations,
  documentation gate passing; cost CNY 0.
- **Honest remaining.** String literals outside string-function arguments, other string
  functions (`label_join`/`label_replace` are the only ones), trigonometric and bitwise
  operators, and negative `offset` remain unsupported; label-function validation and
  regex compile happen at parse time and runtime failures return `400 bad_data` rather than
  Prometheus's `422 execution`; label names stay in the classic subset (Prometheus 3 UTF-8
  label names are rejected); regex syntax is ECMAScript with `(?P<name>...)` aliasing and a
  256-character cap rather than Go RE2; subqueries are capped at 11,000 evaluation points;
  scalar/matrix subquery operand errors surface at evaluation time; each query still scans
  all `obs_metrics` rows.

## D-N10f corrections (Monitor PromQL math, presence and counter-helper functions)

- **Gap.** The D-N10e subset rejected the remaining Prometheus instant math/trigonometric
  functions, `round`, `clamp` family, `sort`/`sort_desc`, `scalar`/`vector`, `pi()`,
  `time()`, `absent`/`absent_over_time` and the counter-helper range functions
  (`changes`, `resets`, `irate`, `idelta`, `present_over_time`), and validated function
  arguments only inside selected functions, so production expressions such as
  `round(rate(x[5m]), 0.01)`, `clamp(up, 0, 1)`, `absent(up{job="api"})` or
  `changes(process_start_time_seconds[1h])` failed with `E_MONITOR_BAD_PROMQL`.
- **Implementation.** `promql.ts` groups the catalogue into `PROMQL_RANGE_FUNCTIONS`,
  `PROMQL_MATH_FUNCTIONS`, `PROMQL_SORT_FUNCTIONS`, `PROMQL_TIME_FUNCTIONS` and
  `PROMQL_ARGUMENT_FUNCTIONS` (49 functions total), generalises `PromqlCallExpr` to
  `{kind: 'call', func, args: readonly PromqlExpr[]}`, parses every call argument with
  `#parseOr` (set operators included), and adds `functionSignature`/`staticType` so arity
  and argument-type mismatches raise Prometheus diagnostics at parse time (a subquery is
  statically a range vector). `promql-eval.ts` adds the `MATH_FUNCTIONS` table with Go
  `math` semantics (`sgn`, single-multiply `deg`/`rad`), `goMax`/`goMin` for
  infinity-over-NaN and signed zero, `mapVectorSamples` (drops `__name__`), `sortByValue`
  (NaN last, label-set tie-break, keeps `__name__`), `absentLabels` (unique equality
  matchers of a plain selector, ignoring `__name__` and non-equality matchers),
  `instantDelta` (`irate`/`idelta` on the last two samples, zero-interval drop) and the
  `abs`/`ceil`/`floor`/`exp`/`ln`/`log2`/`log10`/`sqrt`/trig, `round`, `clamp*`, `sort*`,
  `scalar`, `vector`, `pi`, `time`, `absent*`, `changes`, `resets`, `irate`, `idelta` and
  `present_over_time` branches. `formatPromqlValue` renders negative zero as `-0`.
- **Evidence.** `packages/extensions/monitor/test/promql-functions.test.ts` adds 11
  tests and `promql-query.test.ts` adds an end-to-end endpoint test; expectations and error
  messages were verified by 74 differential queries against a real Prometheus 3.17.0
  binary (`prometheus-3.17.0.linux-amd64`, revision `09044a3c117f4690a75518ae0ef591a9c7181939`,
  2026-12-23) loaded with the same OpenMetrics fixture (zero mismatches). Checks cover
  every math/trig function, rounding ties and negative/zero nearest, clamp edge cases
  including infinities and NaN, sort stability with NaN and identical values,
  `scalar`/`vector`/`pi`/`time`, absent label derivation for repeated/decreasing/empty
  matchers and subquery arguments, `changes`/`resets`/`irate`/`idelta`/
  `present_over_time` window boundaries and counter resets, the parse-time arity/type
  error matrix and trailing commas, static type deduction, and malformed AST
  diagnostics. Coverage gate result: 785 real tests, 134 source files at or above 95
  percent in all four dimensions with 112 at 100 percent (`promql.ts`, `promql-eval.ts`
  and `query.ts` all 100 percent in every dimension; monitor has 13 sources all at 100
  percent), lint clean across 279 modules, layout gate 11 documented packages with 0
  deviations, documentation gate passing; cost CNY 0.
- **Honest remaining.** Remaining string functions beyond `label_replace`/`label_join`,
  bitwise operators, negative `offset` and native histograms stay unsupported; runtime
  evaluation failures return `400 bad_data` rather than Prometheus's `422 execution`;
  transcendental functions use ECMAScript `Math` and may differ from Go libm in the last
  ulp for extreme inputs; label names stay in the classic subset and regexes remain
  ECMAScript rather than Go RE2; subqueries stay capped at 11,000 evaluation points;
  every query still scans all `obs_metrics` rows.

## D-N10g corrections (Monitor PromQL statistical, prediction and date functions)

- **Gap.** The D-N10f subset rejected common production functions such as
  `stddev_over_time`, `stdvar_over_time`, `quantile_over_time`, `deriv`,
  `predict_linear` and the UTC calendar helpers (`day_of_month`, `day_of_week`,
  `day_of_year`, `days_in_month`, `hour`, `minute`, `month`, `year`), and range-vector
  signatures other than a single range argument were not representable.
- **Implementation.** `promql.ts` adds `stddev_over_time`, `stdvar_over_time`,
  `quantile_over_time`, `deriv` and `predict_linear` to `PROMQL_RANGE_FUNCTIONS`,
  introduces `PROMQL_DATE_FUNCTIONS` (62 functions total), and extends
  `functionSignature` with two-argument scalar/range positions for `quantile_over_time`
  and `predict_linear` plus optional one-argument date signatures. `promql-eval.ts`
  adds Kahan-compensated `timeVariance` and `linearRegression`, Go-ordered
  `quantileValue` with rank interpolation, the range cases in `evalRangeFunction`, a
  multi-argument `evalRangeCall`, the calendar helpers `utcDateFields`/`civilFromDays`/
  `daysFromCivil` with `DATE_FIELD_SELECTORS`, and `evalDateFunction` (optional
  argument defaulting to the evaluation time, metric name dropped).
- **Evidence.** `packages/extensions/monitor/test/promql-stats-dates.test.ts` adds 9
  tests and `promql-query.test.ts` adds an end-to-end endpoint test (10 new tests);
  expectations and error messages were verified by 140 differential queries against a
  real Prometheus 3.17.0 binary (`prometheus-3.17.0.linux-amd64`, revision
  `09044a3c117f4690a75518ae0ef591a9c7181939`, 2026-12-23) loaded with the same
  OpenMetrics fixture (zero mismatches). Checks cover every calendar field on epoch,
  leap-day, new-year, negative and zero timestamps, no-argument and `vector()` forms,
  variance/stddev and single-sample zeros, quantile ranks including fractional
  interpolation, negative/over-one/NaN quantiles, duplicate values, signed zeros, NaN
  ordering and infinities plus constant infinite regression, deriv/predict_linear
  slopes with negative and zero durations, the parse-time arity/type error matrix,
  experimental-function rejection and malformed AST diagnostics. Coverage gate result:
  795 real tests, 134 source files at or above 95 percent in all four dimensions with
  112 at 100 percent (`promql.ts`, `promql-eval.ts` and `query.ts` all 100 percent in
  every dimension; monitor has 13 sources all at 100 percent), lint clean across 280
  modules, layout gate 11 documented packages with 0 deviations, documentation gate
  passing; cost CNY 0.
- **Honest remaining.** Experimental Prometheus functions (`mad_over_time`,
  `sort_by_label`, `double_exponential_smoothing`, `limitk`, `limit_ratio`, `info`,
  histogram helpers) stay rejected as in Prometheus without the experimental feature
  flag; string functions beyond `label_replace`/`label_join`, bitwise operators,
  negative `offset` and native histograms stay unsupported; calendar fields for
  non-finite sample values follow arithmetic NaN propagation rather than Go's int64
  conversion; runtime failures return `400 bad_data` rather than `422 execution`;
  regression and variance match Go Kahan accumulation but transcendental quantile
  interpolation shares ECMAScript double rounding; label names stay classic, regexes
  stay ECMAScript, subqueries stay capped at 11,000 points and every query still scans
  all `obs_metrics` rows.

## D-N10h corrections (Monitor PromQL aggregation operators and timestamp)

- **Gap.** The D-N10g subset accepted only `sum`, `avg`, `min`, `max` and `count`
  aggregations without parameters or grouping labels, and lacked the `timestamp`
  function. Counter extrapolation also applied the zero-point limit before the
  boundary-gap threshold clamp, which disagreed with Prometheus for sparse counters.
- **Implementation.** `promql.ts` extends `PROMQL_AGGREGATIONS` to twelve operators,
  adds a typed `param` field to aggregate expressions for scalar/string parameters,
  validates parameter arity, type and grouping clauses at parse time, and registers
  `timestamp` in the argument-function catalogue (63 functions). `promql-eval.ts` adds
  incremental mean and squared-deviation buckets for `stddev`/`stdvar`, `group`,
  `quantile`, grouped `topk`/`bottomk` with overflow and NaN diagnostics, grouped
  `count_values` with Go fixed-notation label formatting, selector and evaluation-time
  `timestamp` paths, and moves counter zero-point extrapolation after the 10 percent
  boundary clamp in `extrapolatedRate`.
- **Evidence.** `packages/extensions/monitor/test/promql-aggregations.test.ts` adds
  10 tests and `promql-query.test.ts` adds an end-to-end endpoint test (11 new tests);
  expectations, grouped label sets and error messages were verified by 141
  differential queries against a real Prometheus 3.17.0 binary
  (`prometheus-3.17.0.linux-amd64`, revision
  `09044a3c117f4690a75518ae0ef591a9c7181939`, 2026-12-23) loaded with the same
  OpenMetrics fixture (zero mismatches), including the parenthesised `timestamp`
  selector path and sparse-counter rate extrapolation. Coverage gate result: 806 real
  tests, 134 source files at or above 95 percent in all four dimensions with 112 at
  100 percent (`promql.ts`, `promql-eval.ts` and `query.ts` all 100 percent in every
  dimension; monitor has 13 sources all at 100 percent), lint clean across 281
  modules, layout gate 11 documented packages with 0 deviations, documentation gate
  passing; cost CNY 0.
- **Honest remaining.** Two-argument syntax variants for new aggregations are not
  accepted beyond the documented overloads, empty `count_values` label names return
  `400 bad_data` rather than Prometheus' `422 execution`, UTF-8 label names are not
  validated exhaustively, boundaries between bucket interpolation and Go unordered
  quantile tie-breaking can differ by one unit in the last place, and every query
  still scans all `obs_metrics` rows.

## D-N11a corrections (cluster consensus transport mutual TLS)

- **Gap.** The cluster consensus TCP transport authenticated peers only with the HTTP
  bearer token, leaving Raft replication, forwarding and Raft snapshot traffic in
  plaintext with no peer identity. The design audit listed cluster consensus transport
  mTLS as an open P1 item (federation mTLS was closed by D-N8f).
- **Implementation.** `packages/cluster/src/transport.ts` adds
  `ClusterTransportTls` (`cert`, `key`, `ca`) and optional `tls` to
  `ClusterTransportOptions`. With TLS configured, `start()` binds a TLS 1.3 server with
  `requestCert: true` and `rejectUnauthorized: true` against the configured CA and accepts
  an inbound socket only when it is authorized and its certificate common name is one of
  the configured peer node ids; outbound dials use `tls.connect` with TLS 1.3, the same CA
  and a `checkServerIdentity` that requires the server certificate common name to equal
  the dialled peer id. The authenticated peer id is carried into the inbound dispatcher,
  and a frame whose envelope `from` differs from that identity is answered with an
  `E_UNAUTHORIZED` `rpcError` without invoking the handler. `packages/cluster/src/node.ts`
  adds `ClusterNodeConfig.tls` / `ClusterTlsConfig`, validates the closed TLS object
  (`tls`, `tls.cert`, `tls.key`, `tls.ca`, unsupported keys), parses the certificate and
  CA with `X509Certificate`, checks the key matches the certificate and requires the
  certificate common name to equal the node id, appends the `mtls` capability when
  configured, reports `transport: "tcp"|"mtls"` in replica summaries and maps transport
  `E_UNAUTHORIZED` onto the product error catalogue. Both `novadb-cluster` and
  `novadb-federation` accept `--tls-cert`, `--tls-key` and `--tls-ca` (all three required
  together, read as PEM files) for the consensus transport; the federation CLI keeps its
  separate `--federation-tls-*` flags for federation peer transport.
- **Evidence.** `packages/cluster/test/cluster-mtls.test.ts` adds 10 tests with a
  throwaway CA and RSA certificates generated by `openssl`: authenticated request/reply
  and fire-and-forget over TLS, frame sender identity binding (a client presenting the
  `n1` certificate but stamping `from: "n3"` receives `E_UNAUTHORIZED` and the handler is
  not invoked), rejection of client certificates signed by a foreign CA, signed by the
  configured CA for an unknown common name, or carrying no common name, rejection of a
  server whose certificate common name differs from the configured peer id or whose CA is
  untrusted, the complete configuration validation matrix, a three-node in-process
  `ClusterNode` election/replication over mutual TLS, three independent `novadb-cluster`
  CLI processes with mTLS electing, forwarding a follower write and reading it back,
  CLI flag validation, and the federation CLI mounting the same consensus TLS flags. One
  existing `cluster-node` assertion adds `E_UNAUTHORIZED` to the mapped transport codes.
  Coverage gate result: 816 real tests (815 pass, one `psql` interoperability test skipped
  because `psql` is absent in this sandbox; the coverage dimension still passes), 134
  source files at or above 95 percent in all four dimensions with 112 at 100 percent,
  lint clean across 283 modules, layout gate 11 documented packages with 0 deviations,
  documentation gate passing; cost CNY 0.
- **Honest remaining.** The cluster HTTP gateway still uses its HTTP-level bearer token
  (not TLS); certificate rotation, revocation lists and non-CA common-name schemes are
  not modelled; the federation CLI's consensus TLS flags are covered by a single-node
  capability test rather than a full three-process federation TLS run; cross-group atomic
  coordination, OWL 2 DL classification, OGC/Trino and PostgreSQL remaining capabilities
  are unchanged open P1 items.

## D-N11b corrections (cluster consensus transport credential rotation and revocation)

- **Gap.** D-N11a enabled mutual TLS on the cluster consensus transport but required a
  restart to replace certificates, had no way to revoke a compromised peer certificate and
  recorded no rotation or revocation state. Its honest-remaining list named rotation and
  revocation as open.
- **Implementation.** `ClusterTransportTls` gains optional `crl` (PEM X.509 revocation
  list); `createTlsServer` and `connectTls` pass it to both handshake directions, so a
  serial revoked by the CA-signed list is refused on inbound and outbound connections.
  `ClusterTransport.updateTls` rejects plain transports with `E_TLS_NOT_CONFIGURED`,
  builds the replacement secure context first via `setSecureContext` (so invalid material
  throws before anything changes), swaps the dial material, fails all pending calls with
  `E_CLOSED`, destroys every tracked incoming, outgoing and in-flight socket and clears
  the outgoing map. Outgoing socket close handlers now fail the peer only while that
  socket is still the current one, so a stale close cannot reject calls placed after a
  rotation. `ClusterNodeConfig` accepts `tls.crl`, validated as a non-empty PEM string and
  parsed with `createSecureContext` (named error `tls.crl must be a valid PEM X.509 CRL`).
  `ClusterNode.reloadTls` refuses closed nodes and nodes without TLS, validates replacement
  material through the same parser (`CN === nodeId`, private-key match, CRL parse), calls
  `updateTls`, and refreshes capabilities (`mtls`, plus `mtls-crl` when a CRL is active)
  and replica summary fields `tlsReloads` and `revocation: "none"|"crl"`. Both
  `novadb-cluster` and `novadb-federation` accept `--tls-crl` (requires cert/key/ca) and
  register a `SIGHUP` handler that re-reads the PEM files and calls `reloadTls`, logging
  `TLS reload failed: ...` and keeping the active material when validation fails.

- **Evidence.** `packages/cluster/test/cluster-mtls-rotation.test.ts` adds 8 real tests:
  bidirectional CRL refusal (a revoked client never reaches the handler; a client whose
  CRL revokes the server certificate fails with `E_TLS_FAILED`), hot rotation that revokes
  the old client serial and recovers with a replacement certificate, plain-transport
  refusal, a pre-start update, an invalid CRL leaving the active context serving, the node
  reload validation/counter/capability matrix, a real `novadb-cluster` process rotating
  files on `SIGHUP` and surviving a bad reload, CLI flag and material validation for both
  binaries, and federation CLI startup with `--tls-crl`. The fixture generates CA-signed
  CRLs with `openssl ca -gencrl` from a revoked-serial index. Coverage gate result: 824
  real tests (823 pass, one `psql` interoperability test skipped because `psql` is absent
  in this sandbox), 134 source files at or above 95 percent in all four dimensions with
  112 at 100 percent, lint clean across 284 modules, layout gate 11 documented packages
  with 0 deviations, documentation gate passing; cost CNY 0.
- **Honest remaining.** The cluster HTTP gateway still uses its HTTP-level bearer token
  (not TLS); CRL issuance and refresh cadence are the operator's responsibility (no OCSP
  stapling); rotation is in-memory and a restarted CLI re-reads its original file paths;
  federation's own peer transport has no CRL hook yet (runtime credential rotation is
  D-N11c); cross-group atomic coordination, OWL 2 DL classification, OGC/Trino and
  PostgreSQL remaining capabilities remain open P1 items.

## D-N11c corrections (federation peer mTLS credential rotation)

- **Gap.** D-N8f added mutual TLS to the federation peer transport and D-N11b added runtime
  rotation and revocation for the cluster consensus transport, but the federation peer
  transport still required a process restart to replace certificates, had no closed TLS
  configuration key set and reported no rotation state. Its honest-remaining list named a
  federation rotation hook as open.
- **Implementation.** `parseFederationTlsCredentials` validates `{cert, key, ca}` with a
  closed key set (any other key answers `federation.tls.<key> is not a supported field`),
  requires parsable X.509 certificate and CA PEMs and enforces
  `certificate.checkPrivateKey(createPrivateKey(key))`; `parseFederationConfig` applies the
  same closed key set to `federation.tls` (allowing only `cert`, `key`, `ca`, `host` and
  `port`). `FederationSecureTransport` builds the replacement `TcpSecureTransport` from a
  fresh transport before touching live state, so a rejected configuration leaves the
  running listener and channels serving; `reloadTls` then unsubscribes and fails pending
  RPCs with `E_FEDERATION_UNAVAILABLE` (`credentials were rotated`), stops the previous
  transport, swaps in the new credentials, binds the same listener address, re-arms every
  peer channel and refuses calls on a stopped transport. `FederationRuntime` keeps an
  active-TLS guard and rotation counter: `reloadTransportTls` rejects while the federation
  transport is not active (`E_FEDERATION_UNAVAILABLE`) and reports the count as
  `tlsReloads` in `GET /federation/status`. The federation extension validates credentials
  and rejects non-TLS federations with `FederationConfigError('federation is not configured
  with tls')`; `ClusterNode.reloadFederationTls` rejects closed nodes and nodes without a
  federation extension before forwarding to the extension. `novadb-federation` registers a
  second `SIGHUP` handler when `--federation-tls-*` is configured: it re-reads the cert,
  key and CA files, awaits `reloadFederationTls`, writes `reloaded federation TLS
  credentials` on success and `federation TLS reload failed: ...` on a named failure while
  the previous credentials keep serving.

- **Evidence.** `packages/federation/test/federation-mtls-reload.test.ts` adds four real
  tests (closed-key parser and PEM matrix, secure transport rotation with an in-flight RPC
  failing `E_FEDERATION_UNAVAILABLE` and a post-rotation round trip plus stopped-transport
  refusal, two real `ClusterNode`s replicating in both directions across rotations of both
  peers with invalid-material and unknown-key rejection, and the no-federation / non-TLS /
  closed error branches); `packages/federation/test/federation-mtls-cli-reload.test.ts`
  adds two real-process tests (one `novadb-federation` process with consensus and peer TLS
  rotating both file sets on `SIGHUP` and surviving a bad peer key, and two independent
  `novadb-federation` processes replicating over consensus plus federation mTLS through a
  `SIGHUP` rotation). The fixtures gain a CA re-sign helper with the same common name.
  Coverage gate result: 830 real tests (829 pass, one `psql` interoperability test skipped
  because `psql` is absent in this sandbox), 134 source files at or above 95 percent in
  all four dimensions with 112 at 100 percent, lint clean across 287 modules, layout gate
  11 documented packages with 0 deviations, documentation gate passing; cost CNY 0.
- **Honest remaining.** The base `TcpSecureTransport` exposes no revocation-list input, so
  federation peer rotation swaps certificate, key and CA but has no CRL yet; the listener
  is stopped and rebound during a rotation (a short window where in-flight calls fail and
  are retried by the outbox) rather than swapped in place; rotation state is in memory and
  a restarted CLI re-reads its original file paths.

## D-N11d corrections (cluster HTTP gateway TLS)

- **Gap.** D-N11a and D-N11b protected the consensus transport and D-N8f/D-N11c protected
  federation peers, but the cluster HTTP gateway stayed plaintext HTTP with only its bearer
  token gate. Operators needed transport encryption and optional client certificates for the
  external control and data plane, with the same runtime rotation story.
- **Corrections.** `packages/cluster/src/node.ts` adds `ClusterHttpTlsConfig` and
  `ClusterNodeConfig.httpTls` (closed key set `{cert, key, ca, crl}`, PEM and private-key
  checks, `CN === nodeId`, CA X.509 parse, `httpTls.crl requires httpTls.ca`, CRL validated
  with `createSecureContext`); `start()` builds an HTTPS server (`minVersion TLSv1.3`, and
  when `ca` is present `requestCert` and `rejectUnauthorized`), the bearer check stays in
  `#handleHttp`; `reloadHttpTls` validates and calls `setSecureContext` in place (before
  start it only stores material; invalid material keeps the old context; closed and
  non-HTTP-TLS nodes are rejected with named `ClusterConfigError`s); capabilities add
  `https`, `http-mtls` and `http-mtls-crl`, and `replicaSummary` adds `httpTransport`,
  `httpTlsReloads` and `httpClientAuth`. `packages/cluster/src/index.ts` exports the new
  type. Both `novadb-cluster` and `novadb-federation` parse `--http-tls-cert`,
  `--http-tls-key`, optional `--http-tls-ca` and `--http-tls-crl` (cert and key together;
  crl requires ca), print `https://` when enabled and reload the HTTP TLS files on
  `SIGHUP` independently of the consensus TLS reload, logging named failures and keeping
  the old material.
- **Evidence.** New `packages/cluster/test/cluster-http-tls.test.ts` with eight real tests:
  config validation matrix; HTTPS serving with bearer auth, capability and summary fields
  plus plain-HTTP refusal; mutual TLS accepting CA-signed clients and rejecting missing,
  foreign-CA and revoked certificates; runtime rotation, invalid replacement retention and
  closed/non-HTTP-TLS rejection; pre-start reload and capability refresh; two-node cluster
  forwarding writes across HTTPS mutual-TLS gateways; real `novadb-cluster` CLI startup,
  `SIGHUP` rotation success and failure, flag validation; and `novadb-federation` CLI HTTPS
  startup. Coverage gate result: 838 real tests (837 pass, one `psql` interoperability test
  skipped because `psql` is absent in this sandbox), 134 source files at or above 95 percent
  in all four dimensions with 112 at 100 percent, lint clean across 288 modules, layout gate
  11 documented packages with 0 deviations, documentation gate passing; cost CNY 0.
- **Honest remaining.** The gateway supports HTTP/1.1 only (no HTTP/2 or HTTP/3), serves
  the same routes and bearer semantics as before, has no per-client identity or CN
  allowlist beyond CA trust, and rotation state is in memory (a restarted CLI re-reads its
  original file paths); cross-group atomic coordination, OWL 2 DL classification,
  PostgreSQL wire gaps, Monitor official compliance/TSBS readings and MQS group-control
  governance bindings remain open P1 items.

## D-N12a corrections (MQS Kafka multi-partition topics)

- **Gap.** D-N9b and D-N9z brought Kafka record batches and classic consumer groups, but
  every queue still had exactly one logical partition: Metadata always advertised
  partition 0, Produce/Fetch/ListOffsets/OffsetCommit rejected any other partition with
  error code 3, and CreateTopics ignored `numPartitions`. Kafka clients therefore could
  not fan a topic out across partitions or balance a consumer group over more than one
  partition.
- **Corrections.** `store.ts` adds `partitions`, `partitionNext`, per-message `partition`
  and `offset`, an optional `addQueue(..., partitions)` argument, `partition` on
  `MqsAppendInput`, out-of-range `RangeError` guards, persisted partition state and legacy
  state normalization (one partition, `partitionNext = [nextSeq - 1]`, message offset
  `seq - 1`). `kafka.ts` reads `numPartitions` in CreateTopics (rejecting `< 1` and `> 64`
  with error code 37), emits one Metadata partition entry per partition, enforces
  `0 <= partition < partitions` in Produce/Fetch/ListOffsets/OffsetCommit, writes and reads
  per-partition offsets and high watermarks, and resolves `ListOffsets` per partition.
- **Evidence.** `packages/extensions/mqs/test/kafka.test.ts` gains a raw-wire test covering
  create validation (0 and 65 partitions answer 37), three-partition Metadata, Produce to
  partitions 0/1/2 with per-partition base offsets, out-of-range Produce error 3, Fetch
  per partition with high watermarks and `OFFSET_OUT_OF_RANGE`, ListOffsets latest/earliest
  and timestamp per partition, OffsetCommit partition validation and OffsetFetch per
  partition. New `packages/extensions/mqs/test/partitions.test.ts` covers store offset
  assignment, out-of-range and invalid-count `RangeError`s, monotonic offsets across purge
  and restart, and legacy state upgrade. `packages/node/test/mqs-kafka-client.test.ts`
  adds a real `kafkajs@2.2.4` test: three-partition topic metadata, explicit-partition
  produce, `fetchTopicOffsets` high watermarks, two consumers sharing the group and
  consuming 11 messages exactly once with per-partition commits summing to 11. Coverage
  gate result: 843 real tests (842 pass, one `psql` skip), 134 source files at or above
  95 percent in all four dimensions with 112 at 100 percent (`store.ts` 100 percent,
  `kafka.ts` 99.05 percent branches), lint clean across 289 modules, layout gate 11
  documented packages with 0 deviations, documentation gate passing; cost CNY 0.
- **Honest remaining.** Partition counts are fixed at creation (no CreatePartitions or
  automatic partition assignment/healing), records are still not keyed by the broker
  (clients pick a partition; no broker-side murmur2 partitioning of keyed records),
  replication factor and assignment lists in CreateTopics are ignored (single broker,
  replicas `[0]`), consumer-group assignments remain opaque client-computed metadata, SQS
  and Pub/Sub queues remain single-partition, and non-flexible protocol versions,
  transactions, idempotent producers and snappy/lz4 remain unsupported. Cross-group
  atomic coordination, OWL 2 DL classification, PostgreSQL wire gaps and Monitor official
  compliance/TSBS readings remain open P1 items.

## D-N12b corrections (Monitor Prometheus receiver compliance hardening)

- **Gap.** The Monitor receiver answered `400 E_BAD_JSON` for unsupported remote-write media
  types, accepted malformed or unknown `Content-Type` parameters, omitted RFC 7694 `Accept`
  headers on `415`, did not enforce Remote-Write 2.0 `stateless`/`stateless-st` semantics or
  `start_timestamp` for counters, rejected valid UTF-8 names, dropped non-finite and stale
  samples, always reported zero written exemplars, accepted out-of-order samples, and could
  not pass the official `prometheus/compliance` receiver suite beyond tolerant 4xx checks.
- **Corrections.** `wire.ts` implements RFC 9110 parameter parsing with malformed detection
  and a closed `proto`/`mode` parameter set; `errors.ts` carries response headers across the
  package boundary and `unsupportedMedia` sets RFC 7694 `Accept` and `Accept-Encoding:
  snappy`; `packages/node/src/http/server.ts` reads the remote-write path as a raw buffer,
  copies error headers in `writeProblem()` and short-circuits empty commits. `prometheus.ts`
  makes the 1.0 version header optional (explicit non-`0.1.0` values are `400`), preserves
  non-finite samples and detects the Prometheus stale NaN bit pattern. `series.ts` records
  `stale`/`startTimestampMs`, encodes specials as tagged strings and accepts UTF-8 names for
  Remote-Write 2.0. `remote-write-v2.ts` validates mode rules, counts exemplars and returns
  write statistics; `gateway.ts` enforces per-tenant out-of-order rejection from persisted
  high-watermarks and reports actual sample/exemplar/histogram counts in response headers;
  `promql-eval.ts` restores tagged specials. CI adds the `monitor-remote-write-compliance`
  job that runs the pinned official compliance receiver suite against a real NovaDB
  process.
- **Evidence.** New `packages/extensions/monitor/test/gateway-ordering.test.ts` covers
  persisted watermark loading, cached tenant watermarks, same-batch ordering, duplicate and
  equal timestamps and rejection without commit; `remote-write-v2.test.ts` adds mode
  validation and RFC 9110 parser tests; `prometheus.test.ts` covers optional version headers,
  preserved specials and text specials. Official `prometheus/compliance` receiver suite
  (commit `1f3b4785fcf68ec1375ca5ca2d60f74db43cb7b4`, Go 1.26.0, real HTTP to a NovaDB
  process) exits 0: 204 requests total, 89 answered `204`, 21 `415`, 3 `405`, and 91 `400` of
  which 39 are native-histogram rejections and 52 are expected negative cases (invalid
  names, symbols, metadata, modes, out-of-order and corrupted bodies). Because the suite
  tolerates `400` for some positive cases, native histograms and exemplar/metadata
  persistence remain explicit gaps. Local verification after the change: 847 real tests
  (846 pass, one `psql` skip), 134/134 source files at or above 95 percent in all four
  coverage dimensions with 109 at 100 percent, lint clean across 290 modules, layout gate 11
  documented packages with 0 deviations, documentation gate passing; cost CNY 0.
- **Honest remaining.** Native histogram storage, exemplar persistence and metadata storage
  are unimplemented (headers count validated exemplars only); framed Snappy stays rejected;
  TSBS and 1.34M-series high-cardinality throughput/p99 readings remain open P1 work at
  this step (delivered in D-M2 below); the PromQL subset, whole-table scan per query and
  classic metric/label validation for 1.0 remain unchanged.

## D-M2 corrections (Monitor TSBS and high-cardinality benchmark baseline)

- **Gap.** The evaluation protocol named TSBS-style time-series ingest and ClickBench-style
  analytical throughput, but the repository had no reproducible Monitor benchmark runner and
  no CI readings for TSBS cpu-only or 1.34M-series high cardinality. Attempting the first
  1.34M-series run exposed two real engine defects: `engine.batchWrite` copied the whole
  `state.entries` map into a fresh `planned` map on every commit (O(N) per commit, O(N^2)
  overall, leaving a 1.34M-series ingest unfinished after 15 minutes), and the monitor
  gateway read path looped `engine.scan()` with `maxPageSize` so every page re-sorted the
  whole table (queries exceeded 200 seconds). `rowsToPromqlSeries` also re-sorted labels and
  re-serialized a JSON key for every row. Separately, `docs/guides/quickstart.md` and
  configuration docs referenced a JSON `config.json`, while `novadb` only accepted flags and
  environment variables.
- **Corrections.** `novadb.ts` adds `--config <file>` and `NOVADB_CONFIG` loading of a JSON
  configuration object with `--data-dir`, `--host`, `--port`, `--profile`, `--no-fsync` and
  `NOVADB_AUTH_TOKENS` overriding merged `listen`/`storage`/profile/auth sections; empty
  paths, unreadable files, non-object JSON and missing `dataDir` exit with code 2 and named
  `configuration: ...` messages. `engine.batchWrite` keeps a lazy per-batch planned map that
  falls back to `state.entries.get(id)`, and `engine.readAll(table, tenant)` returns all live
  rows in key order in one pass; the node monitor gateway uses `readAll` instead of the
  paginated `scan()` loop, and `rowsToPromqlSeries` builds one sorted label-pair list per
  row and keys buckets by its serialized form.   `scripts/benchmark-monitor.mjs` implements a
  self-contained Remote-Write 1.0 protobuf/Snappy literal encoder with `high-cardinality`,
  `query`, `tsbs` and `merge` modes, recording throughput, request latency quantiles,
  query latency, verification counts and environment metadata. Repeated mTLS cluster test
  runs also exposed an upstream Raft liveness bug in `@agentix-e/db-cluster@3.1.0`:
  `handleElectionTimeoutUnlocked()` sent a timed-out candidate straight to
  `becomeCandidateUnlocked()` without pre-vote, letting a stale candidate raise terms and
  block up-to-date peers from electing a leader (reproduced 3 of 5 runs). `raft.ts` now
  installs `installCandidatePreVoteGuard` after `RaftGroup.init()` to step down at the
  current term and start pre-vote on candidate timeout; the proper upstream fix is tracked
  in AgentiX-E/db-stack#27.
  `.github/workflows/monitor-benchmarks.yml` runs two parallel jobs on pushes to `master`
  and `workflow_dispatch` against real NovaDB processes started with `--config`:
  `tsbs-cpu-only` builds TSBS at pinned commit `e0bac4d8fe421b61b75cdf1a3d0d93901b3942b5`
  with Go 1.21.x, generates cpu-only Prometheus data (default scale 100, one hour,
  10-second interval, 360,000 samples / 1,000 series), loads with
  `tsbs_load_prometheus --batch-size 1000 --workers 1`, verifies the PromQL series count and
  uploads the report; `high-cardinality` ingests 1.34M series in 1,000-series batches,
  verifies the exact count and uploads its report.
- **Evidence.** New `engine.test.ts` test covers `readAll` key ordering, deleted-row
  exclusion, tenant isolation and missing-table errors; new `cli.test.ts` tests cover real
  CLI processes loading a JSON config, flag overrides and unreadable/non-object/incomplete
  config rejection; new `packages/cluster/test/raft-election-guard.test.ts` covers the
  candidate step-down/pre-vote transition and the unchanged follower/pre-vote-timeout
  paths. Local reference readings on an 8 GB / 5 vCPU container: 1.34M-series
  ingest 32.945 s (40,673.87 samples/s, 1,340 requests, p50 19.237 ms, p95 22.744 ms, p99
  26.631 ms, max 217.721 ms) and the `count({__name__="hc_metric"})` query returned
  `1340000` in 11.731 s; TSBS cpu-only scale 100 / one hour loaded 360,000 samples in
  11.479 s (31,360.22 samples/s) and `count({__name__=~".+"})` returned `1000` with p50
  2,173.527 ms. The `monitor-benchmarks` workflow is green on the GitHub-hosted runner
  (16 GB / 4 vCPU, Tier A): TSBS cpu-only ingest 14.43 s (24,947.3 samples/s) with the
  count query p50 2,269.149 ms returning `1000`; 1.34M-series ingest 29.221 s (45,856.81
  samples/s, 1,340 requests, p50 16.103 ms, p95 19.36 ms, p99 38.273 ms, max 228.748 ms)
  with the count query p50 10,111.858 ms returning `1340000`. Full verify after the change: 852 real tests (851 pass, one `psql` skip),
  134/134 source files at or above 95 percent in all four coverage dimensions with 109 at
  100 percent, lint clean across 292 modules, layout gate 11 documented packages with 0
  deviations, documentation gate passing; cost CNY 0.
- **Honest remaining.** TSBS must use `--workers 1`: NovaDB enforces per-tenant out-of-order
  remote-write rejection, so parallel TSBS loader workers can deliver later batches first and
  receive `400`. The PromQL query path still scans the whole `obs_metrics` table with no
  inverted index; the 11.731 s count over 1.34M rows is far slower than Prometheus,
  VictoriaMetrics or OpenObserve. Local container readings are Tier B evidence and are not a
  SOTA claim; CI runner artifacts are the Tier A baseline, and both runner and local numbers
  remain far behind the public SOTA baselines. The workflow does not yet run a larger TSBS
  scale by default, and query latency uses the configured iteration count rather than the
  release-protocol 30-iteration warm-up.

## D-M3 corrections (Monitor metrics index)

- **Gap.** After D-M2 the 1.34M-series count query still took 11.731 s p50 because every
  request loaded all rows, rebuilt label pairs and sorted series, and selector matching
  scanned the whole table with no inverted index. The evaluation protocol and Monitor
  design both call for time/label indexing before claiming SOTA-class query latency.
- **Corrections.** New `packages/extensions/monitor/src/metrics-index.ts` builds an
  immutable `MetricsIndex` from rows: canonical sorted series, postings from every label
  value (including `__name__`) to series indices, label names/values, equality/regex and
  missing-label matching that starts from the smallest equality posting list, a union over
  every selector found in a PromQL AST, and a universal `__name__` `=~".+"`/`".*"` fast
  path. `query.ts` accepts an optional index loader on query, range, labels, label-values
  and series endpoints and falls back to `rowsToPromqlSeries` when absent. `engine.ts`
  exposes `tableRevision(table, tenant)`, bumped on every applied item mutation and table
  update (including WAL replay); the node server caches one index per tenant/table keyed
  by that revision and rebuilds it lazily after writes or restarts. The gateway host
  interface gains optional `readIndex`, so the query plane uses cached series while
  existing hosts and tests keep working.
- **Evidence.** New `packages/extensions/monitor/test/metrics-index.test.ts` covers series
  and sample counts, label names/values, equality, inequality, regex, missing-label and
  universal-name selectors, nested selector unions, deterministic order, indexed/row
  parity across all five endpoints (including a null index fallback), and a gateway query
  route that must use the host index. New `packages/node/test/monitor-index.test.ts`
  drives a real server over HTTP: empty table, text ingestion, cache refresh after a
  second write, label/series endpoints, and restart recovery from the WAL. Full verify:
  858 real tests (857 pass, one `psql` skip), 135/135 source files at or above 95 percent
  in all four dimensions with 109 at 100 percent (new `metrics-index.ts` at 100 percent in
  all four), lint clean across 295 modules, layout gate 11/0, docs gate passing. The
  `monitor-benchmarks` workflow is green on the GitHub-hosted runner (16 GB / 4 vCPU,
  Tier A): 1.34M-series ingest 31.742 s (42,215.51 samples/s, p50 17.132 ms, p95
  21.327 ms, p99 34.769 ms) and the `count({__name__="hc_metric"})` query p50 1.182 s
  (p95 2.051 s, result `1340000`), down from 10.112 s p50 before the index; TSBS cpu-only
  ingest 9.535 s (37,754.19 samples/s) with the series-count query p50 7.798 ms returning
  `1000`. Local Tier B benchmark on the 8 GB / 5 vCPU container: 1.34M-series ingest
  31.242 s (42,891.01 samples/s, p50 17.824 ms, p95 20.664 ms, p99 25.469 ms) and the
  count query p50 1.329 s (p95 2.181 s), compared with 11.731 s p50 before the index
  (about 8.8x faster).
- **Honest remaining.** The index lives in process memory and is rebuilt from rows after
  restart or on the first query after a write; it is not persisted, shared across replicas
  or updated incrementally per sample. Selector pruning uses equality postings and the
  universal-name fast path, but regex-heavy or label-free queries still iterate matching
  series in JavaScript; there is no columnar storage, compression, time-range pruning in
  the index, or query pushdown. The 1.329 s count query remains far slower than OpenObserve,
  VictoriaMetrics, Mimir and Prometheus baselines, so this is a reproducible improvement
  and not a SOTA claim.

## D-M4 corrections (Monitor aggregation pushdown and out-of-order window)

- **Gap.** After D-M3 the 1.34M-series `count({__name__="hc_metric"})` query still took
  1.182 s on the runner and 1.329 s locally because evaluation built one labeled vector
  sample per matching series and sorted 1.34M samples for an output that has no labels;
  TSBS also had to run with `--workers 1` because the receiver rejected every sample older
  than the per-series watermark, so parallel loaders received `400` on reordered batches.
  `@agentix-e/db-cluster@3.1.0` (released 2026-12-24) fixed the candidate-timeout pre-vote
  bug from AgentiX-E/db-stack#27 and added CRL and live TLS reload, making the NovaDB
  compatibility guard obsolete.
- **Corrections.** `@agentix-e/db-{node,cluster,federation,extension}` were upgraded from
  `3.0.0` to `3.1.0` (`pnpm-workspace.yaml`, `upstream.lock.json` with the new integrity
  digest), and `installCandidatePreVoteGuard` plus `raft-election-guard.test.ts` were
  deleted from `packages/cluster/src/raft.ts`. `MetricsIndex.query(expr, evalTimeMs,
  bounds)` pushes ungrouped scalar aggregations (`count`, `sum`, `avg`, `min`, `max`,
  `group`, `stddev`, `stdvar`) over a plain instant selector directly onto postings and
  samples: it walks matching series indices, resolves the latest sample with a binary
  search over the lookback window `(endMs - 300000, endMs]`, uses a single-sample fast
  path, replicates the Welford accumulator exactly, and returns one unlabeled sample; a
  single equality matcher now returns its posting list directly without copying or
  re-matching, and the universal-name path returns the all-series view. Every other
  expression falls back to `evaluatePromql` over `candidates(expr)`, and the instant
  query endpoint calls `index.query` when a host index exists. `createMonitorGateway`
  accepts `outOfOrderWindowMs` (default `0`); the watermark check rejects only samples
  more than that window behind the watermark, `LimitsConfig` and the config parser add
  `limits.monitorOutOfOrderWindowMs` (integer `0..86400000`), and the node server passes
  it to the gateway. The `monitor-benchmarks` workflow's TSBS job sets
  `monitorOutOfOrderWindowMs=3600000` and loads with `--workers` (default `4`).
- **Evidence.** New tests in `metrics-index.test.ts` assert parity with the row evaluator
  for all eight pushed aggregations, `@ start()`, `@ end()`, `@ <Seconds>`, offsets and
  `{__name__=~".+"}`, lookback boundary inclusion/exclusion, multi-sample binary search,
  NaN-first buckets, ascending/descending min/max updates, empty results, and fallback
  parity for grouped aggregations, `topk`, `quantile`, `count_values` and arithmetic
  arguments; endpoint parity cases add `count(up)`, `sum(http_requests_total)` and
  `count({__name__=~".+"})`. `gateway-ordering.test.ts` adds a configured-window test
  (accepts exactly the window, rejects one millisecond beyond it, keeps the watermark
  monotonic and accepts an out-of-order pair inside one batch); `config.test.ts` covers the
  default, explicit value and negative rejection. Full verify: 861 real tests (860 pass,
  one `psql` skip), 135/135 source files at or above 95 percent in all four dimensions
  with 109 at 100 percent (`metrics-index.ts` at 100 percent in all four), lint clean
  across 294 modules, layout gate 11/0, docs gate passing. Local Tier B benchmark on the
  8 GB / 5 vCPU container: 1.34M-series ingest 38.004 s (35,259.75 samples/s, 1,340
  requests, p50 22.814 ms, p95 27.277 ms, p99 33.965 ms) and the count query p50 119.24 ms
  (p95 353.825 ms, result `1340000`), down from 1.329 s after D-M3 and 11.731 s after
  D-M2; TSBS cpu-only scale 100 / one hour with 4 workers ingested 360,000 samples in
  11.438 s (31,474.01 samples/s) with the count query p50 1.519 ms returning `1000`.
  The `monitor-benchmarks` workflow is green on the GitHub-hosted runner (16 GB / 4 vCPU,
  Tier A): 1.34M-series ingest 28.334 s (47,293.06 samples/s, 1,340 requests, p50 15.713 ms,
  p95 18.674 ms, p99 35.544 ms, max 139.57 ms) with the count query p50 288.772 ms (p95
  291.538 ms, result `1340000`), 4.1x faster than D-M3's 1.182 s; TSBS cpu-only with 4
  workers ingest 9.025 s (39,887.07 samples/s) with the count query p50 1.331 ms returning
  `1000`.
- **Honest remaining.** The index is still process memory rebuilt lazily after writes or
  restart, not persisted, not shared across replicas and not updated per sample; only
  ungrouped scalar aggregations over a plain instant selector are pushed down, while grouped
  aggregations, range selectors, functions and binary expressions still materialize vectors
  in JavaScript. There is still no columnar storage, compression, persisted time-range
  pruning or scan-level pushdown; remote-write out-of-order acceptance is opt-in (default
  `0`), and native histograms, exemplars and metadata are not persisted. These are
  planned gaps, not design targets.

## D-M5 corrections (Monitor incremental index refresh and grouped aggregation pushdown)

- **Gap.** After D-M4 the node server rebuilt the whole metrics index from `readAll` whenever
  `tableRevision` moved, so append-only remote-write streams that interleaved writes and
  queries paid O(rows) work per batch even though rows are never mutated in place; grouped
  aggregates (`sum by (job) (...)`, `... without (...)`) and every `query_range` request
  still materialized one labeled sample per matching series, and range queries repeated the
  candidate-series scan for every evaluation step.
- **Corrections.** `engine.ts` keeps a bounded per-table change log
  (`TABLE_CHANGE_LOG_LIMIT = 4096`, oldest entries dropped while advancing `base`) and adds
  `tableChangesSince(tableName, tenant, sinceRevision)`: `PUT_ITEM` on a previously absent
  key logs `{revision, kind: 'insert', key, value}`; overwrites, deletes, `CREATE_TABLE` and
  `UPDATE_TABLE` log `{revision, kind: 'invalidate'}`; `sinceRevision === current` returns an
  empty list, while an ahead revision, a missing log or a point before the retained base
  returns `null`. The node monitor cache applies insert-only deltas through
  `MetricsIndex.insertRows` and rebuilds from `readAll` on invalidations or log misses.
  `promqlRowEntry` is now a shared row decoder used by `rowsToPromqlSeries` and
  `MetricsIndex.insertRows`; the index indexes new series incrementally, inserts new samples
  into existing series in timestamp order (upper-bound binary search, stable for equal
  timestamps), maintains label names in sorted order and lazily caches canonical series
  order. `MetricsIndex.query` pushes down the eight scalar aggregations (`count`, `sum`,
  `avg`, `min`, `max`, `group`, `stddev`, `stdvar`) with `by`/`without` grouping, sharing
  `groupLabels` and `sortInstantSamples` with the evaluator, and `canEvaluateDirectly(expr)`
  lets `handleRangeQuery` evaluate each step directly on the index instead of materializing
  candidate series.
- **Evidence.** New `packages/node/test/engine-changes.test.ts` (2 tests) covers change
  ordering, delta slicing, empty/out-of-range/unknown-table cases, overwrite/delete/table
  update invalidations, log trimming with moved base revision and log derivation after WAL
  replay. `packages/extensions/monitor/test/metrics-index.test.ts` adds grouped pushdown
  parity across all eight ops with `by`/`without`, missing grouping labels, NaN buckets,
  lookback and `@`/offset anchors, plus incremental-insert parity with a rebuild for series
  counts, samples, label names/values, canonical order, queries and four endpoints; range
  parity cases now include a grouped pushdown and a non-pushable expression.
  `packages/node/test/monitor-index.test.ts` now exercises real HTTP insert deltas, PUT
  overwrite invalidation, DELETE invalidation, label listing after deletion, restart
  rebuild and grouped range queries through the index. Full verify: 865 real tests (864 pass,
  one `psql` skip), 135/135 source files at or above 95 percent in all four dimensions with
  109 at 100 percent (`metrics-index.ts` and `query.ts` at 100 percent in all four,
  `promql-eval.ts` branches 99.48 percent, `engine.ts` branches 98.84 percent, `server.ts`
  branches 98.91 percent), lint clean across 295 modules, layout gate 11/0, docs gate
  passing. No new benchmark workload was introduced in D-M5, so the D-M4 Tier A/B readings
  and the existing public baseline comparison remain current.
- **Honest remaining.** The index is still process memory: not persisted across restarts,
  not shared across replicas, and inherited sequentially on WAL replay; append-only writes
  are incremental, but overwrites and deletes still trigger a full rebuild. Grouping
  pushdown covers only the eight scalar aggregations (`topk`, `quantile`, `count_values`
  and arbitrary subexpressions still fall back), there is no columnar segment storage,
  compression or persisted time-range pruning, and native histograms, exemplars and
  metadata are still not persisted. These are planned gaps, not design targets.

## D-M6 corrections (Monitor persisted metrics-index snapshots)

- **Gap.** After D-M5 the metrics index was still process memory: every restart rebuilt it
  from `obs_metrics` rows and no replica could reuse another's work, so restart latency grew
  with table size and index-building cost was paid on each process start.
- **Corrections.** `packages/extensions/monitor/src/index-snapshot.ts` defines a versioned
  NDJSON snapshot (`METRICS_INDEX_SNAPSHOT_VERSION = 1`): a header
  (`{v, revision, series, samples}`), one line per series in canonical label order
  (`{l: [[name, value], ...], s: [[timestampMs, value], ...]}` with `NaN`/`+Inf`/`-Inf`
  encoded as strings) and a trailer `{checksum}` computed with FNV-1a over the header and
  every series line. `parseMetricsIndexSnapshot(text, expectedRevision)` rejects empty input,
  version/revision mismatches, non-record rows, invalid labels (empty, duplicate key, wrong
  arity, non-string key/value), invalid samples (non-finite timestamp, unknown encoded value),
  missing or trailing trailers, checksum mismatches and declared-count mismatches, returning
  `null` so callers rebuild instead of trusting corrupt or stale data.
  `packages/node/src/http/monitor-index-snapshots.ts` adds `MonitorIndexSnapshotStore`: paths
  are collision-free base64url encodings of tenant and table under `dataDir/monitor-index`;
  `schedule` merges updates behind a two-second idle debounce (each refresh resets the
  timer), writes run serially as chunked asynchronous `FileHandle` writes (1 MiB chunks) into
  a `.tmp` file followed by an atomic rename, and failures are swallowed so persistence stays
  best effort; `flush()` cancels timers, drains pending snapshots and is awaited by
  `NovaServer.close()`. The node monitor cache tries `load(tenant, table, revision)` only on a
  cold cache and compares the snapshot revision with `engine.tableRevision(table, tenant)`;
  hits restore the index without reading rows, while rebuilds and incremental refreshes
  schedule a new snapshot.
- **Evidence.** New `packages/extensions/monitor/test/index-snapshot.test.ts` covers the
  round trip for finite and non-finite values, empty indexes, canonical order parity, query
  parity for pushdown and grouped expressions, invalid revision arguments and every parser
  rejection branch. New `packages/node/test/monitor-index-snapshots.test.ts` uses real HTTP
  servers and restarts: a poisoned snapshot (value edited with a recomputed checksum while
  counts stay valid) proves the restarted server takes the snapshot fast path; a stale
  revision is ignored, rebuilt and overwritten; a corrupt file falls back to a rebuild and is
  replaced; PUT overwrites and DELETEs refresh the snapshot across restarts; per-tenant
  snapshots stay isolated; and the store unit test covers path separation, missing loads,
  schedule merging, timer-driven writes, 20,000-series chunked writes, directory-creation
  failure tolerance and rename-failure cleanup. Full verify: 873 real tests (872 pass, one
  `psql` skip), 137/137 source files at or above 95 percent in all four dimensions with 110
  at 100 percent (`index-snapshot.ts` at 100 percent in all four,
  `monitor-index-snapshots.ts` branches 96.55 percent), lint clean across 299 modules,
  layout gate 11/0, docs gate passing. Local Tier B 1.34M-series restart: first
  `count({__name__="hc_metric"})` returned `1340000` in 79.259 ms from a 127.4 MB snapshot
  (revision 1340001) versus 216.629 ms rebuilding without the snapshot (ingest 33.982 s,
  39,432.58 samples/s, p99 27.906 ms).
- **Honest remaining.** Snapshots are local to one process and are not shared across
  replicas; overwrites and deletes still rebuild the index and rewrite the snapshot; there is
  no columnar segment storage, compression or persisted time-range pruning; grouping pushdown
  still covers only the eight scalar aggregations; native histograms, exemplars and metadata
  are still not persisted. These are planned gaps, not design targets.

## D-M7 corrections (Monitor columnar metric segments, compressed snapshots and time-range pruning)

- **Gap.** After D-M6 snapshots were large v1 NDJSON rows that grew linearly with samples
  and series count, the index kept every sample as JSON-compatible arrays, and neither the
  index nor the HTTP label endpoints could prune series by time range, so label and series
  queries still moved every matching series through JavaScript.
- **Corrections.** `packages/extensions/monitor/src/metric-segments.ts` adds time-bucketed
  columnar segments: samples of a series are split into one-hour blocks
  (`METRIC_SEGMENT_DURATION_MS = 3_600_000`) stored as parallel `Float64Array` timestamps
  and values. Timestamps encode the first value as a zigzag varint, the second as a varint
  short delta and later deltas as zigzag varints of delta-of-delta; values use Gorilla XOR
  with an 8-byte big-endian fast path for single samples and re-used windows. Decoders
  validate sample counts, varint overflow, non-negative deltas, safe-integer timestamps,
  that every timestamp falls inside the segment's hour block, XOR window bounds and zero
  padding, and reject trailing bytes. `encodeMetricSeriesChunk`/`decodeMetricSeriesChunk`
  pack up to a configurable series range into one binary chunk with shared string tables
  and per-segment byte lengths, and include a single-sample fast path on both ends.
  `packages/extensions/monitor/src/index-snapshot.ts` bumps the format to
  `METRICS_INDEX_SNAPSHOT_VERSION = 2`: the header is
  `{v, revision, series, samples, segments, chunks}`, each chunk of at most
  `METRICS_INDEX_SNAPSHOT_CHUNK_SERIES = 512` series is compressed with `deflateRawSync`
  and written as a base64 `{c}` NDJSON line (inflate is bounded by
  `METRICS_INDEX_SNAPSHOT_CHUNK_MAX_BYTES = 64 MiB`), and the FNV-1a trailer `{checksum}`
  covers the header and every chunk line. `parseMetricsIndexSnapshot(text,
  expectedRevision)` rejects version or revision mismatches, malformed headers or trailers,
  wrong sample/series/segment/chunk counts, bad base64, deflate failures, missing or extra
  chunks and any segment that fails decoding, returning `null` so callers rebuild.
  `packages/extensions/monitor/src/metrics-index.ts` stores `minTimestampMs` and
  `maxTimestampMs` per series (empty series keep the empty bounds), adds an optional time
  range to `match` and `matchAny`, filters postings by range overlap, and makes
  `#evaluateAggregate` skip series whose span ends before the window start or starts after
  the window end. `packages/extensions/monitor/src/query.ts` passes the parsed query bounds
  into the index for `/api/v1/labels`, `/api/v1/label/<name>/values` and `/api/v1/series`
  before the exact filter. The index also keeps a lightweight canonical series key for
  lookups, caches the sort key lazily, stores single-element postings as plain numbers,
  derives ordered label names from first-seen postings, reads aligned 64-bit bit windows
  through `DataView.getBigUint64` and yields to the event loop every 16 snapshot lines
  (`MONITOR_INDEX_SNAPSHOT_YIELD_LINES = 16` in
  `packages/node/src/http/monitor-index-snapshots.ts`).
- **Evidence.** New `packages/extensions/monitor/test/metric-segments.test.ts` covers
  hour segmentation with negative and out-of-order timestamps, encoding round trips for
  `±0`, `NaN`, `±Inf` and long series, a decoder rejection matrix (truncated input, varint
  overflow, negative delta, cross-hour timestamp, unsafe integer, invalid XOR window,
  non-zero padding, trailing bytes), chunk round trips with label and segment order, and
  single-sample fast-path rejections. `index-snapshot.test.ts` asserts the v2 header, chunk
  and trailer layout, a multi-chunk round trip above 512 series, invalid revision, empty
  label and empty sample arguments, and every malformed format, count, base64, deflate and
  checksum branch. `metrics-index.test.ts` adds endpoint parity with start/end bounds,
  time-range pruning for `match`, `matchAny` and aggregations, incremental min/max updates,
  empty-series metadata and unsorted labels. `monitor-index-snapshots.test.ts` exercises
  v2 poisoning, stale and corrupt fallback, overwrite/delete refresh, tenant isolation,
  20,000-series chunked writes, concurrent flushes and write-failure tolerance. Full
  verify: 882 real tests (881 pass, one `psql` skip), 138/138 source files at or above 95
  percent in all four dimensions with 112 at 100 percent (`metric-segments.ts`,
  `index-snapshot.ts`, `metrics-index.ts`, `query.ts` and `monitor-index-snapshots.ts` at
  100 percent in all four), lint clean across 301 modules, layout gate 11/0, docs gate
  passing. The same iteration bumps `@agentix-e/db-{node,cluster,federation,extension}`
  from 3.1.0 to 3.1.1 (patch release closing live TLS rotation mutation survivors with no
  interface changes), with `upstream.lock.json` integrity, `pnpm-workspace.yaml`
  `minimumReleaseAgeExclude` and `pnpm-lock.yaml` updated. Local Tier B 1.34M-series run
  (`fsync: false`): ingest 34.883 s (38,414.66
  samples/s, request p50 20.308 ms, p95 24.923 ms, p99 31.311 ms), the count query p50
  266.482 ms returning `1340000`, a snapshot of 9,656,693 bytes (9.21 MiB, 13.8x smaller
  than the 127.4 MB v1 snapshot), a first count after a v2-snapshot restart of 7.130 s
  versus 19.132 s rebuilding without a snapshot in the same environment, and count queries
  of 68–73 ms while a snapshot was being written in the background. The `monitor-benchmarks`
  workflow is green on the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) with D-M7:
  1.34M-series ingest 25.952 s (51,633.54 samples/s, 1,340 requests, p50 14.249 ms, p95
  17.495 ms, p99 36.007 ms, max 114.522 ms) and a count query p50 165.524 ms (p95 173.271
  ms, result `1340000`), 1.74x faster than D-M4's 288.772 ms and the fastest runner count
  latency so far; TSBS cpu-only with 4 workers ingested 13.87 s (25,953.77 samples/s) with
  the query p50 1.428 ms returning `1000` (TSBS ingest varies across runner allocations:
  D-M2/D-M3/D-M4 recorded 14.43 s / 9.535 s / 9.025 s).
- **Honest remaining.** Snapshots are local to one process and are not shared across
  replicas; overwrites and deletes still rebuild the index and rewrite the snapshot;
  columnar segments exist only in memory and in snapshots rather than as an on-disk
  storage engine; time-range pruning applies to index matching and pushed-down aggregations
  while other PromQL expressions still materialize matching series; grouping pushdown still
  excludes `topk`/`quantile`/`count_values`; native histograms, exemplars and metadata are
  still not persisted; local Tier B absolute numbers vary with host load and are not a
  SOTA claim, so the GitHub runner workflow remains the baseline of record. These are
  planned gaps, not design targets.

## D-M8 corrections (Monitor aggregation pushdown for all aggregators and series-local expressions)

- **Gap.** Pushed-down aggregations stopped at the eight scalar aggregations over
  instant selectors, so grouped `quantile`, `topk`, `bottomk` and `count_values` and any
  series-local arithmetic, comparison, rounding, clamping, math, date or `timestamp`
  expression inside an aggregation still fell back to the shared evaluator over
  materialized candidate series. The D-M7 honest-remaining note recorded this exclusion.
- **Corrections.** `packages/extensions/monitor/src/metrics-index.ts` compiles an
  aggregate expression into `PushdownAggregate { expr, source, scalarParam }` where
  `PushdownSource { selector, dropsName, transform }` describes one instant selector and an
  optional per-sample transform; compilation returns `null` for any unsupported shape so
  `query`, `query_range` and `canEvaluateDirectly` fall back unchanged. All twelve PromQL
  aggregations are pushed down (`sum`, `avg`, `min`, `max`, `count`, `stddev`, `stdvar`,
  `group`, `quantile`, `topk`, `bottomk`, `count_values`), with or without `by`/`without`
  grouping, and the source expression may be unary `+`/`-`, vector-scalar arithmetic or
  comparison (including `bool`) without matching modifiers, `round` with an optional scalar
  argument, `clamp`/`clamp_min`/`clamp_max` with scalar bounds, every unary math function,
  every unary date function, `timestamp(selector)` (sample timestamp in seconds) and nested
  combinations of these forms. Any selector-free operand is evaluated once through
  `evaluatePromql` to a scalar. The index reproduces shared evaluator semantics:
  non-boolean comparisons preserve the sample value, `bool` comparisons produce 0/1,
  arithmetic and comparisons through `applyArithmetic`/`compareValues`, `clamp` yields
  nothing when the upper bound is below the lower bound, `timestamp(expr)` evaluates to the
  evaluation time in seconds, `topk`/`bottomk` use `topkLimit` (NaN rejects, `k < 1` is
  empty, values at or above 2^63 reject, `k` truncates), sort inside each group bucket with
  `sortByValue` while keeping the original series order, `count_values` uses Go `%v` float
  formatting through `formatGoFloatFixed` and merges the `v` label, and `quantile` uses the
  shared sort and `quantileValue` interpolation. `groupedLabels` drops `__name__` when the
  transform drops the name, so `by (__name__)` produces no bucket and `without` removes the
  name before grouping, matching the evaluator. Shared helpers (`isComparisonOp`,
  `applyArithmetic`, `compareValues`, `goMax`, `goMin`, `quantileValue`, `sortByValue`,
  `formatGoFloatFixed`, `countValuesLabelName`, `countValuesLabels`, `topkLimit`,
  `dateFieldValue`, `mathFunction`) are exported from
  `packages/extensions/monitor/src/promql-eval.ts` and reused instead of copied.
- **Evidence.** `packages/extensions/monitor/test/metrics-index.test.ts` now has 17 tests.
  The new parity test asserts `canEvaluateDirectly === true` and identical output between
  `index.query` and `evaluatePromql` for about 120 expressions covering every aggregation
  (grouped and ungrouped), unary and vector-scalar arithmetic and comparisons with and
  without `bool`, `round` with one and two arguments, `clamp`/`clamp_min`/`clamp_max`,
  all math and date functions, `timestamp` fast and nested forms, `-0`/`NaN`/`±Inf`
  samples, stale and out-of-window samples, and nested combinations. A fallback test proves
  unsupported shapes (set operators, matching modifiers, range selectors, `rate`,
  `label_replace`, `sort`, scalar-vector binary roots and vector-vector aggregation
  inputs) return `false` and match the shared evaluator. An error-parity test checks
  identical messages for NaN and int64-overflow `topk` parameters, empty `count_values`
  labels and invalid matching modifiers. A range test checks `query_range` endpoint parity
  for `topk`, `quantile`, `count_values`, `sum by (job) (timestamp(...))`, `bottomk` and
  clamped expressions, and a defensive test feeds six malformed AST shapes and verifies
  either rejection or exact fallback behavior. Full verify: 887 real tests (886 pass, one
  `psql` skip), 138/138 source files at or above 95 percent in all four dimensions with 112
  at 100 percent (`metrics-index.ts` at 100 percent in all four, `promql-eval.ts` at 99.74
  percent branches), lint clean across 301 modules, layout gate 11/0, docs gate passing.
- **Honest remaining.** Pushdown still requires a single instant selector root; vector-vector
  operations, `on`/`ignoring` matching modifiers, set operators, subqueries, range-vector
  functions such as `rate`, and label-rewriting calls still fall back to the shared
  evaluator and materialize matching series in JavaScript. Snapshots remain local to one
  process and are not shared across replicas; overwrites and deletes still rebuild the
  index; columnar segments exist only in memory and snapshots; native histograms, exemplars
  and metadata are still not persisted. On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M8 `monitor-benchmarks` workflow is green: 1.34M-series ingest 40.954 s (32,719.91 samples/s, 1,340 requests, p50 21.448 ms, p95 25.870 ms, p99 44.087 ms, max 133.575 ms) with the count query p50 258.356 ms (p95 260.373 ms, result `1340000`), and TSBS cpu-only with 4 workers ingested 12.017 s (29,956.98 samples/s) with the query p50 1.604 ms returning `1000`. Compared with the D-M7 run (ingest 25.952 s, count p50 165.524 ms, TSBS 13.87 s / 1.428 ms), the unchanged ingest path slowed by the same 1.58x ratio as the count query (1.56x) while TSBS ingest was faster, which points to runner allocation variance rather than a pushdown regression; D-M8 adds only one AST compilation per query over the same index scan, and both readings are recorded without a SOTA claim.
  These are planned gaps, not design targets.

## D-M9 corrections (Monitor range-vector function pushdown)

- **Gap.** D-M8 pushed all twelve aggregations and series-local scalar expressions down to
  the index but still fell back to the shared evaluator whenever the aggregated expression
  contained a range-vector function such as `rate` or `avg_over_time`, so those common
  queries materialized every matching series and every window sample in JavaScript.
- **Corrections.** `packages/extensions/monitor/src/promql-eval.ts` exports
  `isRangeFunction`, `evalRangeFunction` and the `PromqlPerSeriesRangeFunction` type so the
  index evaluates range windows with the exact shared semantics. `packages/extensions/monitor/src/metrics-index.ts`
  adds a `range` evaluator to `PushdownSource`; `compileCallSource` compiles the 19
  per-series range functions (`rate`, `increase`, `delta`, `sum_over_time`
  `avg_over_time`, `min_over_time`, `max_over_time`, `count_over_time`, `last_over_time`,
  `changes`, `resets`, `irate`, `idelta`, `present_over_time`, `stddev_over_time`,
  `stdvar_over_time`, `quantile_over_time`, `deriv`, `predict_linear`) when the matrix
  argument is one range selector, evaluating `quantile_over_time` and `predict_linear`
  scalar arguments once through `evaluatePromql` and preserving `offset` and `@`. The
  composed transform chain (unary, vector-scalar arithmetic/comparison with `bool`,
  `round`, `clamp`/`clamp_min`/`clamp_max`, unary math and date functions, `timestamp`)
  carries the underlying `range` evaluator through every wrapper. `samplesInWindow`
  binary-searches the half-open `(endMs - rangeMs, endMs]` window, `evaluateSourceValue`
  prunes series whose span misses the window using `minTimestampMs`/`maxTimestampMs`,
  treats the window end as the result timestamp and skips windows whose function yields
  no value. All twelve aggregation operators, grouping, ordering and label handling flow
  through the existing aggregate paths.
- **Evidence.** `packages/extensions/monitor/test/metrics-index.test.ts` now has 18 tests.
  The new range-window parity test asserts `canEvaluateDirectly === true` and identical
  output against `evaluatePromql` for every per-series range function, `offset` and
  `@ 1700000000` / `@ start()` / `@ end()`, windows that cut earlier samples or leave a
  gap, nested unary/binary/round/clamp/math/date/`timestamp` transforms, comparisons with
  and without `bool`, grouping, `topk`, `quantile` and `count_values`. Fallback tests
  cover `absent_over_time`, range functions over subqueries, scalar arguments containing
  selectors, vector-vector inputs, a bare range function and a scalar second argument, and
  a malformed-AST matrix covers wrong argument counts, an instant selector as matrix and
  an extra argument. `query_range` parity now includes `rate`, grouped `increase`, `topk`
  of `rate` and `quantile` of `avg_over_time`. Full verify: 888 real tests (887 pass, one
  `psql` skip), 138/138 source files at or above 95 percent in all four dimensions with
  112 at 100 percent (`metrics-index.ts` at 100 percent in all four, `promql-eval.ts` at
  99.74 percent branches), lint clean across 301 modules, layout gate 11/0, docs gate
  passing.
- **Honest remaining.** `absent_over_time`, range functions whose matrix argument is not
  one range selector (subqueries, expressions or scalar arguments containing selectors),
  vector-vector operations with matching modifiers, set operators and label-rewriting
  calls still fall back to the shared evaluator and materialize matching series. Snapshots
  remain local to one process and are not shared across replicas; overwrites and deletes
  still rebuild the index; columnar segments exist only in memory and snapshots; native
  histograms, exemplars and metadata are still not persisted. The benchmark workloads and
  workflow inputs are unchanged. On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M9 `monitor-benchmarks` workflow is green: 1.34M-series ingest 23.190 s (57,784.41 samples/s, 1,340 requests, p50 12.122 ms, p95 15.549 ms, p99 31.821 ms, max 103.091 ms) with the count query p50 171.360 ms (p95 174.194 ms, result `1340000`), and TSBS cpu-only with 4 workers ingested 11.503 s (31,294.56 samples/s) with the query p50 1.534 ms returning `1000`. This is the fastest runner ingest so far and confirms the D-M8 slowdown was runner allocation variance rather than a pushdown regression; no SOTA claim is made. These are planned gaps, not design targets.

## D-M10 corrections (Monitor vector-vector pushdown and exact row order)

- **Gap.** D-M8 and D-M9 pushed all twelve aggregations, series-local scalar expressions and
  the 19 per-series range functions down to the index, but any vector-vector binary
  expression inside an aggregation (`sum(a / b)`, `sum(a + on(job) b)`, `topk(2, a * b)`)
  still fell back to the shared evaluator and materialized every matching series. A second
  gap surfaced during review: pushed single-source rows iterated in index insertion order
  while the shared evaluator accumulates in canonical series order, and transforms that
  drop `__name__` across several metric names reorder by the remaining labels, so
  non-associative float sums and equal-value ordering could drift in the last bits.
- **Corrections.** `packages/extensions/monitor/src/promql-eval.ts` exports
  `applyVectorVector` returning the matched instant samples; `evalBinary` wraps that array,
  so the index shares the exact matching, label, `group_left`/`group_right` include,
  `bool` comparison and duplicate-error implementation instead of copying it.
  `packages/extensions/monitor/src/metrics-index.ts` introduces a `PushdownPlan` union:
  `series` (the existing single-selector chain), `binary` (vector-vector with the original
  `PromqlBinaryExpr`) and `map` (per-sample wrappers with `dropsName` and `sorted` flags).
  `compilePlan` tries `compileSource` first and otherwise compiles unary signs, nested
  binaries (vector-vector or vector-scalar over a plan) and plan wrappers (`timestamp`,
  `round`, `clamp`/`clamp_min`/`clamp_max`, every unary math and date function) with
  selector-free operands evaluated once; matching modifiers with a scalar operand and
  selector-bearing scalar operands return `null` so the shared evaluator keeps its error
  text. `#evaluatePlan` evaluates leaves through `#evaluateSeriesSamples` (per-selector
  `offset`/`@`, lookback, range windows), delegates `binary` nodes to `applyVectorVector`
  and applies `map` transforms (sorting unless the node is a unary minus, dropping names
  except non-`bool` comparisons). `#evaluatePlanAggregate` runs all twelve aggregations
  over plan rows, calling `topkLimit` and `countValuesLabelName` before evaluation so
  error precedence matches, and grouping with `groupLabels` on the already-final labels.
  `PushdownSource.sortedByFinal` records whether the shared evaluator sorts the source
  output by the final label key; `#sourceIndices` returns canonical order, keeps unary
  minus order, and stable-sorts by dropped-name labels only when a selector spans multiple
  metric names (the common single-name case stays linear). All single-source aggregation
  loops now use `#sourceIndices`, aligning accumulation order with the shared evaluator.
- **Evidence.** `packages/extensions/monitor/test/metrics-index.test.ts` now has 20 tests.
  The new vector-vector parity test asserts `canEvaluateDirectly === true` and identical
  output against `evaluatePromql` for about 85 expressions: every aggregation grouped and
  ungrouped over `g_metric + h_metric`, `on`/`ignoring`, `group_left`/`group_right` with and
  without include lists, arithmetic and `bool`/non-`bool` comparisons, nested binary plans,
  scalar maps on either side, `round`/`clamp*`/math/date/`timestamp` wrappers, unary signs,
  range-function operands, per-side `offset`/`@ start()`/`@ end()`, empty and stale sides, and
  `topk(0, ...)`. Error parity covers many-to-one, duplicate one-side right and left, and
  duplicate result labels, plus matching-with-scalar fallback. Seven malformed call-plan ASTs
  are rejected or match fallback behaviour, 30 fallback shapes remain false, `query_range`
  parity adds plan expressions, and a mixed-metric-name test shows `sum(m * 2)` equals 2
  instead of the 0 a raw canonical accumulation would produce. Full verify: 890 real tests
  (889 pass, one `psql` skip), 138/138 source files at or above 95 percent in all four
  dimensions with 112 at 100 percent (`metrics-index.ts` 100 percent all four,
  `promql-eval.ts` 99.74 percent branches), lint clean across 301 modules, layout gate 11/0,
  docs gate passing.
- **Honest remaining.** Set operators (`and`/`or`/`unless`), `label_replace`/`label_join`,
  `sort`/`sort_desc`, subqueries, `absent_over_time`, range functions over subqueries or
  non-selector matrices, scalar operands containing selectors and vector matching with
  scalar operands still fall back to the shared evaluator and materialize matching series.
  Snapshots remain local to one process and are not shared across replicas; overwrites and
  deletes rebuild the index; columnar segments exist only in memory and snapshots; native
  histograms, exemplars and metadata are still not persisted. Workloads and workflow inputs
  are unchanged. On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M10 `monitor-benchmarks` workflow is green: 1.34M-series ingest 27.842 s (48,128.78 samples/s, 1,340 requests, p50 15.009 ms, p95 17.392 ms, p99 31.441 ms, max 111.631 ms) with the count query p50 121.846 ms (p95 126.635 ms, result `1340000`), the fastest count p50 recorded so far, and TSBS cpu-only with 4 workers ingested 10.475 s (34,367.33 samples/s) with the query p50 2.050 ms returning `1000` (a 0.5 ms shift on a tiny 1000-series query, consistent with runner noise); no SOTA claim is made.
## D-M11 corrections (Monitor set-operator, label-rewrite and sort pushdown)

- **Gap.** D-M10 left set operators (`and`/`or`/`unless`), `label_replace`/`label_join` and
  `sort`/`sort_desc` inside aggregations on the fallback path, so queries such as
  `sum(g_metric and on(job) h_metric)` or `sum by (team) (label_replace(...))` still
  materialized every matching series. Review of the parser also found that parenthesized
  subexpressions were parsed with `#parseComparison`, so any parenthesized set operator
  (`sum((g_metric or h_metric) * 2)`) failed to parse even though PromQL allows a full
  expression inside parentheses.
- **Corrections.** `packages/extensions/monitor/src/promql-eval.ts` exports
  `applyVectorSet` (set membership with the shared matching signatures and sort order),
  `applyLabelReplace` and `applyLabelJoin` (label rewriting with the shared duplicate
  labelset check and sort); `evalSet`, `evalLabelReplace` and `evalLabelJoin` now wrap those
  functions, so the index and the evaluator share one implementation. `promql.ts` parses
  `(` ... `)` with `#parseOr`, making parenthesized set operators valid everywhere an
  expression is accepted. `metrics-index.ts` adds `set`, `label` and `sort` nodes to
  `PushdownPlan`; `compileSetPlan` requires both sides to compile (a scalar side returns
  `null` so the shared evaluator reports the set-operator type error), `compileLabelPlan`
  compiles the `metric` operand and applies the shared label function, and
  `compileCallPlan` maps `sort`/`sort_desc` to a `sort` node with the shared `sortByValue`.
  `#evaluatePlan` evaluates the new nodes and all twelve aggregations continue to run over
  plan rows through `#evaluatePlanAggregate`.
- **Evidence.** `metrics-index.test.ts` now has 21 tests: the new set/label/sort parity
  test checks about 70 expressions against `evaluatePromql` (all twelve aggregations,
  default/`on`/`ignoring` matching, nested set trees, range-function operands, `offset`/`@`,
  `label_replace` capture/empty-deletion/name-rewrite cases, `label_join` separators and
  missing sources, composed label rewrites and `sort`/`sort_desc` inside aggregations).
  Error parity now covers set operators with scalar operands and duplicate labelsets
  produced by `label_replace`/`label_join`; malformed ASTs add a two-argument `sort`,
  non-vector `label_replace`/`label_join` operands and scalar `set` sides; the fallback
  list keeps 35 shapes; `query_range` parity adds set, label and sort expressions; a new
  `promql-subquery-labels.test.ts` case checks parenthesized set operators in aggregates
  and binaries, and `promql.test.ts` covers `StaleNaN` and non-finite numeric rows. Full
  verify: 893 real tests (892 pass, one `psql` skip), 138/138 source files at or above 95
  percent in all four dimensions with 113 at 100 percent (`metrics-index.ts`,
  `promql-eval.ts` and `promql.ts` all 100 percent in all four), lint clean across 301
  modules, layout gate 11/0, docs gate passing.
- **Honest remaining.** Subqueries, `absent_over_time`, range functions whose matrix
  argument is not one range selector, selector-bearing scalar operands and vector matching
  with scalar operands still fall back to the shared evaluator and materialize matching
  series. Snapshots remain local to one process and are not shared across replicas;
  overwrites and deletes still rebuild the index; columnar segments exist only in memory
  and snapshots; native histograms, exemplars and metadata are still not persisted.
  Workloads and workflow inputs are unchanged. On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M11 `monitor-benchmarks` workflow is green: 1.34M-series ingest 40.241 s (33,299.77 samples/s, 1,340 requests, p50 20.8 ms, p95 25.562 ms, p99 42.52 ms, max 389.173 ms) with the count query p50 283.427 ms (p95 507.007 ms, result `1340000`), and TSBS cpu-only with 4 workers ingested 14.725 s (24,446.97 samples/s) with the query p50 2.147 ms (p95 4.617 ms) returning `1000`. Compared with the D-M10 run (ingest 27.842 s, count p50 121.846 ms, TSBS 10.475 s / 2.050 ms), the unchanged ingest path and the 1000-series TSBS query slowed by similar ratios (1.45x and 1.41x), so the D-M11 reading is runner allocation variance rather than a pushdown regression; D-M11 adds only one AST compilation per query over the same index scan and makes no SOTA claim.
## D-M12 corrections (Monitor incremental delta snapshots and shared snapshot directories)

- **Gap.** D-M11 left every insert-only refresh rewriting the whole metrics index snapshot
  (one atomic base file per tenant/table) and restricted snapshots to the replica that wrote
  them, so a large table paid a full rewrite per ingest burst and a second replica could not
  reuse a snapshot even when both pointed at a shared volume.
- **Corrections.** `packages/extensions/monitor/src/index-snapshot.ts` adds delta documents:
  `metricsIndexSnapshotDelta` encodes the inserted `obs_metrics` rows in deflate-compressed
  chunks under a `kind: "delta"` header linked to the previous document by `baseRevision` and
  `baseChecksum`, and returns the checksum chaining the next delta;
  `parseMetricsIndexSnapshotChain` parses a base document plus zero or more delta documents,
  replays each delta through `MetricsIndex.insertRows` (the exact row path used by live
  ingest) and rejects any chain whose link, header, chunk, row, count, checksum or final
  revision does not match; `parseMetricsIndexSnapshot` remains the index-only wrapper, and
  `metricsIndexSnapshotLines` returns its trailer checksum so the store can chain deltas.
  `packages/node/src/http/monitor-index-snapshots.ts` appends a delta whenever a schedule
  carries rows for a higher revision than the last published document, merges pending delta
  rows across the debounce window, tracks the published revision/checksum/delta count, and
  compacts with one atomic base rewrite at `MONITOR_INDEX_SNAPSHOT_MAX_DELTAS = 16`, on any
  rebuild/overwrite/delete schedule, on non-increasing revisions, on an append failure, or
  when the pending rows cannot cover the gap to the published base. `load` consults the local
  directory first and then configured read-only `readDirs`; a restore from a shared directory
  records no local chain so the next write publishes a local base. `server.ts` passes the
  rows from the insert-only change log into `schedule` and forwards `readDirs`.
- **Evidence.** `index-snapshot.test.ts` gains 3 tests: delta chain round-trips with empty
  and multi-chunk deltas and exact restored series/samples parity, delta producer input
  validation, and a rejection matrix covering broken chain links, non-increasing revisions,
  every delta header field, document boundaries, row-chunk decoding and replayed count
  mismatches. `monitor-index-snapshots.test.ts` gains 4 tests: store-level delta append,
  merged pending rows, chain fill and compaction, non-increasing/empty/full-override
  schedules and append failure fallback; shared-directory restore precedence with local
  snapshot authoritative; a real server insert-only refresh appending a delta restored across
  restart; and a replica restoring a poisoned shared snapshot (999), falling through from a
  stale local snapshot and rebuilding when the shared copy is corrupt. Full verify: 900 real
  tests (899 pass, one `psql` skip), 138/138 source files at or above 95 percent in all four
  dimensions with 113 at 100 percent (`index-snapshot.ts` and
  `monitor-index-snapshots.ts` all 100 percent; `server.ts` 99.49 percent lines and 98.92
  percent branches), lint clean across 301 modules, layout gate 11/0,
  docs gate passing.
- **Honest remaining.** Shared directories are read-only for the restoring replica and
  concurrent writers to one snapshot file are not coordinated; overwrites, deletes and
  rebuilds still rewrite the base; columnar segments persist only inside snapshot chunks;
  native histograms, exemplars and metadata are still not persisted. Subqueries,
  `absent_over_time`, range functions over non-selector matrices and selector-bearing scalar
  operands still fall back to the shared evaluator. Workloads and workflow inputs are
  unchanged. On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M12 `monitor-benchmarks` workflow is green: 1.34M-series ingest 28.339 s (47,284.15 samples/s, 1,340 requests, p50 15.153 ms, p95 17.835 ms, p99 33.264 ms, max 180.943 ms) with the count query p50 107.486 ms (p95 109.989 ms, result `1340000`), and TSBS cpu-only with 4 workers ingested 11.100 s (32,431.96 samples/s) with the query p50 1.306 ms (p95 2.797 ms) returning `1000`. Snapshot delta writes are not on the query path and the workloads are unchanged from D-M11; the count query p50 is the fastest recorded so far and no SOTA claim is made.
  These are planned gaps, not design targets.

## D-M13 corrections (Monitor columnar segment store and vectorized aggregate pushdown)

- **Gap.** D-M12 persisted monitor snapshots as base plus delta documents and could restore
  them across replicas, but every query still rebuilt the whole `MetricsIndex` in memory
  (parsing and replaying every series and sample on load), and snapshots encoded columnar
  segments only inside compressed snapshot chunks rather than as a queryable on-disk table.
  Large tables therefore paid full restoration and full in-memory scans for narrow
  selector/aggregation queries.
- **Corrections.** `packages/extensions/monitor/src/columnar-store.ts` adds a disk columnar
  table: per tenant/table `<base>.manifest.json` and `<base>.segments.bin`, with one
  deflate-compressed block per (512-series chunk, hourly window) encoded by
  `encodeMetricSeriesChunk`, a manifest carrying `v`, `revision`, `series`, `samples`,
  `blocks`, `bytes`, `chunks`, compressed base64 `seriesMeta` chunks and a validated
  `blockIndex` of `[chunk, hour, minTs, maxTs, offset, length, seriesCount, sampleCount]`
  tuples, plus global series ids assigned in canonical sorted order. `openMetricColumnarTable`
  rejects (returns `null`) any manifest with wrong field types or ranges,
  `chunks !== ceil(series/512)`, per-chunk block count mismatches, invalid block tuples,
  non-increasing chunk/hour order, non-contiguous offsets, inconsistent totals or metadata
  payloads, or a segment file whose size differs from `bytes`; `buildMetricColumnarFiles`
  validates producer inputs. `ColumnarMetricsTable` implements the new `MetricsQuerySource`
  read interface, opens blocks lazily through an LRU cache of 32 blocks, reads only the
  hourly blocks and series chunks that a query touches, binary-searches canonical sorted
  series ids, prunes by selector postings and time range, and throws
  `E_MONITOR_COLUMNAR_CORRUPT` (500, retryable) while setting `corrupt` when a block fails
  decompression, decoding, series-count/sample-count checks, id membership/order/chunk
  ownership, or time-window checks. `compileVectorizedAggregate` compiles single instant
  selectors (optional `offset`) under parameterless scalar aggregations (`count`, `sum`,
  `avg`, `min`, `max`, `group`, `stddev`, `stdvar`) with no grouping or `by`/`without` into
  `Float64Array` timestamp/value passes and matches `MetricsIndex.query` and
  `evaluatePromql` value for value; all other shapes fall back to the shared evaluator.
  `promql-eval.ts` and `metrics-index.ts` export the shared helpers (`aggregateValue`,
  `createAggregateBucket`, `addToAggregateBucket`, `seriesIdentity`,
  `isUniversalNameMatcher`, `collectSelectors`, `SCALAR_AGGREGATIONS`) instead of copying
  them; `query.ts` and `gateway.ts` now read through `MetricsQuerySource`.
  `MonitorIndexSnapshotStore` writes columnar files atomically after every base rewrite
  (best effort, removing `.tmp` on failure), adds `loadColumnar` with local-first lookup and
  sibling directories of `readDirs`, and keeps `columnar: false` for snapshot-only use;
  `server.ts` caches `{kind: "index" | "columnar"}` by revision, keeps insert-only delta
  appends on the index cache, repairs a corrupt columnar table through a scheduled base
  rewrite after falling back to the snapshot, and rebuilds from rows when both fail.
  `E_MONITOR_COLUMNAR_CORRUPT` is registered in both monitor and node error codes.
- **Evidence.** `columnar-store.test.ts` adds 9 tests: round-trip of 600 series across two
  chunks and two hours with lazy block reads, cache counts and revision rejection; empty
  index and producer input validation; 32 vectorized expressions x 16 evaluation times
  compared value for value with `MetricsIndex.query` and `evaluatePromql` (including
  `offset`, regex selectors, `by`/`without`, NaN/Inf, negative time and `-0`); 17 fallback
  shapes plus constructed range-selector and parameterless-`topk` ASTs; selector matching,
  union, range pruning, negative hours, infinite bounds and chunk-match skipping; corrupt
  block naming `E_MONITOR_COLUMNAR_CORRUPT` with narrow reads and cache hits; the 32-block
  LRU bound; 60+ malformed manifest/metadata/directory cases and segment size/missing-file
  checks; and a block validation matrix covering series counts, unknown or out-of-order ids,
  chunk ownership, time windows, sample counts, bad deflate and truncation.
  `monitor-columnar.test.ts` adds 9 integration tests against a real server and file system:
  default columnar writes with restart precedence over a poisoned snapshot and
  `columnar: false` fallback; tenant isolation; insert-only rebuild refreshing the columnar
  table; delta appends leaving the columnar table stale until an overwrite/delete base
  rewrite; corrupt-block first failure then self-heal and repaired table; snapshot plus
  columnar corruption rebuilding from rows; replica restore from a shared directory without
  mutating shared bytes; columnar directory creation failure not blocking snapshots or
  queries; and replace failure cleaning `.tmp` while keeping snapshots. Full verify: 918
  real tests (917 pass, one `psql` skip), 139/139 source files at or above 95 percent in all
  four dimensions with 114 at 100 percent (`columnar-store.ts` and
  `monitor-index-snapshots.ts` 100 percent all four; `server.ts` 99.5 percent lines and
  98.94 percent branches), lint clean across 304 modules, layout gate 11/0, docs gate
  passing.
- **Honest remaining.** The columnar table is derived from the snapshot base and stays at
  the old revision while deltas append, so it is refreshed only by the next base rewrite
  (overwrite, delete, rebuild or compaction); native histograms, exemplars and metadata are
  still not persisted; the vectorized path covers single-selector parameterless scalar
  aggregations only, while range functions, `@`, grouping, parameterized or ranking
  aggregations, set/label/sort and arithmetic expressions fall back; the block cache is per
  open table instance. Subqueries, `absent_over_time`, range functions over non-selector
  matrices and selector-bearing scalar operands still fall back to the shared evaluator.
  Workloads and workflow inputs are unchanged. On the GitHub-hosted runner (16 GB / 4 vCPU, Tier A) the D-M13 `monitor-benchmarks` workflow is green: 1.34M-series ingest 24.732 s (54,180.3 samples/s, 1,340 requests, p50 13.459 ms, p95 15.878 ms, p99 33.713 ms, max 109.586 ms) with the count query p50 166.837 ms (p95 169.682 ms, result `1340000`), and TSBS cpu-only with 4 workers ingested 14.545 s (24,749.88 samples/s) with the query p50 1.861 ms (p95 2.683 ms) returning `1000`. The benchmark server keeps the in-memory metrics index warm and never restarts, so these unchanged workloads do not exercise the new columnar table; compared with the D-M12 run (ingest 28.339 s, count p50 107.486 ms, TSBS 11.100 s / 1.306 ms), ingest was faster while both queries slowed, which points to runner allocation variance rather than a query-path regression (D-M13 only adds an optional columnar load on cold cache and leaves the warm index path unchanged), and no SOTA claim is made.

## D-N6m corrections (pinned W3C SPARQL 1.1 conformance gate and semantics fixes)

- **Objective.** Turn the ad-hoc W3C SPARQL 1.1 reading into a repository-owned,
  pinned-revision gate and fix every parser and evaluator defect it exposes. The suite is
  checked out at `w3c/rdf-tests` revision `dfc065739624865bf58f1aa608bfdbc8b0850345`; the
  local entry is `pnpm run verify:sparql` (`scripts/verify-sparql-conformance.mjs`) and the
  CI job `sparql-conformance` checks the same revision into `.rdf-tests-src`.
- **Harness.** The script walks `sparql/sparql11/**/manifest.ttl`, loads `.ttl`/`.nt` data
  through `parseTurtle`/`parseNTriples`, evaluates queries with `evaluateSparql`, compares
  `.srx`/`.srj` SELECT/ASK results by term-exact multiset and compares CONSTRUCT `.ttl`
  results as triple multisets. It prints separate positive-syntax, negative-syntax and
  query-evaluation counts plus an `UNSUPPORTED BY REASON` breakdown; parse errors and
  mismatches are failures, never silently counted as unsupported.
- **Syntax and parser additions.** Single-, double- and triple-quoted strings with
  `\b`/`\t`/`\n`/`\r`/`\f`/`\"`/`\'`/`\\` and `\uXXXX`/`\UXXXXXXXX` escapes
  (surrogate and out-of-range code points rejected); blank-node labels, `[...]` property
  lists and `(...)` RDF collections in query patterns; `GRAPH [SILENT]` patterns and
  `FROM`/`FROM NAMED` dataset clauses parsed and then refused by name with
  `E_SEMANTIC_UNSUPPORTED` (`NAMED_GRAPH`/`DATASET_CLAUSE`); zero-variable `VALUES () { () }`;
  empty `IN ()`/`NOT IN ()`; extension-function calls parsed and then refused by name with
  `EXTENSION_FUNCTION`; subqueries required to start a group; unique projection aliases
  that do not collide with variables in scope; `GROUP BY` validation that accounts for
  trailing `VALUES` variables.
- **Evaluator semantics fixes (real product bugs).** Plain literals and `xsd:string`
  compare equal in `termEquals`; trailing `VALUES` in aggregate queries joins per group
  after grouping instead of before grouping; `AVG` over an empty group returns
  `xsd:integer` `0`; `CONCAT` rejects non-string arguments instead of stringifying them;
  `ENCODE_FOR_URI` accepts language-tagged string literals. New built-ins: `MD5`, `SHA1`,
  `SHA256`, `SHA384`, `SHA512`, `YEAR`, `MONTH`, `DAY`, `HOURS`, `MINUTES`, `SECONDS`,
  `TIMEZONE`, `TZ`, `NOW`, `RAND`, `UUID`, `STRUUID`, `IRI`/`URI`, plus zero-argument
  `CONCAT()`/`COALESCE()`, multiple `HAVING` constraints, trailing `VALUES` on `ASK` and
  `CONSTRUCT`, and `CONSTRUCT` `GROUP BY`/`HAVING`/trailing `VALUES` modifiers.
- **Algebra coverage.** `SPARQL_ALGEBRA_COVERAGE` grows from 26 to 28 entries with
  `DATASET` and `GRAPH`; both parse and fail with named refusals at evaluation time.
- **Readings.** Positive syntax 68/68, negative syntax 41/41, query evaluation 201/201 with
  zero mismatches. 114 query-evaluation cases are classified unsupported by reason:
  70 entailment-regime, 14 named-graph data, 8 Turtle blank-node data, 7 extension
  functions (including six XSD casts), 6 SERVICE allowlist, 3 TriG data, 3 TSV result
  format, 2 blank-node results, 1 RDF-collection result.
- **Tests and gate evidence.** `packages/node/test/sparql-conformance.test.ts` adds 8 real
  tests for string escapes, blank-node/collection patterns, subquery and alias scoping,
  `GRAPH`/`FROM`/extension-function refusals, hash/date-time/UUID/IRI built-ins, zero-arg
  functions, multiple `HAVING`, `ASK`/`CONSTRUCT` trailing `VALUES` and `CONSTRUCT`
  grouping. Full `pnpm run verify`: 926 real tests (925 pass, one `psql` skip, 0 fail),
  139/139 source files at or above 95 percent in all four dimensions (114 at 100 percent),
  `sparql.ts` 99.76 percent lines/statements, 100 percent functions, 98.14 percent
  branches, lint clean across 306 modules, layout gate 11/0, docs gate passing. The
  GitHub-hosted CI run `51582747576` is green: `product-verify`, `docs-gate`,
  `monitor-remote-write-compliance` and `sparql-conformance` jobs all succeed; `Push on
  master` run `51582746714` and `monitor-benchmarks` run `51582747501` also succeed.
- **Honest remaining.** Named graph storage (`FROM`/`GRAPH` evaluation, TriG), the Turtle
  blank-node data model (still refused with `RDF_BLANK_NODE`; 8 query-evaluation
  fixtures and 2 blank-node results are skipped), XSD casts and extension functions, configured `SERVICE` federation,
  entailment-regime manifests, and the harness's TSV/blank-node-identity/RDF-collection
  result comparison limits remain outside the pinned gate's passing profile; every skipped
  case is listed by reason.

## D-N6n corrections (named graph datasets, TriG, blank-node data model and XSD casts)

- **Objective.** Close the highest-value gaps left by D-N6m without leaving the pinned W3C gate:
  persistent named graph datasets with real `FROM`/`FROM NAMED`/`GRAPH` evaluation, TriG
  loading, an RDF blank-node data model across parsing, persistence, reasoning and query
  results, XSD cast functions, `BNODE`, and blank-node/collection `CONSTRUCT` templates.
- **Data model and storage.** `RdfBnode` joins `RdfTerm` and `RdfSubject`; `serializeTerm`
  emits `_:label`, `termToJson` emits `{"bnode":"label"}`, `termEquals` compares labels and
  `parseStoredTriples` accepts node subjects while rejecting literal subjects. Ontology
  records gain optional `namedGraphs: { iri, triples }[]` (`OntologyNamedGraph` in
  `@agentix-e/novadb-specs`); `ontologyDatasetDigest` hashes default and named graphs
  canonically, `parseStoredNamedGraphs` validates replay and `ONTOLOGY_LOAD` adds
  `encodingTag: "trig"` (persisted through WAL, replayed on restart, tenant-merged or scoped
  by `ruleSetId`, with `tripleCount` counting the whole dataset and `namedGraphCount` when
  named graphs exist). `QueryEnvironment` exposes `namedGraphsOf` so the HTTP query path
  passes persisted named graphs into the evaluator.
- **Turtle, TriG and parsing.** Turtle 1.1 parses `_:label`, `[...]` property lists and
  `(...)` collections expanded through `rdf:first`/`rdf:rest`/`rdf:nil`, assigning
  collision-free deterministic anonymous labels and supporting relative document bases.
  `parseTrig(content, baseIri)` returns `{ defaultGraph, namedGraphs }` for `GRAPH <iri>`,
  prefixed/blank graph labels, bare blocks and default-graph triples, tolerating omitted
  statement dots before `}` and reopening existing named graphs.
- **SPARQL evaluation.** `resolveDataset` implements `FROM` (merged default graph) and
  `FROM NAMED` (named-only selection) over provided named graphs; `GRAPH <iri>` yields empty
  solutions for a missing graph, `GRAPH ?g` iterates dataset graph names and handles already
  bound variables; all query forms (`SELECT`/`ASK`/`CONSTRUCT`/`DESCRIBE`) share the dataset
  resolution. `xsd:boolean|integer|decimal|double|float|string` casts implement XPath lexical
  rules with whitespace collapse and `INF`/`-INF`/`NaN`; non-cast extension functions remain
  refused with `EXTENSION_FUNCTION`. `BNODE()` allocates fresh `qN` labels, `BNODE(str)` is
  scoped per solution, and `CONSTRUCT` templates instantiate `_:label`/`[...]`/`(...)` with
  fresh per-solution `cN` labels and RDF list expansion.
- **Harness.** The pinned script loads `.trig` through `parseTrig`, loads `qt:graphData`
  into named graphs keyed by the declared reference IRI, compares blank-node result rows by
  bijection isomorphism, parses DAWG `rs:ResultSet` Turtle results and passes each row's
  base IRI to Turtle/N-Triples parsing.
- **Readings.** Positive syntax 68/68, negative syntax 41/41, query evaluation 234/234 with
  zero mismatches (was 201/201 with 114 unsupported). 81 query-evaluation cases remain
  classified unsupported by named reason: 70 entailment-regime, 6 SERVICE allowlist,
  1 variable SERVICE endpoint, 3 TSV result format and 1 RDF/XML data format.
- **Tests and gate evidence.** `turtle.test.ts` now has 11 tests (Turtle blank-node/collection/
  relative-base parsing, TriG datasets and malformed blocks, and an HTTP `ONTOLOGY_LOAD`
  `trig` test covering `GRAPH <iri>`, `GRAPH ?g`, `FROM`, `FROM NAMED`, tenant merge and
  restart replay); `sparql-conformance.test.ts` covers named graph datasets, XSD cast matrix,
  `BNODE`, blank-node matching and `CONSTRUCT` templates; `sparql-vector.test.ts` covers
  ontology dataset digests and stored named graph validation. Local `pnpm run verify`: 933
  real tests (932 pass, one `psql` skip, 0 fail), 139/139 source files at or above 95 percent
  in all four dimensions (111 at 100 percent in all four), `sparql.ts` 99.3/99.3/100/96.6,
  `turtle.ts` 100/100/100/98.05, `ontology.ts` 99.56/99.56/100/98.42, `engine.ts`
  99.94/99.94/100/98.7, `reasoning.ts` 100/100/100/99.49, `rdf-index.ts` 100/100/100/96.42;
  lint clean across 306 modules, layout gate 11 documented packages with 0 deviations.
  `pnpm run verify:sparql` prints the 68/41/234 readback with 81 named unsupported cases.
  Pushed commit `5ffa0fc`; GitHub-hosted workflow `docs-gate` run `51587824558` succeeds
  with `product-verify`, `monitor-remote-write-compliance`, `docs-gate` and
  `sparql-conformance` all green; `Push on master` run `51587822816` and
  `monitor-benchmarks` run `51587824574` also succeed (both TSBS and high-cardinality).
- **Honest remaining.** Configured `SERVICE` federation beyond the allowlist, variable
  `SERVICE` endpoints, the harness's TSV result format and RDF/XML data fixtures, and
  entailment-regime manifests remain outside the passing profile; `GRAPH SILENT` parses but
  is not distinguishable from strict empty-graph semantics; `listOntologies` does not yet
  project named graph summaries to API clients even though records persist them.

## D-N6o corrections (fixed-suite harness gaps, IRI fidelity, `SERVICE SILENT` semantics and RDF/XML)

- **Objective.** Keep the pinned W3C gate honest and close the next correctness gaps it exposes:
  every manifest entry must actually run, absolute IRIs must survive parsing verbatim,
  `SERVICE SILENT` must follow the SPARQL 1.1 identity-join rule, and RDF/XML must be a real
  loadable input format.
- **Harness defects fixed.** `parseManifest` anchored entries with `^:` so the thirteen indented
  ` :subqueryNN` entries in `subquery/manifest.ttl` were silently skipped; the pattern now allows
  leading spaces and tabs, which immediately uncovered new comparable cases. `inspectEntry` no
  longer counts the `qt:data` inside a `qt:serviceData [...]` block as a local data reference
  (it strips those blocks first), which previously produced doubled row counts for federated
  cases. The harness now parses `.tsv` result tables (`?var` header, unbound empty cells,
  IRI/blank-node/escaped strings with language tags and datatypes, bare integers, decimals,
  doubles and booleans), loads `.rdf` data through `parseRdfXml`, and evaluates every
  referenced `SERVICE` request against its `qt:serviceData` fixture (recursively, including
  nested `SERVICE`) to build a real frozen remote slice keyed by the request; fixture queries
  that cannot be evaluated (variable endpoints) degrade to an empty remote so the product
  classification still applies. Numeric comparison of expected terms reuses the shared
  `numericValue` helper so TSV literals compare by value rather than syntax.
- **Turtle IRI fidelity bug.** `resolveIri` and `setBase` normalized every resolved reference
  through `new URL(...).href`, so a prefixed expansion such as `<http://www.example.org>`
  concatenated with local name `a` became `http://www.example.org/a` and truncated bases gained
  a trailing slash. Absolute IRIs (`^[A-Za-z][A-Za-z0-9+.-]*:`) are now validated and returned
  verbatim, and only relative references resolve against the base through the placeholder
  origin `http://document.invalid/` (stripped again for relative document bases).
- **`SERVICE SILENT` semantics bug.** A rejected silent fetch used to be rewritten into
  `503 FEDERATED_SILENT_REJECTED`, contradicting SPARQL 1.1 where `SILENT` substitutes a
  single empty solution joined with the left-hand side. The evaluator now leaves left solutions
  intact with remote variables unbound; a missing, non-allowlisted or failed slice under
  `SILENT` does not raise, non-`SILENT` failures still throw the underlying named error with its
  details, and a response with no fetched slice keeps `federated: false` and `anchors: []`.
  `FEDERATED_SILENT_REJECTED` and `SERVICE_SILENT_BOUNDARY` are removed; the ontology error
  catalogue has 21 codes.
- **RDF/XML.** New `packages/node/src/ontology/semantics/rdfxml.ts` exports
  `parseRdfXml(content, baseIri)`: a self-contained XML lexer and recursive-descent parser
  (entities, CDATA, comments, processing instructions, namespaces, attribute decoding) mapped
  to RDF triples — `rdf:RDF`, `rdf:Description`, typed node elements, `rdf:about`/`ID`/`nodeID`/
  `resource`/`datatype`, `xml:base`/`xml:lang` scoping and reset, property attributes, nested
  node elements, `rdf:parseType="Resource"`/`"Collection"`, empty property elements writing the
  empty string, collision-free `bN` relabelling of anonymous nodes and `rdf:ID` resolved to
  `base#ID`. `rdf:parseType="Literal"` is refused with `422 E_SEMANTIC_UNSUPPORTED`
  (`feature: RDF_XML_LITERAL`); malformed documents fail with `SPARQL_PARSE_ERROR`. It is
  re-exported from `packages/node/src/ontology/index.ts` and `ONTOLOGY_LOAD` accepts
  `encodingTag: "rdfxml"` (stored as the default graph with no named graphs, persisted and
  replayed through WAL exactly like `ttl`); `BAD_CODEC` now lists `nt`, `ttl`, `trig` and
  `rdfxml`.
- **Readings.** Positive syntax 68/68, negative syntax 41/41, query evaluation 258/258 with
  zero mismatches (was 234/234 with 81 unsupported). 71 query-evaluation cases remain
  unsupported by named reason: 70 entailment-regime and 1 variable `SERVICE` endpoint.
- **Tests and gate evidence.** New `rdfxml.test.ts` (5 tests: description/typed literal/
  resource/`xml:base`/relative and protocol-relative IRI/no-base, absolute IRI fidelity,
  typed nodes, property attributes, language scoping, `nodeID` self-reference, `rdf:ID`,
  Collection/Resource/nested/empty elements/CDATA/anonymous relabelling, entities, default
  namespaces, comments/PIs and the full malformed/unsupported rejection matrix, 100 percent in
  all four dimensions); `turtle.test.ts` adds verbatim absolute IRI, relative/protocol-relative
  IRI and invalid base coverage plus an HTTP `ONTOLOGY_LOAD` `rdfxml` round trip and a 422
  malformed request; `service-federation.test.ts` and `sparql-query-forms.test.ts` assert the
  identity-join behaviour at evaluator and HTTP level (local rows survive with `?rn` unbound,
  `federated: false`, `anchors: []`, one fetch) and that non-`SILENT` failures still raise.
  Local `pnpm run verify`: 940 real tests (939 pass, one `psql` skip, 0 fail), 140/140 source
  files at or above 95 percent in all four dimensions (112 at 100 percent), `rdfxml.ts`
  100/100/100/100, `turtle.ts` 100/100/100/98.08, `sparql.ts` 99.29/99.29/100/96.6,
  `ontology.ts` 99.56/99.56/100/98.42, `engine.ts` 99.94/99.94/100/98.7, `query.ts`
  100/100/100/99.54; lint clean across 308 modules. `pnpm run verify:sparql` prints the
  68/41/258 readback with 71 named unsupported cases. Pushed commit `59de050`; GitHub-hosted
  workflow `docs-gate` run `51593296474` succeeds with `product-verify`,
  `monitor-remote-write-compliance`, `docs-gate` and `sparql-conformance` all green;
  `Push on master` run `51593295815` and `monitor-benchmarks` run `51593296480` also succeed.
- **Honest remaining.** The entailment-regime manifests (70 cases) and variable `SERVICE` endpoints
  remained outside the passing profile at this step (variable endpoints are implemented in D-N6p below); TSV support is a harness result-format capability while
  the HTTP query response stays JSON; the federated W3C cases use the harness's local
  `qt:serviceData` simulations and a real deployment still needs `federation.allow` entries;
  and the harness still bridges expected SPARQL JSON terms into internal terms through
  `jsonToTerm` rather than binding them directly.

## D-N6p corrections (variable `SERVICE` endpoints, deterministic endpoint discovery and projection refusal)

- **Objective.** Close the last non-entailment gap in the pinned W3C query-evaluation profile:
  `SERVICE ?var { ... }` endpoints must resolve per solution without introducing network I/O
  into the deterministic evaluator, while keeping the federation allowlist, quota, timeout,
  ETag anchoring and read-only projection rules unchanged.
- **Parser and request model.** `SERVICE [SILENT] ?var { ... }` parses into a service element
  and a `SparqlServiceRequest` carrying `variable: "var"` and `iri: null` (constant endpoints
  keep their IRI and `variable: null`). `serviceSliceKey(requestKey, endpointIri)` returns
  the request key for constant endpoints and `${key}\u0000${iri}` for variable endpoints so a
  single request can own one frozen slice per bound endpoint. The parse error for an invalid
  endpoint token now reads `service endpoint IRI or variable`.
- **Deterministic evaluator.** Constant endpoints keep their existing slice lookup. Variable
  endpoints are resolved per left-hand solution: solutions whose endpoint variable is unbound
  or bound to a non-IRI match nothing, unless `SILENT` keeps the solution with remote variables
  unbound; an IRI binding looks up only the slice keyed by that request and bound IRI, adds
  its anchor once, records its remote variables for the cross-DC `SUM` guard, and joins that
  solution with the slice rows. Missing or failed slices raise the existing named errors
  (`SERVICE_IRI_NOT_ALLOWED` with `allowKey` plus `iri`/`degraded`, or the failure's code and
  details) unless `SILENT` reduces them to the identity join. `SparqlOptions.probeServices`
  enables a discovery pass that reports every `(key, boundIri)` pair and treats not-yet-frozen
  endpoints as the identity join. `probeQueryServices(body, env, remote)` validates a body
  exactly like execution and returns the discovered bindings; `Engine.probeServices` exposes
  it, and `engine.inspectServices` still returns the parsed requests.
- **Federation orchestration and admission.** `queryWithServiceFederation` fetches constant
  endpoints once, then runs a fixed-point discovery loop for variable endpoints: each probe
  pass reports bound endpoints, unseen `(request, IRI)` pairs are fetched as concrete requests
  through `ServiceFederationClient.fetchAll` under the existing allowlist, quota, timeout,
  ETag and `maxPathNodes` admission, and the loop stops when a round produces no new endpoint
  or after eight discovery rounds (`MAX_SERVICE_DISCOVERY_ROUNDS`). An endpoint still
  unresolved at the cap fails the final evaluation with `SERVICE_IRI_NOT_ALLOWED` carrying the
  bound IRI. `fetchAll` itself refuses an unresolved variable request with a named failure
  instead of guessing an endpoint.
- **Projection boundary.** `evaluateProjectionQuery` now rejects any query containing a
  `SERVICE` clause up front through `collectSparqlServices` with
  `422 E_ONTOLOGY_BAD_QUERY` and `context.cause: "SERVICE_IRI_NOT_ALLOWED"`, so variable
  endpoints cannot weaken the read-only projection's refusal of federation.
- **Behavior change.** `SERVICE ?var` previously failed with `422 E_SEMANTIC_UNSUPPORTED`
  (`feature: "SERVICE_ENDPOINT_VARIABLE"`); that refusal is removed. Existing static endpoint
  semantics, message-free normal responses and error shapes are unchanged, and the old tests
  that asserted the refusal were updated to assert the new per-solution behavior.
- **Readings.** Pinned W3C `rdf-tests` revision `dfc065739624865bf58f1aa608bfdbc8b0850345`
  (`pnpm run verify:sparql`): positive syntax 68/68, negative syntax 41/41, query evaluation
  **259/259** with zero mismatches (was 258/258); **70** cases remain unsupported by name and
  they are all entailment-regime manifests. Local gate: 952 real tests (951 pass, one `psql`
  skip, 0 fail; +12 new tests), 140/140 source files at or above 95 percent in all four
  dimensions (112 at 100 percent), with `sparql.ts` 99.31/99.31/100/96.57, ontology
  `federation.ts` 100/100/100/97, `service/federation.ts` 100/100/100/100, `query.ts`
  100/100/100/99.55 and `projection.ts` 100/100/100/96.96; lint clean across 309 modules;
  layout gate 11 documented packages with 0 known deviations; documentation gate passing.
- **Tests and evidence.** New `packages/node/test/service-variable.test.ts` (12 tests): parse
  and `collectSparqlServices` for `SERVICE ?var` / `SILENT ?var`, per-solution slice selection
  with per-endpoint anchors, unbound and non-IRI endpoint handling with and without `SILENT`,
  missing and failed slice raising with `iri`/`degraded` context, probe-mode recording and
  identity joins, `probeQueryServices` non-SPARQL and with/without remote, unresolved dynamic
  `fetchAll` failure, two real HTTP endpoints resolved per local binding, a real two-round
  discovery where the second endpoint comes from a first remote slice, per-endpoint allowlist
  refusal with `SILENT` identity, unbound endpoint over HTTP, and a nine-endpoint chain that
  stops after the eight-round discovery bound with a named failure. `service-federation.test.ts`,
  `sparql-query-forms.test.ts`, `sparql-vector.test.ts` and `projection.test.ts` updated for
  the new behavior and the projection refusal; `scripts/verify-sparql-conformance.mjs` now
  simulates every fixture endpoint for a variable endpoint request and keys slices with
  `serviceSliceKey`, so the W3C `service05` case runs through the real evaluator.
- **Honest remaining.** The 70 entailment-regime manifests remain outside the passing
  profile; binding push-down (sending local `VALUES` or early-bound variables into the remote
  query) is not implemented and remote queries remain `SELECT * WHERE { pattern }`; discovery
  is bounded to eight rounds and a longer dependency chain fails closed; the W3C federated
  cases still use local `qt:serviceData` simulations rather than live endpoints; and the
  production projection still refuses all `SERVICE` clauses by design.

## D-N6q corrections (entailment regime scoring and RDFS closure completeness)

- **Objective.** Score the 70 W3C entailment-regime manifests instead of skipping the whole
  `entailment` directory, and use that scoring to find and fix real gaps in the product
  closure rather than in the harness.
- **Harness regime selection.** `inspectEntry` now parses `regimes` through
  `readEntailmentRegimes`, which reads both `sd:entailmentRegime ent:X` and the list form
  `sd:entailmentRegime ( ent:X ent:Y )`. `selectEntailmentRegime` picks the strongest regime
  the product implements from the declared set (`RDFS`, then `D`, then `RDF`) and returns
  `simple` when a case declares none. Cases whose declared set contains no supported regime
  stay unsupported and are reported as `entailment-regime:<declared list>` instead of the
  former blanket `entailment-regime`.
- **Closure per regime.** `closeUnderRegime` closes the loaded data graph before evaluation:
  `RDFS` calls `evaluateAssessment({profile: "rdfs", onInconsistency: "report"})`, `RDF`
  adds the rdf1 typing of every predicate in the harness, and `D` keeps the value-space
  equality of the shared term layer without materialising literal surrogates. The closed
  graph goes through the real `evaluateSparql` evaluator and the existing multiset and
  blank-node-isomorphism comparison.
- **Product defects found and fixed in `packages/node/src/ontology/reasoning/reasoning.ts`.**
  1. **rdfs2/rdfs3 dropped declarations.** `mapIriObjects` kept only the first
     `rdfs:domain`/`rdfs:range` object per property, so a property with several
     declarations only typed instances with one of them (the old `duplicateDomain` test
     pinned the dropped declaration). `mapIriObjectLists` now groups every IRI object and
     all declarations fire.
  2. **Missing vocabulary axioms.** The closure never fired rdf1, rdfs6 or rdfs10, so
     `rdf01` (ASK `ex:b rdf:type rdf:Property`), `rdfs05` and `rdfs11` (reflexive
     subClassOf/subPropertyOf rows), `sparqldl-02`, `sparqldl-03` and
     `paper-sparqldl-Q1-rdfs` missed expected answers. `applyVocabularyRules` now adds
     `p rdf:type rdf:Property`, `p rdfs:subPropertyOf p` and `c rdfs:subClassOf c` for
     every predicate and class in the snapshot under every runtime profile; the axioms
     apply to the graph's own vocabulary too, so `rdf:type`, `rdfs:subClassOf`,
     `rdfs:subPropertyOf` and `rdf:Property` are themselves typed and reflexive.
- **Behavior changes.** `assess` and both projection closures now carry the vocabulary
  axioms, so fact counts and closure digests differ from earlier builds. In
  `packages/node/test/assess.test.ts` the `shared` budget case counts nine distinct nodes
  (five data nodes plus the four vocabulary IRIs) instead of four, and the `duplicateDomain`
  case expects both declared domain classes to type the subject. In
  `packages/node/test/projection.test.ts` `evaluateProjectionEntail` reports derived facts
  on an inconsistent graph while still reporting inconsistency instead of throwing.
- **Readings.** Pinned W3C `rdf-tests` revision `dfc065739624865bf58f1aa608bfdbc8b0850345`
  (`pnpm run verify:sparql`): positive syntax 68/68, negative syntax 41/41, query evaluation
  **299/299** with zero mismatches (was 259/259), and **30** cases remain unsupported by
  name: 26 declare only OWL-Direct and/or OWL-RDF-Based and 4 declare RIF. Per-regime score
  printed as `ENTAILMENT SCORING` and stored by `--report`: `rdfs` 36/36, `rdf` 3/3,
  `d` 1/1, `simple` 0.
- **Diagnostic only.** Running the 26 OWL-only cases under the bounded OWL RL and OWL EL
  closures matches the expected answer for 3 of them (`lang`, `plainLit`,
  `paper-sparqldl-Q4`) in both profiles. They are not counted as passes because the
  declared regime has no engine and 23 of 26 disagree.
- **Tests and gate evidence.** `packages/node/test/assess.test.ts` gains one test that
  drives multiple domains/ranges, rdf1, rdfs6, rdfs10 and blank-node subjects through the
  `rdfs`, `owl2rl` and `owl2el` profiles, and updates the `duplicateDomain` and node-budget
  expectations; `packages/node/test/projection.test.ts` accepts derived vocabulary facts on
  a conflicting graph. Local `pnpm run verify`: 953 real tests (952 pass, one `psql` skip,
  0 fail), 140/140 source files at or above 95 percent in all four dimensions (114 at
  100 percent, `reasoning.ts` 100/100/100/100), lint clean across 309 modules, layout gate
  11 documented packages with 0 deviations. `pnpm run verify:sparql` prints the 68/41/299
  readback with 30 named unsupported cases and the per-regime scores.
- **Honest remaining.** OWL Direct, OWL RDF-Based and RIF entailment are unimplemented and
  reported by name; the RDFS closure still does not materialise the remaining RDFS/RDF
  axiomatic triples (rdfs4a/rdfs4b, rdfs8, rdfs12, rdfs13, rdfs1, rdf2) and D-entailment
  emits no literal surrogates; RDF entailment lives in the harness rather than a product
  profile; TSV remains a harness result format; and binding push-down, SPARQL Update and
  Graph Store remain future work.

## D-N6r corrections (SERVICE binding push-down seeds and ablation)

- **Objective.** Reduce the work a federated `SERVICE` request asks of a remote endpoint by
  pushing the left-hand join bindings the local evaluation already knows, without changing
  result multisets, preserving the frozen-slice determinism boundary and keeping remote
  admission under `maxPathNodes`.
- **Seed discovery.** `evaluateSparql` accepts a `seedServices` callback. When present, every
  `SERVICE` clause (constant and variable) evaluates as the identity join and constant clauses
  report a `SparqlServiceSeed` computed by `computeServiceSeed` from the current left-hand
  solutions. `certainPatternVars` under-approximates the variables every solution of the
  inner group binds: triple variables, fully bound `VALUES` columns, nested groups and `GRAPH`
  variables count; `UNION` keeps only the intersection of its branches; subquery projections
  keep plain projected variables whose inner group is certain; `OPTIONAL`, `MINUS`, `FILTER`,
  `BIND` and nested `SERVICE` contribute nothing because they can leave a variable unbound.
  A variable is pushed only when it is certain in the inner group and every left-hand solution
  binds it to an IRI or literal (blank nodes are excluded), tuples are deduplicated, and
  more than `SERVICE_PUSHDOWN_MAX_ROWS` (64) distinct tuples disables the pushdown instead of
  truncating it.
- **Determinism and merging.** `collectQueryServiceSeeds` (`packages/node/src/store/query.ts`)
  runs one seed pass, merges repeated evaluations of the same clause (such as a `SERVICE`
  inside a `GRAPH ?g` loop) by unioning rows when the observed variable list matches, and
  drops the clause entirely when variable lists disagree or the union exceeds the row cap.
  `Engine.serviceSeeds` exposes the pass, `applyServiceSeeds` appends a trailing
  `VALUES (?v ...) { (...) }` clause to the cached request query, and
  `queryWithServiceFederation` (`packages/node/src/service/federation.ts`) applies seeds to
  constant endpoints only; variable `SERVICE ?var` endpoints keep the unscoped pattern.
- **Soundness argument.** Every pushed variable is bound in every remote solution, so a
  remote row can never be removed for lacking the variable, and distinct fully bound tuples
  cannot both match the same remote row, so trailing `VALUES` neither drops reachable rows
  nor duplicates surviving rows; it only filters remote rows whose pushed values match no
  left-hand solution, which the local compatibility join discards anyway. The seed pass
  treats services as identity, so its left-hand solutions are a superset of the actual ones
  and the pushed tuple set remains a superset of the values reaching the join. Result
  multisets (including duplicate left rows) are therefore unchanged, which the end-to-end
  test asserts by comparing pushed and unscoped answers.
- **Ablation (local, real HTTP remote endpoint).** Query joining four local name rows
  (three subjects) with a 100-row remote endpoint under the default `maxPathNodes` of 64:
  without pushdown the unscoped query is refused with `422 SPARQL_POISON_GRAPH`
  (`seen: 80`/`seen: 100` above 64 in the admission test and ablation), and with the
  admission limit raised to 200 the unscoped request sends 44 bytes, receives 100 remote rows
  and a 9,431-byte response, while the pushed request sends 100 bytes (56-byte `VALUES`
  clause), receives 3 remote rows and a 313-byte response; both produce the identical
  four-row join multiset. Remote rows served fall by 97 percent and remote response payload
  by 96.7 percent for a 56-byte outbound overhead.
- **Tests and gate evidence.** `packages/node/test/service-pushdown.test.ts` adds nine tests:
  unit coverage of `applyServiceSeeds`, certainty analysis across triples, `VALUES`, `GRAPH`,
  `UNION`, subqueries and aliases, exclusion of `OPTIONAL`/`BIND`/`MINUS`/blank nodes/empty
  left sides/over-cap seeds, variable-endpoint seeding refusal, merging, deduplication,
  mismatch and cap handling across named graphs, non-SPARQL inputs, and three real-HTTP
  federation tests (pushed rows equal unscoped results with remote rows reduced from four to
  three, duplicate left rows and optional variables preserved, disagreeing graph evaluations
  disable pushdown, and the 80-row admission test showing pushed 200 versus unscoped
  `SPARQL_POISON_GRAPH`). Local `pnpm run verify` exits 0: 966 real tests (965 pass, one
  `psql` skip, zero fail; thirteen tests in this file after D-N6s), 140/140 source files at or
  above 95 percent in all four dimensions (114 at 100 percent, `service/federation.ts` at 100
  percent, `sparql.ts` 98.63 lines / 100 functions / 96.43 branches), lint clean across 310
  modules and layout gate 11 packages with zero deviations. `pnpm run
  verify:sparql` readback is unchanged: 68/68 positive syntax, 41/41 negative syntax,
  299/299 query evaluation, 30 named unsupported cases and per-regime 36/36, 3/3, 1/1.
- **Honest remaining.** Variable `SERVICE ?var` endpoint seeds were added in D-N6s below;
  clauses whose left-hand side does not bind every certain inner variable (service-first
  joins, unbound outer variables, blank-node bindings or more than 64 distinct tuples) fall
  back to the unscoped query; there is no join reordering to move local patterns ahead of a
  leading `SERVICE` and no cross-query slice cache; remote endpoints must accept the standard
  SPARQL 1.1 trailing `VALUES` clause.

## D-N6s corrections (variable SERVICE endpoint push-down seeds and ablation)

- **Objective.** Extend the D-N6r left-hand pushdown to variable `SERVICE ?var` clauses so
  each bound endpoint receives the join bindings that only its own left solutions contribute,
  without changing result multisets or the discovery-round determinism boundary.
- **Per-endpoint seeds.** The seed pass already treats every `SERVICE` as the identity join.
  For a variable clause it now groups the left solutions by the IRI bound to the endpoint
  variable, skips solutions whose endpoint variable is unbound or non-IRI, and runs the same
  `computeServiceSeed` on each bucket: only variables certain in the inner group and bound to
  an IRI or literal in every solution of that bucket are pushed, blank nodes are excluded and
  more than `SERVICE_PUSHDOWN_MAX_ROWS` (64) distinct tuples drops that endpoint's seed.
  `seedServices` carries the endpoint IRI (`null` for constant clauses) and
  `collectQueryServiceSeeds` keys the result map by `serviceSliceKey` (`requestKey` for
  constants, `requestKey\0endpointIri` for variables), so repeated `GRAPH ?g` evaluations
  merge per endpoint slice and disable only the slice whose variable set disagrees or whose
  union exceeds the cap.
- **Fetch path.** `queryWithServiceFederation` applies the seed for each discovered
  `(request key, bound IRI)` slice before calling the client; endpoint IRIs that appear only
  in a later probe round (for example bound by an earlier remote slice) have no entry in the
  seed map and fall back to the unscoped request.
- **Soundness.** Each endpoint bucket's left solutions in the seed pass are a superset of the
  actual left solutions that bind that endpoint IRI, because every `SERVICE` is identity in
  the seed pass and endpoint bindings derived from a prior slice are unbound there (excluded
  from the pushed columns). A slice seeded from that bucket therefore still contains every
  value an actual left solution can supply, and the D-N6r argument (certain remote bindings,
  fully bound distinct tuples, filter-only `VALUES`) applies per slice, so result multisets
  including duplicate left rows are unchanged.
- **Ablation (local, real HTTP endpoint).** One endpoint with 100 remote rows, local endpoint
  triples for three subjects and two name rows for one of them: the unscoped request is 44
  bytes and receives 100 rows (9,431-byte JSON), while the seeded variable-endpoint request
  is 74 bytes (`VALUES (?s) { (<urn:alice>) }`, +30 bytes) and receives 1 row (141-byte
  JSON); the join returns the same two rows. An end-to-end two-endpoint test shows each
  endpoint receives only its own bound subjects (2 of 3 rows and 1 of 2 rows served).
- **Tests and gate evidence.** `packages/node/test/service-pushdown.test.ts` grows from nine
  to thirteen tests, adding per-endpoint grouping, unbound/non-IRI endpoint refusal, optional
  variable exclusion, per-endpoint cap isolation, slice-keyed merging and mismatch disabling,
  a two-endpoint real-HTTP pushdown test, and a chained fallback test where an endpoint IRI
  discovered from a remote slice stays unscoped. Local `pnpm run verify` exits 0: 966 real
  tests (965 pass, one `psql` skip, zero fail), 140/140 source files at or above 95 percent in
  all four dimensions (114 at 100 percent, `service/federation.ts` 100/100/100/100,
  `sparql.ts` 98.63/100/96.43), lint clean across 310 modules and layout gate 11 packages with
  zero deviations. `pnpm run verify:sparql` readback is unchanged: 68/68, 41/41, 299/299, 30
  named unsupported, per-regime 36/36, 3/3, 1/1.
- **Honest remaining.** Endpoints discovered only from an earlier remote slice are not
  seeded; variable clauses whose left side binds the endpoint only after a remote join, or
  whose per-endpoint seed exceeds the cap, stay unscoped; join reordering, chunked fetching
  and cross-query slice caching are not implemented; TSV product output, SPARQL Update/Graph
  Store and OWL-Direct/OWL-RDF-Based/RIF entailment remain future work.

## D-N6t corrections (SPARQL 1.1 Protocol surface, TSV results and rejection matrix)

- **Gap addressed.** The pinned query-evaluation suite and the `/queries` envelope exposed
  complete SPARQL semantics over a JSON envelope, but no SPARQL 1.1 Protocol surface: no
  `/sparql` endpoint, no W3C result formats, and no explicit HTTP refusal matrix for Update
  and Graph Store writes. Competitors publish Protocol/Graph Store conformance, so clients
  could not use standard SPARQL clients or result parsers against NovaDB.
- **Implementation.** `packages/node/src/ontology/algebra/sparql.ts` now returns a
  term-level `SparqlResult` (`select` with ordered variables and optional term cells, `ask`
  with a boolean, `graph` with triples) through an optional `captureResult` callback on the
  final evaluation; `selectProjection` keeps explicit projection order and collapses
  duplicate names, while `SELECT *` reports the sorted union of bound variables. The
  evaluator's existing row shape and pagination are unchanged. `WRITE_KEYWORDS` gains `WITH`
  so every SPARQL Update leading form is refused with `WRITE_STATEMENT_REJECTED` instead of
  a parse error.
  `packages/node/src/ontology/algebra/sparql-results.ts` serializes SPARQL Results JSON
  (`uri`/`bnode`/`literal` terms with `xml:lang` or `datatype`, unbound cells omitted),
  SPARQL Results TSV (`?var` header, N-Triples lexical terms, escaped literals, empty
  unbound cells) and deterministic deduplicated sorted N-Triples graphs (also valid Turtle).
  `packages/node/src/http/sparql-protocol.ts` implements Accept negotiation (q-values,
  specificity `type/subtype` over `type/*` over `*/*`, earliest client range, server
  preference, invalid ranges skipped, `406 SPARQL_NOT_ACCEPTABLE` when nothing matches),
  request resolution for GET `?query=`, `application/sparql-query` bodies and
  `application/x-www-form-urlencoded` forms, named refusal of `application/sparql-update`
  bodies, form `update=`, `?update=` and `default-graph-uri`/`named-graph-uri` dataset
  parameters, `415 SPARQL_UNSUPPORTED_MEDIA_TYPE` for other media types, Graph Store target
  validation (`?default` or `?graph=<absolute IRI>`), and Graph Store write refusal.
  `packages/node/src/http/server.ts` registers `GET`/`POST /sparql`, `GET /sparql/graph` and
  `PUT`/`POST`/`DELETE`/`PATCH /sparql/graph`, adds raw-body media types for SPARQL/RDF
  payloads, maps the paths to `novadb.query:execute` authorization, returns raw protocol
  responses with `x-nova-applied` and `x-novadb-route: novadb/sparql` (also on errors), and
  routes protocol queries through `queryWithServiceFederation` with the final result captured
  before envelope pagination. `packages/node/src/store/engine.ts` adds `readOntologyGraph`
  for merged default-graph and named-graph reads (`404 E_NOT_FOUND` for an absent named
  graph). `packages/node/src/errors.ts` adds `SPARQL_NOT_ACCEPTABLE` (406) and
  `SPARQL_UNSUPPORTED_MEDIA_TYPE` (415).
- **Correctness.** Protocol results are the complete term-level multiset captured from the
  same deterministic evaluation used by `/queries`, so `SERVICE` federation, seeds, anchors,
  tenant isolation and authorization are identical; pagination is bypassed so protocol
  clients never silently receive a truncated result set. `ORDER BY`-free queries keep the
  evaluator's deterministic order, and graph serialization deduplicates and sorts lines.
  Accept matching follows RFC 7231 precedence: the most specific matching range determines a
  candidate's quality (an exact `q=0` excludes that type even when `*/*` has a positive
  quality), then candidates are compared by quality, specificity, client order and server
  preference. Every write refusal is raised before any engine call, and tests assert an
  unchanged LSN and unchanged graph content after the matrix.
- **Tests and gate evidence.** `packages/node/test/sparql-protocol.test.ts` adds 12 real
  tests: formatter unit tests (typed JSON terms, TSV escaping and unbound cells, graph
  deduplication/sorting), the full Accept negotiation matrix, request-channel resolution
  including dataset parameters and unsupported media types, Graph Store target validation,
  real-HTTP JSON/TSV/ASK/star/duplicate-projection responses with protocol headers, 406 and
  415 paths, CONSTRUCT/DESCRIBE N-Triples/Turtle serialization, the 11-form update-text
  refusal matrix plus `application/sparql-update`/form/URL channels, Graph Store default and
  named graph reads with write refusals and absent-graph 404, pagination bypass with tenant
  isolation, and a real-HTTP `SERVICE` query through the protocol endpoint. Local
  `pnpm run verify` exits 0: 978 real tests (977 pass, one `psql` skip, zero fail), 142/142
  source files at or above 95 percent in all four dimensions (116 at 100 percent;
  `sparql-results.ts` 100/100/100/100, `sparql-protocol.ts` 100/100/100/100,
  `sparql.ts` 98.65/98.65/100/96.47, `store/query.ts` 98.44/98.44/97.05/99.36,
  `http/server.ts` 99.52/99.52/100/98.95), lint clean across 313 modules and layout gate 11
  packages with zero deviations. `pnpm run verify:sparql` readback
  is unchanged: 68/68 positive syntax, 41/41 negative syntax, 299/299 query evaluation, 30
  named unsupported, per-regime 36/36, 3/3, 1/1.
- **Honest remaining.** The protocol profile omits SPARQL Results XML and CSV and the
  Service Description document; Graph Store covers only `GET` of the merged default graph
  and persisted named graphs (no per-rule-set selector, no quads endpoint, no `HEAD`/`OPTIONS`
  negotiation); `POST /sparql` accepts no `default-graph-uri`/`named-graph-uri` dataset
  overrides; chunked remote fetching, join reordering and cross-query slice caching remain
  future work; OWL-Direct/OWL-RDF-Based/RIF entailment and the 30 outside-profile query
  cases are still unimplemented.

## D-N6u corrections (SPARQL Results XML/CSV, Service Description, protocol datasets and Graph Store HEAD/OPTIONS)

- **Gap.** D-N6t delivered the core protocol surface but left four protocol-profile gaps: SPARQL
  Results XML and CSV were unavailable, ASK answered JSON only, `default-graph-uri` and
  `named-graph-uri` were refused instead of selecting a dataset (W3C SPARQL 1.1 Protocol
  section 2.1.4 requires protocol datasets to override query `FROM`/`FROM NAMED`), the bare
  `GET /sparql` Service Description discovery endpoint was absent, and Graph Store supported
  only `GET` (no `HEAD` or `OPTIONS`).
- **Implementation.** `packages/node/src/ontology/algebra/sparql-results.ts` adds the
  `SPARQL_RESULTS_XML_MEDIA_TYPE` (`application/sparql-results+xml`) and
  `SPARQL_RESULTS_CSV_MEDIA_TYPE` (`text/csv`) constants plus `formatSparqlResultsXml`
  (`http://www.w3.org/2005/sparql-results#` root, `<head>` with ordered `<variable>` or empty
  `<head/>`, `<results>`/`<result>`/`<binding>` with unbound bindings omitted, `<uri>`,
  `<bnode>`, `<literal xml:lang=...>`/`<literal datatype=...>`, XML text and attribute
  escaping) and `formatSparqlResultsCsv` (`?`-free header, CRLF rows, term text as IRI, lexical
  literal or `_:label`, RFC 4180 quoting). `packages/node/src/http/sparql-protocol.ts` adds XML
  and CSV to SELECT candidates, XML to ASK candidates, dispatches all four result formats, and
  adds `describeSparqlService`/`renderSparqlServiceDescription` building the `sd:Service`
  graph (`sd:supportedLanguage sd:SPARQL11Query`, `sd:feature sd:BasicFederatedQuery`, JSON,
  XML, TSV, CSV, Turtle and N-Triples result formats, Turtle/TriG/RDF-XML/N-Triples/N-Quads
  input formats, `sd:defaultDataset` with `sd:defaultGraph`/`sd:namedGraph` and `void:triples`
  counts) rendered deterministically as N-Triples (valid Turtle) under `Accept` negotiation.
  `resolveSparqlQueryRequest` now returns `{ text, dataset }` and parses repeatable
  `default-graph-uri`/`named-graph-uri` values on `GET`, on direct `POST` via the query string
  and on form `POST` via form fields (relative IRIs fail validation, cross-channel mixing is
  rejected, form fields may repeat). `packages/node/src/ontology/algebra/sparql.ts` adds
  `SparqlDatasetSelection`, `SparqlDataset` and `SparqlOptions.dataset`, and
  `resolveOverrideDataset` so a resolved dataset bypasses `FROM`/`FROM NAMED`.
  `packages/node/src/store/query.ts` resolves graph IRIs from the tenant's merged named graphs
  (`404 E_NOT_FOUND { graph }` when absent; only named graphs leaves the default graph empty)
  and threads the selection through `probeQueryServices`/`collectQueryServiceSeeds`;
  `packages/node/src/service/federation.ts` switches to a `ServiceFederationOptions` object and
  forwards `dataset` and `captureResult` to every local evaluation pass. `packages/node/src/store/engine.ts`
  adds `ontologyGraphCounts` and forwards query options to `serviceSeeds`/`probeServices`.
  `packages/node/src/http/server.ts` serves the Service Description on bare `GET /sparql`,
  adds `HEAD`/`OPTIONS` for `/sparql/graph` and `OPTIONS /sparql` (with `Allow` and route
  header), computes `HEAD` `Content-Length` from the GET body while sending no body, and keeps
  repeated form fields (arrays) for dataset parameters.
- **Correctness.** XML and CSV follow the W3C formats (XML namespace, ordered variables,
  omitted unbound bindings, `xml:lang`/`datatype` attributes, text/attribute escaping; CSV
  `STR()`-style term text, RFC 4180 quoting for quotes/commas/newlines, CRLF rows, numeric and
  language literals reduced to lexical text). Protocol datasets override query dataset clauses
  on every pass, including federated seed/probe passes, so `SERVICE` query results stay
  consistent; an absent selected graph fails with `404 E_NOT_FOUND` before any result is
  rendered. Graph Store `HEAD` returns exactly the GET headers (content type, `Vary`, route
  header, LSN, full `Content-Length`) without a body; `OPTIONS` validates the target first and
  advertises only the supported read methods. Service Description reflects live tenant graph
  counts and endpoints derived from the request host.
- **Tests and gate evidence.** `packages/node/test/sparql-protocol.test.ts` grows to 15 real
  tests: XML rendering of typed/language/blank-node/escaped terms, empty results and empty
  variable lists, ASK XML, attribute escaping, CSV quoting and CRLF, negotiation for XML/CSV
  and ASK XML, all resolver dataset channels and validation errors, real-HTTP XML/CSV/ASK-XML
  responses, dataset overrides across GET/direct-POST/form-POST (repeated fields), `FROM`
  override, named-graph restriction, default graph empty with only named graphs, absent graph
  404s, cross-channel rejection, Service Description content and negotiation (`text/turtle`,
  `application/n-triples`, default, 406), Graph Store `HEAD` (content length, empty body, 404)
  and `OPTIONS` (204 `Allow`, malformed 400, `/sparql` 204). Local `pnpm run verify` exits 0:
  981 real tests (980 pass, one `psql` skip, zero fail), 142/142 source files at or above 95
  percent in all four dimensions (116 at 100 percent; `sparql-protocol.ts` and
  `sparql-results.ts` 100/100/100/100, `sparql.ts` 98.65/98.65/100/96.48, `store/query.ts`
  98.5/98.5/97.22/99.38, `http/server.ts` 99.53/99.53/100/98.54, `store/engine.ts`
  99.94/99.94/100/98.63, `service/federation.ts` 100/100/100/100), lint clean across 313
  modules and layout gate 11 packages with zero deviations. `pnpm run verify:sparql` readback
  is unchanged: 68/68 positive syntax, 41/41 negative syntax, 299/299 query evaluation, 30
  named unsupported, per-regime 36/36, 3/3, 1/1.
- **Honest remaining.** No RDF/XML serializer for results, Service Description or Graph Store
  (only N-Triples and Turtle/N-Triples subset output); no `HEAD /sparql`; Graph Store still
  has no write surface, quads endpoint or per-rule-set selector; protocol datasets select
  tenant-merged named graphs only (no external dereferencing); chunked remote fetching, join
  reordering and cross-query slice caching remain future work; OWL-Direct/OWL-RDF-Based/RIF
  entailment and the 30 outside-profile query cases are still unimplemented.

## D-N6v corrections (RDF/XML graph output, dataset export and HEAD /sparql)

- **Gap.** D-N6u completed the SPARQL Results and protocol dataset surface, but graph results,
  Graph Store payloads and the Service Description could only be serialized as N-Triples or
  Turtle, `HEAD /sparql` was unavailable, and the merged tenant dataset (default graph plus
  named graphs) had no quad export. Competitors and W3C clients expect `application/rdf+xml`
  for graph documents and a dataset-level quad representation.
- **Implementation.** `packages/node/src/ontology/algebra/sparql-results.ts` adds
  `RDF_XML_MEDIA_TYPE` (`application/rdf+xml`), `RDF_NQUADS_MEDIA_TYPE`
  (`application/n-quads`), `RDF_TRIG_MEDIA_TYPE` (`application/trig`) and `RdfDataset`.
  `formatRdfXmlGraph` serializes triples deterministically: subjects are grouped into
  `rdf:Description` elements (`rdf:about` or `rdf:nodeID`), predicates are split into a
  namespace and an XML NCName using the longest valid suffix, known prefixes (`rdf`, `rdfs`,
  `xsd`, `owl`, `sd`, `void`) are reused and other namespaces receive deterministic `nsN`
  prefixes declared on the root, IRIs and blank nodes become `rdf:resource`/`rdf:nodeID`,
  literals carry `xml:lang` or `rdf:datatype`, text and attributes are XML-escaped, blank-node
  labels that are not valid NCNames are relabeled consistently, and predicates that cannot be
  split into a QName are refused with `406 SPARQL_NOT_ACCEPTABLE`
  (`context: {mediaType, predicate}`). `formatNQuadsDataset` writes default-graph statements
  without a graph label and named-graph statements with the graph IRI, deduplicated and sorted;
  `formatTrigDataset` writes default statements followed by one `{ ... }` block per sorted graph
  IRI. `packages/node/src/http/sparql-protocol.ts` adds RDF/XML to graph, Graph Store and
  Service Description candidates, adds `RDF_XML` to the advertised Service Description result
  formats, adds `renderRdfDataset` with N-Quads (default) and TriG candidates, and accepts
  `method: "HEAD"` in `resolveSparqlQueryRequest` with the same semantics as `GET`.
  `packages/node/src/store/engine.ts` adds `readOntologyDataset`. `packages/node/src/http/server.ts`
  adds `HEAD /sparql` (Service Description or query response headers with exact
  `Content-Length` and no body), `GET`/`HEAD`/`OPTIONS /sparql/dataset` and `HEAD` in the
  `OPTIONS /sparql` `Allow` list.
- **Correctness.** RDF/XML output is deterministic and round-trips through the product
  `parseRdfXml` parser (including language, datatype, IRIs, blank nodes and control-character
  escaping as numeric entities); a graph whose predicate has no QName form fails closed instead
  of emitting invalid XML. N-Quads and TriG round-trip through `parseTrig` with identical
  default and named graphs. `HEAD /sparql` executes exactly the same resolution, negotiation
  and authorization path as `GET`, so error statuses match, while successful responses carry
  the same route, `Vary`, content type and `x-nova-applied` headers with a `Content-Length`
  equal to the GET byte length and no body. Dataset export only reads the tenant's merged
  ontology dataset and is covered by the same `novadb.query:execute` operation.
- **Tests and gate evidence.** `packages/node/test/sparql-protocol.test.ts` grows to 19 real
  tests: RDF/XML output and parser round-trip (QName splitting, escaping, duplicate collapse,
  empty graph), blank-node relabeling and non-QName predicate refusal, N-Quads/TriG exact
  output, empty named graph blocks and `parseTrig` round-trip, RDF/XML negotiation for graph
  results and Graph Store payloads, `HEAD /sparql` for Service Description and queries
  (`Content-Length`, empty body, 406), `GET`/`HEAD`/`OPTIONS /sparql/dataset` (N-Quads/TriG,
  406, `Allow`), RDF/XML Graph Store and CONSTRUCT responses, Service Description RDF/XML with
  `RDF_XML` result format and parser-level equality with `describeSparqlService`. Local
  `pnpm run verify` exits 0: 985 real tests (984 pass, one `psql` skip, zero fail), 142/142
  source files at or above 95 percent in all four dimensions (116 at 100 percent;
  `sparql-protocol.ts` and `sparql-results.ts` 100/100/100/100, `sparql.ts`
  98.65/98.65/100/96.48, `store/query.ts` 98.5/98.5/97.22/99.38, `http/server.ts`
  99.54/99.54/100/98.29, `store/engine.ts` 99.94/99.94/100/98.63, `service/federation.ts`
  100/100/100/100), lint clean across 313 modules and layout gate 11 packages with zero
  deviations. `pnpm run verify:sparql` readback is unchanged: 68/68 positive syntax, 41/41
  negative syntax, 299/299 query evaluation, 30 named unsupported, per-regime 36/36, 3/3, 1/1.
- **Honest remaining.** Graph Store still has no write surface (all write methods remain
  refused), no quad input/update path, no per-rule-set selector and no external dereferencing
  of protocol datasets; chunked remote fetching, join reordering and cross-query slice caching
  remain future work; OWL-Direct/OWL-RDF-Based/RIF entailment and the 30 outside-profile query
  cases are still unimplemented.

## D-N6w corrections (chunked SERVICE pushdown, join reordering and ablation)

- **Gap.** D-N6s pushed left-hand bindings into constant and variable `SERVICE` requests
  only when the seed set fit in one `VALUES` clause (64 distinct tuples); larger sets dropped
  pushdown entirely, and a `SERVICE` clause written before its local join partner saw only
  the empty binding, so no seed was produced. Federated engines such as FedX bind-join
  multiple source batches and reorder joins to feed bindings into remote calls.
- **Implementation.** `packages/node/src/ontology/algebra/sparql.ts` adds
  `SERVICE_PUSHDOWN_MAX_CHUNKS` (8) and `SERVICE_PUSHDOWN_MAX_SEED_ROWS` (512) and
  `applyServiceSeedChunks`, which splits a seed into disjoint `VALUES` chunks of at most
  `SERVICE_PUSHDOWN_MAX_ROWS` (64) tuples. `computeServiceSeed` and
  `collectQueryServiceSeeds` now cap at 512 tuples instead of 64 so chunkable seeds are
  retained. `evaluateGroup` applies `reorderServiceJoins`: inside each contiguous
  commutative join segment (`triple`, `values`, `service`), local triples and `VALUES` run
  before the segment's `SERVICE` clauses while preserving relative order inside each group;
  `filter`, `bind`, `optional`, `minus`, `union`, `graph`, groups and subqueries terminate a
  segment and are never crossed. `SparqlRemoteSlice` gains optional `chunkAnchors`, and the
  evaluator records every chunk anchor in `anchors[]`. `packages/node/src/service/federation.ts`
  expands each logical slice into fetch parts (`addServiceFetchParts`), batches them through
  the existing allowlist/quota/timeout/`maxPathNodes` client, and merges chunk slices with
  `mergeServiceChunkSlices`: any failed chunk fails the slice, bindings concatenate, the
  anchor composes every chunk digest (`W/"chunked-<hex>"` when chunk `ETag`s differ), and the
  individual anchors stay in `chunkAnchors`.
- **Correctness.** Within a commutative segment, multi-set join is associative and
  commutative, so reordering triples/`VALUES` before `SERVICE` preserves the result multiset;
  order-sensitive operators stay barriers (verified by `BIND` and `OPTIONAL` unit tests and a
  real-HTTP `BIND` barrier). Chunk tuples are disjoint and every pushed variable is bound by
  every remote solution, so each remote solution matches at most one chunk and concatenation
  cannot duplicate or drop a row; a chunk over quota fails closed with
  `SERVICE_QUOTA_EXCEEDED` before its HTTP request, and merged slices surface every chunk
  anchor instead of hiding extra fetches. `FILTER` barriers provide an unscoped ablation
  baseline with identical join rows.
- **Tests and gate evidence.** `packages/node/test/service-pushdown.test.ts` grows from 13
  to 19 real tests: chunk splitting exactness and the 512-tuple cap, seed retention above 64
  tuples, join reordering over triples and `VALUES` with `BIND`/`OPTIONAL` barriers and
  preserved service order, a real-HTTP chunked slice (70 seeds -> 64 + 6 tuples, 1 + 1 remote
  rows served, two anchors with `fetchLsn` 1 and 2, weak merged ETag with differing chunk
  `ETag`s) with a `FILTER`-barrier baseline (one request, 100 rows served, identical rows),
  real-HTTP reordering (SERVICE first equals SERVICE last, `BIND` stays unscoped), quota
  fail-closed across chunks (429 with one HTTP request) and per-endpoint variable chunking.
  Local `pnpm run verify` exits 0: 991 real tests (990 pass, one `psql` skip, zero fail),
  142/142 source files at or above 95 percent in all four dimensions (116 at 100 percent;
  `service/federation.ts` 100/100/100/100, `sparql.ts` 98.68/98.68/100/96.53,
  `store/query.ts` 98.5/98.5/97.22/99.38, `http/server.ts` 99.54/99.54/100/98.29,
  `store/engine.ts` 99.94/99.94/100/98.63), lint clean across 313 modules and layout gate 11
  packages with zero deviations. `pnpm run verify:sparql` readback is unchanged: 68/68
  positive syntax, 41/41 negative syntax, 299/299 query evaluation, 30 named unsupported,
  per-regime 36/36, 3/3, 1/1.
- **Honest remaining.** No cross-query slice cache and no adaptive join-order cost model
  beyond the local commutativity rule; chunk size and chunk cap are constants rather than
  configuration; remote endpoints must accept SPARQL 1.1 trailing `VALUES` for pushdown;
  Graph Store still has no write surface, quad input path or external dataset dereferencing;
  OWL-Direct/OWL-RDF-Based/RIF entailment and the 30 outside-profile query cases remain
  unimplemented.

## D-N6x corrections (writable Graph Store, quad input and PATCH data updates)

- **Gap.** D-N6v added RDF/XML, dataset export and `HEAD /sparql`, but the W3C SPARQL 1.1
  Graph Store HTTP Protocol surface was still read-only: `PUT`, `POST`, `DELETE` and `PATCH`
  on `/sparql/graph` were refused outright, so a client could not write a default or named
  graph through the protocol, could not create or delete a named graph, and could not submit
  quad documents or data-modification updates. GraphDB, Stardog, Virtuoso, Apache Jena Fuseki
  and Oxigraph all support the writable Graph Store Protocol.
- **Implementation.** `packages/specs/src/core/ontology.ts` adds `GraphStoreState`
  (`ownsDefaultGraph`, optional `ownedNamedGraphs` and `deletedNamedGraphs`) and an optional
  `graphStore` field on `OntologyRecord`, re-exported from the package index.
  `packages/node/src/ontology/semantics/ontology.ts` adds `parseNQuads`, which extends the
  N-Triples statement grammar with an optional trailing `<graphIRI>` and returns a normalized
  default graph plus a map of named graphs (blank-node graph labels are rejected with
  `SPARQL_PARSE_ERROR`). `packages/node/src/errors.ts` adds
  `SPARQL_UPDATE_UNSUPPORTED` (422, non-retryable).
  `packages/node/src/http/sparql-protocol.ts` adds `GRAPH_STORE_INPUT_TYPES` (N-Triples,
  Turtle, RDF/XML, N-Quads, TriG), `GraphStoreWriteMode`, `ResolvedGraphStoreWrite` and
  `resolveGraphStoreWrite`. `PUT` and `POST` parse the payload into the target graph; a body
  of zero length is accepted as an empty graph. N-Quads and TriG payloads are accepted only
  when every statement belongs to the requested target graph (the default graph or the exact
  named graph IRI), otherwise `400 E_VALIDATION_FAILED` (`context: {target, expectedGraph}`);
  N-Triples, Turtle and RDF/XML statements are always loaded into the target graph. `DELETE`
  needs no body. `PATCH` requires `application/sparql-update` and accepts exactly one
  `INSERT DATA` or `DELETE DATA` block with optional `PREFIX`/`BASE` declarations; a
  `closingGraphStoreBrace` scanner matches the balanced closing brace while skipping `#`
  comments, `<...>` IRIs and single, double or triple quoted strings with backslash escapes,
  so literal or commented braces do not terminate the block. Any other update form or graph
  block fails closed with `SPARQL_UPDATE_UNSUPPORTED` or `SPARQL_PARSE_ERROR`, and a
  `DELETE DATA` block containing blank nodes is rejected with `SPARQL_PARSE_ERROR`
  (`context: {reason: "blank-node"}`). Unsupported media types fail with
  `415 SPARQL_UNSUPPORTED_MEDIA_TYPE`.
  `packages/node/src/store/engine.ts` adds `GRAPH_STORE_RULE_SET_ID = "graphstore"`,
  `GraphStoreGraphEdit` (`replace`, `merge`, `delete`, `insert`, `remove`),
  `GraphStoreWriteResult` and `Engine.editOntologyGraph`. Writes commit through the existing
  `PUT_ONTOLOGY` WAL mutation path as a `graphstore` record with an incremented
  `closureEpoch` and `ontologyDigest`/`ontologyDatasetDigest`, so LSN, `Idempotency-Key`
  replay and tenant isolation are inherited. `ONTOLOGY_LOAD` refuses the reserved
  `graphstore` rule set with `400 E_VALIDATION_FAILED` (`context: {ruleSetId}`). Merged
  reads (`#ontologyTriples`, `#ontologyNamedGraphs`) apply graphstore ownership and
  tombstones: an owned default graph shadows all other loaded rule sets, owned named graphs
  overwrite the merged named graph, and `deletedNamedGraphs` hide a graph until it is
  recreated. `DELETE` of a missing named graph and `PATCH` of a missing target graph fail with
  `404 E_NOT_FOUND`. `packages/node/src/http/server.ts` routes `PUT`/`POST`/`DELETE`/`PATCH
  /sparql/graph` through `resolveGraphStoreWrite` and `editOntologyGraph`, returns `204` with
  `x-nova-applied` and the route header, advertises
  `Allow: GET, HEAD, POST, PUT, DELETE, PATCH, OPTIONS`, and maps non-`GET`/`HEAD`/`OPTIONS`
  Graph Store methods to `novadb.table:write` while keeping reads on `novadb.query:execute`.
- **Correctness.** Graph Store writes never mutate a loaded rule set; they are represented as
  the reserved `graphstore` rule set, which is therefore rejected on the load API. Shadowing
  and tombstones are evaluated in the same merged reader used by Graph Store `GET`, dataset
  export, Service Description counts and `/sparql` queries, so all read paths agree after a
  write. Quad payloads cannot smuggle statements into another graph because any mismatched
  statement rejects the whole request before a commit. `PATCH` accepts only data updates and
  builds them on the same Turtle parser used for payloads, so prefixes, `BASE`, literals and
  comments behave identically; `DELETE DATA` blank nodes are refused because the protocol
  cannot match them across requests. Every rejected request fails before the engine commit,
  leaving the LSN and merged dataset unchanged. Idempotent replay returns the original LSN,
  the same key with a different body returns `409 E_IDEMPOTENCY_CONFLICT`, and tenants are
  isolated. Authorization is enforced at the data-plane operation gate: readers with
  `novadb.query:execute` are refused with `403 E_AUTHZ_FORBIDDEN` and writers with
  `novadb.table:write` succeed.
- **Tests and gate evidence.** `packages/node/test/sparql-protocol.test.ts` grows from 19 to
  22 real tests: `resolveGraphStoreWrite` unit coverage for `PUT`/`POST`/`DELETE`/`PATCH`,
  empty-body `PUT`, RDF/XML/TriG/N-Quads payloads, `PREFIX`/`BASE`/comments/braces inside
  strings and triple quotes, empty prefixes and the full error matrix (unsupported media,
  mismatched target graph, `CLEAR`/`DELETE WHERE`/`INSERTED`/graph blocks, unbalanced
  braces, trailing garbage, `DELETE DATA` blank nodes); `parseNQuads` default/named split and
  deduplication; and two real-HTTP integration tests covering default-graph `PUT`/`POST`,
  named-graph `POST` snapshots and `PUT` replacement, empty-graph creation, `DELETE` and
  repeated `404`, tombstone recreation, N-Quads/TriG target matching with `400` rejection,
  `/sparql/dataset` and `/sparql` visibility of shadowing and tombstones, reserved
  `graphstore` rejection on `ONTOLOGY_LOAD`, `PATCH` insert/remove on default and named
  graphs, missing-graph `404`, `415` media, unsupported update `422`, `DELETE DATA` blank-node
  `422`, `Idempotency-Key` replay `409`, tenant isolation and RBAC (`403` for a reader,
  `204` for a writer). Local `pnpm run verify` exits 0: 994 real tests (993 pass, one `psql`
  skip, zero fail), 142/142 source files at or above 95 percent in all four dimensions (116
  at 100 percent; `sparql-protocol.ts` 100/100/100/100, `http/server.ts`
  99.54/99.54/100/98.3, `ontology/semantics/ontology.ts` 99.61/99.61/100/98.9,
  `store/engine.ts` 99.94/99.94/100/98.4, `service/federation.ts` 100/100/100/100,
  `store/query.ts` 98.5/98.5/97.22/99.38), lint clean across 313 modules and layout gate 11
  packages with zero deviations. `pnpm run verify:sparql` readback is unchanged: 68/68
  positive syntax, 41/41 negative syntax, 299/299 query evaluation, 30 named unsupported,
  per-regime 36/36, 3/3, 1/1.
- **Honest remaining.** `PATCH` supports only a single `INSERT DATA` or `DELETE DATA` block,
  not the full SPARQL Update language (`LOAD`, `CLEAR`, `CREATE`, `DROP`, `DELETE/INSERT
  WHERE`, `COPY`/`MOVE`/`ADD`); there is no multi-graph Graph Store operation, no quad
  update against a dataset selector and no external graph/dataset dereferencing; cross-query
  slice caching, an adaptive federated cost model, configuration of chunk caps and
  OWL-Direct/OWL-RDF-Based/RIF entailment with the 30 outside-profile query cases remain
  unimplemented.

## D-N6y corrections (full SPARQL 1.1 Update, WITH/USING and LOAD)

- **Gap.** D-N6x closed Graph Store writes and single-block PATCH data updates, but the W3C
  SPARQL 1.1 Update request protocol was still closed: `POST /sparql` refused every
  `application/sparql-update` body and form `update=` field with
  `422 WRITE_STATEMENT_REJECTED`, so clients could not run `DELETE`/`INSERT ... WHERE`,
  `DELETE WHERE`, `WITH`, `USING`/`USING NAMED`, `LOAD`, `CLEAR`, `CREATE`, `DROP`, `COPY`,
  `MOVE`, `ADD`, or `;`-separated atomic operation programs. W3C SPARQL 1.1 Update
  (<https://www.w3.org/TR/sparql11-update/>) defines the request form, graph-management
  operations, `LOAD` dereferencing and single-request semantics; GraphDB, Stardog, Virtuoso,
  Apache Jena Fuseki and Oxigraph all implement it.
- **Implementation.** `packages/node/src/ontology/algebra/sparql.ts` adds the update parser
  and evaluator: `UpdateOperation` (`insert-data`, `delete-data`, `modify`, `clear`, `drop`,
  `create`, `transfer`, `load`), `SparqlUpdateDataset`, `SparqlLoadResult`,
  `SparqlUpdateOptions` (`using`, pre-fetched `loaded`), `SparqlUpdateResult`,
  `collectSparqlUpdateLoads` and the synchronous `applySparqlUpdate(text, dataset, options)`;
  `parseQuery` now shares `newParserState`/`parsePrologue` with the update parser.
  `INSERT DATA` and `DELETE DATA` accept ground triples only (DELETE DATA rejects variables
  with `SPARQL_PARSE_ERROR` and blank nodes with `SPARQL_PARSE_ERROR`
  `{reason: "blank-node"}`; an empty `GRAPH <g> {}` creates no graph). `modify` evaluates
  `WHERE` once — protocol `using` (an absent selected graph is `404 E_NOT_FOUND`) wins over
  `USING`/`USING NAMED`, which wins over `WITH` or the default graph — deletes before it
  inserts, allocates fresh blank nodes per solution, skips unbound variables and non-IRI
  graph variables, and rejects blank nodes in DELETE templates. `CLEAR`, `CREATE`, `DROP`,
  `COPY`, `MOVE` and `ADD` support `[SILENT]`, `DEFAULT`/`NAMED`/`ALL`/`GRAPH`, same-graph
  no-ops, source-clearing `MOVE`, target-replacing `COPY` and merging `ADD`. `LOAD [SILENT]
  <iri> [INTO GRAPH <iri>]` appends freshened triples from `options.loaded`, re-throws a
  `NovaError` failure unchanged and wraps other failures; `SILENT` suppresses loader
  absence and failures. Multi-operation programs evaluate on one mutable snapshot and are
  returned only on success, so any failing operation aborts the whole request.
  `packages/node/src/http/sparql-protocol.ts` adds `sparqlProtocolOperation`,
  `resolveSparqlUpdateRequest` and `USING_PARAMS`: updates are `POST` only
  (`405 E_METHOD_NOT_ALLOWED`, `Allow: POST`) with an `application/sparql-update` body or a
  form `update=` field plus `using-graph-uri`/`using-named-graph-uri` (URL parameters with a
  raw body, form fields with a form body; mixing URL and form parameters or adding `query=`
  is `400 E_VALIDATION_FAILED`, an empty update is `400 E_VALIDATION_FAILED`, and another
  media type is `415 SPARQL_UNSUPPORTED_MEDIA_TYPE` advertising
  `[application/sparql-update, application/x-www-form-urlencoded]`). Query channels keep
  their strictness: update-keyword query text, form `query=`/`update=` fields and `?update=`
  on GET stay refused with `422 WRITE_STATEMENT_REJECTED`.
  `packages/node/src/http/sparql-loader.ts` adds `createSparqlGraphLoader(federation)`:
  `normalizeServiceEndpoint` and the allowlist are checked before any network I/O
  (`422 SERVICE_IRI_NOT_ALLOWED`); accepted endpoints get an HTTP(S) GET with RDF accept
  headers, the optional bearer token and `federation.timeoutMs`; the response content type
  selects N-Triples, Turtle or RDF/XML (missing defaults to Turtle); non-2xx answers raise
  `409 SPARQL_UPDATE_FAILED` (`{status}`), unsupported media types raise
  `415 SPARQL_UNSUPPORTED_MEDIA_TYPE`, and transport errors or the abort timer raise
  `409 SPARQL_UPDATE_FAILED` with `reason: "network"` or `"timeout"`.
  `packages/node/src/errors.ts` adds `SPARQL_UPDATE_FAILED` (409, non-retryable).
  `packages/node/src/store/engine.ts` adds `OntologyUpdateResult`,
  `OntologyUpdateOptions` and `Engine.applyOntologyUpdate(tenant, text, options, idem)`: it
  reuses the idempotency replay check, pre-fetches every `collectSparqlUpdateLoads` source
  through `options.load`, evaluates `applySparqlUpdate` over `readOntologyDataset`, and
  commits one `graphstore` revision through the extracted `#commitGraphStoreRecord`
  (shared with `editOntologyGraph`), deleting named graphs absent from the result and owning
  the default graph; `#idempotentReplay` is shared with `#commit`.
  `packages/node/src/http/server.ts` routes POST update requests to `applyOntologyUpdate`
  with the shared `sparqlGraphLoader` and returns `204` with `x-nova-applied` and
  `x-novadb-route: novadb/sparql`; updates require `novadb.table:write` for both body forms
  (raw `application/sparql-update` through the data-plane operation gate, form `update=`
  through an explicit post-parse authorization), while query reads keep
  `novadb.query:execute`.
- **Correctness.** Update evaluation never mutates a loaded rule set: the merged dataset is
  evaluated in one deterministic snapshot and committed as one `graphstore` revision, so
  LSN, `Idempotency-Key` replay/conflict, tenant isolation and audit are inherited and a
  partial program cannot commit. `applySparqlUpdate` is synchronous so every operation
  (including `LOAD` pre-fetch) observes the same snapshot, matching the single-request
  semantics of the specification. `DELETE`/`INSERT ... WHERE` evaluates the pattern exactly
  once before deleting, inserts only after all deletes, and allocates fresh blank-node
  labels per solution and per LOAD document, so no two solutions or documents share a blank
  node. Graph-management failures (`missing`/`exists`), unavailable or failed loaders and
  protocol `using` misses are named errors; `SILENT` suppresses exactly the operations the
  specification marks silent. `LOAD` sources outside `federation.allow` fail before any
  socket is opened; timeouts and network errors map to named reasons and a non-`SILENT`
  `NovaError` from the loader propagates unchanged. Form `update=` requests are authorized
  explicitly after the body is read, closing the authorization gap that a query-channel
  form body would otherwise leave open.
- **Tests and gate evidence.** `packages/node/test/sparql-update.test.ts` (10 tests) covers
  `INSERT DATA`/`DELETE DATA` (prefixes, BASE, blank-node freshening, graphs, empty graph
  blocks, ground-triple errors), modify semantics (`WITH`, templates, fresh blank nodes,
  delete-before-insert, unbound and non-IRI graph variables, `DELETE WHERE`),
  `USING`/`USING NAMED`/protocol `using` overrides and absent-graph `404`, every
  `CLEAR`/`CREATE`/`DROP`/`COPY`/`MOVE`/`ADD` target including `SILENT` and same-graph
  no-ops, `LOAD` pre-fetch collection, loader errors and `SILENT`, multi-operation
  atomicity, 24 invalid-syntax cases, `resolveSparqlUpdateRequest` unit cases, real-HTTP
  update integration (LSN, route header, `/sparql/graph` and dataset visibility, idempotent
  replay and conflict, rollback on failure, parse `422`, form `using` parameters, tenant
  isolation, RBAC), a real HTTP document server exercising `createSparqlGraphLoader`
  (Turtle/N-Triples/RDF-XML/missing content type, bearer token, accept header, unsupported
  media, 404, timeout, disallowed IRI, connection refused over HTTP and HTTPS) and an
  end-to-end `LOAD ... INTO GRAPH` update through the HTTP endpoint.
  `packages/node/test/sparql-protocol.test.ts` (22 tests) rewrites the old refusal test as
  `SPARQL Update runs on POST update bodies while query-channel write statements stay
  refused`: update bodies and form `update=` return `204`, advance the applied LSN and are
  visible to queries, while `?update=` on GET and all update keywords sent through
  `application/sparql-query` still fail with `422 WRITE_STATEMENT_REJECTED` and an unchanged
  LSN. Local `pnpm run verify` exits 0: 1004 real tests (1003 pass, one `psql` skip, zero
  fail), all 143 source files at or above 95 percent in all four dimensions (116 at 100 percent;
  `http/sparql-loader.ts` 100/100/100/100, `http/sparql-protocol.ts`
  100/100/100/99.69, `ontology/algebra/sparql.ts` 98.8/98.8/100/96.96, `http/server.ts`
  99.55/99.55/100/98.34, `store/engine.ts` 99.94/99.94/100/98.43,
  `ontology/semantics/ontology.ts` 99.61/99.61/100/98.9, `store/query.ts`
  98.5/98.5/97.22/99.38, `service/federation.ts` 100/100/100/100), lint clean across 315
  modules and layout gate 11 packages with zero deviations. `pnpm run verify:sparql` readback
  is unchanged: 68/68 positive syntax, 41/41 negative syntax, 299/299 query evaluation, 30
  named unsupported, per-regime 36/36, 3/3, 1/1.
- **Honest remaining.** The W3C SPARQL 1.1 Update manifest suite (`sparql11/update`) is not
  wired into the local conformance harness, so update conformance is proven by local
  semantic and integration tests rather than the W3C manifest runner. `LOAD` is a
  synchronous allowlisted HTTP(S) fetch with no content negotiation loop, no conditional
  ETag caching and no dereferencing of arbitrary IRIs; updates have no remote `SERVICE`
  execution; the query-algebra items outside the profile (30 W3C cases), cross-query slice
  caching, adaptive federated cost prediction, configurable chunk caps and OWL
  entailment regimes (`owl2dl`/RIF) remain unimplemented.

## D-N6z corrections (W3C Update manifest gate, multipart Graph Store and SPARQL Update semantics fixes)

- **Gap.** D-N6y implemented SPARQL 1.1 Update and proved it only with local tests: the W3C
  SPARQL 1.1 Update manifest suite (`sparql11/update`: `syntax-update-1/2`, `add`,
  `basic-update`, `clear`, `copy`, `delete`, `delete-data`, `delete-insert`, `delete-where`,
  `drop`, `move`, `update-silent`) was not wired into `pnpm run verify:sparql`, so update
  conformance against the authoritative expected datasets was unproven. The Graph Store HTTP
  Protocol `multipart/form-data` POST form (W3C SPARQL 1.1 Graph Store HTTP Protocol section
  5.5: several RDF documents merged into graphs in one request) was not implemented. Running the
  update manifests also exposed three real semantic defects: Turtle `[ ... ; ]` property lists
  with a trailing semicolon before `]`/`)` failed to parse; a request with zero operations (only
  comments, `BASE` or `PREFIX`) was refused instead of being a legal no-op; and blank-node labels
  were not scoped per `INSERT DATA` operation (one label shared across several `GRAPH` blocks in
  one `INSERT DATA` must be one fresh blank node, while reusing a label across two `INSERT DATA`
  operations is a syntax error).
- **Implementation.** `scripts/verify-sparql-conformance.mjs` now discovers and runs every
  update manifest in `.rdf-tests-src/sparql/sparql11` (positive and negative update syntax,
  which accept both `PositiveUpdateSyntaxTest11`/`NegativeUpdateSyntaxTest11` and the generic
  `PositiveSyntaxTest11`/`NegativeSyntaxTest11` types, and `UpdateEvaluationTest`), loading
  `ut:data`/`ut:graphData` fixtures and comparing default and named graphs term-by-term against
  `ut:result`. The manifest parser now also accepts the Turtle `a mf:Type` predicate form, which
  added two comparable query-evaluation cases. `packages/node/src/ontology/semantics/turtle.ts`
  ends a predicate-object list on `]` and `)` after a trailing `;`.
  `packages/node/src/ontology/algebra/sparql.ts` accepts zero-operation update requests
  (`operators: ["UPDATE"]`, dataset unchanged), shares one fresh blank-node mapping across all
  `GRAPH` blocks of a single `INSERT DATA` operation, and rejects a blank-node label reused
  across two `INSERT DATA` operations in one request with `422 SPARQL_PARSE_ERROR`.
  `packages/node/src/store/engine.ts` extracts `#applyGraphStoreEdits` from `editOntologyGraph`
  and adds `GraphStoreEdit`, `GraphStoreGraphWriteCount`, `GraphStoreMultiWriteResult` and
  `Engine.editOntologyGraphs(tenant, edits, idem)`, which applies an ordered sequence of
  `replace`/`merge`/`delete`/`insert`/`remove` edits over one working copy (later edits observe
  earlier ones, owned graphs shadow and tombstones persist) and commits one `graphstore`
  revision with per-graph triple counts and the shared idempotency replay.
  `packages/node/src/http/sparql-protocol.ts` adds `isGraphStoreMultipart`,
  `ResolvedGraphStorePart` and `resolveGraphStoreMultipart`: boundary parsing (quoted or token),
  strict framing validation, part headers, `Content-Disposition` `name` as an absolute graph IRI
  or `default` (absent/empty name is the default graph), per-part media type from the part
  `Content-Type` or a `filename` suffix (`.ttl`, `.nt`, otherwise RDF/XML), per-part parsing
  through the existing N-Triples/Turtle/RDF-XML parsers, and blank-node standardization apart
  (`mp<index>_<label>`). `packages/node/src/http/server.ts` adds `multipart/form-data` to the raw
  request media types and, on `POST /sparql/graph`, resolves all parts first and commits them
  through `editOntologyGraphs` as one revision (`204` with `x-nova-applied`; an empty multipart
  body answers `204` with no write). The existing data-plane write authorization
  (`novadb.table:write`) covers the multipart branch unchanged.
- **Correctness.** The W3C update manifests now execute against the authoritative fixtures:
  42/42 positive update syntax, 21/21 negative update syntax and 94/94 update-evaluation cases
  pass on the pinned `w3c/rdf-tests` revision, alongside 68/68 positive query syntax, 41/41
  negative query syntax and 301/301 comparable query-evaluation cases (the two extra cases come
  from accepting `a mf:` manifest predicates) with 30 named unsupported cases and entailment
  36/36, 3/3, 1/1. Blank-node scoping matches the specification: `insert-data-same-bnode` passes
  because one `INSERT DATA` shares one mapping, `syntax-update-54` passes because cross-operation
  reuse is refused, and empty programs pass `syntax-update-38/39/40`. Multipart Graph Store is
  atomic across graphs: every part is parsed before the engine applies anything, so a malformed
  late part is `422 SPARQL_PARSE_ERROR` with an unchanged dataset and LSN; each part merges
  (RDF merge, never replace) into its target graph; blank nodes never collide across parts;
  unsupported part media types are `415 SPARQL_UNSUPPORTED_MEDIA_TYPE`, relative graph names,
  query parameters, missing boundary and malformed framing are `400 E_VALIDATION_FAILED`.
  `editOntologyGraph` delegates to `editOntologyGraphs` so single-graph and multi-graph writes
  share one implementation and one revision/idempotency path.
- **Tests and gate evidence.** `packages/node/test/turtle.test.ts` extends the property-list
  test with `[ :p :o1 ; ]` and a nested `[ :inner [ :deep :value ; ] ; ]` case.
  `packages/node/test/sparql-update.test.ts` (11 tests) moves empty strings out of the invalid
  matrix into legal zero-operation assertions and adds `SPARQL Update scopes blank nodes per
  INSERT DATA operation` (fresh insertion beside an existing `_:old`, same-operation shared
  label across graphs, per-solution distinct labels across operations, cross-operation reuse
  refused). `packages/node/test/sparql-protocol.test.ts` (24 tests) adds
  `resolveGraphStoreMultipart validates parts, graph names, media types and blank nodes` and
  `multipart Graph Store POST merges graphs atomically with idempotency and blank-node
  separation` (real HTTP multipart POST over default and named graphs, `filename` fallback,
  per-part blank nodes, idempotent replay/conflict, late parse failure rollback, `415`, `400`,
  empty body, `editOntologyGraphs` edit sequence and missing-graph errors, reader `403`). Local
  `pnpm run verify` exits 0: 1007 real tests (1006 pass, one `psql` skip, zero fail), all 143
  source files at or above 95 percent in all four dimensions (116 at 100 percent;
  `http/sparql-protocol.ts` 100/100/100/99.25, `ontology/algebra/sparql.ts`
  98.8/98.8/100/97.02, `http/server.ts` 99.56/99.56/100/98.35, `store/engine.ts`
  99.94/99.94/100/98.76, `ontology/semantics/turtle.ts` 100/100/100/98.15,
  `ontology/semantics/ontology.ts` 99.61/99.61/100/98.9, `store/query.ts`
  98.5/98.5/97.22/99.38, `http/sparql-loader.ts` 100/100/100/100, `service/federation.ts`
  100/100/100/100), lint clean across 315 modules and layout gate 11 packages with zero
  deviations. `pnpm run verify:sparql` exits 0 with 68/68 positive syntax, 41/41 negative
  syntax, 301/301 query evaluation, 42/42 positive update syntax, 21/21 negative update syntax,
  94/94 update evaluation, 30 named unsupported and per-regime 36/36, 3/3, 1/1.
- **Honest remaining.** Multipart Graph Store follows NovaDB's documented conventions where the
  specification leaves behavior open: part `name` selects the graph (the specification does not
  define a `name` semantic), character encodings other than UTF-8 in part bodies, nested
  multipart and `Content-Transfer-Encoding` are not decoded, and there is no
  `multipart/related` form. Update execution still has no remote `SERVICE`, `LOAD` has no
  conditional caching or content negotiation, and the 30 query-evaluation cases outside the
  declared profile, OWL entailment regimes and RIF remain unimplemented.

## D-N6aa corrections (configurable SERVICE pushdown limits and cross-query slice cache)

- **Gap.** D-N6w fixed the SERVICE seed pushdown budget at compile-time constants
  (`SERVICE_PUSHDOWN_MAX_ROWS = 64`, `SERVICE_PUSHDOWN_MAX_CHUNKS = 8`,
  `SERVICE_PUSHDOWN_MAX_SEED_ROWS = 512`), so operators could neither shrink chunks for
  smaller remote admission limits nor raise the cap for larger joins, and the federation
  configuration could not express either bound. The federation client also fetched every
  referenced endpoint on every query with no cross-query cache, TTL replay or conditional
  revalidation, so repeated identical `SERVICE` queries always spent outbound quota and
  bandwidth. No configuration parser, evidence or conformance record existed for either.
- **Implementation.** `packages/specs/src/core/config.ts` adds
  `ServiceFederationPushdownConfig {maxRows, maxChunks}` and
  `ServiceFederationCacheConfig {enabled, maxEntries, ttlMs}` to `ServiceFederationConfig`
  (exported from `packages/specs/src/index.ts`). `packages/node/src/config.ts` adds
  `parseFederationPushdown` (`maxRows` integer in `[1, 4096]`, `maxChunks` integer in
  `[1, 64]`, defaults 64/8, frozen output) and `parseFederationCache` (`enabled` boolean
  default `true`, `maxEntries` integer in `[1, 4096]` default 128, `ttlMs` integer in
  `[0, 600000]` default 0, frozen output), registered as `federation.pushdown` and
  `federation.cache` in the closed `FEDERATION_KEYS` set. `packages/node/src/ontology/algebra/sparql.ts`
  adds `SparqlServicePushdownLimits`, `DEFAULT_SERVICE_PUSHDOWN_LIMITS`, `SparqlOptions.pushdown`,
  `EvalContext.pushdown`, and `applyServiceSeedChunks(query, seed, limits)`; `computeServiceSeed`
  caps seeds at `limits.maxRows * limits.maxChunks` and both seed call sites pass
  `ctx.pushdown`. `packages/node/src/store/query.ts` adds `QueryExecuteOptions.pushdown`,
  threads it into `evaluateSparql` and caps `collectQueryServiceSeeds` at
  `limits.maxRows * limits.maxChunks`. `packages/node/src/service/federation.ts` reads
  `client.pushdownLimits`, passes `engineOptions.pushdown` to `inspectServices`, `serviceSeeds`,
  `probeServices` and `query`, and calls `applyServiceSeedChunks` with those limits for every
  constant and variable-endpoint slice.
  `packages/node/src/ontology/federation/federation.ts` adds `ServiceFederationCacheStats`,
  `ServiceFederationClient.pushdownLimits`, `cacheStats()` returning
  `{ttlHits, revalidations, fetches, evictions, entries}`, an internal
  `#cache: Map<string, CachedServiceSlice>` keyed by endpoint and query, `#touch`/`#store`
  with least-recently-used eviction beyond `maxEntries`, and `#fetchOne` cache handling:
  a TTL hit (`enabled`, `ttlMs > 0`, `now - storedAt < ttlMs`) replays the cached slice
  without consuming quota; an expired or zero-TTL entry issues a conditional request with
  `if-none-match`; `304 Not Modified` validates the cached `etag` (an `ETag` mismatch fails
  with `422 BAD_FEDERATED_RESPONSE` `reason: "etag-mismatch"`, an uncached `304` fails with
  `503 FEDERATED_REMOTE_FAILED` `status: 304`, and a header-less `304` reuses the cached
  `etag`), increments `fetchLsn`, preserves `bindings` and `bodyDigest`, recomputes
  `fetchSnapshotDigest`, refreshes `storedAt` and counts a revalidation; a `200` stores the
  parsed slice after payload admission, while failures are never cached and
  `cache.enabled = false` bypasses the cache entirely.
- **Correctness.** TTL replays spend no outbound quota slot and issue no network request,
  while expired conditional revalidations still pass the quota check; `304` revalidation
  advances `fetchLsn`/`fetchSnapshotDigest` without altering result bindings or `bodyDigest`;
  an `ETag` change or uncached `304` fails closed by name and leaves the cached entry
  untouched; `200` conditional responses refresh recency and LRU eviction drops the least
  recently used entry; failed fetches (`401`, non-200 including `500`, missing `ETag`, bad
  JSON, bad bindings, payload over `maxPathNodes`, timeout, network error) are never cached.
  Configured limits consistently bound `applyServiceSeedChunks`, `computeServiceSeed`,
  `collectQueryServiceSeeds` and HTTP seed fetches, and the default limits preserve the
  previous 64-row / 8-chunk / 512-tuple behaviour.
- **Tests and gate evidence.** `packages/node/test/config.test.ts` asserts the new defaults
  and freeze, explicit values, partial and empty blocks and a 14-entry invalid matrix.
  `packages/node/test/service-pushdown.test.ts` (21 tests) adds
  `configured SERVICE pushdown limits bound chunks, seed collection and the seed cap` and
  `federation.pushdown configuration chunks and caps real SERVICE seed fetches`.
  `packages/node/test/service-federation.test.ts` (19 tests) adds
  `SERVICE slices replay within the cache TTL and revalidate with If-None-Match`,
  `ServiceFederationClient caches slices, revalidates with 304 and reports cache statistics`,
  `ServiceFederationClient evicts least recently used slices and skips caching when disabled`,
  `ServiceFederationClient rejects uncached or mismatched 304 responses and never caches failures`
  and `ServiceFederationClient TTL hits bypass the outbound quota while distinct slices share it`.
  `packages/node/test/service-variable.test.ts`, `sparql-update.test.ts` and
  `ontology-workers.test.ts` supply the new configuration fields to direct client/loader/config
  literals. Local `pnpm run coverage` (and the preceding `tsc -b`, lint and layout gate of
  `pnpm run verify`) exits 0: 1014 real tests (1013 pass, one `psql` skip, zero fail), all 143
  source files at or above 95 percent in all four dimensions (116 at 100 percent;
  `ontology/federation/federation.ts` 100/100/100/97.6, `config.ts` 100/100/100/100,
  `ontology/algebra/sparql.ts` 98.88/98.88/100/97.02, `service/federation.ts`
  100/100/100/100, `store/query.ts` 98.51/98.51/97.22/99.39), lint clean across 315 modules
  and layout gate 11 packages. The W3C SPARQL gate readout is unchanged: 68/68 positive
  syntax, 41/41 negative syntax, 301/301 query evaluation, 42/42 positive update syntax,
  21/21 negative update syntax, 94/94 update evaluation, 30 named unsupported and per-regime
  36/36, 3/3, 1/1.
- **Honest remaining.** The slice cache is per-process and in-memory: it is lost on restart,
  is not shared across cluster nodes and has no distributed invalidation, persistence or
  negative caching; there is no per-endpoint independent quota window or TTL jitter, no
  streaming partial revalidation, and the conditional request revalidates the whole slice.
  The 30 OWL-Direct/OWL-RDF-Based/RIF query-evaluation cases, multipart Graph Store
  encodings, external graph references (`LOAD`/`FROM` remote graphs), `SERVICE` during SPARQL
  Update and an adaptive federation cost model remain unimplemented.

## D-N6ab corrections (multipart Graph Store part encodings, charsets and nested containers)

- **Gap.** D-N6z accepted `multipart/form-data` Graph Store POST requests but decoded every part
  body as UTF-8, ignored `Content-Transfer-Encoding`, and rejected nested multipart containers,
  so MIME-legal payloads produced by standard HTTP clients (base64 or quoted-printable parts,
  UTF-16 or Latin-1 RDF documents, `multipart/mixed` bundles) failed or were mis-decoded. The
  limitation was recorded as an explicit remaining item in the D-N6z conformance record.
- **Implementation.** `packages/node/src/http/sparql-protocol.ts` now parses
  `Content-Transfer-Encoding` in `parseMultipartHeaders` and decodes part bodies before RDF
  parsing: `decodeTransferEncoding` accepts identity encodings (`7bit`, `8bit`, `binary`),
  strict padded `base64` (whitespace and folded line breaks stripped, unpadded or non-alphabet
  input refused as `400 E_VALIDATION_FAILED`), and `quoted-printable` (`=XX` hex escapes with
  upper or lower case and `=` soft line breaks before CRLF or LF; malformed or truncated
  escapes are `400`), while an unknown encoding is `415 SPARQL_UNSUPPORTED_MEDIA_TYPE` with
  `context.transferEncoding` and the supported list. `multipartPartCharset` reads a quoted or
  token `charset` parameter from the part `Content-Type` (default `utf-8`) and
  `decodeMultipartText` maps UTF-8, UTF-16LE/BE, ISO-8859-1/Latin-1 and Windows-1252 labels to
  fatal `TextDecoder` instances: an unsupported charset is `415` with `context.charset` and the
  supported list, and invalid bytes are `400`. `collectMultipartParts` recursively flattens
  parts whose media type is `multipart/mixed` or `multipart/form-data` in document order; child
  parts inherit the enclosing target graph unless they name their own, other `multipart/*`
  subtypes are `415`, a missing nested boundary is `400`, and more than eight nested containers
  are refused as `400` (`multipart nesting is too deep`). Nested non-`form-data` dispositions
  (such as `attachment`) are accepted and inherit the target instead of being rejected, blank
  nodes are standardized apart per leaf part using the flattened index (`mp<index>_<label>`),
  and every leaf part is parsed before the single `graphstore` revision is committed through
  `Engine.editOntologyGraphs`.
- **Correctness.** Default behaviour is unchanged for parts without a charset or transfer
  encoding (UTF-8, identity). Transfer decoding happens before multipart splitting and charset
  decoding, so base64-wrapped nested containers and quoted-printable multi-byte text decode
  correctly. Strict base64 validation refuses garbage and missing padding; quoted-printable
  parsing refuses invalid nibbles, truncated escapes and bare carriage returns; fatal decoders
  refuse malformed UTF-8 and odd-length UTF-16; unsupported encodings, charsets and nested
  subtypes fail closed by name; target inheritance and explicit `default`/graph-name overrides
  compose; blank nodes never collide across nested leaves; an empty multipart body still
  answers `204` without a write, and a late malformed leaf still leaves the dataset and LSN
  unchanged.
- **Tests and gate evidence.** `packages/node/test/sparql-protocol.test.ts` grows to 26 tests:
  `resolveGraphStoreMultipart decodes transfer encodings, charsets and nested multiparts`
  (base64 with folded lines, UTF-16LE base64, ISO-8859-1 identity, quoted-printable with
  CRLF/LF soft breaks, base64-wrapped `multipart/mixed` children with inherited and overridden
  targets, attachment disposition, empty name, invalid base64/quoted-printable matrices,
  unsupported encoding/charset/nested subtype, empty charset, invalid UTF-8, missing nested
  boundary and the nesting-depth cap) and `multipart Graph Store POST decodes transfer
  encodings, charsets and nested parts over HTTP` (real server commit and graph readback for
  base64, UTF-16LE, quoted-printable and nested blank-node separation). Local `pnpm run verify`
  exits 0: 1016 real tests (1015 pass, one `psql` skip, zero fail), all 143 source files at or
  above 95 percent in all four dimensions (116 at 100 percent;
  `http/sparql-protocol.ts` 100/100/100/99.15), lint clean across 315 modules and layout gate 11
  packages with zero deviations. The fixed W3C SPARQL gate readout is unchanged: 68/68 positive
  syntax, 41/41 negative syntax, 301/301 query evaluation, 42/42 positive update syntax, 21/21
  negative update syntax, 94/94 update evaluation, 30 named unsupported and per-regime 36/36,
  3/3, 1/1.
- **Honest remaining.** Multipart handling is still buffered and convention-based where the
  SPARQL Graph Store specification is silent: there is no `multipart/related` or
  `multipart/alternative` semantics, no RFC 2231 `filename*`/`name*` extended parameters or
  encoded-word header decoding, no folded MIME headers, no `Content-ID`/`Content-Location`
  references, and no streaming parser. External graph references (`FROM`/`LOAD` remote graph
  dereferencing with content negotiation and conditional caching), update-time `SERVICE`,
  cross-node shared/persistent slice caching, an adaptive federation cost model and the 30
  OWL-Direct/OWL-RDF-Based/RIF query-evaluation cases remain unimplemented.

## D-N6ac corrections (external graph dereferencing for FROM and FROM NAMED)

- **Gap.** `FROM <iri>` and `FROM NAMED <iri>` only resolved named graphs already loaded
  locally; an `http(s)` IRI absent from the local named graphs contributed no triples, so SPARQL
  1.1 dataset clauses could not reference external RDF graphs. The limitation was recorded as the
  first remaining item in the D-N6ab conformance record.
- **Implementation.** `packages/node/src/ontology/semantics/ontology.ts` exports
  `relabelBlankNodes(triples, prefix)`. `packages/node/src/ontology/algebra/sparql.ts` exports
  `collectSparqlDatasetClauses(text)` (the `FROM`/`FROM NAMED` list of the parsed dataset for
  `ASK` and query forms). The outbound dereferencer lives in the new module
  `packages/node/src/ontology/federation/remote-graph.ts` so the `federated-worker` import graph
  stays free of algebra and semantics modules: `RemoteGraphClient` enforces the `federation`
  allowlist (normalized `${origin}${pathname}`) before any network I/O and on every redirect hop,
  issues a GET with `Accept: application/n-triples, text/turtle;q=0.9, application/rdf+xml;q=0.8`
  plus the optional `Bearer` token, parses N-Triples, Turtle or RDF/XML (an absent or empty
  content type defaults to Turtle) relative to the final URL or a valid `Content-Location`, caps
  each document at `federation.maxPathNodes` triples and returns the triples together with a
  `QueryAnchor`. Documents are cached under `federation.cache`
  (`enabled`/`maxEntries`/`ttlMs`) using `ETag` or `Last-Modified` validators: a TTL hit returns
  the cached document without a network request or quota slot, an expired entry is revalidated
  with `If-None-Match` or `If-Modified-Since`, a `304` keeps `bodyDigest` while advancing
  `fetchLsn` and recomputing `fetchSnapshotDigest`, an ETag mismatch on `304` is
  `422 BAD_FEDERATED_RESPONSE` (`context.reason: "etag-mismatch"`), an uncached `304` is
  `503 FEDERATED_REMOTE_FAILED` (`context.status: 304`), responses without validators are only
  cached when `ttlMs > 0` (their anchor uses the weak tag `W/"<bodyDigest first 16>"`), entries
  beyond `maxEntries` are evicted least-recently-used, failures are never cached and disabled
  caching bypasses the store. Redirect statuses `301`/`302`/`303`/`307`/`308` are followed up to
  `REMOTE_GRAPH_MAX_REDIRECTS = 5` hops, each hop re-checked against the allowlist (a disallowed
  hop is `422 SERVICE_IRI_NOT_ALLOWED`, `context.allowKey` the hop IRI) while loops, missing or
  invalid `Location` headers and the hop limit fail closed with `503 FEDERATED_REMOTE_FAILED`
  (`context.reason` `redirect-loop`/`redirect-without-location`/`redirect-invalid-location`/
  `redirect-limit`, with `context.status`). `401` maps to `400 SERVICE_UNAUTHORIZED`, other
  non-2xx statuses to `503 FEDERATED_REMOTE_FAILED` with their status, timeouts to
  `503 SERVICE_TIMEOUT` and transport errors to `503 FEDERATED_REMOTE_FAILED` (`status: null`,
  `cause`); an unsupported document media type is `415 SPARQL_UNSUPPORTED_MEDIA_TYPE` with
  `context.contentType`/`supported`, a document above `maxPathNodes` triples is
  `422 SPARQL_POISON_GRAPH` and malformed RDF is `422 SPARQL_PARSE_ERROR`.
  `ontology/federation/federation.ts` extracts `FederationOutboundState(quotaPerMinute)` with
  `reserve(now)` and `nextFetchLsn()`; the node composition root creates one instance from
  `federation.quotaPerMinute` and injects it into both `ServiceFederationClient` and
  `RemoteGraphClient`, so graph dereferencing and `SERVICE` share the sliding one-minute quota
  and fetch sequence (each dereference consumes one slot regardless of redirect hops).
  `store/query.ts` adds `collectQueryDatasetReferences(body, env)` (local named graph, absent,
  and absent non-HTTP references that contribute an empty set silently) and
  `assembleQueryDataset(references, remote)` (local graphs win, named graphs are set by IRI, the
  default graph concatenates); `QueryExecuteOptions` gains `resolvedDataset` and
  `remoteGraphAnchors`, and a result is marked `federated: true`, `verdict: "UNVERIFIED"`,
  `anchors: [...remoteGraphAnchors, ...evaluation.anchors]` and
  `boundary.uncovered` plus `FEDERATED_INSTANT_BOUNDARY` whenever remote graph anchors exist even
  without a `SERVICE` clause. `store/engine.ts` exposes `queryDatasetReferences(body, tenant)`,
  and `service/federation.ts` adds `resolveRemoteQueryDataset`: a protocol dataset selection
  (`default-graph-uri`/`named-graph-uri`) overrides `FROM`/`FROM NAMED` and skips all
  dereferencing; otherwise the dereferenced IRIs are de-duplicated, every one is checked against
  the allowlist before the first request (zero network on refusal), fetched in order, blank
  nodes relabeled per graph with `rg<index>_`, and assembled together with local graphs.
  `queryWithServiceFederation(engine, client, remoteGraphs, body, tenant, options)` resolves this
  dataset before prefetching `SERVICE` slices and forwards both options to the local evaluator,
  so queries without `SERVICE` still dereference `FROM` graphs. `http/server.ts` wires the shared
  state and passes `remoteGraphs` on the `POST /queries` and `/sparql` paths.
- **Correctness.** Existing local named graphs always shadow remote resources, so a loaded graph
  never issues a network request. Protocol dataset parameters override query dataset clauses
  without dereferencing. Missing non-HTTP IRIs contribute an empty graph without federation
  marking, while missing HTTP(S) IRIs are allowlist-checked and dereferenced. A query that mixes
  an allowed and a disallowed remote IRI fails with `422 SERVICE_IRI_NOT_ALLOWED` before any
  fetch; unsafe redirect hops are refused before the target is contacted. Blank nodes are
  standardized apart per remote graph, so two remote `FROM` graphs that both use `_:shared`
  join without collisions and stay distinct from local blank nodes. Conditional caching keeps
  `bodyDigest` on `304` while advancing `fetchLsn`/`fetchSnapshotDigest`, never caches failures
  and lets TTL hits bypass the quota; `remote FROM` graphs and `SERVICE` clauses share quota and
  fetch sequence, so exhausting the quota on a graph fetch makes the subsequent `SERVICE` fetch
  fail with `429 SERVICE_QUOTA_EXCEEDED` before any remote SPARQL endpoint is contacted.
- **Tests and gate evidence.** `packages/node/test/remote-graph.test.ts` adds 7 real-HTTP tests:
  `collectSparqlDatasetClauses, collectQueryDatasetReferences and assembleQueryDataset classify
  FROM references` (classification and assembly matrix, empty/numeric `ruleSetId` rejection),
  `RemoteGraphClient dereferences remote graphs with media types, base IRI and content location`
  (Turtle/N-Triples/RDF-XML, default and empty content types, `Content-Location` and invalid
  fallback, `Accept` header, weak ETag, allowlist matrix), `RemoteGraphClient caches remote
  graphs with TTL, ETag and Last-Modified revalidation` (TTL hits, `304` revalidation, ETag
  mismatch `422`, validator-less responses, uncached `304`), `RemoteGraphClient honors cache
  TTL, shared quota, disabled cache and LRU eviction`, `RemoteGraphClient follows allowlisted
  redirects and rejects unsafe redirects and remote failures` (the five redirect statuses,
  exactly six requests at the hop limit, missing/invalid `Location`, `file:` and off-allowlist
  hops with no follow-up request, loop, `401`, `500`, timeout, unsupported media, malformed
  Turtle, poison graph, disallowed and `urn:` IRIs, connection refusal), `FROM and FROM NAMED
  dereference remote graphs over HTTP and mark results federated` (real `POST /queries`,
  `GET`/`POST /sparql`, ASK and CONSTRUCT, local graph precedence with zero network, missing
  graph empty set without federation marking, protocol dataset override, blank-node separation
  across two remote graphs, disallowed IRI with zero network), and `remote FROM graphs combine
  with SERVICE federation and share anchors, quota and cache` (anchor order, shared `fetchLsn`,
  TTL second query with zero network, quota 1 shared with `SERVICE`). Local `pnpm run verify`
  exits 0: 1023 real tests (1022 pass, one `psql` skip, zero fail), all 144 source files at or
  above 95 percent in all four dimensions (116 at 100 percent;
  `ontology/federation/remote-graph.ts` 100/100/100/99, `ontology/federation/federation.ts`
  100/100/100/97.72, `service/federation.ts` 100/100/100/100, `store/query.ts`
  98.61/98.61/97.43/99.43, `store/engine.ts` 99.94/99.94/100/98.84,
  `ontology/semantics/ontology.ts` 99.62/99.62/100/98.93, `ontology/algebra/sparql.ts`
  98.88/98.88/100/97.15), lint clean across 317 modules and layout gate 11 packages with zero
  deviations. The fixed W3C SPARQL gate readout is unchanged: 68/68 positive syntax, 41/41
  negative syntax, 301/301 query evaluation, 42/42 positive update syntax, 21/21 negative update
  syntax, 94/94 update evaluation, 30 named unsupported and per-regime 36/36, 3/3, 1/1.
- **Honest remaining.** Remote graph documents accept only N-Triples, Turtle and RDF/XML (no
  `N-Quads`/`TriG` dataset media, no `multipart/related` or RFC 2231 parameters); the document
  cache is per-process and in-memory with no cross-node sharing, persistence or per-endpoint
  quota window; there is no adaptive federation cost model, no update-time `SERVICE` and no
  update-time remote graph `FROM`; the 30 OWL-Direct/OWL-RDF-Based/RIF query-evaluation cases
  remain unimplemented.

## D-N6ad corrections (OWL 2 Direct entailment queries)

- **Gap.** The SPARQL 1.1 conformance harness classified every query-evaluation case whose
  manifest declared `OWL-Direct` or `OWL-RDF-Based` as unsupported by name (26 cases at the
  D-N6ac readback), even though the product already had deterministic RDFS/OWL-RL/OWL-EL
  closure for assessment. There was no query-time OWL entailment evaluator, and the
  `owl2dl`/`owl2dl-frozen` assessment profiles stayed refused by name.
- **Implementation.** `packages/node/src/ontology/reasoning/owl-direct.ts` exports
  `evaluateOwlDirectQuery(text, triples, options)` with `OWL_ENTAILMENT_REGIMES`
  (`owl-direct`, `owl-rdf-based`), `OWL_DIRECT_MAX_NODES = 64`, `OWL_DIRECT_MAX_STEPS =
  20000`, `DEFAULT_OWL_DIRECT_LIMITS` and `OwlDirectQueryOptions`
  (`regime`/`limits`). `packages/node/src/ontology/algebra/sparql.ts` exports
  `parseSparqlDlQuery(text)`, which flattens a restricted, flat SPARQL-DL `SELECT`/`ASK`
  pattern into `SparqlDlQuery {kind, star, variables, patterns, filters}`: only triple and
  `filter` group elements are accepted, predicates must be IRIs or variables, `FILTER`
  accepts `=`, `!=`, `and`, `or`, `not` and `bound`, and any dataset, modifier, aggregate,
  expression projection, property path, non-flat group element or other expression is refused
  with `E_SEMANTIC_UNSUPPORTED` and a named `feature`
  (`owl-direct-query`/`owl-direct-projection`/`owl-direct-path`/`owl-direct-filter`).
  `packages/node/src/ontology/index.ts` re-exports the module; it stays importable by the
  node composition root without reaching the federation-only import boundary.
  The evaluator builds a completion-graph tableau over the ABox and TBox: concept expressions
  (`top`, `bottom`, named, complement, `and`, `or`, `some`, `all`, `min`, `max`, `oneOf`,
  `notOneOf`) are normalized to NNF, GCI axioms are collected from `rdfs:subClassOf`,
  `owl:equivalentClass`, `owl:disjointWith` and `owl:complementOf`, `rdfs:domain` and
  `rdfs:range` entries are promoted to GCIs (`some r.TOP` implies the domain/range concept),
  roles close over `owl:inverseOf` and `rdfs:subPropertyOf`, `owl:sameAs` uses union-find
  representatives, functional and inverse-functional roles become `max 1 TOP` axioms,
  `min`/`max`/qualified cardinality restrictions are checked against role targets, and subset
  blocking stops expansion. Clashes include named-individual membership in `notOneOf` under
  the unique-name assumption; `owl:differentFrom` is treated as already consistent with UNA
  and never merges nodes. `nodeSatisfies` short-circuits on the concept key so an already
  expanded `some`/`oneOf` witness is not regenerated on every tableau step. Query preparation
  rebuilds anonymous class-expression graphs from hidden blank-node variables in class
  positions, converts them through the same concept parser, and enumerates the remaining
  class/individual/role variables; `ASK`/`SELECT` answers use the shared term serialization.
  `scripts/verify-sparql-conformance.mjs` routes `owl-direct` and `owl-rdf-based` declarations
  through `evaluateOwlDirectQuery` instead of the RDFS saturator and reports per-regime
  `declared`/`pass`/`fail` counts for `owl-direct` and `owl-rdf-based`. The evaluator is exported
  from the ontology index; at the D-N6ad readback the HTTP `/queries` and `/sparql` request
  surfaces did not yet accept an entailment-regime selector and ran `evaluateSparql` (the
  selector is added by D-N6ae below).
- **Correctness.** `rdfs:domain` and `rdfs:range` now participate in instance entailment as
  GCIs, so an individual typed only through a domain/range axiom is derived correctly (the
  previous omission was a real semantic gap). Negation of `owl:oneOf`/`owl:hasValue` is
  represented by `notOneOf` instead of being refused, so disjointness and complement queries
  over nominals are decided rather than failing with an unsupported-feature error. Witness
  reuse through the concept-key short-circuit fixes repeated `some` expansion that previously
  exhausted the node/step budget on anonymous `oneOf` witnesses. The tableau is sound for
  the supported fragment under the unique-name assumption and reports budget exhaustion as
  `ONTOLOGY_CLOSURE_BUDGET_EXCEEDED` instead of returning an incomplete answer. The
  assessment operation (`evaluateAssessment`) continues to refuse `owl2dl` and
  `owl2dl-frozen` by name; this evaluator is the query-time regime path only. The harness
  no longer pre-closes OWL regimes through the RDFS saturator.
- **Tests and gate evidence.** `packages/node/test/owl-direct.test.ts` adds 21 tests:
  `parseSparqlDlQuery flattens SELECT and ASK patterns plus supported filters`,
  `parseSparqlDlQuery refuses datasets, modifiers, projections and paths`,
  `parseSparqlDlQuery refuses unsupported group elements and filter expressions`,
  `evaluateOwlDirectQuery validates regime and exposes default limits`,
  `evaluateOwlDirectQuery answers type, subclass, domain and range patterns`,
  `domain and range queries cover inverse properties and role assertions`,
  `sameAs joins representatives and expands reflexive equality rows`,
  `anonymous class expressions in queries cover constructors, restrictions and filters`,
  `query class expressions refuse malformed shapes and unsupported filters`,
  `data graphs cover declarations, complex TBox axioms and malformed expressions`,
  `negation normal form covers complement wrappers for every constructor`,
  `tableau features cover oneOf, disjointness, functionality and cardinality`,
  `budget limits reject oversized completion graphs and runs`,
  `type assertions with complex class expressions and sameAs collapse types`,
  `literal and bnode malformed data surfaces named refusals`,
  `multiple types, duplicate axioms and edge-order branches saturate correctly`,
  `oneOf handling covers named, anonymous, nominal and empty-union branches`,
  `double complement and notOneOf GCIs cover nominal negation paths`,
  `role pairs dedupe, cache and const mismatches are covered`,
  `self-joined variables and anonymous query edges cover closures and filters`, and
  `empty oneOf, merged anonymous witnesses and duplicate role targets are covered`.
  Local `pnpm run verify` exits 0: 1044 real tests (1043 pass, one `psql` skip, zero fail),
  all 145 source files at or above 95 percent in all four dimensions (116 at 100 percent;
  `ontology/reasoning/owl-direct.ts` 100/100/100/99.18, `ontology/algebra/sparql.ts`
  98.84/98.84/100/97.22, `ontology/index.ts` 100/100/100/100), lint clean across 319 modules
  and layout gate 11 packages with zero deviations. The W3C SPARQL gate now reads 68/68
  positive syntax, 41/41 negative syntax, 327/327 query evaluation with zero mismatches and
  4 named unsupported (all RIF), 42/42 positive update syntax, 21/21 negative update syntax,
  94/94 update evaluation, and per-regime 36/36 `RDFS`, 3/3 `RDF`, 1/1 `D`, 26/26
  `OWL-Direct` (`owl-rdf-based` declared 0).
- **Honest remaining.** The four RIF cases stay unsupported because the test repository has no
  `.rif` documents and the product has no RIF engine. The OWL evaluator covers the flat
  SPARQL-DL query fragment and the tableau features above, not full OWL 2 DL query syntax
  (datasets, modifiers, aggregation, expression projections, property paths and non-flat
  groups stay refused by name), not full OWL 2 DL blocking/nominal richness, and it assumes
  unique names (`owl:differentFrom` is not used to keep nodes apart in an open world). There
  is no persistent precomputed OWL classification cache, no update-time OWL entailment
  (`INSERT`/`DELETE` with entailment regimes), no OWL-RDF-Based-specific rule set beyond
  routing those declarations through the same evaluator; the HTTP regime selector was not yet
  exposed at the D-N6ad readback (it is added by D-N6ae below). Cases that also declare
  `D`/`RDFS`/`RDF` are scored under those wider regimes by the harness's fixed regime
  priority, so `owl-direct` reports 26 declared cases (18 declaring only `OWL-Direct` and 8
  declaring both `OWL-Direct` and `OWL-RDF-Based`).

## D-N6ae corrections (HTTP entailment regime selection)

- **Gap.** D-N6ad shipped the OWL 2 Direct tableau evaluator and the W3C harness routes
  OWL-regime cases through it, but no live HTTP query surface could select an entailment
  regime: `POST /queries` with `lang: "sparql"` and the SPARQL Protocol surface always ran
  `evaluateSparql` over asserted triples, so the OWL engine and the RDFS/OWL-RL closures were
  unreachable for clients. W3C SPARQL 1.1 Entailment Regimes declares regimes through SPARQL
  1.1 Service Description predicates (`sd:defaultEntailmentRegime` /
  `sd:entailmentRegime`) rather than a protocol parameter, so the product extension is
  documented explicitly. D-N6af below adds the Service Description declarations while keeping
  simple entailment as the default (no `sd:defaultEntailmentRegime`).
- **Implementation.** `packages/specs/src/core/query.ts` adds the shared
  `QueryEntailmentRegime` union (`none`, `rdfs`, `rl`, `owl-direct`, `owl-rdf-based`) and an
  optional `QueryResponse.entailmentRegime`. `packages/node/src/ontology/algebra/sparql.ts`
  exports `SPARQL_ENTAILMENT_REGIMES` and `resolveSparqlEntailment` for the same vocabulary.
  `packages/node/src/ontology/reasoning/owl-direct.ts` factors the tableau core into
  `evaluateOwlDirectResult`, which returns the term-level `SparqlSelectResult`/`SparqlAskResult`
  and lets `evaluateOwlDirectQuery` encode the existing JSON rows once, with an optional
  `captureResult` callback so protocol renderers receive terms without a second tableau run.
  `packages/node/src/store/query.ts` adds `entailment` to the `/queries` body keys: `none`
  keeps the existing `evaluateSparql` call, `rdfs` and `rl` materialize the bounded
  `evaluateAssessment` closure for the default ontology graph, every named graph and any
  resolved dataset graph independently before `evaluateSparql` (each SPARQL active graph is
  entailed by its own triples, per the W3C dataset rule), and `owl-direct` / `owl-rdf-based`
  route to `evaluateOwlDirectQuery` with operators `OWL_ENTAILMENT` plus
  `OWL_DIRECT_SEMANTICS` or `OWL_RDF_BASED_SEMANTICS`. Every non-`none` regime refuses
  `SERVICE` clauses with `E_SEMANTIC_UNSUPPORTED` (`feature: "entailment-service"`); the OWL
  regimes refuse query or protocol datasets with `entailment-dataset` because the tableau
  evaluates one graph. The response echoes `entailmentRegime` only when a non-`none` regime is
  selected. `packages/node/src/http/sparql-protocol.ts` accepts the `entailment` parameter on
  GET, direct POST (URL parameter) and form POST (form field, rejected when supplied in the
  URL or repeated), rejects invalid or duplicated values with `E_VALIDATION_FAILED`
  (`context.parameter: "entailment"`), and leaves the update channel unchanged so `entailment`
  on an update answers `E_VALIDATION_FAILED`. `packages/node/src/http/server.ts` forwards the
  resolved regime into the protocol query body and adds an `x-nova-entailment` response header
  when one is selected. `POST /v1/ontology/query` keeps its `none`/`rdfs`/`rl`
  materialized-closure vocabulary because tableau regimes have no materialized closure.
- **Correctness.** Closing the default graph, each named graph and resolved datasets
  independently avoids merging graphs and matches the W3C rule that entailment applies to the
  active graph; `GRAPH`, `FROM`, `FROM NAMED` and protocol dataset selections therefore see
  entailed triples. `rdfs`/`rl` closure failures fail closed: disjointness conflicts answer
  `422 ONTOLOGY_INCONSISTENT` and budget exhaustion answers `422
  ONTOLOGY_CLOSURE_BUDGET_EXCEEDED` instead of returning partial results. The OWL regimes
  refuse datasets rather than silently evaluating the asserted graph, and every regime refuses
  `SERVICE` rather than mixing entailed local bindings with un-entailed remote bindings.
  `evaluateOwlDirectQuery`'s JSON encoding is unchanged by the `evaluateOwlDirectResult`
  refactor, so the W3C harness and existing tests keep identical rows while the protocol JSON,
  XML, TSV and CSV renderers share one tableau evaluation. Protocol parameter validation is
  symmetric across GET, direct POST and form POST and preserves the existing dataset-parameter
  rules. The assessment `owl2dl`/`owl2dl-frozen` refusal contract is untouched.
- **Tests and gate evidence.** `packages/node/test/entailment-http.test.ts` adds 6 tests:
  `POST /queries evaluates owl-direct and owl-rdf-based entailment regimes`,
  `rdfs and rl entailment close default and named graphs before evaluation`,
  `SPARQL Protocol accepts entailment on GET, direct POST and form requests`,
  `entailment validation, SERVICE and dataset refusals use named errors`,
  `rl entailment reports inconsistent closure and direct evaluation closes resolved datasets`,
  and `resolveSparqlEntailment validates the shared regime vocabulary`.
  `packages/node/test/owl-direct.test.ts` adds
  `evaluateOwlDirectResult returns term rows and captureResult mirrors encoded rows`.
  Local `pnpm run verify` exits 0: 1056 real tests (1055 pass, one `psql` skip, zero fail),
  all 145 source files at or above 95 percent in all four dimensions (116 at 100 percent;
  `http/sparql-protocol.ts` 100/100/100/99.2, `store/query.ts`
  98.75/98.75/97.67/99.47, `http/server.ts` 99.56/99.56/100/98.38,
  `ontology/algebra/sparql.ts` 98.85/98.85/100/97.24, `ontology/reasoning/owl-direct.ts`
  100/100/100/99.2, `ontology/index.ts` 100/100/100/100), lint clean across 321 modules and
  layout gate 11 packages with zero deviations. `pnpm run verify:sparql` still reads 68/68
  positive syntax, 41/41 negative syntax, 327/327 query evaluation with zero mismatches and 4
  named unsupported (all RIF), 42/42 positive update syntax, 21/21 negative update syntax,
  94/94 update evaluation, and per-regime 36/36 `RDFS`, 3/3 `RDF`, 1/1 `D`, 26/26
  `OWL-Direct` (`owl-rdf-based` declared 0).
- **Honest remaining.** The `entailment` protocol parameter is a NovaDB extension; D-N6af
  now advertises the selectable regimes and OWL 2 RL profile through `sd:feature` while
  intentionally not declaring `sd:defaultEntailmentRegime`/`sd:defaultSupportedEntailmentProfile`
  (simple entailment stays the default). RIF entailment remains unsupported (no `.rif` fixtures and no RIF engine). The OWL
  regimes cover the flat SPARQL-DL fragment on one graph per query and refuse datasets and
  `SERVICE`; there is no `owl-rdf-based`-specific rule set beyond routing both regimes through
  the tableau, no persistent OWL classification cache, no update-time entailment
  (`INSERT`/`DELETE` with entailment regimes), and `POST /v1/ontology/query` still accepts only
  its `none`/`rdfs`/`rl` closure vocabulary. Entailment is not applied to remote `SERVICE`
  bindings or to the SPARQL Update `WHERE` dataset.

## D-N6af corrections (SPARQL Update USING dereferencing and Service Description completeness)

- **Gap.** `FROM`/`FROM NAMED` dereferencing (D-N6ac) covered read-only queries only: SPARQL Update
  `USING <iri>` and `USING NAMED <iri>` resolved local named graphs exclusively, so a missing
  `http(s)` source contributed an empty graph. The SPARQL Service Description also omitted
  `sd:supportedLanguage sd:SPARQL11Update`, conditional `sd:DereferencesURIs` (once `USING`/`USING NAMED`
  dereferencing exists) and any advertisement of the request-selectable entailment regimes and OWL 2
  RL profile added by D-N6ae.
- **Implementation.** `packages/node/src/ontology/algebra/sparql.ts` exports
  `collectSparqlUpdateDatasetClauses` (modify-operation USING clauses in request order) and adds
  `SparqlUpdateOptions.usingGraphs`, an evaluation-only graph map merged under local named graphs for
  `resolveDataset` without entering the working dataset, so fetched graphs are never committed.
  `packages/node/src/store/query.ts` exports `collectUpdateDatasetReferences` (protocol USING suppresses
  clause collection; local graphs win; missing `http(s)` IRIs dereference; missing non-HTTP IRIs do not)
  and `packages/node/src/store/engine.ts` adds `Engine.updateDatasetReferences` and
  `OntologyUpdateOptions.usingGraphs`. `packages/node/src/service/federation.ts` exports
  `resolveRemoteUpdateDataset`: every remote IRI passes `client.isEndpointAllowed` before any network
  I/O, graphs are fetched in request order through the shared `RemoteGraphClient` (conditional cache,
  redirects, quota, `maxPathNodes`, media-type parsing) and relabeled `ru<index>_`; a protocol
  `using-graph-uri`/`using-named-graph-uri` selection returns no references, so nothing is fetched.
  `packages/node/src/http/server.ts` calls it on the `/sparql` update path and forwards `usingGraphs`
  to `Engine.applyOntologyUpdate`. `packages/node/src/http/sparql-protocol.ts` adds
  `sd:supportedLanguage sd:SPARQL11Update`, the request-selectable entailment features `ent:RDFS`,
  `ent:OWL-Direct`, `ent:OWL-RDF-Based` and `prof:RL` and conditional `sd:DereferencesURIs` (declared
  only when `federation.allow` is non-empty) to `describeSparqlService`; simple entailment stays the
  default, so `sd:defaultEntailmentRegime` and `sd:defaultSupportedEntailmentProfile` are not declared.
- **Correctness.** W3C SPARQL 1.1 Service Description declares entitlement regimes per endpoint or per
  named graph and defines no simple-entailment IRI; advertising selectable regimes through `sd:feature`
  (range `sd:Feature`, with `sd:EntailmentRegime` and `sd:EntailmentProfile` as subclasses) states what
  the endpoint supports without misreporting the default. `sd:DereferencesURIs` is declared only when
  the allowlist enables `FROM`/`FROM NAMED`/`USING`/`USING NAMED` dereferencing, and the scope now
  matches that wording exactly. Update `USING` follows the W3C rule that `USING` defines only the
  `WHERE` dataset: fetched graphs never become named graphs and never alter `WITH` or template targets,
  so commit isolation is preserved. Local graphs win with zero network requests; protocol USING
  overrides text USING; allowlist failures reject the whole request before any fetch; blank nodes are
  standardized apart so remote labels cannot collide with local ones; failure codes reuse the
  existing named errors. Service Description output is deterministic and ordering-stable for tests.
- **Tests and gate evidence.** `packages/node/test/update-using.test.ts` adds 5 tests:
  `collectSparqlUpdateDatasetClauses and collectUpdateDatasetReferences classify USING clauses`,
  `USING dereferences remote graphs for WHERE matching without committing them`,
  `local USING graphs win and protocol USING overrides text USING without dereference`,
  `USING refusal, remote failures and missing graph selections keep named errors`, and
  `SPARQL Service Description advertises update, entailment and conditional dereferencing`.
  `packages/node/test/sparql-protocol.test.ts` extends the Service Description assertions (26 base
  triples, 27 with `dereferencesUris: true`). Local `pnpm run verify` exits 0: 1056 real tests
  (1055 pass, one `psql` skip, zero fail), all 145 source files at or above 95 percent in all four
  dimensions (116 at 100 percent; `service/federation.ts` 100/100/100/100,
  `http/sparql-protocol.ts` 100/100/100/99.2, `store/query.ts` 98.75/98.75/97.67/99.47,
  `http/server.ts` 99.56/99.56/100/98.38, `ontology/algebra/sparql.ts` 98.85/98.85/100/97.24,
  `ontology/reasoning/owl-direct.ts` 100/100/100/99.2, `ontology/federation/remote-graph.ts`
  100/100/100/99.01), lint clean across 321 modules and layout gate 11 packages with zero deviations.
  `pnpm run verify:sparql` still reads 68/68 positive syntax, 41/41 negative syntax, 327/327 query
  evaluation with 4 named unsupported (all RIF), 42/42 positive update syntax, 21/21 negative update
  syntax, 94/94 update evaluation, and per-regime 36/36 `RDFS`, 3/3 `RDF`, 1/1 `D`, 26/26
  `OWL-Direct` (`owl-rdf-based` declared 0).
- **Honest remaining.** Remote `USING`/`USING NAMED` follows the `FROM`/`FROM NAMED` media set
  (N-Triples/Turtle/RDF-XML; no N-Quads/TriG dataset media, no `multipart/related`), update
  `SERVICE` clauses and update-time entailment are still unsupported, `sd:defaultEntailmentRegime`
  stays unset by design (simple entailment is the default), `owl-rdf-based` has no separate rule set,
  RIF remains unsupported, and there is no classification cache or cross-node cache sharing.

## D-N6ag corrections (persistent shared SERVICE slice cache and adaptive pushdown cost model)

- **Gap.** The SERVICE slice cache added in D-N6aa lived only in one process; a restart or a second
  node on the same network repeated every fetch and lost all `If-None-Match` validators. Pushdown
  chunk rows were also fixed at `federation.pushdown.maxRows`, ignoring observed endpoint latency,
  response row counts and failure rates.
- **Implementation.** `packages/node/src/ontology/federation/federation.ts` adds exported
  `ServiceFederationCostStats` and `adaptivePushdownLimits`, a per-endpoint EWMA accumulator for
  latency, returned rows and error rate, a `pushdownLimits` getter, and a shared/persistent slice
  store keyed by `federation.cache.directory`. Persisted entries are written to a unique temp file
  (mode `0600`, directory `0700`) and atomically renamed to `<sha256(endpoint + query)>.json`; a
  reloading client validates the cache key, etag, body, `storedAt`, `fetchLsn` and watermark,
  re-parses the body through `parseRemoteBindings`, recomputes `bodyDigest` and
  `fetchSnapshotDigest`, and repopulates the in-memory LRU. `maxEntries` prunes the oldest files by
  mtime; malformed or mismatched files are ignored and overwritten; filesystem errors fall back to
  process-local caching; a disabled cache neither reads nor creates the directory.
  `federation.pushdown.adaptive: true` computes `risk = min(1, max(avgLatencyMs / timeoutMs,
  avgRows / maxPathNodes, errorRate))` and shrinks chunk rows to `max(1, ceil(maxRows *
  max(0.25, 1 - risk)))`, with `maxChunks` and the configured values kept as upper bounds;
  `packages/specs/src/core/config.ts` and `packages/node/src/config.ts` expose `adaptive`
  (boolean, default `false`) and `directory` (non-empty string or null, default null), both frozen
  in the closed configuration set.
- **Correctness.** Shared files carry the exact frozen bindings, anchor and TTL timestamp, so a
  hit cannot invent a new snapshot; a `304` from a persisted entry refreshes `fetchLsn` and
  `fetchSnapshotDigest` while preserving `bodyDigest`, matching the in-process contract. Conflicts
  between writers are resolved by atomic rename (last writer wins) and pruning compares mtimes;
  cache I/O is best effort and never fails a query. Corrupt or foreign files fail closed into a
  network fetch and are replaced, so a tampered shared directory cannot inject bindings. The cost
  model only shrinks chunk rows, never raises configured caps, ignores samples before the first
  fetch, and tracks failures with EWMA weight 0.3.
- **Tests and gate evidence.** `packages/node/test/service-cache-shared.test.ts` adds 7 tests with
  real HTTP SPARQL servers and fresh temp directories: cross-client replay and conditional
  revalidation through a shared directory, pruning to `maxEntries` with 14 malformed persisted-entry
  variants, unwritable directory fallback, disabled-cache isolation, pure `adaptivePushdownLimits`
  risk bounds, adaptive client shrink/recovery across slow, failing and fast fetches, and
  multi-endpoint aggregation. `packages/node/test/config.test.ts` extends the validation matrix.
  Local `pnpm run verify` exits 0: 1063 real tests (1062 pass, one `psql` skip, zero fail), all 145
  source files at or above 95 percent in all four dimensions (116 at 100 percent;
  `ontology/federation/federation.ts` 100/100/100/98.46, `service/federation.ts`
  100/100/100/100), lint clean across 322 modules and layout gate 11 packages with zero
  deviations. `pnpm run verify:sparql` still reads 68/68 positive syntax, 41/41 negative syntax,
  327/327 query evaluation with 4 named unsupported (all RIF), 42/42 positive update syntax,
  21/21 negative update syntax, 94/94 update evaluation, and per-regime 36/36 `RDFS`, 3/3 `RDF`,
  1/1 `D`, 26/26 `OWL-Direct`.
- **Honest remaining.** Shared caching assumes a common filesystem; there is no network cache
  protocol or invalidation bus between nodes. Concurrent writers may replace the same entry and
  pruning is mtime based without a cross-process lock. The adaptive model covers pushdown chunk
  rows only; there is no join-order or endpoint selection cost model, no per-endpoint quota, and
  no latency percentiles beyond EWMA means.

## D-N6ah corrections (endpoint-scoped federation quota, cache invalidation bus and maintenance lock)

- **Gap.** Shared SERVICE cache entries could only be invalidated process-locally, and independent
  processes sharing `federation.cache.directory` had no way to learn that cached slices were
  invalidated; pruning ran without coordination between writers. Outbound federation admission had
  only the global `federation.quotaPerMinute` window, so one busy remote endpoint could exhaust the
  budget for every other endpoint.
- **Implementation.** `packages/node/src/ontology/federation/federation.ts` adds
  `federation.endpointQuotas` sliding windows on `FederationOutboundState` layered under the shared
  global window: a request is admitted only when both windows have room, and a denial consumes no
  slot in either window; `SERVICE_QUOTA_EXCEEDED` carries `context.endpoint` and
  `context.endpointQuotaPerMinute` when an endpoint window blocks.
  `ServiceFederationClient.invalidateCache()` clears the local cache and atomically writes a
  `.generation` token into the shared directory; clients sync that token on lookup and store, clear
  their in-memory cache when it changes, and reject persisted entries stamped with an older
  generation. Shared-cache pruning takes a non-blocking `.lock` directory: a fresh lock held
  elsewhere skips pruning for that write, and a lock older than `SERVICE_CACHE_LOCK_STALE_MS` (30 s)
  is stolen before retrying. `packages/specs/src/core/config.ts` and `packages/node/src/config.ts`
  add `federation.endpointQuotas` (normalized allowlisted endpoint to integer limit in
  `[1, 1000000]`, duplicates after normalization rejected, default `{}` frozen), and the HTTP server
  shares the endpoint windows between SERVICE and remote graph clients.
- **Correctness.** Both quota windows are checked before either timestamp list is mutated, so a
  denied request cannot leak capacity; the global limit remains an upper bound even when an
  endpoint limit is higher. Invalidation is an atomic rename of a generation file; an invalidation
  race makes a client either observe the old generation or the new one, never an inconsistent
  half-written entry. Persisted entries without a matching generation fail closed to a network fetch
  and are replaced, preserving the D-N6ag tamper-resistance contract. Lock acquisition uses atomic
  `mkdir`, skips maintenance rather than blocking the query path when contended, and steals only
  stale locks; filesystem errors stay best effort.
- **Tests and gate evidence.** `packages/node/test/federation-outbound-control.test.ts` adds 5
  tests with real HTTP SPARQL/graph servers and fresh temp directories: layered global and endpoint
  windows (including window expiry and no-slot-consumed on denial), per-endpoint SERVICE denial
  with named context without spending global slots, remote-graph endpoint/global denials,
  invalidation generation clearing a peer's memory and rejecting older persisted entries plus
  process-local and unwritable-directory invalidation, and lock contention skipping pruning and
  stale lock stealing. `packages/node/test/service-federation.test.ts` adds an HTTP route test for
  `federation.endpointQuotas`; `packages/node/test/config.test.ts` extends the endpoint quota matrix.
  Local `pnpm run verify` exits 0: 1069 real tests (1068 pass, one `psql` skip, zero fail), all 145
  source files at or above 95 percent in all four dimensions (116 at 100 percent;
  `ontology/federation/federation.ts` 99.28/99.28/100/97.05, `ontology/federation/remote-graph.ts`
  100/100/100/99.08, `service/federation.ts` 100/100/100/100), lint clean across 323 modules and
  layout gate 11 packages with zero deviations. `pnpm run verify:sparql` still reads 68/68 positive
  syntax, 41/41 negative syntax, 327/327 query evaluation with 4 named unsupported (all RIF), 42/42
  positive update syntax, 21/21 negative update syntax, 94/94 update evaluation, and per-regime
  36/36 `RDFS`, 3/3 `RDF`, 1/1 `D`, 26/26 `OWL-Direct`.
- **Honest remaining.** The invalidation generation and lock coordinate processes on a common
  filesystem only; there is no network invalidation protocol between nodes with separate volumes,
  and lock contention skips pruning (a later write prunes). Per-endpoint quotas are fixed windows
  without latency percentiles, connection selection or join-order cost models. Other gaps stay as
  recorded above: no remote N-Quads/TriG dataset media, no update-time `SERVICE`, `owl-rdf-based`
  has no separate rule set, no RIF, and no classification cache.

## D-N6ai corrections (PostgreSQL wire table COPY and binary COPY)

- **Gap.** The read-only PostgreSQL wire surface accepted only `COPY (query) TO STDOUT` in text and CSV
  formats. `COPY <table> TO STDOUT`, column lists and `FORMAT binary` were refused, so standard
  PostgreSQL data-export paths (`pg_dump`-style binary copies and table copies) could not use NovaDB.
- **Implementation.** `packages/node/src/pg/copy.ts` extends `CopyOptions.format` to `text | csv |
  binary`, parses `COPY <table> [(column, ...)] TO STDOUT [WITH] (option, ...)` and translates the table
  form to a read-only `SELECT * FROM <table>` or `SELECT <columns> FROM <table>` after validating table
  and column identifiers against the SQL subset (quoted or qualified names and illegal identifiers are
  `0A000`, empty or malformed column lists are `42601`). Binary mode refuses `HEADER` (when true),
  `DELIMITER`, `NULL`, `QUOTE` and `ESCAPE` with `0A000` and accepts `HEADER false`. `formatCopyBinary`
  emits the 19-byte PGCOPY header (signature, zero flags, zero header-extension length), one `CopyData`
  chunk per row (field count, network-order field lengths with `-1` for NULL, and field payloads) and a
  `-1` trailer; column OIDs are inferred across every row value (bool 16, int8 20 for safe integers,
  float8 701, text 25, json 114, and text 25 for mixed columns) so heterogeneous JSON rows remain
  decodable. `pg/protocol.ts` lets `copyOutResponse` carry the overall format byte and `copyData` carry
  raw binary chunks, and `pg/session.ts` branches `#executeCopy` on the format while keeping cursor
  pagination and the envelope notice.
- **Correctness.** Binary field layouts follow the PostgreSQL binary COPY specification: the signature is
  exactly `PGCOPY\n\377\r\n\0`, integers and doubles are big-endian, text and JSON fields are raw
  UTF-8 bytes, NULL is length `-1`, and the stream ends with a `-1` field count. Because OIDs are derived
  from all values rather than the first sample, a column that mixes numbers and strings is announced as
  text and encoded with text semantics; values outside the safe-integer range downgrade to float8. The
  table form reuses the same query kernel, authorization check and pagination as `COPY (query)`, so a
  missing table still maps to `42P01`, and it has no write path. `COPY ... FROM` stays `25006` and
  extended-protocol `Parse` of `COPY` stays `0A000`.
- **Tests and gate evidence.** `packages/node/test/pg-copy.test.ts` grows from 7 to 9 tests: parser cases
  for table names, column lists and binary options (plus new `0A000`/`42601` rejection cases), a
  `formatCopyBinary` unit test covering every inferred OID, nulls, unsafe integers, mixed columns,
  scalar results and empty results, and a real PostgreSQL-wire test that decodes the binary header,
  rows and trailer for query and table forms. The real `psql` test also covers a table/column COPY.
  Local `pnpm run verify` exits 0 with 1071 tests (1070 pass, one `psql` skip, zero fail), all 145 source
  files at or above 95 percent in all four dimensions (115 at 100 percent; `pg/copy.ts`
  100/100/100/99.27, `pg/protocol.ts` 100/100/100/100, `pg/session.ts` 100/100/100/99.31), lint
  clean across 323 modules and layout gate 11
  packages with zero deviations. `pnpm run verify:sparql` still reads 68/68 positive syntax, 41/41
  negative syntax, 327/327 query evaluation with 4 named unsupported (all RIF), 42/42 positive update
  syntax, 21/21 negative update syntax, 94/94 update evaluation, and per-regime 36/36 `RDFS`, 3/3 `RDF`,
  1/1 `D`, 26/26 `OWL-Direct`.
- **Honest remaining.** `COPY ... FROM`, server-side files (`TO '/path'`) and extended-protocol `COPY`
  remain unsupported and are refused by name. `FORCE_QUOTE`, `FORCE_NOT_NULL`, `FORCE_NULL` and
  `ENCODING` options are not parsed. Other recorded gaps stay unchanged: RIF, `owl-rdf-based` rule set,
  update-time `SERVICE`, remote N-Quads/TriG dataset media and classification cache.

## D-N6aj corrections (SPARQL Update WHERE federation with SERVICE)

- **Gap.** `SERVICE` clauses inside modify `WHERE` groups of SPARQL 1.1 Update parsed but were not
  prefetched, so a constant endpoint fell through to `SERVICE_IRI_NOT_ALLOWED` even when allowlisted,
  and a variable endpoint received the same misleading error. The update-time federation gap was
  recorded in D-N6ac, D-N6af and D-N6ai.
- **Implementation.** `packages/node/src/ontology/algebra/sparql.ts` factors SERVICE request construction
  into `serviceRequests` (shared by query and update parsing), exports `collectSparqlUpdateServices`
  (constant endpoints in source order), refuses any update `SERVICE ?var` in `parseUpdateProgram` with
  `E_SEMANTIC_UNSUPPORTED` and `context.feature: "update-service-variable"` before network I/O, adds
  `SparqlUpdateOptions.remote`, and passes the slice map into `evaluateUpdateGroup` so the existing
  `SERVICE` evaluation branch joins remote bindings with local `WHERE` solutions. `packages/node/src/store/engine.ts`
  adds `inspectUpdateServices(text)` and `OntologyUpdateOptions.remote` and forwards the map to
  `applySparqlUpdate`. `packages/node/src/http/server.ts` prefetches update services with
  `serviceFederation.fetchAll(updateServices, localWatermark)` after resolving remote `USING` graphs and
  before the atomic `applyOntologyUpdate` commit.
- **Correctness.** Update SERVICE requests are intentionally unscoped (no trailing `VALUES` seeds) because
  earlier modify operations in the same program can change the local dataset that later `WHERE` groups join
  against, so seeds computed from the initial snapshot could miss or add rows; the full remote slice is
  joined locally instead. Identical endpoint and query text share one in-flight outbound request inside one
  program. The remote slice is keyed by request key, uses the existing allowlist, quota, timeout, ETag
  anchor, slice cache and `maxPathNodes` admission, and never becomes a committed graph. `SERVICE SILENT`
  keeps the identity-join semantics for failed slices; non-`SILENT` failures throw the underlying named
  error before the commit, so the dataset and LSN stay unchanged. Variable endpoints are refused at parse
  time because discovering endpoints from a mutating local dataset is not sound without async
  interleaving inside the update evaluator.
- **Tests and gate evidence.** `packages/node/test/update-service.test.ts` (4 tests) covers collection and
  variable-endpoint refusal, direct delete/insert template instantiation with pre-fetched slices including
  `SILENT` and hard failures, a real HTTP update joining remote bindings with unscoped requests and shared
  fetches across two operations, and atomic rollback, `SILENT`, variable-endpoint, non-allowlisted and
  malformed-program refusals. Local `pnpm run verify` exits 0 with 1075 tests (1074 pass, one `psql` skip,
  zero fail), all 145 source files at or above 95 percent in all four dimensions (115 at 100 percent;
  `ontology/algebra/sparql.ts` 98.86/97.26/100/98.86, `store/engine.ts` 99.94/98.84/100/99.94,
  `http/server.ts` 99.57/98.4/100/99.57, `service/federation.ts` 100/100/100/100), lint clean across 324
  modules and layout gate 11 packages with zero deviations. `pnpm run verify:sparql` remains unchanged
  (68/68 positive syntax, 41/41 negative syntax, 327/327 query evaluation with 4 named unsupported RIF, 42/42
  positive update syntax, 21/21 negative update syntax, 94/94 update evaluation; regime readback 36/36
  `RDFS`, 3/3 `RDF`, 1/1 `D`, 26/26 `OWL-Direct`).
- **Honest remaining.** Update-time `SERVICE ?var` remains unsupported at this step (addressed by
  D-N6an below); update-time service slices are not seed-pushed down; update-time OWL entailment,
  remote N-Quads/TriG dataset media, `owl-rdf-based` rule set, classification cache, RIF and the
  other recorded gaps stay unchanged.

## D-N6ak corrections (SPARQL Update entailment selection)

- **Gap.** SPARQL Update `WHERE` groups always matched explicit triples; there was no update-side
  entailment selector even though the query faces already accepted `rdfs`, `rl`, `owl-direct` and
  `owl-rdf-based`. Update-time entailment was recorded as honest remaining in D-N6ae, D-N6af and
  D-N6aj.
- **Implementation.** `packages/node/src/ontology/algebra/sparql.ts` adds
  `SparqlUpdateOptions.entailment`, validates the regime (`400 E_VALIDATION_FAILED` for unknown
  values), refuses `owl-direct` and `owl-rdf-based` with `E_SEMANTIC_UNSUPPORTED` and
  `context.feature: "update-entailment-owl"`, and closes the dataset observed by every modify
  `WHERE` group under `rdfs` or `rl` with the shared `evaluateAssessment` saturation: the default
  graph, every named graph, `WITH`, protocol `USING`/`USING NAMED` and prefetched remote `USING`
  graphs are closed before matching while explicit stored triples stay untouched.
  `packages/node/src/http/sparql-protocol.ts` adds `ResolvedSparqlUpdate.entailment` and accepts
  `entailment` as a URL parameter on `application/sparql-update` bodies and as a form field on form
  `update=` requests, rejecting duplicates, unknown values and URL entailment mixed with a form
  body with `400 E_VALIDATION_FAILED`. `packages/node/src/store/engine.ts` adds
  `OntologyUpdateOptions.entailment`; `packages/node/src/http/server.ts` forwards it to the atomic
  update and echoes `x-nova-entailment` on success.
- **Correctness.** Closure is computed per graph on the working dataset at each modify operation, so
  earlier `INSERT`/`DELETE` operations of the same program are visible to later closure and the
  committed dataset is never polluted with entailed triples. Remote `USING` graphs are closed in
  memory only. OWL completion-graph regimes are refused because the tableau evaluator accepts only
  the flat SPARQL-DL query fragment, and any refusal or runtime failure aborts before the commit so
  data and LSN stay unchanged.
- **Tests and gate evidence.** `packages/node/test/update-entailment.test.ts` (3 tests) covers
  protocol resolution and conflict/duplicate/type matrices, direct RDFS and RL closure over default,
  `WITH`, protocol-`USING` and remote-`USING` datasets with OWL/invalid refusals, and a real HTTP
  update flow checking `x-nova-entailment`, `none` vs `rdfs`, form `rl`, OWL `422` rollback with
  unchanged LSN and `400` validation. `packages/node/test/entailment-http.test.ts` updates its
  former refusal expectation to the accepted `204`. Local `pnpm run verify` exits 0 with 1078 tests
  (1077 pass, one `psql` skip, zero fail), all 145 source files at or above 95 percent in all four
  dimensions (115 at 100 percent; `ontology/algebra/sparql.ts` 98.87/97.28/100/98.87,
  `http/sparql-protocol.ts` 100/100/100/99.21, `store/engine.ts` 99.94/98.85/100/99.94,
  `http/server.ts` 99.57/98.41/100/99.57), lint clean across 325 modules and layout gate 11 packages
  with zero deviations. `pnpm run verify:sparql` is unchanged (68/68 positive syntax, 41/41 negative
  syntax, 327/327 query evaluation with 4 named unsupported RIF, 42/42 positive update syntax, 21/21
  negative update syntax, 94/94 update evaluation; regimes 36/36 `RDFS`, 3/3 `RDF`, 1/1 `D`, 26/26
  `OWL-Direct`).
- **Honest remaining.** Update-time OWL entailment (`owl-direct`/`owl-rdf-based`) remains refused (addressed by D-N6ap below);
  update-time `SERVICE ?var` was subsequently implemented by D-N6an; update `FROM`/`FROM NAMED` dereferencing, remote
  N-Quads/TriG dataset media, an independent `owl-rdf-based` rule set, classification cache and RIF
  stay unchanged.

## D-N6al corrections (N-Quads and TriG for remote graph sources and multipart parts)

- **Gap.** Remote graph dereferencing for `FROM`/`FROM NAMED` and update `USING`/`USING NAMED`,
  the update `LOAD` loader and multipart Graph Store parts accepted only N-Triples, Turtle and
  RDF/XML, even though the ontology layer already parsed N-Quads and TriG datasets. The missing
  dataset media were recorded as honest remaining since D-N6ac and D-N6ab.
- **Implementation.** `packages/node/src/ontology/federation/remote-graph.ts` adds the shared
  `parseRdfDocument(mediaType, body, baseIri)` returning a graph or dataset payload, extends
  `REMOTE_GRAPH_MEDIA_TYPES` and `REMOTE_GRAPH_ACCEPT_HEADER` with `application/n-quads` and
  `application/trig` (`q=0.7`), and makes `RemoteGraphClient` use the default graph of a dataset
  document without named graphs while rejecting named-graph datasets with `BAD_FEDERATED_RESPONSE`
  and `context.reason: "dataset-named-graph"`. `packages/node/src/http/sparql-loader.ts` extends the
  `LOAD` accept header and supported list to the same five media types, resolves relative IRIs
  against the fetched document URL for every medium, and rejects named-graph datasets with
  `SPARQL_UPDATE_FAILED` (`operation: "load"`, `reason: "dataset-named-graph"`).
  `packages/node/src/http/sparql-protocol.ts` adds both media types to the multipart Graph Store
  list, infers them from `.nq`/`.nquads`/`.trig` filenames, and shares `selectGraphStoreGraph`
  between single-document writes and multipart parts so a four-tuple payload must describe only
  the target graph.
- **Correctness.** A dataset document is never flattened across graphs: it is usable only when its
  named-graph component is empty, in which case the default graph is the referenced graph. Named
  graph rejection happens before any revocation or commit, so query/`USING` failures leave the
  dataset and LSN unchanged and `LOAD` failures abort before the commit. TriG and the loader resolve
  relative IRIs against the final document URL / `Content-Location`; N-Quads keeps absolute IRIs.
  Multipart target matching mirrors single-document Graph Store semantics: default target requires
  an empty named-graph component, named target requires only that graph and no default triples.
- **Tests and gate evidence.** `packages/node/test/remote-dataset-media.test.ts` (3 tests, no mocks)
  covers `parseRdfDocument`, media constants, `RemoteGraphClient` default/N-Quads/TriG fetching,
  relative TriG base resolution, named-graph and unsupported-media errors, `LOAD` default-graph
  loading and named-graph refusal, real HTTP `FROM`/`FROM NAMED`/`USING`/`LOAD` flows with atomic
  rollback and unchanged LSN, and multipart N-Quads/TriG target matrices, filename inference,
  blank-node separation and the HTTP merge flow. The former multipart supported-list assertion in
  `sparql-protocol.test.ts` is updated to the five media types. Local `pnpm run verify` exits 0
  with 1081 tests (1080 pass, one `psql` skip, zero fail), all 145 source files at or above 95
  percent in every dimension (115 at 100 percent; `http/sparql-loader.ts` four dimensions 100
  percent, `http/sparql-protocol.ts` statements 100 / branches 99.22 / functions 100 / lines 100,
  `ontology/federation/remote-graph.ts` statements 100 / branches 99.2 / functions 100 / lines 100),
  lint clean across 326 modules and layout gate 11 packages with zero deviations.
  `pnpm run verify:sparql` exits 0 with unchanged readings (68/68 positive syntax, 41/41 negative
  syntax, 327/327 query evaluation with 4 named unsupported RIF, 42/42 positive update syntax, 21/21
  negative update syntax, 94/94 update evaluation; regimes 36/36 `RDFS`, 3/3 `RDF`, 1/1 `D`, 26/26
  `OWL-Direct`).
- **Honest remaining.** Remote graph documents with named graphs (dataset-level dereferencing for
  `FROM NAMED`/`LOAD INTO GRAPH` across multiple graphs) are refused rather than imported
  (addressed by D-N6ar below); update
  `SERVICE ?var` remains refused, update OWL entailment remains refused, `owl-rdf-based` has no
  independent rule set, `FROM`/`FROM NAMED` are not accepted inside update programs (SPARQL 1.1
  Update uses `USING`/`USING NAMED`), and RIF, classification cache and streaming MIME parsing
  remain open; `multipart/related`, RFC 2231, encoded-words, header folding and
  `Content-ID`/`Content-Location` part handling are addressed by D-N6am below.

## D-N6am corrections (multipart MIME extensions: related/mixed containers, RFC 2231/2047, folded headers, Content-ID and Content-Location)

- **Gap.** The multipart Graph Store support added by D-N6z and extended by D-N6ab/D-N6al
  accepted only `multipart/form-data` at the top level (plus nested `multipart/mixed` and
  `multipart/form-data`), parsed parameters with single regular expressions, did not support
  folded part headers, RFC 2231 extended or continuation parameters, RFC 2047 encoded words,
  US-ASCII charsets, `multipart/related` containers or part `Content-ID`/`Content-Location`
  semantics. These gaps were recorded as honest remaining since D-N6ab.
- **Implementation.** `packages/node/src/http/sparql-protocol.ts` now accepts
  `multipart/form-data`, `multipart/related` and `multipart/mixed` Graph Store bodies
  (`isGraphStoreMultipart`, `GRAPH_STORE_MULTIPART_CONTAINERS`). Part headers fold continuation
  lines (`parseMultipartHeaders`), and parameters are parsed by a quoted-string-aware splitter
  (`splitHeaderValue`, `decodeParameterValue`, `parseParameterKey`, `splitExtendedValue`,
  `percentDecode`, `mimeParameters`, `resolveParameter`): RFC 2231 single extended values
  (`name*=charset'lang'percent-encoded`) and contiguous 0-based continuation sections
  (`name*0=...; name*1*=...`) are resolved with the section-0 charset (US-ASCII by default),
  extended values win over a plain duplicate, the first duplicate plain value is kept and
  duplicate sections are rejected, and `name`/`filename` decode RFC 2047 `B`/`Q` encoded words
  (`decodeEncodedWords`, `decodeQEncodedWord`, `decodeBase64Strict`, adjacent-word whitespace
  folded). `MULTIPART_CHARSETS` adds `us-ascii` (alias `ascii`) with strict byte validation.
  `parseMultipartContainer` requires a non-empty `type` on `multipart/related`, resolves its
  optional `start` against normalized `Content-ID` headers (`normalizeContentId`), and
  `orderRelatedParts` moves the selected root part to the front; the container `type` is the
  root part's default media type (`multipartPartMediaType`). `resolvePartBase` turns a part
  `Content-Location` (absolute, or relative to the inherited base or request URL) into the base
  IRI passed to `parseRdfDocument`, and `collectMultipartParts` propagates both the inherited
  target graph and base through nested containers. `attachment`/`inline` dispositions are
  accepted in `related`/`mixed` containers while a root `multipart/form-data` part still
  requires `form-data`. `packages/node/src/http/server.ts` adds `multipart/related` and
  `multipart/mixed` to `RAW_REQUEST_MEDIA_TYPES`.
- **Correctness.** All parameter, header, container and base validation happens before any
  write, so a malformed part leaves the dataset and LSN unchanged. Parameter errors (empty name,
  unterminated quotes, trailing characters, bad RFC 2231 section indexes, missing charset and
  language, invalid percent escapes, non-ASCII extension values, invalid base64/Q words, empty
  encoded-word charset, `start`/`Content-ID` syntax, empty or non-HTTP `Content-Location`) are
  `400 E_VALIDATION_FAILED`; unknown parameter or encoded-word charsets are `415
  SPARQL_UNSUPPORTED_MEDIA_TYPE` with the six-entry charset list. `multipart/related` without
  `type`, with an empty media type, or whose `start` does not match a part `Content-ID` is
  `400`. A dataset part still follows the single-document four-tuple target rule, and blank
  nodes are standardized apart per leaf part in flattened order (the related root moves to the
  front, changing only `mp<index>_` labels). Relative IRIs in part documents resolve against the
  part `Content-Location` chain and otherwise stay absolute.
- **Tests and gate evidence.** `packages/node/test/multipart-mime-extensions.test.ts` (4 tests, no
  mocks) covers RFC 2231 extended/continuation parameters, RFC 2047 `B`/`Q` words, folded
  headers, us-ascii and ISO-8859-1 parameters, `multipart/related`/`multipart/mixed` and nested
  containers, `Content-ID` start ordering, `Content-Location` absolute/relative/inherited
  bases, a 36-case error matrix plus two unsupported-charset cases and an update-media
  assertion, and real HTTP `POST /sparql/graph` merges with atomic 400 rollback. Existing
  assertions in `sparql-protocol.test.ts` are updated to the six-entry charset list and the
  three nested multipart subtypes. Local `pnpm run verify` exits 0 with 1085 tests (1084 pass,
  one `psql` skip, zero fail), all 145 source files at or above 95 percent in every dimension
  (116 at 100 percent; `http/sparql-protocol.ts` 100/100/100/100), lint clean across 327
  modules and layout gate 11 packages with zero deviations. `pnpm run verify:sparql` exits 0
  with unchanged readings (68/68 positive syntax, 41/41 negative syntax, 327/327 query
  evaluation with 4 named unsupported RIF, 42/42 positive update syntax, 21/21 negative update
  syntax, 94/94 update evaluation; regimes 3/3 `RDF`, 36/36 `RDFS`, 1/1 `D`, 26/26
  `OWL-Direct`).
- **Honest remaining.** Streaming MIME parsing was subsequently implemented by D-N6ao; `multipart/related` `start-info` was accepted and ignored (now validated as a media type by D-N6as below); raw non-ASCII
  header bytes were decoded as UTF-8 rather than RFC 2047 (addressed by D-N6av below); root
  `multipart/form-data` parts still
  require a `form-data` disposition; named-graph dataset import, update OWL entailment, update
  `SERVICE ?var` (addressed by D-N6an below), `owl-rdf-based` independent rule sets, RIF,
  cross-volume cache protocol and cost models, the remaining D-O3 coverage packages and
  Workbench/AI endpoint ablations remain open.

## D-N6an corrections (update-time variable SERVICE endpoints)

- **Gap.** SPARQL 1.1 Federated Query defines `SERVICE ?var { ... }` per-solution endpoint
  resolution and D-N6p implemented it for queries with bounded fixed-point discovery, but
  D-N6aj refused variable endpoints in update `WHERE` groups with `E_SEMANTIC_UNSUPPORTED` and
  `context.feature: "update-service-variable"` because earlier operations of the same update can
  change the local bindings and therefore the endpoints a later `WHERE` group must contact.
- **Implementation.** `packages/node/src/ontology/algebra/sparql.ts` removes the parse-time
  refusal, lets `collectSparqlUpdateServices` return both constant and variable clauses in source
  order, adds `SparqlUpdateOptions.probeServices`, and threads the probe callback into the update
  evaluation context where the existing variable-service evaluator records each bound endpoint IRI
  and treats an unresolved or failed slice as the identity join. `packages/node/src/store/engine.ts`
  adds `OntologyUpdateOptions.resolveServices` and exports
  `MAX_UPDATE_SERVICE_DISCOVERY_ROUNDS = 8`: `applyOntologyUpdate` runs the program on a working
  copy of the current dataset (so earlier `INSERT DATA`/modify operations are reflected), collects
  newly bound endpoints, builds concrete requests keyed by `serviceSliceKey(key, boundIri)`, fetches
  their slices through the resolver, and repeats until no new endpoint appears; the final
  evaluation runs once with the combined slice map and commits atomically. `packages/node/src/http/server.ts`
  filters `inspectUpdateServices` to constant endpoints for the existing prefetch and passes
  `ServiceFederationClient.fetchAll` as the resolver for dynamic slices.
- **Correctness.** Discovery re-runs the whole program from the committed snapshot each round, so a
  chained endpoint returned by an earlier slice is discovered in the next round; bindings produced
  only by an earlier operation of the same program are visible to later `WHERE` groups. Update
  requests still carry no pushdown seeds, identical `endpoint + query` pairs share one outbound
  request per fetch batch, and every dynamic slice passes the same allowlist, quota, timeout, ETag
  anchor, cache and `maxPathNodes` admission. `SERVICE SILENT` keeps the identity join for failed
  or unresolved slices; a non-`SILENT` failure, a bound endpoint outside `federation.allow`, or a
  still-unresolved endpoint after the round bound fails the whole update with the named error and
  leaves the dataset and LSN unchanged. Unbound or non-IRI endpoint variables produce no solutions
  and no request; without a resolver a bound variable endpoint fails closed with
  `SERVICE_IRI_NOT_ALLOWED` and `context.iri`/`context.degraded: false`.
- **Tests and gate evidence.** `packages/node/test/update-service-variable.test.ts` (5 tests, no
  mocks) covers direct probing and slice joining, `SILENT` identity, hard failure, real HTTP
  discovery after an earlier `INSERT DATA`, chained endpoints across fixed-point rounds, atomic
  rollback, `SILENT` over HTTP, allowlist refusal with zero request to the denied endpoint, and
  fail-closed evaluation without a resolver; `update-service.test.ts` updates its collector and
  unbound-endpoint expectations. Local `pnpm run verify` exits 0 with 1090 tests (1089 pass, one
  `psql` skip, zero fail), all 145 source files at or above 95 percent in every dimension (116 at
  100 percent; `ontology/algebra/sparql.ts` 98.87/97.28/100/98.87, `store/engine.ts`
  99.94/98.86/100/99.94, `http/server.ts` 99.57/98.42/100/99.57), lint clean across 328 modules
  and layout gate 11 packages with zero deviations. `pnpm run verify:sparql` exits 0 with unchanged
  readings (68/68 positive syntax, 41/41 negative syntax, 327/327 query evaluation with 4 named
  unsupported RIF, 42/42 positive update syntax, 21/21 negative update syntax, 94/94 update
  evaluation; regimes 3/3 `RDF`, 36/36 `RDFS`, 1/1 `D`, 26/26 `OWL-Direct`).
- **Honest remaining.** Streaming MIME parsing (addressed by D-N6ao below) and per-part streaming
  multipart bodies (addressed by D-N6as below), named-graph dataset import, update OWL entailment, `owl-rdf-based` independent rule sets, RIF, cross-volume cache
  protocol and cost models, the remaining D-O3 coverage packages and Workbench/AI endpoint
  ablations remain open; update-time variable SERVICE still has no pushdown seeds by design.

## D-N6ao corrections (streaming multipart Graph Store parsing)

- **Gap.** D-N6am completed the multipart MIME grammar, but `http/server.ts` still buffered the
  whole request body through `readBody` before `resolveGraphStoreMultipart` parsed it: a
  malformed part header could not be rejected until the client finished sending, and the raw
  body plus the parsed parts were held together in memory. Streaming MIME parsing was recorded
  as the first `boundary.uncovered` item since D-N6z.
- **Implementation.** `packages/node/src/http/sparql-protocol.ts` adds the
  `GraphStoreMultipartStream` interface and `createGraphStoreMultipartStream(contentType,
  requestUrl)`. The parser validates the container type, query-parameter rejection and every
  top-level part header (`Content-Disposition`, target name, `Content-Location`, transfer
  encoding, charset, media type, nested container) as soon as the `CRLF CRLF` header terminator
  arrives, then scans for the next boundary incrementally while buffering only the current
  part body. `finish()` feeds the collected raw parts through the existing
  `collectMultipartParts` path, so `multipart/related` start ordering, nested flattening,
  transfer/charset decoding, blank-node separation and atomically validated parts are identical
  to the buffered resolver. `packages/node/src/http/server.ts` routes `POST /sparql/graph`
  multipart requests through `readGraphStoreMultipart`, which streams request chunks into the
  parser, enforces `limits.maxBodyBytes` against the declared `Content-Length` and received
  bytes, and computes a SHA-256 digest of the raw body incrementally; the route handler consumes
  `ctx.multipartParts` directly instead of re-resolving a buffered body, and `idemContext` uses
  the streaming digest so `Idempotency-Key` replays and conflicts keep their former semantics
  without retaining the body. The bug caught by the existing idempotency test during
  development was exactly this: passing an undefined body to `requestDigest` made every
  multipart body share one digest; the streaming SHA-256 fixes it.
- **Correctness.** The parser rejects with the same named errors and messages as the buffered
  resolver because both paths share the validation helpers and `collectMultipartParts`; a
  malformed part header now throws during `push` while the request is still open, which the
  HTTP layer turns into a `400`/`415` response before the body completes. Boundary detection
  keeps a `delimiter.length + 1` byte tail in body state and `delimiter.length - 1` bytes in
  preamble state so delimiters, CRLFs and preamble bytes split across chunk boundaries behave
  byte-for-byte like the whole-buffer parser; an empty body still resolves to zero parts and
  `204`, and trailing epilogue bytes after the closing delimiter are ignored. No commit happens
  until `finish()` returns all parsed parts, so a late parse error leaves the dataset and LSN
  unchanged.
- **Tests and gate evidence.** `packages/node/test/multipart-stream.test.ts` (7 tests, no mocks)
  covers byte-wise chunking parity with `resolveGraphStoreMultipart` for every tested chunk
  shape including preamble, epilogue, nested containers, `multipart/related` `start` ordering
  and a missing CRLF before the delimiter; empty bodies, truncated headers/bodies/delimiters,
  malformed boundary tails and missing delimiters; early header rejection for invalid
  disposition, relative target, non-HTTP `Content-Location`, empty charset, bad continuation,
  unsupported transfer encoding, unsupported nested subtype, unsupported media type and a
  nested container without boundary; real HTTP chunked upload committing both graphs; real HTTP
  `400` delivered while the request body is still open; and `413` on declared and streamed
  body limits plus empty-multipart `204` and query-parameter `400`. Local `pnpm run verify`
  exits 0 with 1097 tests (1096 pass, one `psql` skip, zero fail), all 145 source files at or
  above 95 percent in every dimension (116 at 100 percent; `http/sparql-protocol.ts`
  100/100/100/100, `http/server.ts` 99.5/98.33/100/99.5), lint clean across 329 modules and
  layout gate 11 packages with zero deviations. `pnpm run verify:sparql` exits 0 with unchanged
  readings (68/68 positive syntax, 41/41 negative syntax, 327/327 query evaluation with 4 named
  unsupported RIF, 42/42 positive update syntax, 21/21 negative update syntax, 94/94 update
  evaluation; regimes 3/3 `RDF`, 36/36 `RDFS`, 1/1 `D`, 26/26 `OWL-Direct`).
- **Documentation correction.** `FROM`/`FROM NAMED` are query dataset clauses; SPARQL 1.1
  Update modify operations use `USING`/`USING NAMED`, which D-N6af dereferences. Earlier
  remaining lists that paired "update-time `FROM`/`FROM NAMED`" with streaming MIME parsing
  were stale and are removed; update-time `USING`/`USING NAMED` dereferencing was already
  implemented.
- **Honest remaining.** Named-graph dataset import (addressed by D-N6ar below), update-time OWL entailment (addressed by D-N6ap below),
  `owl-rdf-based` independent rule sets, RIF, cross-volume cache protocol and cost models, the
  remaining D-O3 coverage packages and Workbench/AI endpoint ablations remain open; part bodies
  were still buffered per part until the atomic commit (the raw request is no longer buffered as
  one body and headers/limits reject early; per-part streaming bodies are addressed by D-N6as
  below).

## D-N6ap corrections (SPARQL Update OWL entailment regimes)

- **Gap.** D-N6ak added the update entailment selector for `rdfs`/`rl` but refused
  `owl-direct` and `owl-rdf-based` with `E_SEMANTIC_UNSUPPORTED` and
  `context.feature: "update-entailment-owl"`, because the completion-graph evaluator accepts only
  the flat SPARQL-DL query fragment and the update parser did not retain WHERE source text.
  Update-time OWL entailment stayed in the honest remaining list from D-N6ak through D-N6ao,
  leaving the query and update faces asymmetric.
- **Implementation.** `packages/node/src/ontology/algebra/sparql.ts` adds
  `SparqlOwlUpdateEvaluator` and `SparqlUpdateOptions.evaluateOwl`, keeps each modify operation's
  source text as `patternText` (both for `DELETE`/`INSERT ... WHERE` from the parsed `{ ... }`
  block and for `DELETE WHERE` from its raw quad block), and factors the BASE/PREFIX prologue
  builder out of `serviceRequests` as `prologueHeader`. `evaluateUpdateGroup` now evaluates
  `owl-direct` and `owl-rdf-based` WHERE groups by wrapping the stored text and prologue as
  `SELECT * WHERE { ... }` and calling the injected evaluator over the current default graph,
  then converts the term-level SELECT rows into bindings; the tableaux, fragment parser and
  `owl-direct-*` refusal feature names are exactly those of the query faces.
  `checkOwlUpdateEntailment` and the exported `validateSparqlUpdateEntailment` refuse `SERVICE`
  (`context.feature: "entailment-service"`) and `WITH`/`USING`/protocol dataset selection
  (`context.feature: "entailment-dataset"`) before any remote fetch; `applySparqlUpdate` stays
  fail-closed without an evaluator (`context.feature: "update-entailment-owl"`).
  `packages/node/src/store/engine.ts` wires `evaluateOwlDirectResult` into
  `OntologyUpdateOptions` transfers for every graph-store update, and
  `packages/node/src/http/server.ts` calls `validateSparqlUpdateEntailment` right after the
  update request is resolved so remote `USING` dereferencing and `SERVICE` prefetching never
  start for a request that will be refused.
- **Correctness.** OWL update semantics mirror query-side `owl-direct`/`owl-rdf-based`: the
  ontology graph is the current default graph, which reflects all earlier operations of the same
  program because each modify evaluates against the working dataset; templates are instantiated
  from the returned bindings with the existing fresh blank-node allotment and the program commits
  atomically as before, so any refusal or evaluator failure leaves data and LSN unchanged.
  `WITH`/`USING`/protocol datasets cannot be observed by the completion-graph evaluator and are
  refused rather than silently ignored; `SERVICE` joins are refused with the same feature name
  as queries. A misbehaving evaluator that returns a non-SELECT result is refused with
  `context.feature: "update-entailment-owl"`, and missing row cells are skipped instead of
  binding undefined terms. `DELETE WHERE` uses the same fragment rules, so `GRAPH` blocks inside
  it are refused with `owl-direct-query`.
- **Tests and gate evidence.** `packages/node/test/update-entailment-owl.test.ts` (4 tests, no
  mocks) covers direct and HTTP `owl-direct`/`owl-rdf-based` promotion over `rdfs:subClassOf`,
  anonymous `owl:hasValue` restrictions, `FILTER` subsets, chained `INSERT DATA; DELETE/INSERT
  WHERE` programs proving per-operation dataset visibility, `DELETE WHERE`, `WITH`/`USING`/`USING
  NAMED`/protocol-`USING`/`SERVICE` refusals, fragment refusals (`OPTIONAL` -> `owl-direct-query`,
  property path -> `owl-direct-path`, `FILTER(?o > 1)` -> `owl-direct-filter`), ask and sparse
  stub evaluators, and real HTTP updates (URL and form selectors, `x-nova-entailment`, atomic
  rollback) where a counting remote server proves zero requests for refused `USING` and
  `SERVICE` updates. The D-N6ak HTTP test now accepts the `owl-direct` update instead of
  asserting a refusal and verifies `x-nova-entailment: owl-direct` plus the inserted triple. Local `pnpm run verify` exits 0 with 1101 tests (1100 pass,
  one `psql` skip, zero fail), all 145 source files at or above 95 percent in all four
  dimensions (116 at 100 percent; `ontology/algebra/sparql.ts` 98.89/97.32/100/98.89,
  `http/server.ts` 99.5/98.34/100/99.5, `store/engine.ts` 99.94/98.87/100/99.94,
  `http/sparql-protocol.ts` 100/100/100/100), lint clean across 330 modules and layout gate 11
  packages with zero deviations. `pnpm run verify:sparql` exits 0 with unchanged readings (68/68
  positive syntax, 41/41 negative syntax, 327/327 query evaluation with 4 named unsupported RIF,
  42/42 positive update syntax, 21/21 negative update syntax, 94/94 update evaluation; regimes
  3/3 `RDF`, 36/36 `RDFS`, 1/1 `D`, 26/26 `OWL-Direct`).
- **Honest remaining.** Named-graph dataset import (addressed by D-N6ar below), `owl-rdf-based` independent rule sets and
  classification cache, RIF, cross-volume cache protocol and cost models, the remaining D-O3
  coverage packages and Workbench/AI endpoint ablations remain open; part bodies were still
  buffered per part until the atomic commit (addressed by D-N6as below). OWL update evaluation shares the query-side flat
  SPARQL-DL fragment, so `OPTIONAL`, `UNION`, `GRAPH`, property paths, subqueries and dataset
  clauses remain outside it by design.

## D-N6aq corrections (db-stack runtime 3.2.0)

- **Gap.** NovaDB consumed the 3.1.1 line of the upstream db-stack npm packages while the
  registry had already published the synchronized 3.2.0 release (`db-extension`, `db-node`,
  `db-cluster`, `db-federation`). The shipped pins, `upstream.lock.json`, the workspace
  release-age exemptions and the docs still named 3.1.1, leaving the runtime behind the latest
  stack release.
- **Implementation.** The workspace pins move to 3.2.0 in `packages/node`,
  `packages/cluster`, `packages/federation`, `packages/extensions/mqs` and
  `packages/extensions/workbench`; `upstream.lock.json` records the 3.2.0 version and registry
  integrity; `pnpm-workspace.yaml` exempts 3.2.0 for all four packages (the synchronized line
  includes `db-extension`); `pnpm-lock.yaml` is regenerated with the 3.2.0 integrity digests.
  The 3.2.0 changelogs are additive for the subpaths NovaDB imports (`audit`, `auth`, `core`):
  node adds extension-upgrade and rolling-upgrade orchestrators plus control endpoints, cluster
  adds `ClusterBatchPlanner` and `quorumHealthCheck`, federation has no API change. No product
  source changes were needed and NovaDB does not re-export upstream orchestrators.
- **Correctness.** The version assertions in `packages/cluster/test/package-boundaries.test.ts`,
  `packages/extensions/workbench/test/workbench-extension.test.ts` and
  `packages/node/test/upstream.test.ts` now expect 3.2.0; a new
  `upstream.test.ts` test resolves the installed `db-node`, `db-cluster` and `db-federation`
  manifests from their real pnpm workspaces and asserts the shared 3.2.0 version plus all four
  synchronized lockfile entries, so a partial bump fails the suite instead of drifting.
- **Tests and gate evidence.** `pnpm run verify` exits 0 with 1102 tests (1101 pass, one `psql`
  skip, zero fail), all 145 source files at or above 95 percent in all four dimensions (116 at
  100 percent), lint clean across 330 modules and layout gate 11 packages with zero deviations.
  `pnpm run verify:sparql` exits 0 with unchanged readings. English documentation now names the
  3.2.0 runtime everywhere the current dependency is described while keeping the 3.0.0/3.1.0/
  3.1.1 references that record earlier releases in this file.
- **Honest remaining.** NovaDB still consumes only the upstream `audit`/`auth`/`core`/cluster
  and federation primitives; the new 3.2.0 rolling-upgrade planners, extension-upgrade
  orchestrator and control endpoints are not adopted yet. Named-graph dataset import (addressed
  by D-N6ar below),
  `owl-rdf-based` independent rule sets and classification cache, RIF, cross-volume cache
  protocol and cost models, the remaining D-O3 coverage packages and Workbench/AI endpoint
  ablations remain open.

## D-N6ar corrections (named-graph dataset import)

- **Gap.** D-N6al accepted N-Quads and TriG documents only when their named-graph component was
  empty and refused every other dataset document (`BAD_FEDERATED_RESPONSE` with
  `reason: "dataset-named-graph"` for `FROM`/`FROM NAMED`/`USING`, `SPARQL_UPDATE_FAILED` with the
  same reason for `LOAD`). The W3C SPARQL 1.1 Query, Update and Entailment documents never define
  what a dataset document means at a graph slot (they only say that a graph IRI identifies one
  graph), and the Update `LOAD` operation defines loading one document into one graph slot. The
  refusal therefore left every multi-graph N-Quads/TriG document unusable, including whole-dataset
  `LOAD` into the Graph Store.
- **Implementation.** `packages/node/src/ontology/federation/remote-graph.ts` keeps the dataset
  split on `RemoteGraphDocument` (`triples` is the normalized union graph of the document and
  `namedGraphs` holds the named graphs) and caches both on TTL hits and `304` revalidation.
  `packages/node/src/http/sparql-loader.ts` returns `SparqlLoadedDocument`
  (`packages/node/src/ontology/algebra/sparql.ts`): the union graph in `triples` plus the dataset
  split in `defaultTriples`/`namedGraphs` (a graph document reports its graph as both
  `triples` and `defaultTriples` with no named graphs). `SparqlLoadResult` carries an optional
  `dataset` payload, `store/engine.ts` forwards the loader document and the `LOAD` branch of
  `applySparqlUpdate` imports a dataset document loaded without `INTO GRAPH` as a dataset: the
  default graph merges into the default graph and every named graph merges into the store graph
  of the same name (created when absent, existing triples kept), freshened with one blank-node
  mapping shared across the imported graphs. Every single-graph slot (`FROM`, `FROM NAMED`,
  `USING`, `USING NAMED`, `LOAD ... INTO GRAPH`) receives the union graph, so dataset clauses and
  `USING` keep their existing graph semantics and never register the document's named graphs
  under their own names.
- **Correctness.** Union projection is lossless and deterministic: the document's default graph
  and every named graph contribute to the single graph slot, duplicates collapse through
  `normalizeTriples`, and blank-node identity is preserved across the document's graphs (a blank
  node linking a default-graph triple and a named-graph triple still joins after projection, and
  a shared blank node across the store and the imported dataset stays distinct after freshening).
  Query and `USING` evaluation still never commit the dereferenced document; `LOAD` keeps its
  union-not-replace semantics, so an existing graph keeps its triples, a repeated `LOAD` adds only
  fresh blank-node triples, and a failed or refused operation still aborts before commit with the
  LSN unchanged. The dataset split is cached with the document, so TTL hits and `304` responses
  return the same union graph and named graphs as the original fetch.
- **Tests and gate evidence.** `packages/node/test/dataset-import.test.ts` (5 tests, no mocks)
  covers `applySparqlUpdate` dataset import (default-graph merge, named-graph creation and merge,
  shared fresh blank node across the imported graphs, union into `INTO GRAPH`, dataset payload
  without named graphs, graph-document payload), `RemoteGraphClient` TTL hit and `304`
  revalidation retaining named graphs, real HTTP `FROM`/`FROM NAMED` over a TriG dataset
  (union-graph join through a shared blank node, both labels visible, named slot named by the
  clause IRI), real HTTP `USING`/`USING NAMED` over a TriG dataset (union entries copied, document
  and named graph never committed) and real HTTP `LOAD` of TriG and N-Quads datasets (default and
  named graphs imported, pre-existing graph merged, shared blank node across the imported graphs,
  idempotent ground triples, `INTO GRAPH` union). `remote-dataset-media.test.ts` now asserts the
  union projection and the loader dataset split instead of the old refusals. Local `pnpm run
  verify` exits 0 with 1107 tests (1106 pass, one `psql` skip, zero fail), all 145 source files at
  or above 95 percent in all four dimensions (116 at 100 percent; statements/branches/functions/lines:
  `ontology/federation/remote-graph.ts` 100/99.2/100/100, `http/sparql-loader.ts` 100/100/100/100,
  `ontology/algebra/sparql.ts` 98.9/97.33/100/98.9, `store/engine.ts` 99.94/98.86/100/99.94).
  `pnpm run verify:sparql` exits 0 with unchanged readings (68/68 positive syntax, 41/41 negative
  syntax, 327/327 query evaluation with 4 named unsupported RIF, 42/42 positive update syntax,
  21/21 negative update syntax, 94/94 update evaluation; regimes 3/3 `RDF`, 36/36 `RDFS`, 1/1 `D`,
  26/26 `OWL-Direct`).
- **Honest remaining.** The W3C suite has no dataset-document graph-slot cases, so the union
  projection is documented as NovaDB's resolution rather than a spec-mandated behavior; dataset
  clauses still never expose a document's named graphs under their own names, and `LOAD` now
  imports them only when no `INTO GRAPH` target is given. Per-part streaming multipart bodies
  (addressed by D-N6as below), `owl-rdf-based` independent rule sets and classification cache,
  RIF, cross-volume cache protocol and cost models, the remaining D-O3 coverage packages and
  Workbench/AI endpoint ablations remain open.

## D-N6as corrections (streaming multipart part bodies)

- **Design gap.** D-N6ao validated headers early but accumulated each part body in memory and
  parsed it only at `finish()`, so a syntax error deep inside a part was reported only after the
  whole request arrived and a part body was buffered in full. The remaining MIME parameter
  `multipart/related` `start-info` was accepted and ignored, and the incremental RDF parsers
  needed for streaming did not exist.
- **Implementation.** `packages/node/src/ontology/semantics/turtle.ts` adds
  `TurtleStreamParser` and `TrigStreamParser`; `packages/node/src/ontology/semantics/ontology.ts`
  adds `NTriplesStreamParser` and `NQuadsStreamParser`. Turtle/TriG keep a checkpoint before each
  top-level item and roll back position, base IRI, prefix/blank-node maps, anonymous-node order,
  triples and named-graph lengths when the buffered text ends inside an item (a private
  `TurtleTruncated` signal), then retry the pending slice with the next chunk; `finish()` parses
  the remainder with end-of-input errors and normalizes/remaps blank nodes. N-Triples/N-Quads
  scan complete statements (IRIs, literals, blank labels, comments) with a pending offset and
  absorb each statement through `parseNTriples`/`parseNQuads`; `finish()` validates the remainder.
  Every split point was tested against whole-document parsing; the exhaustive tests exposed and
  fixed three boundary bugs: an integer followed by a trailing `.` split across chunks (wait for
  a possible decimal/exponent continuation), a literal followed by the first `^` of a `^^`
  datatype split across chunks, and the optional `.` after a TriG graph block split from the
  closing `}`.
  `packages/node/src/http/sparql-protocol.ts` builds a per-leaf decoder chain
  (`Content-Transfer-Encoding` -> charset -> RDF) inside `StreamLeafDecoder`: the base64 and
  quoted-printable decoders are incremental (`=` / `=\r` / `=X` pending state, strict group
  padding and invalid-character rejection), charset decoding uses streaming `TextDecoder` with
  fatal errors for UTF-8/UTF-16LE/BE/Windows-1252 and direct byte checks for US-ASCII and
  ISO-8859-1, and the RDF factories stream Turtle/TriG/N-Triples/N-Quads while buffering
  RDF/XML until the part boundary. `GraphStoreMultipartParser` feeds each body slice to the
  active leaf as it arrives (`#completePart` finishes the decoder at the boundary); nested
  container parts still store their bytes and are resolved by the buffered collector at
  `finish()`, in `multipart/related` `start` order with container `type` fallback for the root
  part. `parseMultipartContainer` now requires `start-info` to appear only on
  `multipart/related`, must match a `type/subtype` media type and must have valid nested
  parameters.
- **Semantics.** The container state machine, `\r\n` stripping before boundaries, blank-node
  separation (`mp<index>_<label>`), target/base resolution and final part order are unchanged;
  the streamed result is deep-equal to `resolveGraphStoreMultipart` for every chunk pattern
  tested. Malformed transfer encodings, charset bytes and RDF syntax are rejected at the push
  that delivers the offending bytes (HTTP `400 E_VALIDATION_FAILED`, `415
  SPARQL_UNSUPPORTED_MEDIA_TYPE` or `422 SPARQL_PARSE_ERROR` before the request completes).
  Incomplete encodings are rejected when the part boundary completes the part. A streaming
  parser never interprets a truncated token as complete: it rolls back and waits, and `finish()`
  reports the same `SPARQL_PARSE_ERROR` expected feature as the whole-document parser.
- **Tests and evidence.** `packages/node/test/streaming-bodies.test.ts` adds 14 real tests (no
  mocks): every-split-point and one-character chunk equivalence for Turtle, TriG, N-Triples and
  N-Quads (including comments, prefixes/BASE, collections, property lists, escapes, numeric and
  language-tag boundaries, named graphs, blank-node remapping and duplicate normalization),
  malformed-input error equivalence across splits, streaming multipart equivalence across all
  five RDF media types and transfer/charset encodings, early malformed leaf rejection, complete
  part rejection of truncated encodings, `start-info` validation matrix, deferred nested
  container bodies and a real-HTTP test proving malformed Turtle content answers `422` before
  the request body ends. `packages/node/test/multipart-mime-extensions.test.ts` updates the
  `start-info` fixture to a valid media type. Local `pnpm run verify` exits 0 with 1121 tests
  (1120 pass, one `psql` skip, zero fail), all 145 source files at or above 95 percent in all
  four dimensions (117 at 100 percent; `http/sparql-protocol.ts` 100/100/100/100,
  `ontology/semantics/turtle.ts` 100/100/100/100, `ontology/semantics/ontology.ts`
  100/100/100/99.74), lint clean across 332 modules and layout gate 11 packages with zero
  deviations. `pnpm run verify:sparql` exits 0 with unchanged readings (68/68 positive syntax,
  41/41 negative syntax, 327/327 query evaluation with 4 named unsupported RIF, 42/42 positive
  update syntax, 21/21 negative update syntax, 94/94 update evaluation; regimes 3/3 `RDF`, 36/36
  `RDFS`, 1/1 `D`, 26/26 `OWL-Direct`).
- **Honest remaining.** Nested multipart container part bodies were buffered until `finish`
  and resolved by the buffered collector (their leaves did not stream; addressed by D-N6at
  below); RDF/XML leaf bodies were buffered until the part boundary because XML well-formedness
  needs the complete document (their transfer encoding and charset were still validated
  incrementally; addressed by D-N6au below). `start-info`
  is validated as a media type with nested parameters but not otherwise acted on (no
  `start-info`-selected root interpretation). The W3C suite has no multipart streaming cases, so
  this surface is proven by the local equivalence matrix rather than an external manifest.
  `owl-rdf-based` independent rule sets and classification cache, RIF, cross-volume cache
  protocol and cost models, the remaining D-O3 coverage packages and Workbench/AI endpoint
  ablations remain open.

## D-N6at corrections (streaming nested multipart containers)

- **Gap.** D-N6as streamed only top-level leaf parts. Nested `multipart/mixed`,
  `multipart/form-data` and `multipart/related` container parts were buffered in
  `StreamContainerPart.chunks` until `finish`, so a malformed Turtle literal or broken
  transfer encoding inside a nested container could not fail until the outer request body
  ended, and the nested body was held in memory as one Buffer.
- **Implementation.** `packages/node/src/http/sparql-protocol.ts` replaces the single flat
  parser with recursive `StreamFrame` instances, one per container level. Each frame owns
  its own boundary delimiter, preamble/boundary-tail/headers/body/done state, pending buffer,
  `multipart/related` root selection, part counter, nesting depth, inherited target graph and
  inherited base IRI. A container part opens a child frame with the part's target/base
  (`resolveMultipartTarget`/`resolvePartBase` over the enclosing values), a
  `PartTransferDecoder` for the container body and the depth check (level nine is
  `400 multipart nesting is too deep`). Decoded container bytes feed the child frame, whose
  own leaf parts run the same `StreamLeafDecoder` chain as top-level leaves, so transfer
  encoding, charset and RDF errors at any depth are thrown by the `push` that delivers the
  offending bytes. At a parent boundary the child frame validates its own state (mapping
  truncation to the same `missing boundary delimiter`, `expected CRLF after boundary`,
  `unterminated part headers` and `unterminated part body` messages as
  `splitMultipartBody`), finishes open leaf decoders, orders its own nodes for
  `multipart/related` `start`, and returns its children; only root ordering and final
  `mp<index>_` blank-node separation happen in `GraphStoreMultipartParser.finish`.
- **Semantics.** The buffered resolver is unchanged. Streaming and buffered results stay
  deep-equal for every byte split point of a nested body containing base64-wrapped nested
  containers, nested `Content-Location` inheritance (`http://h/base/sub/rel`), nested
  `multipart/related` `start` root moved first and `type` fallback for the root part, leaf
  base64 transfer encoding, empty nested containers, empty base64-decoded nested bodies,
  epilogues and empty top-level bodies. Failure parity was asserted on code, status and
  (for non-parse errors) exact message against the buffered resolver for malformed nested
  RDF, missing nested boundary, truncated boundary tail, unterminated nested headers, body
  and framing, unsupported nested subtype, missing nested boundary parameter, unknown
  container transfer encoding, missing `start` part, unsupported leaf media type, truncated
  base64 container and nesting depth nine; depth eight parses successfully.
- **Tests and evidence.** `packages/node/test/streaming-bodies.test.ts` adds 3 nested tests
  (now 17 tests, no mocks): every-split-point and single-byte equivalence for a three-level
  base64-wrapped nested body with explicit target/base/blank-node assertions; the nested
  failure matrix mirroring the buffered resolver plus an early-prefix rejection before any
  outer boundary; and a real chunked HTTP upload that receives `422 SPARQL_PARSE_ERROR`
  before the request body ends. Local `npm run verify` exits 0 with 1124 tests (1123 pass,
  one `psql` skip, zero fail), all 145 source files at or above 95 percent in every
  dimension (117 at 100 percent; `http/sparql-protocol.ts` 100/100/100/100), lint clean
  across 332 modules and layout gate 11 packages with zero deviations.
  `npm run verify:sparql` readings are unchanged (68/68 positive syntax, 41/41 negative
  syntax, 327/327 query evaluation with 4 named unsupported RIF, 42/42 positive update
  syntax, 21/21 negative update syntax, 94/94 update evaluation; regimes 3/3 `RDF`, 36/36
  `RDFS`, 1/1 `D`, 26/26 `OWL-Direct`).
- **Honest remaining.** RDF/XML leaf bodies were still buffered until the part boundary
  because XML well-formedness needs the complete document (their transfer encoding and
  charset were still validated incrementally; addressed by D-N6au below). Raw non-ASCII
  header bytes were decoded as UTF-8 rather than RFC 2047 (addressed by D-N6av below). `start-info` is validated as a media type with nested
  parameters but not otherwise acted on. The W3C suite has no multipart streaming cases, so
  this surface is proven by the local equivalence matrix rather than an external manifest.
  `owl-rdf-based` independent rule sets and classification cache, RIF, cross-volume cache
  protocol and cost models, the remaining D-O3 coverage packages and Workbench/AI endpoint
  ablations remain open.

## D-N6au corrections (streaming RDF/XML leaf parts)

- **Gap.** D-N6as and D-N6at streamed multipart leaf parts for N-Triples, Turtle, N-Quads and
  TriG, but `application/rdf+xml` leaves still buffered their whole body in `PART_RDF_FACTORIES`
  and called `parseRdfXml` at `finish`, so a malformed RDF/XML document (broken tag, bad entity,
  undeclared prefix, unsupported `rdf:parseType="Literal"`, invalid `rdf:about`/`nodeID` or
  trailing garbage) could not fail until the part boundary or request end and the document
  stayed in memory as one string.
- **Implementation.** `packages/node/src/ontology/semantics/rdfxml.ts` adds
  `RdfXmlStreamParser(baseIri)`: `push(text)` appends to a pending buffer and `#drain` consumes
  complete markup tokens, while `finish()` drains the remainder with whole-document final
  semantics. The tokenizer recognizes comments (`<!-- -->`), processing instructions (`<? ?>`),
  CDATA (`<![CDATA[ ]]>`), close tags and start tags (quote-aware `tagEnd`, so `>` inside
  attribute values does not terminate a tag), holds any token split across chunks until it
  completes, and rejects truncated tokens, invalid names/attributes/entities and XML or
  RDF/XML attribute errors as soon as the offending token is available. Character data between
  markup tokens is decoded per text node and held until the next markup token so entity
  references and literal values stay exact. Semantic frames (`rdfRoot`, `node`, `resource`,
  `property`) keep the namespace map, base/language context, subject/predicate and property
  mode; `rdf:RDF` applies root scope, node elements honor `rdf:about`/`ID`/`nodeID` and property
  attributes, property elements implement `rdf:resource`/`nodeID`/`datatype`, `parseType`
  Resource and Collection (emitting `rdf:first`/`rdf:rest` as children arrive and `rdf:nil` at
  close), single nested node elements and literal text, and `rdf:parseType="Literal"` throws
  `E_SEMANTIC_UNSUPPORTED { feature: 'RDF_XML_LITERAL' }` at the offending start tag.
  `PART_RDF_FACTORIES` in `packages/node/src/http/sparql-protocol.ts` now returns the streaming
  parser for `RDF_XML_MEDIA_TYPE`, so multipart leaf parts at every nesting depth report
  malformed RDF/XML during `push`.
- **Semantics.** `parseRdfXml` is unchanged. `RdfXmlStreamParser` matches `parseRdfXml` on
  every split point for the equivalence corpus (full document with XML declaration, comments,
  PIs, CDATA, entities, relative/empty IRIs, `xml:base`/`xml:lang`, `parseType`
  Resource/Collection, nested nodes; collection document; root node element; default namespace
  document; plus root-only, relative-base and IRI-resolution cases), and the malformed matrix
  (empty/whitespace/text-only documents, unterminated comments/PIs/CDATA/quotes, bad names,
  duplicate attributes, unquoted values, undeclared prefixes, unsupported XML/RDF attributes,
  multiple subject attributes, bad `nodeID`/IRI, `parseType` conflicts and unknown values,
  `Literal` refusal, child elements/content inside resource/typed/collection/default
  properties, stray text inside root/node/resource frames, root and trailing garbage, mismatched
  and unterminated tags, bad entities) is compared on `code`, `context.expected` and
  `context.feature`. Truncating 300 generated documents at random offsets (2377 error cases)
  also matches the whole parser's error fields exactly, and 3000 generated valid documents at
  three chunk patterns (9000 parses) produced identical triples.
- **Tests and evidence.** `packages/node/test/rdfxml-stream.test.ts` adds 3 real tests (no
  mocks): `streaming RDF/XML matches whole-document parsing for every split point`, `streaming
  RDF/XML reports every malformed construct like the whole parser`, and `streaming RDF/XML
  rejects errors during push before the document ends`.
  `packages/node/test/streaming-bodies.test.ts` extends the early-error test with malformed
  RDF/XML and `parseType="Literal"` leaf failures raised during `push`. Local `npm run verify`
  exits 0 with 1127 tests (1126 pass, one `psql` skip, zero fail), all 145 source files at or
  above 95 percent in every dimension (`ontology/semantics/rdfxml.ts` 100/100/100/100), lint
  clean across 333 modules and layout gate 11 packages with zero deviations.
  `npm run verify:sparql` readings are unchanged (68/68 positive syntax, 41/41 negative
  syntax, 327/327 query evaluation with 4 named unsupported RIF, 42/42 positive update
  syntax, 21/21 negative update syntax, 94/94 update evaluation; regimes 3/3 `RDF`, 36/36
  `RDFS`, 1/1 `D`, 26/26 `OWL-Direct`).
- **Honest remaining.** Character data inside one RDF/XML text node is held until the next
  markup token (entity references may span chunk boundaries), so a text-only leaf part cannot
  emit triples before a closing tag or `finish`; malformed entity references in such text are
  reported when the text is consumed rather than at the exact byte. The tokenizer accepts
  minor well-formedness laxities inherited from `parseRdfXml` (no DTD/entity declaration
  support, no namespace-prefix undeclaration, no duplicate-expanded-attribute check beyond
  literal names). Raw non-ASCII part header bytes were decoded as UTF-8 rather than RFC 2047
  (addressed by D-N6av below). `start-info` is validated as a media type with nested parameters but not otherwise acted on.
  The W3C suite has no multipart streaming cases, so this surface is proven by the local
  equivalence matrix rather than an external manifest. `owl-rdf-based` independent rule sets
  and classification cache, RIF, cross-volume cache protocol and cost models, the remaining
  D-O3 coverage packages and Workbench/AI endpoint ablations remain open.

## D-N6av corrections (raw non-ASCII multipart part headers)

- **Gap.** D-N6am decoded folded headers, RFC 2231 parameters and RFC 2047 words, but raw part
  header bytes were converted with `Buffer.toString('utf8')` in both `splitMultipartBody` and
  the streaming frames. Valid raw UTF-8 names worked by accident while any legacy ISO-8859-1
  octet (for example `name="urn:caf\xE9"` or a Latin-1 `filename`) became U+FFFD, so the
  part silently targeted a corrupted graph name; a block mixing a UTF-8 line and a Latin-1
  line could not be decoded losslessly either.
- **Implementation.** `packages/node/src/http/sparql-protocol.ts` adds `decodeHeaderLineBytes`
  and `decodePartHeaders`. `decodePartHeaders` splits the raw header block at CRLF bytes and
  `decodeHeaderLineBytes` decodes each line with `new TextDecoder('utf-8', { fatal: true })`,
  falling back to ISO-8859-1 when the line contains an invalid UTF-8 sequence. Both the
  buffered resolver (`splitMultipartBody`) and the streaming container frame (the headers
  state) call `decodePartHeaders`; RFC 2047 `B`/`Q` encoded words in `name`/`filename` still
  decode afterwards through `mimeParameters`, and folded continuation lines fold after line
  decoding.
- **Semantics.** Valid UTF-8 header lines decode as UTF-8 (RFC 6532), legacy Latin-1 lines
  decode byte-for-byte as ISO-8859-1, and a header block mixing both kinds of lines decodes
  every line independently, so no line's encoding affects another. Streaming and buffered
  results stay deep-equal for every byte split point of a multipart body whose part header
  block is cut inside a multi-byte UTF-8 sequence (both buffered resolution and streaming
  wait for the complete header block before decoding), including a nested `multipart/mixed`
  container whose leaf part carries a Latin-1 line before a UTF-8 `name`.
- **Tests and evidence.** `packages/node/test/multipart-mime-extensions.test.ts` adds 1 real
  test (no mocks) with a raw UTF-8 `name`, a Latin-1 `name` and a mixed UTF-8/Latin-1 header
  block and asserts the three target graphs (`urn:r\u00e9sum\u00e9`, `urn:caf\u00e9`,
  `urn:na\u00efve`) with no U+FFFD. `packages/node/test/streaming-bodies.test.ts` adds 1 real
  test asserting buffered and streaming results agree at every split point, per byte and at
  mixed chunk sizes for a top-level UTF-8 part, a top-level Latin-1 part and a nested
  container leaf part. Local `npm run verify` exits 0 with **1129** tests (1128 pass, one
  `psql` skip, zero fail), all 145 source files at or above 95 percent in every dimension
  (**117** at 100 percent; `http/sparql-protocol.ts` 100/100/100/100), lint clean across 333
  modules and layout gate 11 packages with zero deviations. `npm run verify:sparql` readings
  are unchanged (68/68 positive syntax, 41/41 negative syntax, 327/327 query evaluation with 4
  named unsupported RIF, 42/42 positive update syntax, 21/21 negative update syntax, 94/94
  update evaluation; regimes 3/3 `RDF`, 36/36 `RDFS`, 1/1 `D`, 26/26 `OWL-Direct`).
- **Honest remaining.** Header octets that are valid UTF-8 are always read as UTF-8, so a
  legacy Latin-1 line that happens to be valid UTF-8 byte sequences is not reinterpreted;
  NUL and other control octets in part header lines are not rejected beyond the existing
  structure checks; top-level HTTP request headers are decoded by the HTTP server rather than
  this helper. `start-info` is validated as a media type with nested parameters but not
  otherwise acted on. The W3C suite has no multipart streaming cases, so this surface is
  proven by the local equivalence matrix rather than an external manifest. `owl-rdf-based`
  independent rule sets and classification cache, RIF, cross-volume cache protocol and cost
  models, the remaining D-O3 coverage packages and Workbench/AI endpoint ablations remain
  open.

## D-N6aw corrections (multipart part header control bytes)

- **Gap.** D-N6av decoded raw header lines losslessly but still accepted raw NUL,
  other C0 control octets (except HTAB) and DEL inside a part header line; those octets
  reached parameter and value parsing instead of failing as malformed MIME.
- **Implementation.** `packages/node/src/http/sparql-protocol.ts` adds
  `isPartHeaderControlByte` and calls it at the start of `decodeHeaderLineBytes`, before
  decoding, so every CRLF-delimited header line of both the buffered resolver and the
  streaming container frame rejects a byte below `0x20` other than HTAB (`0x09`) or DEL
  (`0x7f`) with `400 E_VALIDATION_FAILED`. The empty header block (a part with no
  headers) still decodes to no fields, and HTAB-led folded continuation lines stay valid.
- **Semantics.** Raw controls are refused before any UTF-8/ISO-8859-1 decoding, so
  multi-byte UTF-8 text and legacy Latin-1 raw header text are unaffected (all bytes of
  those sequences are `>= 0x80`); a bare CR not followed by LF is a control byte inside
  the line and is rejected. Streaming reports the identical error at every byte split
  point because a header block is decoded only after its terminator arrives.
- **Tests and evidence.** `packages/node/test/multipart-mime-extensions.test.ts` adds 1
  real test (no mocks) covering NUL, vertical tab, bare CR and DEL header lines plus an
  HTAB-folded header; `packages/node/test/streaming-bodies.test.ts` adds 1 real test
  asserting buffered/streaming parity across chunk sizes for NUL, bare CR and DEL.
  Local `npm run verify` exits 0 with **1131** tests (1130 pass, one `psql` skip, zero
  fail), all 145 source files at or above 95 percent in every dimension (**116** at 100
  percent; `http/sparql-protocol.ts` 98.02/98.02/97.56/99.66, with only the wrapper
  signature/brace statements of `GraphStoreMultipartParser` reported uncovered by the V8
  merge), lint clean across 333 modules and layout gate 11 packages with zero deviations. `npm run verify:sparql` readings are
  unchanged (68/68 positive syntax, 41/41 negative syntax, 327/327 query evaluation with
  4 named unsupported RIF, 42/42 positive update syntax, 21/21 negative update syntax,
  94/94 update evaluation; regimes 3/3 `RDF`, 36/36 `RDFS`, 1/1 `D`, 26/26
  `OWL-Direct`).
- **Honest remaining.** Malformed header lines without a colon (and field names with
  non-token characters before the colon) are still ignored rather than refused, which
  existing compatibility tests require; C1 controls cannot be rejected at byte level
  without rejecting valid UTF-8 continuation bytes; top-level HTTP request headers are
  decoded by the HTTP server rather than this helper. `start-info` is validated as a
  media type with nested parameters but not otherwise acted on. The W3C suite has no
  multipart streaming cases, so this surface is proven by the local equivalence matrix
  rather than an external manifest. `owl-rdf-based` independent rule sets and
  classification cache, RIF, cross-volume cache protocol and cost models, the remaining
  D-O3 coverage packages and Workbench/AI endpoint ablations remain open.

## D-N6ax corrections (federated latency percentiles and SERVICE join-order cost model)

- **Gap.** D-N6ag collected only EWMA averages per endpoint (`avgLatencyMs`, `avgRows`,
  `errorRate`) and D-N6ah left "latency percentiles, connection selection or join-order cost
  models" open. `ServiceFederationCostStats` exposed no tail latency, and adjacent constant
  `SERVICE` clauses always evaluated in source order, so a large remote slice could multiply
  intermediate solutions before a selective slice cut them down.
- **Implementation.** `packages/node/src/ontology/federation/federation.ts` adds
  `SERVICE_COST_LATENCY_WINDOW = 64`, a per-endpoint sliding raw latency window
  (`EndpointCostAccumulator.latencies`), a nearest-rank percentile helper and required
  `latencyP50Ms`/`latencyP95Ms`/`latencyP99Ms` fields on `ServiceFederationCostStats`;
  `ServiceFederationClient.costStats()` returns the aggregate snapshot (zeroes before the
  first sample). `packages/node/src/ontology/algebra/sparql.ts` adds `serviceJoinCost` and
  passes the prefetched slices to `reorderServiceJoins`: within a commutative join segment,
  constant-endpoint `SERVICE` clauses are stably sorted by joined slice binding count when
  every such clause has an `ok` slice; ties, variable endpoints, missing slices and failed
  slices keep source order.
- **Semantics.** Multi-set join is commutative, so the result multiset is unchanged; only
  deterministic row order follows the cheaper join when slices have different cardinalities.
  Percentiles are nearest-rank over pooled retained samples of all endpoints, so the
  p-th percentile is the value at rank `ceil(p/100 * n)` (index `rank - 1`). The adaptive
  pushdown formula still uses the EWMA averages and its behavior is unchanged.
- **Tests and evidence.** `packages/node/test/service-cache-shared.test.ts` adds 1 real test
  (8 total) checking `costStats()` zeroes, the `[10,20,30,40,50]` percentiles (p50 30, p95/p99
  50) and the 70-fetch window overflow (p50 380, p95 670, p99 700).
  `packages/node/test/service-federation.test.ts` adds 1 real test proving the 3-bar vs 2-bar
  slice joins the 2-bar slice first (asserted row order), equal-size tie stability, and
  source-order fallback when the second slice is missing under `SERVICE SILENT`.
  Local `npm run verify` exits 0 with **1133** tests (1132 pass, one `psql` skip, zero fail),
  all 145 source files at or above 95 percent in every dimension (**117** at 100 percent;
  `ontology/federation/federation.ts` 99.31/99.31/100/96.73, `ontology/algebra/sparql.ts`
  98.91/98.91/100/97.34), lint clean across 333 modules and layout gate 11 packages with zero
  deviations.
- **Honest remaining.** Percentiles are process-local, per-client window estimates (not
  persisted or shared across mounts); no network invalidation protocol between nodes with
  separate volumes; adaptive pushdown still uses EWMA averages rather than tail percentiles;
  the join cost model uses prefetched slice binding cardinality only (no endpoint latency or
  selectivity statistics), and covers only constant-endpoint SERVICE clauses within one
  commutative segment. Other gaps stay as recorded above: `owl-rdf-based` independent rule
  sets and classification cache, RIF, the remaining D-O3 coverage packages and Workbench/AI
  endpoint ablations.

## D-N6ay corrections (independent OWL 2 RDF-Based rule set and classification cache)

- **Gap.** D-N6ad routed both `owl-direct` and `owl-rdf-based` through the same
  completion-graph tableau and left "`owl-rdf-based` independent rule sets and classification
  cache" open. There was no forward-chaining RDF-Based closure, no cache of classified
  knowledge bases, and the knowledge base dropped blank-node individuals (`owlds02`
  returned one row instead of two).
- **Implementation.** `packages/node/src/ontology/reasoning/owl-rdf-based.ts` adds
  `OWL_RDF_BASED_MAX_DERIVATIONS = 20_000`, `OWL_RDF_BASED_RULES` (35 named rules: `rdf1`,
  `rdfs2/3/5/7/9/11`, `scm-cls/eqc1/eqc2/eqp1/eqp2`, `prp-inv1/inv2/symp/trp/spo2/fp/ifp`,
  `cax-dw`, `cls-com/int1/int2/uni/svf1/svf2/avf/hv1/hv2/oo`, `eq-sym/trans/rep-s/rep-p/rep-o`),
  `OwlRdfBasedOptions`, `OwlRdfBasedClosure` and `closeOwlRdfBased(triples, options?)`.
  `packages/node/src/ontology/reasoning/owl-direct.ts` adds `buildOwlKnowledgeBase`,
  `OWL_CLASSIFICATION_CACHE_ENTRIES = 8`, `OwlClassificationCache`,
  `DEFAULT_OWL_CLASSIFICATION_CACHE` and `OwlDirectQueryOptions.classificationCache`; it
  also gives `OwlKnowledgeBase` blank-node individual keys (`individualKey`/`individualTerm`)
  across role assertions, type assertions, `rolePairs`, `typeRelation` and `sameAsRelation`.
  `scripts/verify-sparql-conformance.mjs` moves `OWL-RDF-Based` ahead of `OWL-Direct` in
  `SCORED_ENTAILMENT_REGIMES` so tests declaring both run the independent closure.
- **Semantics.** The closure saturates the normalized graph to a fixed point, deriving only
  over terms present in the input graph, and returns canonically sorted triples with
  `{ closure, derived, iterations }`; exceeding `maxDerivedFacts` (or `limits.maxSteps`
  through the evaluator) throws `ONTOLOGY_CLOSURE_BUDGET_EXCEEDED` with
  `context.ruleSet: "owl-rdf-based"`. `owl:Nothing` instances receive every class type
  through `scm-cls` rather than raising an inconsistency; class-position predicates and
  class-object predicates (`domain`/`range`) are classified separately so properties are not
  treated as classes. Classification caches reuse immutable knowledge bases by
  `regime + ontologyDigest(triples) + maxNodes + maxSteps`, hit/miss/eviction counts stay
  exact, and `classificationCache: null` bypasses caching. Blank-node individuals remain
  first-class in role and type patterns without disturbing IRI individuals.
- **Tests and evidence.** `packages/node/test/owl-rdf-based.test.ts` adds 9 real tests
  (rules and canonical output, RDFS/schema/domain/range, inverse/symmetric/transitive/
  property-chain/functional rules, intersections/unions/restrictions/`oneOf`, `sameAs`
  propagation, malformed lists and literal types, blank-node individuals and joins, budget
  failure and cache accounting). `packages/node/test/entailment-http.test.ts` adds one real
  HTTP test (7 total). `owl-rdf-based.ts` covers 100/100/100/100 and `owl-direct.ts`
  100/100/100/99.25. `npm run verify` exits 0 with **1143** tests (1142 pass, one `psql`
  skip, zero fail), all 146 source files at or above 95 percent in every dimension (**118**
  at 100 percent), lint clean across 335 modules and layout gate 11 packages with zero
  deviations. `npm run verify:sparql` passes 68/68 positive syntax, 41/41 negative syntax,
  327/327 query evaluation (4 RIF unsupported), 42/42 positive update syntax, 21/21 negative
  update syntax and 94/94 update evaluation, with `rdf` 3/3, `rdfs` 36/36, `d` 1/1,
  `owl-direct` 18/18 and `owl-rdf-based` 8/8.
- **Honest remaining.** The closure implements the listed 35 rules over the supported
  fragment only (no `owl:hasKey` or full axiomatic datatype/RIF semantics), remains bounded
  by the derivation budget, and classification cache entries are process-local and
  LRU-evicted. Cross-volume cache invalidation protocols, p95-driven pushdown/endpoint
  selection, the D-O3 coverage packages and Workbench/AI endpoint ablations stay as recorded
  above.

## D-N6az corrections (cross-volume invalidation bus and p95-driven pushdown/join selection)

- **Gap.** D-N6ah's invalidation generation was only visible through a shared `federation.cache.directory`, so nodes on separate volumes could serve stale slices, and D-N6ax recorded "no network invalidation protocol between nodes with separate volumes; adaptive pushdown still uses EWMA averages rather than tail percentiles; the join cost model uses prefetched slice binding cardinality only (no endpoint latency or selectivity statistics)" as its honest remaining. `adaptivePushdownLimits` used `avgLatencyMs` even though p95 percentiles were already tracked, and equal-cardinality slices ignored endpoint tail latency.
- **Implementation.** `packages/specs/src/core/config.ts` adds `ServiceFederationInvalidationConfig` (`endpoint`, `authToken`, `pollIntervalMs`, `timeoutMs`), exports it from `packages/specs/src/index.ts` and adds an optional `ServiceFederationConfig.invalidation`; `packages/node/src/config.ts` parses `federation.invalidation` with closed keys (`FEDERATION_INVALIDATION_KEYS`), defaults `endpoint: null`, `authToken: null`, `pollIntervalMs: 1000`, `timeoutMs: 1000`, endpoint reuse of `parseFederationEndpoint` (http/https only, no credentials/query/fragment, no allowlist coupling), non-empty token or null, `pollIntervalMs` in `[0, 600000]` and `timeoutMs` in `[1, 60000]`. `packages/node/src/ontology/federation/federation.ts` changes `adaptivePushdownLimits` to `latencyRisk = latencyP95Ms / Math.max(1, timeoutMs)`, factors the cost aggregation into `aggregateCostStats`, and adds `ServiceFederationClient.endpointCost(iri)` (normalized endpoint key, zeroes when absent) and `endpointRisk(iri)` (`min(1, latencyP95Ms / timeoutMs)`, undefined before the first sample). It also adds the cross-volume invalidation protocol: `requestInvalidationBus` sends `GET`/`POST` with `x-novadb-federation: 1`, `accept: application/json`, optional `authorization: Bearer <authToken>` and a 64 KiB response cap; `GET` expects `200` JSON `{ "generation": "..." }` and `POST` accepts any `2xx` after publishing `{ "generation": "..." }`. The client tracks `#busGeneration`/`#busSynced`/`#lastInvalidationPollAt`, pulls the bus generation before a cached fetch at most once per `pollIntervalMs` (zero polls every fetch), clears the in-memory cache when the generation changes (or on first sync when entries already exist), writes the effective bus generation as `networkGeneration` on new persisted entries and rejects persisted entries whose `networkGeneration` differs once a bus generation is known. It exposes `syncInvalidation()` (forced pull, `{generation, changed, synced}`), `invalidateCacheEverywhere()` (local clear plus `POST`, `{generation, published}`) and keeps `invalidateCache()` local/shared-directory only; bus failures fail open. `packages/node/src/ontology/algebra/sparql.ts` adds `serviceRisk` to `SparqlOptions`/`EvalContext` and `serviceJoinCost` multiplies slice cardinality by `1 + min(1, max(0, risk))` (non-finite risk falls back to the neutral factor); `packages/node/src/store/query.ts` adds `QueryExecuteOptions.serviceRisk` and forwards it, and `packages/node/src/service/federation.ts` wires `client.endpointRisk` into the engine options used by seed, probe and final passes.
- **Semantics.** The pushdown latency term is the nearest-rank p95 of the retained 64-sample window, so a slow tail shrinks chunk rows even when the EWMA average stays low; empty samples still return the configured limits. Endpoint selection orders only constant-endpoint `SERVICE` clauses with successful prefetched slices inside one commutative segment, keeping ties, variable endpoints, missing/failed slices and segments without a risk callback in source order; the multi-set result is unchanged. The invalidation protocol is fail-open: unreachable buses, timeouts, non-200 GET replies, malformed or oversized payloads, invalid endpoint strings and failed broadcasts never fail a query, a local `invalidateCacheEverywhere()` still clears the local cache, and `invalidateCache()` never contacts the bus. `networkGeneration` is an additional persisted field beside the unchanged `.generation` token, so existing directory-only clients and tests keep the same entry format and match semantics; a client with a bus generation requires an exact bus-generation match, which rejects entries written before the bus was adopted or under an older broadcast.
- **Tests and evidence.** `packages/node/test/service-cache-shared.test.ts` now has 12 real tests: the adaptive model checks p95-driven risk (low average with high p95 shrinks, high average with short p95 does not), the adaptive client steps from 8 to 5 to 2 rows, keeps 2 after one fast sample and recovers to 6 after 60 fast samples, and the multi-endpoint aggregate shrinks to 2; `costStats` also checks `endpointCost` normalization and `endpointRisk`; four new tests cover the real HTTP invalidation bus across two separate cache directories (GET/POST payloads, tokens, headers, `204` publish, local token file, memory clear, persisted `networkGeneration` rejection, local invalidation not publishing), polling throttle with explicit `syncInvalidation` and plain/malformed endpoint behavior, fail-open malformed/typed/500/oversized/503/unreachable buses, and rejection of bus-less shared entries once a bus generation is known. `packages/node/test/service-federation.test.ts` adds 1 real test (22 total) proving equal-cardinality clauses flip under `serviceRisk`, ties stay stable, non-finite risk falls back, and cardinality still orders smaller slices first. `packages/node/test/config.test.ts` (17 tests) extends defaults, custom/partial/null invalidation parsing and the closed-key/range validation matrix. `npm run verify` exits 0 with **1148** tests (1147 pass, one `psql` skip, zero fail), all 146 source files at or above 95 percent in every dimension (**118** at 100 percent; `ontology/federation/federation.ts` 99.45/99.45/100/96.87, `ontology/algebra/sparql.ts` 98.91/98.91/100/97.35, `node/src/config.ts` and `service/federation.ts` 100/100/100/100, `store/query.ts` 98.76/98.76/97.67/99.48), lint clean across 335 modules and layout gate 11 packages with zero deviations. `npm run verify:sparql` readback is unchanged: 68/68, 41/41, 327/327 (4 RIF unsupported), 42/42, 21/21, 94/94, with `rdf` 3/3, `rdfs` 36/36, `d` 1/1, `owl-direct` 18/18 and `owl-rdf-based` 8/8.
- **Honest remaining.** The bus is pull-before-cached-fetch (throttled by `pollIntervalMs`) plus explicit broadcast; there is no background polling, peer push or subscription, no generation ordering beyond opaque equality (a stale bus rollback is not detected), no per-endpoint invalidation scope, no authentication beyond an optional static bearer token, and the local `.generation` write and bus `POST` are not atomic with each other. Endpoint cost windows and percentiles remain process-local and are not persisted or shared; p95 recovery follows window turnover rather than reset; `serviceRisk` affects only constant-endpoint clauses in query-time join ordering (variable-endpoint and update-time SERVICE evaluation keep source order). Cross-volume invalidation for `RemoteGraphClient` (remote `FROM`/`USING` graph cache) is not wired to the bus, and RIF, the remaining D-O3 coverage packages and Workbench/AI endpoint ablations stay as recorded above.

## D-N6ba corrections (scoped invalidation, ordered generations and RemoteGraphClient bus)

- **Gap.** D-N6az recorded "no generation ordering beyond opaque equality (a stale bus rollback is not
  detected), no per-endpoint invalidation scope, ... cross-volume invalidation for `RemoteGraphClient`
  (remote `FROM`/`USING` graph cache) is not wired to the bus" as its honest remaining. A rolled-back
  bus could re-apply an old generation and serve slices produced under it; every generation change
  cleared every endpoint cache even when only one endpoint changed; remote graph caches never saw the
  bus at all.
- **Implementation.** `packages/node/src/ontology/federation/federation.ts` adds
  `createGenerationToken` (token `novadb-gen:<14-digit epoch ms>:<16 hex nonce>`),
  `compareGenerationTokens` (timestamp comparison, `null` for opaque tokens),
  `parseInvalidationPayload` (optional `endpoints` array normalized to allowlist keys; malformed
  entries reject the payload), `normalizeInvalidationScope` (absent/empty means global, invalid entries
  dropped, duplicates removed), and the shared-directory high-water helpers
  (`SERVICE_CACHE_HIGH_WATER_FILE = '.high-water'`, `readGenerationHighWater`,
  `writeGenerationHighWater`, atomic temp-file write, ignores opaque tokens and filesystem errors).
  `ServiceFederationClient` keeps `#seenGeneration` plus a per-endpoint `#scopedGenerations` map
  layered over `#busGeneration`; `#effectiveGeneration(endpointKey)` is used for both
  `#writePersisted` (`networkGeneration`) and `#readPersisted` validation. A scoped generation sets
  per-endpoint generations and drops only matching cached slices; a global generation clears every
  slice and the scoped map. Rollback detection compares the incoming token with the maximum of the
  in-memory seen generation and the high-water mark and ignores strictly older generations
  (`changed: false`, `synced: true`, returned generation is the kept floor). `invalidateCacheEverywhere(endpoints?)`
  clears and publishes a scoped payload (`{generation, endpoints}`) or a global `{generation}` payload
  when `endpoints` is omitted/empty. `packages/node/src/ontology/federation/remote-graph.ts` gives
  `RemoteGraphClient` the same bus state (seen generation, global/scoped generations, throttle, shared
  high-water directory) and pulls before cached graph lookups; global generations clear the graph
  cache, scoped ones clear only matching endpoints; it adds `syncInvalidation()`,
  `invalidateCacheEverywhere(endpoints?)` and local `invalidateCache()`.
- **Semantics.** One generation token denotes one invalidation event: tokens are compared by embedded
  epoch milliseconds, ties (same millisecond) are treated as concurrent and accepted, and opaque tokens
  retain equality-only semantics. A scoped invalidation never broadens the effective generation of
  unaffected endpoints, so persisted entries for them remain valid across processes sharing the same
  directory and across restarts. The high-water mark is conservative on restart: a scoped token newer
  than the in-memory state raises the floor, which can only invalidate more entries (never serve stale
  ones), and local scoped invalidation writes no `.generation` token because the shared directory file
  is global by design. Both clients fail open on unreachable, malformed, invalid-scoped or non-200 bus
  replies; `invalidateCache()` stays local and never contacts the bus.
- **Tests and evidence.** `packages/node/test/service-cache-shared.test.ts` now has 14 real tests:
  `scoped invalidation clears only listed endpoints while unaffected persisted slices stay valid`
  drives two endpoints, two directories and a real HTTP bus through scoped publication (duplicates,
  query suffixes and an invalid entry normalize to one endpoint), verifies the unaffected endpoint
  stays a TTL hit, the scoped entry is refetched and rewritten with the scoped `networkGeneration`,
  an independent reader applies the scope (`entries` 2 to 1, unaffected TTL hit), a restarted reader
  accepts the scoped persisted entry and an unaffected persisted entry, and a later global publish
  clears both. `rolled back bus generations are ignored using token order and the shared high-water
  mark` checks a newer token clears, an older token is ignored with entries preserved and TTL hits,
  a restarted client sharing the directory rejects the rollback from the high-water mark and reuses
  the persisted slice, and an opaque external generation is still accepted. `packages/node/test/remote-graph.test.ts`
  now has 9 real tests: `RemoteGraphClient follows the invalidation bus with scoped clears and rollback
  rejection` covers TTL hits, a scoped bus generation clearing only the listed remote graph, rollback
  rejection, another client's broadcast (global publish payload), high-water rejection after restart,
  scoped rollback rejection on the restarted client and a newer global generation clearing everything;
  `RemoteGraphClient invalidation publishes scoped tokens and fails open without breaking dereferencing`
  covers local clear, no-bus and invalid-endpoint configurations, scoped/global publish payloads with
  normalization, 500/malformed/typed-endpoints bus failures staying fail-open, disabled cache skipping
  the bus, poll throttling and forced sync. `npm run verify` exits 0 with **1152** tests (1151 pass,
  one `psql` skip, zero fail), all 146 source files at or above 95 percent in every dimension (**118**
  at 100 percent; `ontology/federation/federation.ts` 99.37/99.37/100/96.16,
  `ontology/federation/remote-graph.ts` 99.38/99.38/100/96.79), lint clean across 335 modules and
  layout gate 11 packages with zero deviations. `npm run verify:sparql` readback is unchanged: 68/68,
  41/41, 327/327 (4 RIF unsupported), 42/42, 21/21, 94/94, with `rdf` 3/3, `rdfs` 36/36, `d` 1/1,
  `owl-direct` 18/18 and `owl-rdf-based` 8/8.
- **Honest remaining.** Invalidation is still poll-before-use plus explicit broadcast (no background
  subscription/SSE, no peer push, no retry queue), generations carry millisecond timestamps only
  (same-millisecond concurrent tokens are unordered and accepted), the high-water mark is a single
  global floor (a scoped token persists only as a floor, so restart adds conservative invalidation),
  authentication is a static bearer token, and the `.generation` write and bus `POST` are not atomic.
  Remote graph caches are process-local (no shared directory persistence) and scoped invalidation of a
  shared directory without a bus cannot reach other processes. RIF, the remaining D-O3 coverage
  packages, Workbench/AI endpoint ablations and the 3.2.0 rollout orchestrator stay as recorded above.

## D-N6bb corrections (rolling upgrade orchestration and control endpoints)

- **Gap.** D-N6aq recorded that the 3.2.0 rolling upgrade orchestrator, its control
  endpoints and the `ClusterBatchPlanner`/`quorumHealthCheck` exports were not wired into
  NovaDB: an operator could neither validate a rollout plan against cluster membership nor
  pause, resume or roll back an upgrade through the node control surface, and the cluster
  package did not depend on `@agentix-e/db-node` so the `rollingupgrade` subpath was
  unreachable.
- **Implementation.** `packages/cluster/package.json` adds `@agentix-e/db-node: "3.2.0"`
  from the registry (pnpm offline install, no source linking). `packages/cluster/src/upgrade.ts`
  exports `parseClusterUpgradePorts` (closed port schema; required `reportedVersion`;
  optional `requestUpgrade`, `rollback`, `drainNode`, `forceStop`, `isAlive`, `sleep`,
  callback tables `healthChecks`/`hooks` with empty and reserved `quorum` names refused,
  and integer `minBakeMs` in `[0, 600000]`; frozen result),
  `parseRollingUpgradePlanRequest` (closed plan schema with `PLAN_KEYS`, id pattern
  `[A-Za-z0-9][A-Za-z0-9._-]{0,127}`, 1..256 unique nodes from the live membership
  snapshot, closed `batchStrategy` and `rollbackTrigger` sets, `batchSize` required for
  `fixed_size` and capped at 100 for `percentage` or 1024 otherwise,
  `batchFailureThreshold` in `(0, 1]`, canary `fraction` in `(0, 1]`, `bakeTimeMs` in
  `[minBakeMs, 3600000]` with registered `requiredChecks` and `maxCanaryNodes` in
  `[1, 256]`, `drain` defaults `{timeoutMs: 30000, waitForInflight: true,
  connectionDrainMs: 5000}` overridden per field and joined with port callbacks,
  `preScript`/`postScript` naming registered hooks, boolean `allowInfeasible`,
  `healthCheckNames` defaulting to `["quorum"]`, and bounded `maxDurationMs`,
  `upgradeTimeoutMs`, `upgradePollIntervalMs`; violations answer `400
  E_VALIDATION_FAILED`), `translateUpgradeControlError` (upstream `UpgradeControlError` to
  `NovaError('E_UPGRADE_IN_PROGRESS')`, everything else unchanged) and
  `ClusterUpgradeSurface`, which constructs `RollingUpgradeOrchestrator` with
  `ClusterBatchPlanner`, registers `quorumHealthCheck` as `quorum` plus host health
  checks, and forwards `start`/`status`/`pause`/`resume`/`rollback` through
  `RollingUpgradeController`. `packages/cluster/src/node.ts` adds optional
  `ClusterNodeConfig.upgrade`, builds `ClusterMember` entries from the local node and
  configured peers (role `leader` when the node leads any group so it upgrades last,
  `zone` from host), defaults peer liveness to false while any partition record names the
  peer with an optional `upgrade.isAlive` override, advertises `rolling-upgrade` only when
  ports are configured, and registers five `/control/upgrades` routes. `packages/node/src/errors.ts`
  adds `E_UPGRADE_UNAVAILABLE` (503) and `E_UPGRADE_IN_PROGRESS` (409) and declares the
  `NovaError`/`ConfigError` fields with `declare` so V8 emits no overlapping
  `<instance_members_initializer>` ranges that c8 12 mis-merges across concurrent test
  processes (constructor assignment and own-property shape are unchanged).
- **Semantics.** A plan is validated against the membership snapshot before any node is
  touched; unknown nodes, duplicate nodes and unregistered hooks or health checks are
  refused rather than filtered. The reserved `quorum` check fails when a voter majority is
  unreachable or no leader is alive, so an operator cannot roll a cluster past its quorum;
  injected partitions make the partitioned peer count as dead by default, while a host
  liveness probe can supply stronger evidence. Only one plan runs per node: a concurrent
  `POST /control/upgrades` becomes `409`, pause takes effect at batch boundaries, and
  rollback restores completed batches in reverse order through the host `rollback` port.
  Version success is never assumed: a node counts as upgraded only when
  `reportedVersion` matches the target after `requestUpgrade`, and a failed verification
  rolls back completed batches. Plans that are infeasible for the current voter count fail
  before touching nodes unless `allowInfeasible` is set. Drain windows default to 30 s
  timeout and 5 s connection drain; a missing `drainNode` port keeps the orchestrator's
  wait-only path.
- **Tests and evidence.** `packages/cluster/test/cluster-upgrade.test.ts` adds 9 real
  tests against real three-node TCP/HTTP clusters and temporary directories (no mocks):
  `upgrade ports and plan requests enforce their closed contracts` exercises the port and
  plan matrices; `cluster node without upgrade ports refuses upgrade control and exposes
  no capability` asserts `503 E_UPGRADE_UNAVAILABLE` on all five routes; `rolling upgrade
  orders followers before the leader and verifies reported versions`; `concurrent plans
  conflict and pause/resume take effect at batch boundaries`; `single-voter plans are
  infeasible until allowInfeasible is set`; `quorum health gates on partitions by default
  and honours a host liveness port`; `failed version verification rolls back completed
  batches and manual rollback reverts a finished plan`; `canary, hooks and custom health
  checks run through the control surface`; and `surface validates nodes against the live
  membership snapshot`. `npm run verify` exits 0 with **1161** tests (1160 pass, one
  `psql` skip, zero fail), all 147 source files at or above 95 percent in every dimension
  (**119** at 100 percent; `packages/cluster/src/upgrade.ts` 100/100/100/100,
  `packages/cluster/src/node.ts` 98.58/98.58/98.86/99.17, `packages/node/src/errors.ts`
  100/100/100/100), lint clean across 337 modules and layout gate 11 packages with zero
  deviations. `npm run verify:sparql` readback is unchanged: 68/68, 41/41, 327/327 (4 RIF
  unsupported), 42/42, 21/21, 94/94, with `rdf` 3/3, `rdfs` 36/36, `d` 1/1, `owl-direct`
  18/18 and `owl-rdf-based` 8/8.
- **Honest remaining.** Upgrade control is per node (no cross-node plan broadcast or
  cluster-wide leader for upgrades), plans and events live in memory only (no persistence
  or audit trail across restarts), the host still owns process restart, drain semantics
  and rollback mechanics through ports, the reserved `quorum` check models liveness from
  the membership snapshot plus injected partitions unless a host probe overrides it, and
  hooks are synchronous orchestrator callbacks without a script sandbox. The 3.2.0
  extension upgrade orchestrator, RIF, the remaining D-O3 coverage packages,
  Workbench/AI endpoint ablations and the npm release stay as recorded above.

## D-N6bc corrections (extension upgrade orchestration and control endpoints)

- **Gap.** D-N6aq recorded that the 3.2.0 `ExtensionUpgradeOrchestrator` and its
  `/control/extensions` endpoints were not wired into NovaDB: the node server had no
  two-version extension lease, no closed upgrade request contract and no HTTP way to
  promote, roll back or finish retiring an extension slot, and its options exposed no host
  ports for configuration, loading or reference liveness.
- **Implementation.** `packages/node/src/http/extension-upgrades.ts` exports
  `EXTENSION_SLOT_IDS` (the seven extension families in capability order),
  `parseExtensionUpgradePorts` (closed key set: required functions `configuredVersion` and
  `load`, optional `inUse` and `sleep`, integer `retireTimeoutMs` in `[0, 600000]` and
  integer `retirePollMs` in `[1, 60000]`; invalid input raises `ConfigError` naming the
  `extensionUpgrades.<field>` path; the result is frozen), `parseExtensionUpgradeBody`
  (closed `{version, retireTimeoutMs?}` with version pattern
  `[A-Za-z0-9][A-Za-z0-9._+-]{0,63}` and timeout in `[0, 600000]`, violations answer `400
  E_VALIDATION_FAILED`), `translateExtensionUpgradeError` (upstream
  `ExtensionUpgradeError` becomes `NovaError('E_EXTENSION_LOAD_FAILED')` carrying
  `context {slotId, version}`; everything else passes through) and `ExtensionUpgradeSurface`
  (upstream `ExtensionRegistry` with a closed-set config source and optional guard wrapped
  around `inUse` defaulting to false, upstream `ExtensionUpgradeOrchestrator` with an
  awaited load port and injected sleep/timeouts, and the upstream `extensionUpgradesPort`
  adapter; per-slot single-flight refuses concurrent upgrade, rollback and retire with
  `409 E_UPGRADE_IN_PROGRESS`; `upgrade` validates the body before slot lookup, `rollback`
  awaits the adapter and `retire` requires an active lease or configured version).
  `packages/node/src/http/server.ts` accepts optional
  `NovaServerOptions.extensionUpgrades`, constructs the surface before `Engine.open` so an
  invalid port object leaves `dataDir` without files, advertises `extension-upgrade` only
  when configured, and registers `POST /control/extensions/:slotId/upgrade` (C-47),
  `POST /control/extensions/:slotId/rollback` (C-48) and the NovaDB-specific
  `POST /control/extensions/:slotId/retire` completion route, each returning `{extension}`
  and using the engine LSN as `applied`. `packages/node/src/errors.ts` adds
  `E_EXTENSION_LOAD_FAILED` (500, retryable) and generalizes the `E_UPGRADE_UNAVAILABLE`
  (503) and `E_UPGRADE_IN_PROGRESS` (409) titles to cover both upgrade controls.
  `packages/node/src/index.ts` exports the surface, parsers, slot list, types and
  `NovaServerOptions`.
- **Semantics.** A slot outside the seven extension families is absent even if the host
  callback returns a version for it; the config-source wrapper returns `undefined` for
  non-slot ids and rejects a non-string or malformed version with `500 E_INTERNAL`. An
  upgrade validates its closed body first (`400`), returns `404 E_NOT_FOUND` with
  `context.slotId` when neither a lease nor a configured version names the slot, and is
  idempotent when the requested version is already active (`loaded: false`, `reason:
  "already-active"`, `fromVersion` equal to `toVersion` as the upstream orchestrator
  reports it). A load failure is translated to `500 E_EXTENSION_LOAD_FAILED` after the
  orchestrator has restored the previous active version; a retire that outlives the window
  leaves the new version active with the old one retiring and `reason:
  "E_EXTENSION_RETIRE_TIMEOUT"`, and the retire route finalizes it once `inUse` reports the
  old references drained (or answers `E_REFERENCES_LIVE`). Rollback swaps the active lease
  back to the retiring version or answers `no-retiring-version`. Mutations of one slot are
  serialised: a concurrent upgrade, rollback or retire while an upgrade awaits `load`
  answers `409 E_UPGRADE_IN_PROGRESS` with `context.slotId`.
- **Tests and evidence.** `packages/node/test/extension-upgrades.test.ts` adds 7 real HTTP
  tests against temporary directories with no mocks: absent ports and capability;
  `parseExtensionUpgradePorts` closed matrix, frozen result and invalid options leaving
  `dataDir` empty; `parseExtensionUpgradeBody` closed matrix; activation, idempotent replay,
  second upgrade with immediate retire, rollback/retire empty-lease responses, unknown and
  unconfigured slot 404s, query/body 400s, invalid configured version 500 and retire known
  by lease or configured version; retire timeout with injected sleep, `E_REFERENCES_LIVE`,
  retire, rollback swap and per-request `retireTimeoutMs: 0`; load failure restore,
  concurrent mutation 409s and failed-version retirement; synchronous load throw and error
  translation. `npm run verify` exits 0 with **1168** tests (1167 pass, one `psql` skip,
  zero fail), all 148 source files at or above 95 percent in every dimension (**120** at
  100 percent; `packages/node/src/http/extension-upgrades.ts` 100/100/100/100,
  `packages/node/src/http/server.ts` 99.51/99.51/100/98.38, `packages/node/src/errors.ts`
  100/100/100/100), lint clean across 339 modules and layout gate 11 packages with zero
  deviations. `npm run verify:sparql` readback is unchanged: 68/68, 41/41, 327/327 (4 RIF
  unsupported), 42/42, 21/21, 94/94, with `rdf` 3/3, `rdfs` 36/36, `d` 1/1, `owl-direct`
  18/18 and `owl-rdf-based` 8/8.
- **Honest remaining.** Activation and loading stay host callbacks (no module loader or
  artifact store in the node packages), leases, revoked history and events live in memory
  only (a restart forgets them and there is no durable audit trail or cluster-wide
  coordination across nodes), `inUse` is polled only inside an upgrade call (no background
  drain loop; a timed-out retirement waits for an explicit retire or the next upgrade), the
  retire route is NovaDB-specific rather than upstream, and slot ids are limited to the
  seven built-in extension families. RIF, the remaining D-O3 coverage packages,
  Workbench/AI endpoint ablations, cross-volume invalidation extras and the npm release
  stay as recorded above.

## D-N6bd corrections (durable extension upgrade audit trail)

- **Gap.** D-N6bc recorded that extension upgrade leases and events lived in memory only:
  a restart erased the event trail, an operator could not reconstruct which version
  loaded, failed or retired, and there was no read route over upgrade history even though
  the orchestrator already produced an event list for every operation.
- **Implementation.** `packages/node/src/http/upgrade-audit.ts` adds
  `EXTENSION_UPGRADE_AUDIT_FILE` (`extension-upgrade-audit.jsonl`),
  `DEFAULT_EXTENSION_AUDIT_LIMIT` (100), `MAX_EXTENSION_AUDIT_LIMIT` (1000),
  `ExtensionUpgradeAuditLog` and the `ExtensionUpgradeAuditAction`/`Error`/`Record`/
  `Entry`/`Page`/`LogOptions` types. `append` assigns the next `seq` after the highest
  readable entry, creates the parent directory, writes one JSON line with mode `0600` and
  returns the stored entry, or `null` when the file cannot be written (the operation still
  succeeds). `read` treats a missing or unreadable file as empty history, ignores blank,
  malformed, truncated and type-invalid lines, sorts by `seq` and returns the newest
  `limit` entries for one slot oldest-first together with the total count.
  `packages/node/src/http/extension-upgrades.ts` adds `ExtensionUpgradeSurfaceOptions`
  (`auditFile` omitted or `null` disables persistence), `EXTENSION_AUDIT_QUERY_KEYS`
  (`limit`), `parseExtensionAuditLimit` and `ExtensionUpgradeSurface.audit`. Each
  successful upgrade, rollback and retire appends one record with the orchestrator's
  `getEvents()` trail as `events`; a failed upgrade appends `ok: false` with the
  translated error `{code, message, details?}` before rethrowing; requests rejected before
  execution (malformed body, in-flight conflict, unknown slot) are not recorded. `audit`
  answers an empty page for a known slot when persistence is disabled, reads history for
  a known slot even when no longer configured, and answers `404 E_NOT_FOUND` for an id
  outside the seven-slot set. `packages/node/src/http/server.ts` passes
  `<dataDir>/extension-upgrade-audit.jsonl` when ports are configured and registers
  `GET /control/extensions/:slotId/audit` with closed query key `limit`, returning
  `{audit: {slotId, total, entries}}` and the applied LSN; `packages/node/src/index.ts`
  exports the new module, constants, parser, surface options and types.
- **Semantics and boundaries.** Audit persistence is best effort: losing history never
  fails a healthy handover, and an unreadable audit path makes reads empty rather than
  erroring. Sequence numbers continue across restarts from the highest readable entry so
  lines can be ordered; a crash-truncated tail is ignored. `limit` is closed to integers
  in `[1, 1000]` with default 100; `abc`, `1.5`, `-1`, `0`, `1001`, `1e2` and overflow all
  answer `400 E_VALIDATION_FAILED`. The audit route requires ports (`503` otherwise),
  answers `404` for slot ids outside the closed set and does not require the slot to be
  currently configured, because history outlives configuration. Leases, revoked history
  and `inUse` polling remain as recorded by D-N6bc; only the operation trail is durable.
- **Tests and evidence.** `packages/node/test/extension-upgrade-audit.test.ts` adds 6 real
  HTTP and unit tests with no mocks: the route absence/unknown-slot/limit matrix and
  `parseExtensionAuditLimit` boundaries, the ordered upgrade/timeout-retire/blocked-retire/
  rollback/final-retire trail with event types and `limit` pagination plus per-slot
  filtering, failed-load audit with translated error and automatic-rollback events while
  rejected and in-flight requests stay unaudited, direct surface error shapes (no context,
  contextual error, non-`Error` throw, no-audit surface), restart persistence and sequence
  continuation on the same data directory, and a malformed-line matrix alongside
  best-effort write/read failure paths. `npm run verify` exits 0 with 1174 tests (1173
  pass, one `psql` skip, zero fail), 149/149 files at or above 95 percent in every
  dimension (121 at 100 percent; `http/upgrade-audit.ts` and
  `http/extension-upgrades.ts` both 100/100/100/100, `http/server.ts`
  99.51/99.51/100/98.38), lint clean across 341 modules and layout gate 11 packages with
  zero deviations; `npm run verify:sparql` readback is unchanged.
- **Honest remaining.** The audit file is a single local append-only log with no rotation,
  compaction, fsync guarantee, tenant scoping or cross-node aggregation; it records
  control operations, not the underlying host load side effects; leases and retired
  versions still live in memory, so a restart cannot roll back a lease from the audit;
  and rolling-upgrade plans/events in the cluster node are still memory-only. RIF, the
  remaining D-O3 packages, Workbench/AI endpoint ablations and the npm release remain open.

## D-N6be corrections (durable lease checkpoint, audit rotation and lease read route)

- **Gap.** D-N6bd recorded that the audit file was a single unbounded append-only log
  without rotation or compaction, and that leases and retired versions lived in memory
  only so a restart could not restore or finish a committed handover; there was no lease
  read route either.
- **Implementation.** `packages/node/src/http/upgrade-audit.ts` adds
  `DEFAULT_EXTENSION_AUDIT_MAX_BYTES` (1048576), `MAX_EXTENSION_AUDIT_MAX_BYTES`
  (16777216), `DEFAULT_EXTENSION_AUDIT_KEEP_ARCHIVES` (3),
  `MAX_EXTENSION_AUDIT_KEEP_ARCHIVES` (16), the optional `maxBytes` and `keepArchives`
  fields on `ExtensionUpgradeAuditLogOptions` validated through
  `ConfigError('extensionUpgradeAudit.maxBytes'|'extensionUpgradeAudit.keepArchives')`,
  and gzip rotation: before an append whose line size plus the active file size exceeds
  `maxBytes` (and the active file is non-empty), the active file is gzipped to
  `<file>.1.gz`, existing archives shift one index up when present, archives beyond
  `keepArchives` are overwritten/dropped and the active file is truncated; a rotation
  failure is caught in `append` and the entry is appended in place. `#readAll` scans
  `<file>.1.gz` through index 16 plus the active file, skips unreadable or corrupt
  archives, deduplicates lines by `seq`, sorts ascending and continues sequence numbers
  from the highest readable entry. `packages/node/src/http/upgrade-lease.ts` adds
  `EXTENSION_UPGRADE_LEASE_FILE` (`extension-upgrade-leases.json`),
  `EXTENSION_VERSION_PATTERN`, `EXTENSION_UPGRADE_LEASE_SCHEMA` (1),
  `ExtensionUpgradeLeaseStore`, `ExtensionSlotLease`, `ExtensionLeaseCheckpoint` and
  `ExtensionUpgradeLeaseStoreOptions`; `read` returns an empty map for missing, truncated,
  malformed or wrong-schema files and skips malformed entries (empty or longer than 64 id,
  invalid active or retiring versions, retiring equal to active); `write` replaces the file
  via `<file>.tmp` with mode `0600` and returns `false` without throwing when the target or
  temporary path is unusable. `packages/node/src/http/extension-upgrades.ts` adds
  `ExtensionUpgradeSurfaceOptions.auditMaxBytes`, `auditKeepArchives` and `leaseFile`
  (omitted or `null` keeps leases in memory only), `ExtensionLeaseView` and
  `ExtensionUpgradeSurface.lease`. On construction the surface reads the checkpoint and
  restores only slots whose host `configuredVersion` still equals the checkpoint active
  version (a throwing probe skips that slot); the restore registers the active version
  while the config-source wrapper supplies the retiring version once, so the upstream
  registry recreates the exact two-version lease. After every successful upgrade, rollback
  and retire the surface snapshots active and retiring versions per known slot into the
  checkpoint (failed loads write nothing). `lease(slotId)` derives
  `{slotId, active, retiring, revoked}` from `registry.list()` for known slots and answers
  `404 E_NOT_FOUND` otherwise. `packages/node/src/http/server.ts` passes
  `<dataDir>/extension-upgrade-leases.json` and registers
  `GET /control/extensions/:slotId/lease` with no query keys; `packages/node/src/index.ts`
  exports the new constants, store, view and option types.
- **Semantics and boundaries.** A checkpoint is restored only when configuration agrees
  with its active version: if the host now names another version, the host is running that
  release and the stale lease is ignored; a probe failure during restore is skipped and
  surfaces again on the next control call. Only committed operations are checkpointed, so a
  failed first-time load cannot present an unloaded version as active after a restart.
  Restored leases keep the upstream two-version limit; revoked history is not restored
  (`revoked` reflects only versions revoked in the current process). Rotation cuts whole
  JSON lines only (an entry larger than `maxBytes` is written whole after rotation), keeps
  at most `keepArchives` gzipped archives, and a rotation failure leaves the active file
  intact and appends in place. Reads tolerate corrupt or missing archives, deduplicate
  repeated sequence numbers and never fail because of a damaged file. The lease route
  requires ports (`503` otherwise), validates query keys before the ports check, and
  answers known slots even without a lease. Audit writes and checkpoint writes stay best
  effort; neither can fail the operation they describe.
- **Tests and evidence.** `packages/node/test/extension-upgrade-durability.test.ts` adds 9
  real HTTP and unit tests with no mocks: rotation option validation matrix; gzip rotation
  with retention window, cross-archive reads, corrupted archive, missing active file,
  sixteen-archive scanning and duplicate sequence deduplication; failed rotation and
  blocked parent directory fallbacks; lease store schema/atomic write matrix including
  target and temporary path failures; direct surface option validation, lease persistence
  and memory-only mode; restart restore of active and retiring leases with idempotent
  replay, blocked and completed retirement, and a configuration-moved server that skips
  the checkpoint; rollback across restarts plus uncommitted failed loads; restore skip on
  a throwing probe; and the portless lease route. `npm run verify` exits 0 with 1183 tests
  (1182 pass, one `psql` skip, zero fail), 150/150 files at or above 95 percent in every
  dimension (122 at 100 percent; `http/upgrade-audit.ts`, `http/upgrade-lease.ts` and
  `http/extension-upgrades.ts` 100/100/100/100, `http/server.ts` 99.52/99.52/100/98.39),
  lint clean across 343 modules and layout gate 11 packages with zero deviations;
  `npm run verify:sparql` readback is unchanged.
- **Honest remaining.** The checkpoint stores active and retiring versions only: revoked
  history is not restored, leases are not tenant-scoped, and extensions still load from
  host callbacks rather than a node-owned artifact store. Audit writes and checkpoint
  replacement are not fsynced and the rotation step is not crash-atomic (a crash between
  archive rename and active truncation can duplicate lines, which reads deduplicate by
  `seq`). The audit and lease files are local to one node: there is no cross-node upgrade
  coordination, no background drain/retire scheduler, and rolling-upgrade plans and events
  in the cluster node remain memory-only. RIF, the remaining D-O3 packages, Workbench/AI
  endpoint ablations and the npm release remain open.

## D-N6bf corrections (db-stack 3.3.0 line and durable rolling upgrade journal)

- **Gap.** D-N6be recorded that rolling-upgrade plans and events in the cluster node were
  memory-only, so after a restart `GET /control/upgrades/{planId}` could not answer for a
  plan the node had accepted and run, and an operator could not list which plans had been
  rolled out on that node. The upstream `@agentix-e/db-node` 3.3.0, `db-cluster` 3.3.0,
  `db-federation` 3.3.0 and `db-extension` 3.3.0 packages were also published after the
  repository had pinned 3.2.0.
- **Implementation.** The five workspace manifests move to the synchronized 3.3.0 line,
  `upstream.lock.json` pins `packageVersion: "3.3.0"` with the registry integrity digest,
  `pnpm-workspace.yaml` extends the synchronized-package release-age exemptions with
  `|| 3.3.0` for all four packages and `pnpm-lock.yaml` is regenerated; the 3.3.0 changelog
  is additive for the surfaces NovaDB consumes (extension lifecycle hooks and disposers,
  release watcher, downloader, rollout coordinator, lifecycle manager, SuperAdmin control
  routes, db-cluster live Raft rolling-upgrade assemblers, and the
  `RollingUpgradeOrchestrator` reset-before-validation fix) and no product source change
  was required for the bump itself. `packages/cluster/src/upgrade-journal.ts` adds
  `CLUSTER_UPGRADE_JOURNAL_FILE` (`cluster-upgrade-journal.jsonl`),
  `CLUSTER_UPGRADE_JOURNAL_SCHEMA` (1), `toUpgradePlanRecord` (strips `drain.drainNode` and
  `drain.forceStop` and copies the plan into a JSON-safe record) and
  `ClusterUpgradeJournal`: append-only JSONL entries `{schema: 1, kind: "plan", seq, at,
  plan}` and `{schema: 1, kind: "status", seq, at, planId, status}`; `appendPlan` and
  `appendStatus` continue `seq` from the highest readable entry, create the parent
  directory, write mode `0600` and return `false` on any write failure; `status(planId)`
  returns the latest snapshot; `summaries()` returns first-seen plans with
  `{planId, targetVersion, phase, startedAt, recordedAt, eventCount}`; reads treat a missing
  or unreadable file as empty and skip blank, malformed, non-object, wrong-schema,
  non-integer or non-positive `seq`, non-finite `at`, unknown-kind, malformed plan,
  malformed status, mismatched status `planId` and duplicate-`seq` lines, sorted by `seq`.
  `packages/cluster/src/upgrade.ts` adds `ClusterUpgradeSurfaceOptions.journalFile`
  (omitted or `null` keeps state in memory only), wraps probe, drain, force-stop, hook,
  health-check and sleep callbacks to capture a snapshot when the plan state changes, and
  wraps the orchestrator in a `JournaledRollingUpgradeOrchestrator` whose settle hook
  captures the terminal snapshot and, after a microtask hop past the controller rejection
  handler, the failure of a refused plan. Snapshots are deduplicated by serialized content,
  a failed append is swallowed so a rollout is never blocked, `status(planId)` falls back to
  the durable snapshot when the live controller no longer knows the plan, `pause`, `resume`
  and `rollback` remain live-only, and `plans()` returns durable summaries.
  `packages/cluster/src/node.ts` adds `ClusterNodeConfig.upgradeJournalFile` (default
  `join(dataDir, CLUSTER_UPGRADE_JOURNAL_FILE)` when upgrade ports are configured, `null`
  disables the journal, any other non-string or empty value is refused with
  `ClusterConfigError`) and registers `GET /control/upgrades` before the plan route (six
  `/control/upgrades` routes in total, all answering `503 E_UPGRADE_UNAVAILABLE` without
  ports). `packages/cluster/test/cluster-upgrade-journal.test.ts` adds 7 real HTTP and unit
  tests with no mocks.
- **Semantics and boundaries.** Journal snapshots carry the full event trail and batches at
  capture time, so the file grows with event count squared rather than through event
  deltas, and there is no rotation or retention limit. The journal records active and
  retired plans for reading and listing only: a restarted node does not resume a rollout
  in progress, does not reconstruct paused batches, and does not accept `pause`, `resume`
  or `rollback` for a durable-only plan (`404 E_NOT_FOUND`). Writes are not fsynced and
  `seq` deduplication tolerates repeated lines. The journal is local to one node: plans are
  not broadcast to other nodes and there is no cross-node upgrade coordination. Upstream
  3.3.0 capabilities beyond the existing surface (release watcher, downloader, lifecycle
  manager, SuperAdmin control routes, live Raft assemblers) are not wired into NovaDB
  product code yet.
- **Tests and evidence.** `packages/cluster/test/cluster-upgrade-journal.test.ts` covers
  minimal and full plan projection (callback stripping and array copies), journal round
  trips with missing files and continuation of `seq`, malformed/duplicate/out-of-order line
  matrices, empty-path rejection and directory/blocked-parent/write-failure returns, surface
  capture of completed and refused plans and force-stop drain outcomes, snapshot
  deduplication, restart durable `status` and `plans`, live-only control actions returning
  `null` for durable plans, memory-only and `null` journal modes, config validation for
  invalid paths, and a real single-node cluster across a restart: `GET /control/upgrades`
  lists durable plans, `GET /control/upgrades/{planId}` answers after restart, missing plans
  and control actions answer `404`, `upgradeJournalFile: null` disables the file, and a
  node without ports answers `503 E_UPGRADE_UNAVAILABLE`. `packages/node/test/upstream.test.ts`,
  `packages/cluster/test/package-boundaries.test.ts` and
  `packages/extensions/workbench/test/workbench-extension.test.ts` assert the 3.3.0 line and
  lockfile entries. `npm run verify` exits 0 with 1190 tests (1189 pass, one `psql` skip,
  zero fail), 151/151 source files at or above 95 percent in every dimension (123 at 100
  percent; `cluster/src/upgrade-journal.ts` and `cluster/src/upgrade.ts` 100/100/100/100,
  `cluster/src/node.ts` 98.61/98.61/98.86/99.19), lint clean across 345 modules and layout
  gate 11 packages with zero deviations; `npm run verify:sparql` readback is unchanged.
- **Honest remaining.** The journal has no rotation, fsync or tenant dimension; durable
  plans are not resumable and control actions need a live plan; cross-node upgrade
  coordination, upstream 3.3.0 lifecycle features, RIF, the remaining D-O3 packages,
  Workbench/AI endpoint ablations and the npm release remain open.

## D-N6dg corrections (dead-letter automatic redrive policy)

- **Policy and metadata.** `release-gate.ts` (re-exported from `index.ts`) adds
  `DEFAULT_EXTENSION_RELEASE_GATE_DEAD_LETTER_REDRIVE_DELAY_MS` (60000),
  `MAX_EXTENSION_RELEASE_GATE_DEAD_LETTER_REDRIVE_DELAY_MS` (3600000),
  `DEFAULT_EXTENSION_RELEASE_GATE_DEAD_LETTER_MAX_REDRIVES` (3) and
  `MAX_EXTENSION_RELEASE_GATE_DEAD_LETTER_MAX_REDRIVES` (10) plus
  `ExtensionReleaseGateDeadLetterRedrivePolicy` / `ResolvedExtensionReleaseGateDeadLetterRedrivePolicy`
  and `parseExtensionReleaseGateDeadLetterRedrivePolicy(value, path)` (closed `{ delayMs?, maxRedrives? }`
  object, `null`/`undefined` disabled). `ExtensionReleaseGateWebhookDelivery` gains optional `redrives`
  (validated integer 0..10), `ExtensionReleaseGateWebhookDeadLetter` gains optional `nextRedriveAt`
  (validated `>= failedAt` and `<= expiresAt`), and parsing rejects a scheduled redrive whose delivery already
  spent the maximum budget. Cloning and persistence preserve both fields.
- **Runtime scheduling.** `ExtensionUpgradeSurfaceOptions.releaseGateDeadLetterRedrive` and
  `ExtensionReleaseOptions.deadLetterRedrive` configure the policy. Exhausting `retry.maxAttempts` parks the
  dead letter with `nextRedriveAt = now + delayMs` only while `redrives < maxRedrives` and the deadline allows it.
  Before each webhook sweep `#redriveDueWebhookDeadLetters` resets due recipients to `attempts: 0`, increments
  `redrives` and leaves sibling recipients untouched, then normal dispatch completes or re-parks them. Manual
  `replayReleaseGateDeadLetter` still clears the dead letter and drops `redrives` so the operator gets a fresh
  cycle. `releases().gate.deadLetterRedrive` exposes the resolved policy or `null`; observations project it and
  dead-letter `nextRedriveAt`, and Workbench renders `redrive <max>x every <delay> | off`.

- **Tests and evidence.** `release-gate.test.ts` grows from 29 to 31 tests (policy closed validation and
  record parse/clone matrix for `redrives` and `nextRedriveAt`); `extension-releases.test.ts` grows from 78 to
  82 tests (bounded automatic redrive cycle, budget exhaustion with manual replay reset, deadline-bound
  scheduling, sibling-recipient isolation, and option/HTTP summary assertions); `extension-observation.test.ts`
  asserts the redrive projection. Full `npm run verify` exits 0 with 1572 tests (1571 pass, one `psql` skip, 0 fail), 167/167 files at or above 95% on every dimension (135 at 100%; `release-gate.ts`, `extension-upgrades.ts`, `extension-observation.ts`, `observability.ts` and `index.ts` are 100/100/100/100, `server.ts` 99.61/99.61/100/98.63), `lint: 393 modules clean`, `layout-gate: 11 documented packages checked, 0 known deviations`; `npm run verify:sparql` exits 0 with unchanged readings.
  Honest remaining: automatic redrive now covers outbound webhooks only (not reminder or escalation
  callbacks), signing keys still have no expiry/revocation audit or timestamp tolerance window, selective
  routing and broadcast templates, cross-host consensus, the D-O3 experiment coverage gates, Workbench/AI
  endpoint ablations and the npm release remain open.

## D-N6dk corrections (built-in notification transports)

- **Notification module.** `packages/node/src/http/extension-notify.ts` (re-exported from `index.ts`) adds
  outbound delivery for release-gate notifications: `DEFAULT_EXTENSION_NOTIFY_TIMEOUT_MS` (10000),
  `MAX_EXTENSION_NOTIFY_TIMEOUT_MS` (60000), `MAX_EXTENSION_NOTIFY_RECIPIENTS` (32),
  `EXTENSION_NOTIFY_SMTP_SECURITY` (`none`, `starttls`, `tls`), `EXTENSION_NOTIFY_HOST_PATTERN`,
  `EXTENSION_NOTIFY_ADDRESS_PATTERN` and `EXTENSION_NOTIFY_ID_PATTERN`. `parseExtensionNotificationTransport`
  validates one closed option: an SMTP object (`host`, `from`, `to` as one address or 1..32 addresses, optional
  `port` defaulting to 25/587/465 by security, `security` defaulting to `starttls`, paired
  `username`/`password` for AUTH PLAIN or LOGIN, optional `ca` PEM bundle, `subjectPrefix`, `heloDomain`
  defaulting to `localhost` and `timeoutMs` defaulting to 10000 within [1, 60000]), an HTTP object (`url`
  without embedded credentials, optional bearer `token`, optional non-reserved single-line `headers` and
  `timeoutMs`) that POSTs the JSON `ExtensionNotificationMessage`, a custom `{ id?, send }` object or bare
  send function whose id defaults to `custom`, or `null`/`undefined`. The resolved transport exposes
  `{ id, target, send }` with a redacted target (`smtp://host:port`, `protocol//host/pathname` without query
  or credentials, `custom:<id>`).
- **Renderer and release-gate wiring.** `renderExtensionNotification(facts)` deterministically renders a
  subject and line-oriented `NovaDB release notification (<kind>)` body;
  `createExtensionReleaseReminderNotification`, `createExtensionReleaseEscalationNotification` and
  `createExtensionReleaseWebhookNotification` adapt the three events, and `createExtensionNotificationCallbacks`
  binds one transport to all three callbacks. `ExtensionUpgradeSurface` accepts `releaseGateNotify` (requiring
  `releaseGate`) and the server accepts `extensionReleases.notify` inside the closed release option set. Host
  reminder and escalation callbacks are composed first and the built-in transport second; the webhook callback
  joins the recipients as `notify`, renamed `notify-2`, `notify-3`, ... on id collision.
  `releases().gate.notify` reports `ExtensionReleaseGateNotifySummary { transport, target }` or `null`,
  observations project it as `WorkbenchExtensionReleaseGateNotifyObservation`, and Workbench renders
  `notify <transport> <target>` in the approvals summary. SMTP enforces one deadline across every stage,
  bounds connect and STARTTLS handshakes with explicit timers rather than socket inactivity timers (so a
  wrapped TLS socket whose handshake stalls still times out instead of hanging), always keeps an error
  listener on the socket, prefers AUTH PLAIN and falls back to AUTH LOGIN, encodes non-ASCII headers with
  RFC 2047 and reports the failing stage; HTTP fails on non-2xx status and timeouts.

- **Tests and evidence.** New `extension-notify.test.ts` adds 20 tests with real TCP/TLS SMTP servers,
  generated certificates and real HTTP capture servers (validation and redaction matrix; renderer; callback
  binding; plain delivery with AUTH PLAIN, recipients, subject prefix and body decoding; AUTH LOGIN and
  RFC 2047; STARTTLS with CA verification and failure matrix; implicit TLS; authentication failures; envelope
  and body rejections; timeouts; premature close; refused connections; stalled implicit TLS and STARTTLS
  handshakes against a silent TCP server; chunked, pipelined, malformed and short replies plus ECONNRESET;
  HTTP headers, status, connection failure and timeout;
  release-gate option validation, delivery of all three events, redacted `gate.notify`, id collision and retry;
  default timeout and exotic inputs). `extension-releases.test.ts` grows from 100 to 101 tests (server-level
  `notify` exposed over HTTP), observation fixtures include the summary, and Workbench fixtures are updated.
  Full `npm run verify` exits 0 with 1629 tests (1628 pass, one `psql` skip, 0 fail), 170/170 files at or above
  95% on every dimension (138 at 100%; `extension-notify.ts`, `extension-upgrades.ts`, `release-gate.ts`,
  `extension-observation.ts`, `observability.ts` and `index.ts` are 100/100/100/100, `server.ts`
  99.62/99.62/100/98.64); total coverage lines 99.84%, statements 99.84%, functions 99.95%, branches 99.43%;
  `lint: 399 modules clean`, `layout-gate: 11 documented packages checked, 0 known deviations`; SPARQL
  conformance readings are unchanged (no SPARQL sources were touched; the suite runs in CI).

- **Honest remaining.** Reminders, escalations and approvals can now be delivered by built-in SMTP, HTTP
  chat webhook or custom transports; a multi-writer consensus ledger with quorum-backed commits, window
  archiving and policy aggregation, distributed ledger consensus and a SuperAdmin control plane,
  rollback/execution recovery and log TTL, observation push buses with durable replay, structured manifest
  diffs, the D-O3 experiment coverage gates, real-endpoint ablations and protocol E2E matrix CI gates, the
  upstream 3.3.0 live Raft assembler, RIF entailment, public G8 leaderboards and the npm release remain open.

## D-N6dt corrections (push-based cross-process and cross-node alarm monitoring)

- **Local journal watch.** `packages/node/src/http/extension-alarm-stream.ts` exports
  `ExtensionApprovalAlarmFollowMode` (`'poll'` | `'watch'`),
  `DEFAULT_EXTENSION_APPROVAL_ALARM_FOLLOW_MODE` (`'poll'`), and
  `DEFAULT/MIN/MAX_EXTENSION_APPROVAL_ALARM_WATCH_DEBOUNCE_MS` (10/1/1000). Stream options add
  `followMode?` and `watchDebounceMs?`: `'watch'` requires `journalFile`, watches the journal
  directory with `fs.watch` (creating missing parent directories), filters events whose filename is
  not the journal basename, coalesces bursts into one debounced `syncFromJournal`, and closes the
  watcher and pending debounce on `dispose()`. A watcher that fails to start records `watchError`
  instead of throwing; `followMode`, `watching` and `watchError` getters expose the state.
- **Lifecycle and node wiring.** `ExtensionLifecycleSurfaceOptions` adds
  `approvalAlarmFollowMode` and `approvalAlarmWatchDebounceMs`, passed through to the alarm stream.
  `ExtensionApprovalAlarmFederationStatus` adds `stream: {journalFile, followMode, watching,
  watchError}`. `NovaServerOptions` adds `extensionAlarmWatch`
  (`ExtensionAlarmWatchOptions { enabled?, debounceMs? }`): nodes watch their alarm journal by
  default and `enabled: false` keeps polling only.
- **Cross-node SSE replication.** `packages/node/src/http/extension-alarm-replication.ts` exports
  `ExtensionAlarmReplicationMode` (`'poll'` | `'stream'`),
  `DEFAULT_EXTENSION_ALARM_REPLICATION_MODE` (`'poll'`),
  `DEFAULT/MIN/MAX_EXTENSION_ALARM_REPLICATION_RETRY_MS` (250/20/60000),
  `EXTENSION_ALARM_REPLICATION_STREAM_MAX_EVENTS` (1000),
  `EXTENSION_ALARM_REPLICATION_STREAM_TIMEOUT_MS` (30000),
  `EXTENSION_ALARM_REPLICATION_STREAM_HEARTBEAT_MS` (15000), config options `mode?`/`retryMs?`
  (`retryMs` requires `mode: 'stream'`; `intervalMs` is refused in stream mode) and status fields
  `mode` plus `connections[]` (`sourceId`, `connected`, `reconnects`, `lastEventAt`, `lastError`).
  Stream mode follows each source's SSE feed with `Last-Event-ID` set to the durable cursor,
  replays retained history from cursor zero, reconnects after clean closes or failures with
  `retryMs`, resets its cursor to zero on `409 E_RESUME_UNAVAILABLE`, parses comments, multi-line
  `data`, id-less frames falling back to the payload sequence, records malformed JSON or conflict
  errors on the connection without advancing the cursor, and aborts open streams and sleeps on
  `dispose()`.
- **Tests and evidence.** `packages/node/test/extension-alarm-push.test.ts` adds 6 real tests:
  stream watch option validation plus real child-process `fs.watch` delivery, dispose cutoff and
  unwatchable file-parent error; lifecycle/server watch state, default node watching and
  `extensionAlarmWatch.enabled: false`; streaming option validation, fetch failures, bodyless
  responses and disposal during a pending connect; a live two-server SSE replication run with
  replay on connect, live push, cursor persistence and disposal; scripted real HTTP SSE frames with
  comments, multi-line data, id-less fallback, conflicts, HTTP 409 cursor resets and HTTP 500
  errors. `npm run verify` exits 0 with 1690 tests (1689 pass, one `psql` skip, zero fail), 174/174
  source files at or above 95% in every dimension (137 at 100%, `extension-alarm-stream.ts`
  99.87/99.87/100/99.5, `extension-alarm-replication.ts` 100/100/100/99.09,
  `extension-lifecycle.ts` 99.72/99.72/100/99.1, `server.ts` 99.34/99.34/100/98.6, `errors.ts` and
  `index.ts` four-way 100%), total statements 99.82%, branches 99.41%, functions 99.95%, lines
  99.82%, `lint: 410 modules clean`, layout gate 11 packages with zero deviations; cost ¥0.
- **Honest remaining.** Archive segments are still not encrypted and have no object-storage tier,
  archived events are not re-imported into the active window, the maintenance timer has no jitter
  or backoff, subscriber cursors and per-tenant quotas, rollback/execution recovery and log TTL,
  policy templates and a SuperAdmin control plane, network-level consensus and a real Raft
  assembler, D-O3 experiment coverage gates, real-endpoint ablations and protocol E2E matrix CI
  gates, RIF entailment, public G8 leaderboards and the npm release remain open.

## D-N6ds corrections (compressed alarm archive segments and shared archive lock)

- **Compression.** `packages/node/src/http/extension-alarm-archive.ts` exports
  `ExtensionAlarmArchiveCompression` (`'none'` | `'gzip'`),
  `DEFAULT_EXTENSION_ALARM_ARCHIVE_COMPRESSION` (`'none'`),
  `DEFAULT/MIN/MAX_EXTENSION_ALARM_ARCHIVE_GZIP_LEVEL` (6/1/9), and new closed options
  `compression?`, `compressionLevel?`, `lockTimeoutMs?` and `lockStaleMs?` validated through
  `boundedInteger` and `parseExtensionLedgerLockBudget`. `ExtensionApprovalAlarmArchive` exposes
  `compression`, `compressionLevel`, `lockTimeoutMs` and `lockStaleMs` getters.
  `compression: 'gzip'` writes `alarm-archive-<firstSeq>-<lastSeq>.jsonl.gz` segments with
  `gzipSync(Buffer.from(body, 'utf8'), { level })`; the schema header is unchanged. Scans accept
  `^alarm-archive-\d+-\d+\.jsonl(?:\.gz)?$`, decode gzip with `gunzipSync`, skip corrupt gzip
  payloads, and report `compressed` plus on-disk `bytes` per segment. Mixed plain and gzip segments
  in one directory sort by first sequence and de-duplicate by sequence.
- **Shared archive lock.** `append()` and `prune()` run inside
  `withExtensionLedgerLock` over `<archiveDir>/.archive.lock` with the archive's `lockTimeoutMs`
  and `lockStaleMs` and `E_EXTENSION_ALARM_ARCHIVE_FAILED` as the failure code. A second process
  that waited out the first re-scans inside the lock, skips sequences the winner archived and
  answers `{file: null, archived: 0}`; a held lock past the timeout fails with the retryable
  `E_EXTENSION_ALARM_ARCHIVE_FAILED`, and a lock older than `lockStaleMs` or a symlink at the lock
  path is reclaimed. `prune()` returns empty without taking the lock when retention is absent or
  the directory is missing or not a directory.
- **Maintenance reports.** `ExtensionApprovalAlarmMaintainer.runOnce()` catches archive prune
  failures as well as append failures, records the message as `error` (stringifying non-Error
  throws) and keeps the first failure when both steps fail; append failure still leaves the active
  journal untouched.
- **Surface and HTTP wiring.** `ExtensionLifecycleSurfaceOptions` adds
  `approvalAlarmArchiveCompression` and `approvalAlarmArchiveCompressionLevel` (both require
  `approvalAlarmArchiveDirectory`), and `ExtensionApprovalAlarmArchiveStatus` reports
  `compression` (`null` without an archive). `NovaServerOptions.extensionAlarmArchive`
  (`ExtensionAlarmArchiveOptions`) adds `compression` and `compressionLevel` and writes gzip
  segments by default (`compression: 'none'` keeps plain segments). `index.ts` re-exports the new
  constants, type and getters.
- **Tests and evidence.** `packages/node/test/extension-alarm-archive.test.ts` grows from 6 to 10
  real tests: gzip option validation with defaults, gzip segment round-trip through `gunzipSync`,
  mixed plain/gzip segments with queries, corrupt gzip and foreign-schema gzip skipping, stale
  gzip temporary cleanup and segment pruning; three real writer processes sharing one directory
  (exactly one writes, the others answer `{file: null, archived: 0}`), a held lock causing
  retryable timeouts on append and prune, and stale lock reclaim; maintainer prune failure and
  append-plus-prune failure reports with lifecycle gzip option wiring and surface status; live
  HTTP plain compression status and invalid gzip level rejection. `npm run verify` exits 0 with
  1684 tests (1683 pass, one `psql` skip, zero fail), 174/174 source files at or above 95% in every
  dimension (138 at 100%, `extension-alarm-archive.ts` 98.67/98.67/100/96.21,
  `extension-alarm-stream.ts` 100/100/100/99.72, `extension-lifecycle.ts`
  99.71/99.71/100/99.1, `server.ts` 99.34/99.34/100/98.6, `errors.ts` and `index.ts` four-way
  100%), total lines 99.82%, statements 99.82%, functions 99.95%, branches 99.42%, `lint: 409
  modules clean`, layout gate 11 packages with zero deviations; cost ¥0.
- **Honest remaining.** Archive segments are still not encrypted and have no object-storage tier,
  archived events are not re-imported into the active window, the maintenance timer has no jitter
  or backoff, push-based cross-process/peer alarm watching, subscriber cursors and per-tenant
  quotas, rollback/execution recovery and log TTL, policy templates and a SuperAdmin control
  plane, network-level consensus and a real Raft assembler, D-O3 experiment coverage gates,
  real-endpoint ablations and protocol E2E matrix CI gates, RIF entailment, public G8
  leaderboards and the npm release remain open.

## D-N6dr corrections (tiered alarm archive and background disk maintenance)

- **Archive store.** `packages/node/src/http/extension-alarm-archive.ts` exports
  `EXTENSION_ALARM_ARCHIVE_SCHEMA` (1), `EXTENSION_ALARM_ARCHIVE_DIRECTORY`,
  `DEFAULT/MIN/MAX_EXTENSION_ALARM_ARCHIVE_RETENTION_MS` (604800000/1000/31536000000),
  `DEFAULT/MIN/MAX_EXTENSION_ALARM_MAINTENANCE_INTERVAL_MS` (30000/20/86400000),
  `EXTENSION_ALARM_ARCHIVE_QUERY_KEYS`, `parseExtensionApprovalAlarmArchiveQuery`,
  `ExtensionApprovalAlarmArchive` and `ExtensionApprovalAlarmMaintainer` with their option, segment,
  append, query, page, report and status interfaces. Segments are immutable JSON Lines files named
  `alarm-archive-<firstSeq>-<lastSeq>.jsonl` whose first line records `{schema: 1, firstSeq, lastSeq,
  count}`; `append()` validates every input (`E_VALIDATION_FAILED`), skips sequences already stored
  in any readable segment, and writes only fresh events through a `0600` temporary file and
  `renameSync`, raising the retryable `E_EXTENSION_ALARM_ARCHIVE_FAILED` (HTTP 500) when the
  temporary file or rename fails. Segment scans tolerate a missing or unreadable directory,
  non-matching entries, unreadable or directory entries named like segments, malformed lines,
  foreign schema headers, header-only files and duplicate sequences across segments (first segment in
  name order wins); `query()` filters inclusive `since`/`until`, exclusive `after` and `limit` and
  answers `{events, count, more}`. `prune()` removes segments whose newest event is older than
  `retentionMs` and abandoned `alarm-archive-*.tmp` files past the same age, returning removed segment
  names.
- **Reclaim and prune hooks.** `ExtensionApprovalAlarmJournal.reclaimable()` answers the valid
  events the next `prune()` would drop (aged out of `retentionMs` or beyond the newest `maxEvents`
  window), computed through shared `#collect`/`#retained` helpers so reads and retention stay
  identical. `ExtensionApprovalAlarmStream.reclaimableEvents()` delegates to the journal (empty
  without one) and `pruneJournal()` rewrites the journal, evicts expired events from memory and
  answers the retained events.
- **Maintenance loop.** `ExtensionApprovalAlarmMaintainer` validates a stream instance, an archive
  instance and an optional bounded `intervalMs`; `runOnce()` reads reclaimable events, archives
  them first, calls `pruneJournal()` only when the archive write succeeded, then prunes the archive
  tier, and records `{at, archived, pruned, removedSegments}` plus `error` (stringifying non-Error
  throws) when archiving failed so the journal keeps its events for retry. With `intervalMs` it runs
  on an unref'd timer; `status()` reports `{intervalMs, lastReport}` and `dispose()` stops the timer.
- **Surface and HTTP wiring.** `ExtensionLifecycleSurfaceOptions` adds
  `approvalAlarmArchiveDirectory`, `approvalAlarmArchiveRetentionMs` and
  `approvalAlarmMaintenanceIntervalMs` (the last two require the directory, `ConfigError` path
  `approvalAlarmArchiveDirectory`). The surface builds one archive and its maintainer together,
  exposing `approvalAlarmArchive()`, `approvalAlarmMaintainer()`, `approvalAlarmArchiveStatus()`
  (`ExtensionApprovalAlarmArchiveStatus`) and `approvalAlarmArchivePage()` and disposing the
  maintainer on `close()`. `server.ts` adds `ExtensionAlarmArchiveOptions` (`enabled?`, `retentionMs?`,
  `intervalMs?`) through `NovaServerOptions.extensionAlarmArchive`, enabled by default under
  `<dataDir>/extension-approval-alarm-archive` with seven-day archive retention and a 30-second
  interval, disabled by `enabled: false`, and serves `GET
  /control/extensions/lifecycle/approvals/alarms/archive`, `GET
  /control/extensions/lifecycle/approvals/alarms/archive/events` and `POST
  /control/extensions/lifecycle/approvals/alarms/archive/run` (503
  `E_EXTENSION_LIFECYCLE_UNAVAILABLE` without lifecycle settings or with the archive disabled).
  `errors.ts` registers `E_EXTENSION_ALARM_ARCHIVE_FAILED`; `index.ts` re-exports the new constants,
  classes and types.
- **Tests and evidence.** `packages/node/test/extension-alarm-archive.test.ts` adds 6 real tests:
  archive option validation, tolerant segment scans, append de-duplication and paged queries with
  time/sequence bounds, segment and stale-temp pruning, directory-as-file and rename-conflict I/O
  failures; journal and stream reclaim plus on-demand prune; maintainer validation, archive-first
  ordering, failure isolation with an untouched journal, non-Error reporting, memory-only runs and a
  live 20 ms timer; archive query parser bounds; lifecycle surface option validation, status and
  close; and live HTTP archive status, paged archived events, manual maintenance, 400 validation,
  default options, disabled mode and 503 guards. `npm run verify` exits 0 with 1680 tests (1679 pass,
  one `psql` skip, zero fail), 174/174 source files at or above 95% in every dimension (138 at 100%,
  `extension-alarm-archive.ts` 99.02/99.02/100/96.64, `extension-alarm-stream.ts`
  100/100/100/99.72, `extension-lifecycle.ts` 99.71/99.71/100/98.94, `server.ts`
  99.34/99.34/100/98.59, `errors.ts` and `index.ts` four-way 100%), total lines 99.83%, statements
  99.83%, functions 99.95%, branches 99.42%, `lint: 409 modules clean`, layout gate 11 packages with
  zero deviations; cost ¥0.
- **Honest remaining.** Archive segments are plain JSON Lines files (no compression, encryption or
  object-storage tier), maintenance is per-node single-writer (no cross-node lock on the shared
  archive directory), archived events are not re-imported into the active window, and the
  maintenance timer has no jitter or backoff. Push-based event-driven cross-process/peer watching,
  subscriber cursors and per-tenant quotas, structured manifest diffs, rollback/execution recovery
  and log TTL, policy templates and a SuperAdmin control plane, network-level consensus and a real
  Raft assembler, D-O3 experiment coverage gates, real-endpoint ablations and protocol E2E matrix CI
  gates, RIF entailment, public G8 leaderboards and the npm release remain open.

## D-N6dq corrections (cross-node alarm replication and shared sequence ledgers)

- **Shared sequence ledger.** `packages/node/src/http/extension-alarm-sequence.ts` exports
  `EXTENSION_APPROVAL_ALARM_SEQUENCE_SCHEMA` (1), `EXTENSION_APPROVAL_ALARM_ORIGIN_PATTERN`,
  `ExtensionApprovalAlarmSequenceAllocator`, `ExtensionApprovalAlarmSequenceSnapshot`,
  `ExtensionApprovalAlarmSequenceLedgerOptions` and `ExtensionApprovalAlarmSequenceLedger`: the ledger
  validates closed options (non-empty `file`, lock budgets through `parseExtensionLedgerLockBudget`),
  reads `{schema: 1, next, allocations}` tolerantly (any malformed, foreign-schema or inconsistent
  document falls back to `{next: 1, allocations: {}}`), and allocates under `withExtensionLedgerLock`
  with a read-allocate-write cycle that rejects origin values outside the origin pattern, refuses when
  the counter is exhausted, increments the per-origin allocation with `Object.hasOwn`, writes through
  `${file}.${pid}.${seq}.tmp` (mode `0600`) and `renameSync`, and raises the retryable
  `E_EXTENSION_ALARM_SEQUENCE_FAILED` (HTTP 500) on I/O failure. `errors.ts` registers that code and
  `index.ts` re-exports the new constants, classes and types.
- **Real lock contention bug fixed.** `packages/node/src/http/extension-ledger-lock.ts` previously
  treated any `statSync(lock)` failure after an exclusive-create `EEXIST` as a stale lock and removed
  it. Under four real writer processes that raced precisely on release, a contender could delete a lock
  another process had just recreated, yielding multiple holders and duplicate/regressed sequences
  (observed final counter 18 of 100 and duplicate sequences in a standalone reproduction). The lock now
  inspects ownership with `lstatSync(lock, { throwIfNoEntry: false })`: it reclaims the path only when
  the entry still exists and is either a symbolic link or older than `staleBefore`, otherwise it simply
  retries. Existing stale-lock, dangling-symlink, directory-lock and long-path tests continue to pass
  and the four-process allocation test is stable.
- **Origin-tagged, allocator-backed alarm stream.** `ExtensionApprovalAlarmStreamOptions` accepts
  `origin` (validated against `EXTENSION_APPROVAL_ALARM_ORIGIN_PATTERN`, `ConfigError` otherwise),
  `sequenceAllocator` (type-predicated, `ConfigError` when invalid and when `origin` is missing) and
  stores one frozen `{origin, allocator}` pair or `null`; events carry an optional validated `origin`,
  `publish()` allocates the sequence through the allocator when configured and advances the local
  counter with `Math.max`, and a new `origin` getter exposes the node tag. `ingest(events)` validates
  every stored event shape, sorts by sequence, ignores identical duplicates, atomically rejects any
  conflicting event for an existing sequence with `E_VALIDATION_FAILED` without mutating the window,
  persists fresh events to the journal, evicts expired events and notifies subscribers. `syncFromJournal`
  now skips events already present when the window is full and drops events older than the oldest
  retained sequence before merging, then advances the counter over the journal's `latestSeq`.
- **Replicator.** `packages/node/src/http/extension-alarm-replication.ts` exports bounded constants
  (`DEFAULT/MIN/MAX_EXTENSION_ALARM_REPLICATION_INTERVAL_MS` 1000/20/60000,
  `DEFAULT/MAX_EXTENSION_ALARM_REPLICATION_MAX_PAGES` 10/100,
  `MAX_EXTENSION_ALARM_REPLICATION_SOURCES` 16, `EXTENSION_ALARM_REPLICATION_CURSOR_SCHEMA` 1),
  source/config/options/result/report/status interfaces and `ExtensionApprovalAlarmReplicator` with
  closed option validation (a `stream` instance, 1..16 sources with unique ids matching the origin
  pattern and http/https base URLs, optional string headers, bounded `intervalMs`, `limit`, `maxPages`,
  non-empty `cursorFile`, injectable `fetch`). Each `#pullSource` pages
  `${baseUrl}/control/extensions/lifecycle/approvals/alarms/replay?after=<cursor>&limit=<limit>` with an
  `accept: application/json` header plus source headers, validates the response envelope, calls
  `stream.ingest(events)`, persists cursors atomically through a temporary file and rename, treats a
  peer `latestSeq` below the local cursor as a reset and resumes from zero, stops on `!more` or a
  stalled cursor, records an error without advancing the cursor on failure, and keeps other sources
  running. The timer interface is unref'd and `dispose()` stops it.
- **Surface and HTTP wiring.** `ExtensionLifecycleSurfaceOptions` accepts
  `approvalAlarmSequenceLedgerFile` and `approvalAlarmReplication`, constructs the ledger before the
  stream (passing `origin: nodeId` and `sequenceAllocator`) and the replicator after it, exposes
  `approvalAlarmSequenceLedger()`, `approvalAlarmReplicator()` and `approvalAlarmFederationStatus()`
  (returning `{sequenceLedger: {file, next, allocations} | null, replicator: {sources, cursors,
  lastReport} | null}`), and disposes the replicator in `close()`. `server.ts` adds
  `ExtensionAlarmFederationOptions` (`{sequenceLedgerFile?, replication?}`) through
  `NovaServerOptions.extensionAlarmFederation` and serves `GET
  /control/extensions/lifecycle/approvals/alarms/replication` with no query keys (`503
  E_EXTENSION_LIFECYCLE_UNAVAILABLE` without lifecycle settings).
- **Tests and evidence.** `packages/node/test/extension-alarm-replication.test.ts` adds 5 real tests:
  ledger option/lock-budget validation and tamper-resistance (damaged/foreign JSON, directory and
  temp-path write failures, file parent, held-lock timeout and stale reclaim, counter exhaustion);
  four real `spawn`ed writer processes each allocating 25 sequences (1..100 unique, `next=101`, 25 per
  origin); stream origin/allocator configuration matrix, explicit origin override, shared-ledger writers
  without collisions, custom allocator, `ingest` validation/dedup/atomic conflict rejection/window
  trimming, journal persistence and follower `syncFromJournal` gap/conflict/full-window cases;
  replicator closed option validation, real paged replay with URL/header assertions, cursor JSON and
  restart resume, eight failure classes, ingest conflict, remote reset, stalled page, tolerant cursor
  file, unwritable temp paths, multi-source isolation, timer pull and dispose, and lifecycle surface
  exposure; and two live `createNovaServer` nodes over real HTTP sharing one sequence ledger and
  replicating alarms, checking the merged replay, origins, ledger snapshot, cursor file, isolation of a
  non-replicating node and the `503` without a lifecycle surface. `npm run verify` exits 0 with 1674
  tests (1673 pass, one `psql` skip, zero fail), 173/173 source files at or above 95% in every
  dimension (138 at 100%, `extension-alarm-replication.ts` and `extension-alarm-sequence.ts` four-way
  100%, `extension-alarm-stream.ts` 100/99.71/100/100, `extension-lifecycle.ts` 99.69/99.69/100/99.05,
  `server.ts` 99.32/99.32/100/98.57, `index.ts` four-way 100%), total lines 99.83%, statements 99.83%,
  functions 99.95%, branches 99.43%, `lint: 407 modules clean`, layout gate 11 packages with zero
  deviations; cost ¥0.
- **Honest remaining.** Replication is pull-based polling over the replay route (no push watch or
  event-driven peer subscription), the sequence ledger relies on POSIX advisory lock-file semantics on
  one shared filesystem (no network quorum, Raft round or fencing token), cursors are a single-writer
  best-effort file, and per-tenant quotas remain open. Structured manifest diffs, rollback/execution
  recovery and log TTL, policy templates and a SuperAdmin control plane, the D-O3 experiment coverage
  gates, real-endpoint ablations and protocol E2E matrix CI gates, the upstream 3.3.0 live Raft
  assembler, RIF entailment, public G8 leaderboards and the npm release also remain open.

## D-N6dp corrections (bounded alarm retention, journal pruning and alarm export)

- **Retention options.** `packages/node/src/http/extension-alarm-stream.ts` adds
  `DEFAULT/MIN/MAX_EXTENSION_APPROVAL_ALARM_RETENTION_MS` (86400000/1000/2592000000) and
  `EXTENSION_APPROVAL_ALARM_EXPORT_QUERY_KEYS` (`format`, `since`, `until`).
  `ExtensionApprovalAlarmJournalOptions` accepts `retentionMs` and `now` (function) with closed
  validation (`extensionApprovalAlarmJournal.retentionMs` / `.now`); the journal exposes `retentionMs`
  and `latestSeq` (highest valid sequence seen, including expired events).
- **Tolerant reads and pruning.** `read()`/`load()` hide events older than `retentionMs` while keeping
  `latestSeq`; `prune()` parses tolerantly (dropping malformed lines and duplicate sequences) and rewrites
  the retained valid events through a sibling temporary file and rename, writing an empty file when
  nothing remains; missing or unwritable paths are swallowed. Append compaction applies the same filter,
  and read failures during compaction propagate to the surrounding `append` catch that already swallows
  durability failures.
- **Stream retention.** `ExtensionApprovalAlarmStreamOptions.retentionMs` bounds the in-memory window and
  its journal (which receives the shared clock); `size`, `oldestSeq`, `replay` and `publish` evict aged
  events, a restart restores a monotonic sequence from `journal.latestSeq` even when every retained event
  expired, and `syncFromJournal()` advances the sequence over expired journal gaps while answering a
  frozen empty list. `ExtensionLifecycleSurfaceOptions.approvalAlarmRetentionMs` forwards the option and
  `server.ts` passes the 24-hour default.
- **Export surface.** `parseExtensionApprovalAlarmExportQuery` validates `format` (`csv` default or
  `ndjson`) and optional inclusive `since`/`until` safe integers (`since <= until`);
  `renderExtensionApprovalAlarmExportCsv` renders RFC 4180 CSV with a stable header,
  `renderExtensionApprovalAlarmExportNdjson` renders NDJSON, `renderExtensionApprovalAlarmExport`
  dispatches and `exportExtensionApprovalAlarmEvents` filters the retained window by event timestamp.
  `GET /control/extensions/lifecycle/approvals/alarms/export` syncs the journal first and returns a raw
  attachment (`text/csv` or `application/x-ndjson`, `content-disposition`, `x-nova-applied`); invalid
  values answer `400 E_VALIDATION_FAILED` and an unconfigured lifecycle surface answers
  `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE`. `index.ts` re-exports the constants, helpers and types.
- **Tests and evidence.** `packages/node/test/extension-alarm-retention.test.ts` adds 4 real tests for
  journal option/clock validation, missing/directory handling, tolerant reads, pruning, all-expired
  rewrite, swallowed failed rewrite and append compaction filtering; in-memory and journaled stream
  retention, surface forwarding and option refusal, restart continuity and follower gap sync; export query
  parsing, CSV quoting and NDJSON rendering with timestamp filters; and real HTTP CSV/NDJSON export with
  error matrix and 503. `npm run verify` exits 0 with 1669 tests (1668 pass, one `psql` skip, zero fail),
  171/171 source files at or above 95% in every dimension (136 at 100%, `extension-alarm-stream.ts`
  100/99.66/100/100, `extension-lifecycle.ts` 99.68/99.68/100/99.03, `server.ts` 99.32/99.32/100/98.56),
  total lines 99.83%, statements 99.83%, functions 99.95%, branches 99.43%, lint 404 modules clean and
  layout gate 11 packages with zero deviations.
- **Honest remaining.** Alarm retention is time-based and lazy in memory (expired journal lines are hidden
  immediately but physically rewritten only by `prune()` or append compaction), export reads the bounded
  in-memory window rather than the full file history, and cross-node alarm replication, multi-writer
  sequence locking, event-driven cross-process watches, subscriber cursors and tenant quotas remain open
  alongside structured manifest diffs, rollback/execution recovery, policy templates and a SuperAdmin
  control plane, the D-O3 experiment coverage gates, real-endpoint ablations and protocol E2E matrix CI
  gates, the upstream 3.3.0 live Raft assembler, RIF entailment, public G8 leaderboards and the npm release.

## D-N6do corrections (cross-process alarm journal following and subscriber type filters)

- **Journal snapshot.** `packages/node/src/http/extension-alarm-stream.ts` adds `ExtensionApprovalAlarmJournal.read()`: a
  read-only tolerant snapshot of the newest valid retained events that shares the tolerant parser with `load()` but never
  touches the append line counter. `ExtensionApprovalAlarmJournalOptions` and validation are unchanged.
- **Following.** `ExtensionApprovalAlarmStreamOptions.followIntervalMs` (integer 20..60000 ms, constants
  `DEFAULT/MIN/MAX_EXTENSION_APPROVAL_ALARM_FOLLOW_INTERVAL_MS` 1000/20/60000) requires `journalFile` and starts an
  unref'd poll timer calling `syncFromJournal()`. That method ingests only events strictly above the known sequence, keeps
  the newest `maxEvents` events, notifies subscribers with exception isolation and answers the frozen list of newly
  ingested events (empty without a journal or when nothing changed). `publish` syncs from the journal before assigning the
  next sequence so local publishes follow events written elsewhere; `dispose()` stops the timer idempotently.
- **Subscriber filters.** `subscribe(listener, options?)` validates a closed `ExtensionApprovalAlarmSubscriptionOptions`
  object: `types` must be a non-empty array of known alarm event types and narrows delivery to that subscriber only;
  omitted options accept every type as before.
- **Wiring and routes.** `ExtensionLifecycleSurfaceOptions.approvalAlarmFollowIntervalMs` forwards the follow option to the
  stream, `ExtensionLifecycleSurface.close()` disposes it, and `server.ts` passes the default 1000 ms interval when it
  constructs the lifecycle surface and calls `syncFromJournal()` before the alarm replay and SSE routes so events written
  by another process are visible without waiting for the timer. `index.ts` re-exports the constants and subscription type.
- **Tests and evidence.** `packages/node/test/extension-alarm-follow.test.ts` adds 5 real tests: journal snapshot with damaged
  lines and follow option bounds/required journal, manual follower sync with subscription validation, filters, isolation,
  bounded window, local publish catch-up and bidirectional sync, a real 20 ms timer followed by disposal, surface wiring
  plus close disposal, and real HTTP replay/`Last-Event-ID` SSE routes syncing an external journal writer. `npm run verify`
  exits 0 with 1665 tests (1664 pass, one `psql` skip, zero fail), 171/171 source files at or above 95% in every dimension
  (136 at 100%, `extension-alarm-stream.ts` 100/99.55/100/100, `extension-lifecycle.ts` 99.68/99.68/100/99.03, `server.ts`
  99.31/99.31/100/98.56), total lines 99.83%, statements 99.83%, functions 99.95%, branches 99.43%, lint 403 modules clean
  and layout gate 11 packages with zero deviations.
- **Honest remaining.** Followers still poll a local file (no OS watch or long-lived cross-process bus, no cross-node alarm
  replication), multi-writer simultaneous sequence allocation is not locked across processes, and structured manifest diffs,
  rollback/execution recovery and log TTL, policy templates and a SuperAdmin control plane, the D-O3 experiment coverage
  gates, real-endpoint ablations and protocol E2E matrix CI gates, the upstream 3.3.0 live Raft assembler, RIF entailment,
  public G8 leaderboards and the npm release remain open.

## D-N6dn corrections (durable approval-alarm journal and cursor replay)

- **Journal ledger.** `packages/node/src/http/extension-alarm-stream.ts` adds `EXTENSION_APPROVAL_ALARM_JOURNAL_FILE`
  (`extension-approval-alarms.jsonl`), `ExtensionApprovalAlarmJournalOptions` and `ExtensionApprovalAlarmJournal`: `load`
  tolerantly reads JSON Lines (missing, unreadable or directory path answer an empty window, malformed or truncated lines are
  skipped, duplicate sequences keep the last line, newest `maxEvents` valid events survive, the result is frozen and sorted
  oldest first), `append` mkdirs `0700`, appends one `0600` line and compacts to the newest `maxEvents` lines through
  `<file>.tmp-<pid>` plus rename once the file holds twice the window, and every failure path is swallowed so durability never
  blocks alarm delivery. `parseExtensionApprovalAlarmEvent` validates the closed stored event shape (known keys only, positive
  safe `seq`, non-negative safe `at`, the shared field rules, declared fields copied into a frozen object).
- **Stream continuity.** `ExtensionApprovalAlarmStreamOptions.journalFile` (non-empty string or refused with
  `ConfigError('extensionApprovalAlarmStream.journalFile')`) constructs a journal sized to the stream window; construction
  reloads the retained events, restores `#seq` from the newest restored event and exposes a `journalFile` getter (`null`
  without a journal). `publish` journals every retained event best effort before notifying subscribers.
- **Replay route.** `parseExtensionApprovalAlarmReplayQuery` accepts only `after` (default 0, non-negative safe integer) and
  `limit` (default `DEFAULT_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT` 100, 1..`MAX_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT` 1000);
  `replayExtensionApprovalAlarmPage` slices `stream.replay(after)` to `limit` and answers a frozen page
  `{events, count, after, nextAfter, earliestSeq, latestSeq, more}` (`nextAfter` stays `after` on an empty page, an `after`
  ahead of `latestSeq` answers an empty page so a client detects a reset, evicted events are skipped rather than invented).
  `extension-lifecycle.ts` adds `ExtensionLifecycleSurfaceOptions.approvalAlarmJournalFile`; `server.ts` wires
  `<dataDir>/extension-approval-alarms.jsonl` into the surface and registers
  `GET /control/extensions/lifecycle/approvals/alarms/replay` with closed query keys (`400 E_VALIDATION_FAILED` on unknown or
  invalid queries, `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE` without lifecycle settings). `index.ts` exports the new constants,
  journal, parsers, page builder and types.
- **Tests and evidence.** `packages/node/test/extension-alarm-journal.test.ts` adds 6 real tests over temporary files, a real
  HTTP server and one server restart: stored-event validation matrix, journal option validation with damaged/duplicate/overflow
  lines plus compaction and swallowed write and compaction failures, journaled stream restart with live subscribers and a
  smaller retention window, replay parser bounds and cursor pages, real HTTP replay across a restart with SSE `Last-Event-ID`
  replay and bad-query matrix, and `503` without a lifecycle surface. `npm run verify` exits 0 with 1660 tests (1659 pass, one
  `psql` skip, zero fail), 171/171 source files at or above 95% in every dimension (136 at 100%,
  `extension-alarm-stream.ts` 100/100/100/99.45, `extension-lifecycle.ts` 99.68/99.68/100/99.02, `server.ts`
  99.31/99.31/100/98.56), total lines 99.83%, statements 99.83%, functions 99.95%, branches 99.43%, lint 402 modules clean and
  layout gate 11 packages with zero deviations.
- **Honest remaining.** Cross-process live push (an outbound subscription client that follows the node SSE stream from a
  separate Workbench gateway process) and cross-node alarm forwarding stay open; so do structured manifest diffs, cross-node
  aggregation of manifest differences and approvals, policy templates and a SuperAdmin control plane, rollback/execution
  recovery and log TTL, the D-O3 experiment coverage gates, real-endpoint ablations and protocol E2E matrix CI gates, the
  upstream 3.3.0 live Raft assembler, RIF entailment, public G8 leaderboards and the npm release.

## D-N6dm corrections (archived managed freeze windows and aggregated effective release policy)

- **Archive ledger.** `packages/node/src/http/release-freeze-windows.ts` bumps the checkpoint to schema 2
  (`EXTENSION_RELEASE_FREEZE_WINDOWS_SCHEMA`) while schema 1 stays readable (`MIN_EXTENSION_RELEASE_FREEZE_WINDOWS_SCHEMA`).
  The document now carries an `archive` array bounded by `MAX_EXTENSION_RELEASE_FREEZE_WINDOW_ARCHIVE` (128, newest kept).
  `ExtensionReleaseFreezeWindowArchiveRecord` extends a window record with `archivedAt` plus optional `archivedBy` and `reason`
  (`MAX_EXTENSION_RELEASE_FREEZE_WINDOW_ARCHIVE_REASON_LENGTH` 256); `parseExtensionReleaseFreezeWindowArchiveBody` validates the
  closed metadata shape (`undefined` acts as `{}`), `readArchive` returns tolerant clones (schema 1 and malformed entries answer
  an empty archive, repeated identifiers stay as history), and `appendExtensionReleaseFreezeWindowArchive` /
  `cloneExtensionReleaseFreezeWindowArchiveRecord` are exported. `ExtensionReleaseFreezeWindowStore.update` hands callbacks
  `(windows, archive)` and accepts an optional `archive` replacement: either half may change independently and an archive-only
  change still writes atomically under the ledger lock.
- **Surface and policy aggregation.** `release-gate.ts` exports `summarizeExtensionReleaseGateRule`,
  `applyExtensionReleaseGateManagedWindows` and `summarizeExtensionReleaseGateEffectivePolicy` together with
  `ExtensionReleasePolicySources` and `ExtensionReleaseGateEffectivePolicy`. The aggregate merges the static policy, enabled
  managed freeze windows (disabled and archived windows never participate), reports `sources` counts (`policyWindows`,
  `ruleWindows`, `managedWindows`, `enabledManagedWindows`, `archivedWindows`, `rules`) and `frozenUntil` over the active policy
  and managed windows at the summary clock; rule-scoped windows remain summarized per rule. `ExtensionReleaseGateSummary` gains
  `archivedFreezeWindows` and `effectivePolicy`. `extension-upgrades.ts` keeps the runtime archive in sync with the shared
  checkpoint, lets `#effectiveGatePolicy` delegate to the shared merge helper, archives removed windows inside
  `deleteReleaseFreezeWindow(windowId, body?)` and adds `archivedReleaseFreezeWindows()` and `releasePolicy()`.
- **HTTP, observation and Workbench.** `server.ts` adds `GET /control/extensions/releases/freeze-windows/archive` and
  `GET /control/extensions/releases/policy`, and lets `DELETE /control/extensions/releases/freeze-windows/:windowId` accept the
  closed `archivedBy`/`reason` query parameters. `extension-observation.ts` deep-projects the archive and effective policy;
  `packages/extensions/workbench/src/observability.ts` adds `WorkbenchExtensionReleaseArchivedFreezeWindowObservation`,
  `WorkbenchExtensionReleasePolicySourceObservation` and `WorkbenchExtensionReleaseEffectivePolicyObservation`; `ui/app.mjs`
  renders `archive <count> (latest <id>) | effective <windows>w q<quorum> src <policy>+<rule>+<managed> frozen <duration|no>`.
- **Tests and evidence.** New tests in `release-freeze-windows.test.ts` (5 -> 8), `release-gate.test.ts` (36 -> 37) and
  `extension-releases.test.ts` (105 -> 106), plus expanded projection assertions in `extension-observation.test.ts`. Full
  `npm run verify` exits 0 with 1654 tests (1653 pass, one `psql` skip, 0 fail), 171/171 files at or above 95% on every
  dimension (136 at 100%; `release-freeze-windows.ts`, `release-gate.ts`, `observability.ts` and `index.ts` are
  100/100/100/100, `extension-observation.ts` 100/100/100/99.56, `extension-upgrades.ts` 100/100/100/99.92, `server.ts`
  99.31/99.31/100/98.55); total coverage lines 99.83%, statements 99.83%, functions 99.95%, branches 99.42%;
  `lint: 401 modules clean`, `layout-gate: 11 documented packages checked, 0 known deviations`.
- **Honest remaining.** Release freeze windows now archive deletions with bounded history and the gate reports an aggregated
  effective policy across static, rule and managed sources with HTTP, observation and Workbench exposure. Still open: a
  network-level distributed consensus and SuperAdmin control plane, rollback/execution recovery and log TTL, observation push
  buses with durable replay, structured manifest diffs, the remaining D-O3 experiment coverage gates, real-endpoint ablations
  and protocol E2E matrix CI gates, the upstream 3.3.0 live Raft assembler, RIF entailment and public G8 leaderboards, and the
  final wrap-up with the npm release.

## D-N6dl corrections (multi-writer quorum ledger for release-gate decisions)

- **Quorum module.** `packages/node/src/http/extension-ledger-quorum.ts` (re-exported from `index.ts`) adds a durable
  multi-writer quorum document beside a ledger file: `EXTENSION_LEDGER_QUORUM_SCHEMA` (1),
  `EXTENSION_LEDGER_QUORUM_SUFFIX` (`.quorum`), `MIN_EXTENSION_LEDGER_QUORUM` (2), `MAX_EXTENSION_LEDGER_QUORUM` (10),
  `MAX_EXTENSION_LEDGER_QUORUM_WRITERS` (16), `MAX_EXTENSION_LEDGER_QUORUM_PROPOSALS` (64),
  `MAX_EXTENSION_LEDGER_QUORUM_SUMMARY_PROPOSALS` (8), `DEFAULT_EXTENSION_LEDGER_QUORUM_TTL_MS` (300000),
  `MIN_EXTENSION_LEDGER_QUORUM_TTL_MS` (1000), `MAX_EXTENSION_LEDGER_QUORUM_TTL_MS` (604800000),
  `MAX_EXTENSION_LEDGER_QUORUM_PAYLOAD_LENGTH` (16384), `MAX_EXTENSION_LEDGER_QUORUM_REASON_LENGTH` (256),
  `EXTENSION_LEDGER_QUORUM_KIND_PATTERN`, `EXTENSION_LEDGER_QUORUM_WRITER_ID_PATTERN`,
  `EXTENSION_LEDGER_QUORUM_DECISIONS` (`approve`, `reject`) and `EXTENSION_LEDGER_QUORUM_PROPOSAL_STATES`
  (`pending`, `committed`, `rejected`, `expired`, `stale`). `parseExtensionLedgerQuorumOption(value, path, allowFile?)`
  validates the closed `{ writerId, quorum?, writers?, ttlMs? }` shape: `quorum` is an integer in 2..10 (default 2),
  `writers` lists 1..16 unique writer ids and must include `writerId` (default `[writerId]`), and `ttlMs` is an integer in
  1000..604800000 (default 300000); only the surface option may carry `file`. `readExtensionLedgerQuorum` tolerantly
  collapses malformed, duplicate or out-of-bounds proposals and votes into a frozen empty document while keeping the highest
  valid proposal suffix. `proposeExtensionLedgerProposal` stores
  `{ id: q-N, kind, payload, proposer, baseRevision, createdAt, expiresAt, state: pending, votes }`, records the proposer's
  approve vote, deduplicates an identical pending proposal (same proposer, kind, payload and base revision) and advances
  `nextProposal`, rejecting `nextProposal` at `Number.MAX_SAFE_INTEGER`. `voteExtensionLedgerProposal` accepts one vote per
  writer per proposal: an approve quorum first runs the optional commit hook and only then writes `committed` and bumps the
  shared `revision` (a throwing hook writes nothing so the vote can be retried; a revision at `Number.MAX_SAFE_INTEGER` fails
  before the hook), a reject quorum marks the proposal `rejected`, unknown proposal ids raise `E_NOT_FOUND`, non-pending
  proposals or duplicate votes raise 409 `E_EXTENSION_RELEASE_QUORUM_STATE`, a writer outside the roster raises the same
  state conflict, and write failures raise `E_EXTENSION_RELEASE_STORE_FAILED`. Reads and summaries normalise
  `baseRevision < revision` to `stale` and past-deadline pending proposals to `expired`; `summarizeExtensionLedgerQuorum`
  reports the newest eight proposals and omits payload and reason text. Every mutation runs under the shared cross-process
  ledger lock and is persisted atomically through a sibling temporary file (0700 directory, 0600 file).
- **Release-gate wiring, errors and routes.** `extension-upgrades.ts` accepts `quorum` in the closed release option set
  (`extensionReleases.quorum`) and `releaseGateQuorum` on `ExtensionUpgradeSurfaceOptions`; both require `releaseGate` and
  `releaseGateFile`, default the quorum file to `<gateFile>.quorum`, and the surface option may override `file`. With a
  quorum configured, `approveReleaseGate` and `rejectReleaseGate` answer 409 `E_EXTENSION_RELEASE_QUORUM_REQUIRED` so
  decisions must be proposed and voted. The instance adds `releaseQuorum()`, `proposeReleaseGateDecision(body)` (closed
  `{ approvalId, decision, decidedBy?, reason? }`, answering `E_NOT_FOUND` for unknown approvals and
  `E_EXTENSION_APPROVAL_STATE` for non-pending approvals) and `voteReleaseGateDecision(proposalId, body)` (closed
  `{ decision, reason? }`). Proposals use kind `release-gate-decision` with a JSON payload of the decision body; the commit
  hook parses that payload, re-runs the shared `#applyReleaseGateDecisionNow` path and, when the approval becomes approved,
  awaits the shared `#finishApprovedReleaseGate` freeze-window and apply flow. Voting answers `{ proposal, approval, outcome }`
  with `approval: null` unless the proposal committed. `releases().gate.quorumLedger` exposes
  `ExtensionReleaseGateQuorumSummary` (`localWriterId`, `quorum`, `writers`, `ttlMs`, `revision`, counts and proposals);
  `server.ts` forwards `extensionReleases.quorum` and serves `GET /control/extensions/releases/quorum`,
  `POST /control/extensions/releases/quorum/proposals` and
  `POST /control/extensions/releases/quorum/proposals/:proposalId/vote`, answering `{ quorum: null }` for the first two and
  404 `E_NOT_FOUND` for proposal and vote routes when no ledger is configured. `errors.ts` adds the non-retryable 409
  `E_EXTENSION_RELEASE_QUORUM_REQUIRED` and `E_EXTENSION_RELEASE_QUORUM_STATE`.
- **Observability and Workbench.** `extension-observation.ts` deep-projects the ledger as `quorumLedger`;
  `packages/extensions/workbench/src/observability.ts` adds `WorkbenchExtensionReleaseGateQuorumObservation`,
  `...ProposalObservation` and `...VoteObservation`; `ui/app.mjs` renders
  `quorum-ledger <writer> <quorum>w rev<revision> pending <n> committed <n> rejected <n> expired <n> stale <n>` (or `off`)
  in the approvals summary.

- **Tests and evidence.** New `extension-ledger-quorum.test.ts` adds 16 tests (closed option parsing and defaults; tolerant
  document reads across 30+ malformed proposal and vote variants; capacity trimming; proposal deduplication and id
  increments; input, roster, counter-exhaustion and write-failure matrix including a directory occupying the target path;
  expiry and stale normalisation; commit hook result with throwing rollback and retry; revision exhaustion refusal; reject
  quorum; summary counts, window, redaction and frozen views). `extension-releases.test.ts` grows from 101 to 105 tests
  (quorum option shapes requiring a durable gate; three-node HTTP proposal/vote/dedup flow with 409 direct decisions, two
  approved proposals applying 2.0.0, a rejected proposal, and a two-rejection vote leaving the approval pending; surface
  partial sign-offs, expired-proposal voting refusal, two commits accumulating signatures, and a tampered payload failing
  without a revision bump; 404 and null responses without a quorum ledger); `extension-observation.test.ts` asserts the deep
  projection; Workbench and release fixture objects add `quorumLedger: null`. Full `npm run verify` exits 0 with 1649 tests
  (1648 pass, one `psql` skip, 0 fail), 171/171 files at or above 95% on every dimension (136 at 100%;
  `extension-ledger-quorum.ts` 99.76/99.76/100/99.58, `extension-observation.ts` 100/100/100/99.54, `extension-upgrades.ts`
  100/100/100/99.92, `release-gate.ts`, `observability.ts` and `index.ts` are 100/100/100/100, `server.ts`
  99.3/99.3/100/98.55); total coverage lines 99.83%, statements 99.83%, functions 99.95%, branches 99.42%;
  `lint: 401 modules clean`, `layout-gate: 11 documented packages checked, 0 known deviations`; SPARQL conformance
  readings are unchanged (no SPARQL sources were touched; the suite runs in CI).

- **Honest remaining.** Multi-writer quorum commits now gate release decisions with stale/expiry normalisation, rejection
  quorums, commit-hook rollback and retry, shared revision fencing and HTTP/observation/Workbench exposure; window archiving
  and policy aggregation, a distributed ledger consensus and SuperAdmin control plane, rollback/execution recovery and log
  TTL, observation push buses with durable replay, structured manifest diffs, the D-O3 experiment coverage gates,
  real-endpoint ablations and protocol E2E matrix CI gates, the upstream 3.3.0 live Raft assembler, RIF entailment, public
  G8 leaderboards and the npm release remain open.

## D-N6dj corrections (cross-host ledger lease and release-gate sweep leader)

- **Lease module.** `packages/node/src/http/extension-ledger-lease.ts` (re-exported from `index.ts`) adds one
  time-bounded lease document beside a ledger file: `EXTENSION_LEDGER_LEASE_SCHEMA` (1),
  `EXTENSION_LEDGER_LEASE_SUFFIX` (`.lease`), `DEFAULT_EXTENSION_LEDGER_LEASE_MS` (15000),
  `MAX_EXTENSION_LEDGER_LEASE_MS` (600000), `MAX_EXTENSION_LEDGER_LEASE_HOLDER_ID_LENGTH` (128) and
  `EXTENSION_LEDGER_LEASE_HOLDER_ID_PATTERN` (`[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}`), with
  `parseExtensionLedgerLeaseHolderId`, `parseExtensionLedgerLeaseMs`, tolerant
  `parseExtensionLedgerLeaseDocument`/`readExtensionLedgerLease` and `describeExtensionLedgerLease`
  (`{ token, holder, expired, remainingMs }`). `acquireExtensionLedgerLease` takes an unheld, released or
  expired lease and advances the monotonic fencing token, answering a live foreign holder with
  `{ acquired: false, holderId, token, expiresAt, remainingMs }`; `renewExtensionLedgerLease` extends only a
  live matching holder and token (never shortening a claim when the clock steps backwards);
  `releaseExtensionLedgerLease` clears the holder while keeping the token; `withExtensionLedgerLease` runs one
  action under the lease, releases it unconditionally and throws retryable `E_NOT_LEADER` when another host
  holds it. Malformed documents degrade to an unheld lease without losing the highest valid token, and writes
  are atomic through a sibling temporary file under the shared ledger lock.
- **Release-gate sweep leader.** `ExtensionUpgradeSurface` accepts `releaseGateLease`
  (`ExtensionReleaseGateLeaseOptions`: `{ holderId, leaseMs?, file? }`, default document
  `<releaseGateFile>.lease`, requiring `releaseGate` and `releaseGateFile`), and the server accepts the closed
  `extensionReleases.lease` (`holderId`/`leaseMs` only). When configured, `#leaseReleaseGateSweep` guards the
  deadline sweep, `remindReleaseGate`, `escalateReleaseGate` and `dispatchReleaseGateWebhooks`: a node without a
  live claim acquires the lease first and returns without touching records when another host holds it; a held
  claim renews once half its lifetime remains and is dropped (with the sweep skipped) when renewal fails
  because the claim was taken over. `releases().gate.lease` reports `ExtensionReleaseGateLeaseSummary`
  (`localHolderId`, `leaseMs`, `holderId`, `token`, `expiresAt`, `remainingMs`, `expired`, `held`),
  observations project it as `WorkbenchExtensionReleaseGateLeaseObservation`, and Workbench renders
  `lease <holder|free> t<token> <remaining>`.

- **Tests and evidence.** New `extension-ledger-lease.test.ts` adds 7 tests (acquisition, takeover and token
  advance; renewal, release and stale fences; document normalization matrix; tolerant reads; option validation;
  write, lock and token-exhaustion failures; scoped lease wrapper). `extension-releases.test.ts` grows from 96
  to 100 tests (single sweep leader with handover and renewal, deadline sweep and webhook dispatch gated until
  the lease is held, lease option closed validation and derived file, server-level lease parsed over HTTP);
  `extension-observation.test.ts` asserts the lease projection; Workbench fixtures are updated. Full
  `npm run verify` exits 0 with 1608 tests (1607 pass, one `psql` skip, 0 fail), 169/169 files at or above 95%
  on every dimension (137 at 100%; `extension-ledger-lease.ts`, `extension-upgrades.ts`, `release-gate.ts`,
  `extension-observation.ts`, `observability.ts` and `index.ts` are 100/100/100/100, `server.ts`
  99.62/99.62/100/98.64), `lint: 397 modules clean`, `layout-gate: 11 documented packages checked, 0 known
  deviations`; total coverage lines 99.84%, statements 99.84%, functions 99.94%, branches 99.42%;
  SPARQL conformance readings are unchanged (no SPARQL sources were touched; the suite runs in CI).

- **Honest remaining.** Release-gate sweeps now elect one leader through a cross-host lease with fencing tokens
  and handover on expiry; a multi-writer consensus ledger with quorum-backed commits, window archiving and
  policy aggregation, built-in notification transports (email/IM/SMTP), distributed ledger consensus and a
  SuperAdmin control plane, rollback/execution recovery and log TTL, observation push buses with durable
  replay, structured manifest diffs, the D-O3 experiment coverage gates, real-endpoint ablations and protocol
  E2E matrix CI gates, the upstream 3.3.0 live Raft assembler, RIF entailment, public G8 leaderboards and the
  npm release remain open.

## D-N6di corrections (exponential redrive backoff, callback dead letters and webhook routing templates)

- **Exponential redrive policy.** `release-gate.ts` (re-exported from `index.ts`) extends the
  automatic dead-letter redrive policy with closed fields `backoffMultiplier` (integer 1..10,
  default 2) and `maxDelayMs` (integer 0..3600000, default 3600000), materialized on the resolved
  policy. New constants `DEFAULT/MAX_EXTENSION_RELEASE_GATE_DEAD_LETTER_REDRIVE_MULTIPLIER`
  (2/10), `DEFAULT_EXTENSION_RELEASE_GATE_DEAD_LETTER_REDRIVE_MAX_DELAY_MS` (3600000),
  `MAX_EXTENSION_RELEASE_GATE_ESCALATION_DEAD_LETTERS` (8),
  `MAX_EXTENSION_RELEASE_GATE_WEBHOOK_TEMPLATE_LENGTH` (1024) and
  `EXTENSION_RELEASE_GATE_WEBHOOK_TEMPLATE_PLACEHOLDERS` are exported.
  `extensionReleaseGateRedriveDelay(policy, spentRedrives)` returns
  `delayMs * backoffMultiplier ** spentRedrives` clamped to `maxDelayMs` by iterative
  multiplication, keeping every allowed budget exact and overflow-free; webhook dead-letter redrive
  scheduling uses it, and `releases().gate.deadLetterRedrive` reports the full policy.
- **Reminder and escalation callback dead letters.** Records add `reminderDeadLetter`
  (`{ attempts, failedAt, nextRedriveAt? }`), `escalationDeadLetters` (ascending unique levels),
  `reminderRedrives` and `escalationRedrives` (`ExtensionReleaseGateReminderDeadLetter`,
  `ExtensionReleaseGateEscalationDeadLetter`). When a reminder or escalation callback exhausts
  `releaseGateRetry`, the failure parks as a dead letter (with `nextRedriveAt` only when a redrive
  policy exists, budget remains and the instant lies before `expiresAt`). At the start of each
  reminder and escalation sweep, `#redriveDueCallbackDeadLetters` clears due reminder dead letters
  together with the exhausted retry and increments `reminderRedrives`; for due escalation levels it
  removes those letters, drops the retry when it targets a due level, increments
  `escalationRedrives` by the number of due levels and keeps not-yet-due letters. A successful
  reminder delivery clears `reminderRetry` and `reminderDeadLetter`; a successful escalation
  delivery at `reached` removes dead letters and the retry at or below `reached`. `parseGateRecord`
  accepts the new fields only when consistent: attempts within retry bounds, `failedAt` in
  `[requestedAt, expiresAt]`, `nextRedriveAt` at or after `failedAt` and within the deadline,
  escalation levels above `escalatedLevel`, redrive budgets respected, and any active retry
  matching a parked letter without `nextAttemptAt`.
- **Selective webhook routing and broadcast templates.** `extension-upgrades.ts` accepts webhook
  recipients as bare callbacks or descriptors `{ id?, callback, when?, template? }`
  (`ExtensionReleaseGateWebhookRecipientOptions`, `ExtensionReleaseGateWebhookRecipientInput`,
  `ExtensionReleaseGateWebhookInput`, `ResolvedExtensionReleaseGateWebhookRecipient`).
  `parseExtensionReleaseGateWebhookRecipients(value, path)` validates up to 8 recipients, assigns
  `recipient-<index>` to bare callbacks, validates ids against
  `[A-Za-z0-9][A-Za-z0-9._:-]{0,63}` rejecting duplicates, compiles `when` with
  `parseReleaseGateCondition` and validates `template` with
  `parseExtensionReleaseGateWebhookTemplate` (non-empty, at most 1024 characters, only closed
  placeholders `approvalId`, `slotId`, `action`, `fromVersion`, `fromEntry`, `toVersion`, `toEntry`,
  `requestedAt`, `expiresAt`, `quorum`, `signoffs`; unknown or malformed placeholders fail). At
  dispatch time each recipient route is evaluated over the record facts: only matching recipients
  receive the payload, a record with no matching recipient is marked `webhookAt` without delivery,
  and deliveries receive `delivery.recipientId` plus the rendered `delivery.message`
  (`renderExtensionReleaseGateWebhookTemplate`, `null` facts render as an empty string).
  `releases().gate.webhooks` reports `{ id, when?, template? }` per recipient; observations and
  Workbench render the backoff policy, broadcast ids and callback dead letters.

- **Tests and evidence.** `release-gate.test.ts` grows from 33 to 36 tests (backoff policy closed
  validation and `extensionReleaseGateRedriveDelay` sequence, ceiling, zero and boundary matrix;
  template validation and closed rendering; callback dead-letter parsing, cloning and malformed
  matrix including non-object letters); `extension-releases.test.ts` grows from 86 to 96 tests
  (exponential webhook redrive with ceiling and summary reporting; selective routing, template
  messages and unmatched-record completion; recipient descriptor closed validation; reminder
  dead-letter parking, redrive and clearing on delivery; escalation dead-letter parking, redrive
  and clearing when a higher level delivers; escalation clearing without a redrive policy;
  callback redrive skipping terminal, expired and not-yet-due records; routing completion
  tolerating a record pruned mid-dispatch); `extension-observation.test.ts` grows from 11 to 12
  tests (callback dead letters, redrive backoff and webhook routing projection); Workbench
  observability fixtures are updated. Full `npm run verify` exits 0 with 1597 tests (1596 pass,
  one `psql` skip, 0 fail), 168/168 files at or above 95% on every dimension (136 at 100%;
  `release-gate.ts`, `extension-observation.ts`, `observability.ts` and `index.ts` are
  100/100/100/100, `extension-upgrades.ts` 100/100/100/100, `server.ts`
  99.62/99.62/100/98.64), `lint: 395 modules clean`, `layout-gate: 11 documented packages
  checked, 0 known deviations`; `npm run verify:sparql` exits 0 with unchanged readings.

- **Honest remaining.** Exponential redrive backoff, reminder/escalation callback dead letters and
  bounded automatic redrive, selective webhook routing and broadcast templates are now covered for
  release approval notifications; cross-host lease/consensus ledgers, window archiving and policy
  aggregation, built-in notification transports (email/IM/SMTP), distributed ledger consensus and a
  SuperAdmin control plane, the D-O3 experiment coverage gates, Workbench/AI endpoint ablations and
  the npm release remain open.

## D-N6dh corrections (signing key expiry, revocation audit and timestamp tolerance)

- **Key expiry and verification policy.** `release-gate.ts` (re-exported from `index.ts`) adds
  `DEFAULT_EXTENSION_RELEASE_GATE_SIGNATURE_TOLERANCE_MS` (300000),
  `MAX_EXTENSION_RELEASE_GATE_SIGNATURE_TOLERANCE_MS` (3600000),
  `MAX_EXTENSION_RELEASE_GATE_SIGNING_REVOCATIONS` (32),
  `MAX_EXTENSION_RELEASE_GATE_SIGNING_REVOCATION_REASON_LENGTH` (256),
  `ExtensionReleaseGateSigningKeyStatus`, `ExtensionReleaseGateSigningKeySummary`,
  `ExtensionReleaseSigningKeyRevocation`, `ExtensionReleaseGateSignatureRejectionReason`,
  `ExtensionReleaseGateSignatureVerification`, `ExtensionReleaseGateWebhookVerificationInput` and
  `ExtensionReleaseGateSignatureToleranceOption`. Webhook signing key inputs and keys accept optional
  integer `expiresAt` epoch ms as a closed field (invalid values fail `ConfigError` at `...expiresAt`).
  `parseExtensionReleaseGateSignatureTolerancePolicy(value, path)` validates a number, a closed
  `{ toleranceMs? }` object or `null`/`undefined` (default 300000 ms).
  `selectExtensionReleaseGateSigningKey(signing, now, revokedKeyIds?)` returns the first key that is
  neither revoked nor expired; `summarizeExtensionReleaseGateSigningKeys` reports `active`, `standby`,
  `expired` or `revoked` per key with `expiresAt`; `verifyExtensionReleaseGateWebhook` checks
  algorithm, timestamp shape, key lookup, revocation, expiry, future/stale clock skew against the
  tolerance and finally the constant-time HMAC, returning `{ ok, reason }`.
- **Shared revocation ledger and surface wiring.** New `release-signing-keys.ts` provides
  `EXTENSION_RELEASE_SIGNING_REVOCATIONS_FILE` (`extension-release-signing-revocations.json`), schema 1,
  manifest-scoped, up to 32 oldest-first records, tolerant reads, atomic writes under the cross-process
  ledger lock and `parseExtensionReleaseSigningKeyRevocationBody` (closed `{ keyId, reason? }`).
  `ExtensionUpgradeSurfaceOptions` adds `releaseSigningRevocationsFile` and
  `releaseGateSignatureTolerance`; `ExtensionReleaseOptions` adds `signatureTolerance`. The surface
  exposes `releaseSigningKeys()` and idempotent permanent `revokeReleaseSigningKey(body)` (`E_NOT_FOUND`
  for unknown keys or absent signing/gate, `E_VALIDATION_FAILED` at the revocation cap), signs with the
  first usable key at dispatch time, refuses delivery when signing is configured but no key is usable,
  and reports `gate.signingKeys`, `gate.signingRevocations` and `gate.signatureToleranceMs`.
  `server.ts` passes the dataDir ledger file and options and registers
  `GET /control/extensions/releases/signing-keys` and `POST /control/extensions/releases/signing-keys/revoke`.
  Observations project all three gate fields (workbench observability types extended) and Workbench
  renders `keys <id:status@expiry>`, `revoked ...` and `tolerance ...`.
- **Tests and evidence.** `release-signing-keys.test.ts` adds 5 tests (body parser, cloning, store
  option and lock-budget validation, tolerant read and capacity trimming, atomic locked update and
  write-failure reporting); `release-gate.test.ts` grows from 31 to 33 tests (key expiry parsing,
  selection, lifecycle summaries, full verification rejection matrix with tolerance boundaries and
  tolerance policy validation); `extension-releases.test.ts` grows from 82 to 86 tests (expiry fallback
  and all-unusable refusal, shared cross-node revocation ledger with standby fallback and idempotency,
  error and capacity matrices, option validation and HTTP signing-key routes); `extension-observation.test.ts`
  asserts the new projections. Full `npm run verify` exits 0 with 1583 tests (1582 pass, one `psql`
  skip, 0 fail), 168/168 files at or above 95% on every dimension (136 at 100%; `release-gate.ts`,
  `release-signing-keys.ts`, `extension-upgrades.ts`, `extension-observation.ts`, `observability.ts`
  and `index.ts` are 100/100/100/100, `server.ts` 99.62/99.62/100/98.64), `lint: 395 modules clean`,
  `layout-gate: 11 documented packages checked, 0 known deviations`; `npm run verify:sparql` exits 0
  with unchanged readings.
- **Honest remaining.** Signing key expiry, shared revocation audit and timestamp tolerance are now
  covered for outbound release approval webhooks; reminder/escalation callback dead letters and bounded
  automatic redrive, exponential redrive intervals, selective routing and broadcast templates,
  cross-host consensus, the D-O3 experiment coverage gates, Workbench/AI endpoint ablations and the npm
  release remain open.

## D-N6df corrections (webhook signing keys, dead-letter queue and replay)

- **Signing keys and signatures.** `release-gate.ts` (re-exported from `index.ts`) adds
  `MAX_EXTENSION_RELEASE_GATE_SIGNING_KEYS` (8), `MAX_EXTENSION_RELEASE_GATE_SIGNING_KEY_ID_LENGTH` (64),
  `MAX_EXTENSION_RELEASE_GATE_SIGNING_SECRET_LENGTH` (256), `DEFAULT_EXTENSION_RELEASE_GATE_SIGNING_KEY_ID`
  (`default`), `MAX_EXTENSION_RELEASE_GATE_DEAD_LETTERS` (8), `parseExtensionReleaseGateWebhookSigning(value, path)`
  (bare secret, `{ id?, secret }`, or a 1..8 rotation list; ids match `[A-Za-z0-9][A-Za-z0-9._:-]{0,63}`, secrets are
  non-empty at most 256 characters, ids are distinct, the first key is active, and the result is frozen),
  `signExtensionReleaseGateWebhook(secret, timestamp, payload)` (hex HMAC-SHA256 of
  `${timestamp}.${JSON.stringify(payload)}`) and `verifyExtensionReleaseGateWebhookSignature(...)` (constant-time
  comparison over SHA-256 digests of the hex strings). `ExtensionUpgradeSurfaceOptions.releaseGateWebhookSigning` and
  `ExtensionReleaseOptions.webhookSigning` (parsed to a normalized key list) configure the surface; webhook callbacks
  receive `(webhook, delivery)` where `delivery` is `ExtensionReleaseGateWebhookDeliveryContext`
  `{ recipient, attempt, signature? }` with `{ algorithm: 'hmac-sha256', keyId, timestamp, signature }` recomputed
  for the active key at each attempt instant when signing is configured and absent otherwise.
  `releases().gate.webhookSigning` exposes `{ activeKeyId, keyIds }` without secret material; observations project
  it and approval `webhookDeadLetters`, and Workbench renders `signing <activeKeyId> (N keys)` and
  `[dead letters ...]`.
- **Dead letters and replay.** `ExtensionReleaseGateRecord` gains validated `webhookDeadLetters`
  (`{ recipient, attempts, failedAt }`, ordered, at most 8, each required to match an exhausted undelivered
  `webhookDeliveries` entry with the same attempts and no `nextAttemptAt`/`deliveredAt`), cloned and persisted.
  When a webhook failure pushes attempts to `retry.maxAttempts`, the recipient is parked in `webhookDeadLetters`;
  dispatch treats an `attempts: 0` delivery entry (the replay reset state) as due and keeps skipping exhausted
  entries. `ExtensionUpgradeSurface.replayReleaseGateDeadLetter(approvalId, body)` validates `{ recipient }` (integer
  in 0..7) through `parseExtensionReleaseGateDeadLetterReplayBody`, resets that recipient to `attempts: 0`, removes
  its dead letter and immediately dispatches, returning `{ approval, delivered }`; malformed bodies raise
  `E_VALIDATION_FAILED` and unknown, non-pending, non-dead-lettered or concurrently pruned approvals raise
  `E_NOT_FOUND`. `server.ts` adds `POST /control/extensions/releases/approvals/{approvalId}/dead-letters/replay`,
  rejecting query keys and returning `approval`, `delivered` and refreshed `releases`.
- **Tests and evidence.** `release-gate.test.ts` grows from 27 to 29 tests (signing option closed shape and
  sign/verify matrix; dead-letter parse/clone matrix and replay-body validation); `extension-releases.test.ts`
  grows from 72 to 78 tests (active-key signatures across retry attempts, bare-secret default and unsigned delivery
  context, two-recipient dead-letter parking and replay progress, replay validation and non-pending records,
  prune-during-dispatch handling and the HTTP replay route with signed server delivery); `extension-observation.test.ts`
  grows from 10 to 11 tests (signing and dead-letter projection). Full `npm run verify` exits 0 with 1566 tests
  (1565 pass, one `psql` skip, 0 fail), 167/167 files at or above 95% on every dimension (135 at 100%;
  `release-gate.ts`, `extension-upgrades.ts`, `extension-observation.ts`, `observability.ts` and `index.ts` are
  100/100/100/100, `server.ts` 99.61/99.61/100/98.63), `lint: 393 modules clean`,
  `layout-gate: 11 documented packages checked, 0 known deviations`; `npm run verify:sparql` exits 0 with unchanged
  readings. Honest remaining: signing keys rotate but have no expiry or audit trail, dead letters cover outbound
  webhooks only (not reminder or escalation callbacks), replay is operator-triggered with no scheduled redrive, and
  selective routing and broadcast templates, cross-host consensus, the D-O3 experiment coverage gates,
  Workbench/AI endpoint ablations and the npm release remain open.

## D-N6de corrections (managed release freeze windows, broadcasts and delivery retries)

- **Module and limits.** New `packages/node/src/http/release-freeze-windows.ts` (re-exported from `index.ts`)
  defines `EXTENSION_RELEASE_FREEZE_WINDOWS_FILE` (`extension-release-freeze-windows.json`),
  `EXTENSION_RELEASE_FREEZE_WINDOWS_SCHEMA` (1), `MAX_EXTENSION_RELEASE_FREEZE_WINDOWS` (64),
  `MAX_EXTENSION_RELEASE_FREEZE_WINDOW_ID_LENGTH` (64), the lock budget defaults/maxima, the
  `ExtensionReleaseFreezeWindowRecord`/`Document`/`StoreOptions`/`StoreUpdate`/create-body/toggle-body types,
  `cloneExtensionReleaseFreezeWindowRecord`, `parseExtensionReleaseFreezeWindowCreateBody`,
  `parseExtensionReleaseFreezeWindowToggleBody` and `ExtensionReleaseFreezeWindowStore`. Identifiers match
  `^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$`, labels are non-empty at most 128 characters and actors at most 64. The store
  validates `lockTimeoutMs`/`lockStaleMs` through the shared ledger budget parser, reads tolerantly (missing,
  malformed, foreign or wrong-schema checkpoints answer `[]`; malformed or duplicate records are skipped and the
  newest 64 kept), writes atomically through pid-and-sequence temporary files, and exposes
  `update<T>(manifest, mutate)` under `withExtensionLedgerLock` whose write failure raises the retryable
  `E_EXTENSION_RELEASE_STORE_FAILED` with `file`/`manifest` context. `errors.ts` gains
  `E_EXTENSION_RELEASE_FREEZE_WINDOW_EXISTS` (HTTP 409, non-retryable).
- **Managed windows and control routes.** `ExtensionUpgradeSurface` accepts `releaseFreezeWindowsFile` and exposes
  `managedReleaseFreezeWindows()`, `createReleaseFreezeWindow(body)`, `setReleaseFreezeWindowEnabled(windowId, body)`
  and `deleteReleaseFreezeWindow(windowId)`; a surface without an approval gate answers `[]` on list and
  `E_NOT_FOUND` on mutations. Created windows start enabled with `createdAt` and optional `label`/`createdBy`;
  toggles replace `enabled` and record `updatedAt`/`updatedBy` while preserving the definition and `createdAt`;
  duplicates raise `E_EXTENSION_RELEASE_FREEZE_WINDOW_EXISTS`, the 65th window raises `E_VALIDATION_FAILED`, and
  unknown ids raise `E_NOT_FOUND`. `server.ts` adds `GET`/`POST /control/extensions/releases/freeze-windows` and
  `PATCH`/`DELETE /control/extensions/releases/freeze-windows/{windowId}` (query keys rejected, write responses carry
  `freezeWindow` plus refreshed `releases`) and wires `releaseFreezeWindowsFile` plus `releaseGateRetry` from
  `extensionReleases`. Enabled managed windows merge into the effective gate policy alongside static and rule
  windows, so evaluation and approval complete as frozen (deferring application while the record becomes or stays
  `approved`); sign-offs are never blocked and disabling/deleting the window lets the next refresh apply. The
  summary exposes `retry` and `managedFreezeWindows`, observations project both with `null`-normalized optionals,
  and Workbench renders `managed freeze ... | retry ...` in the release approvals panel.
- **Retry state and backoff.** `release-gate.ts` adds `ExtensionReleaseGateRetryPolicy` (optional `maxAttempts` and
  `backoffMs`), `ResolvedExtensionReleaseGateRetryPolicy`, `parseExtensionReleaseGateRetryPolicy` (defaults 3 and
  1000, integers within 1..10 and 0..3600000, closed key set) and exported default/max constants, and extends
  `ExtensionReleaseGateRecord` with `reminderRetry`, `escalationRetry` and `webhookDeliveries`; validation rejects
  malformed/out-of-range attempts, instants before `requestedAt`, delivered instants past `expiresAt`, both
  next-attempt and delivered instants, duplicate recipients, retry state without a deadline, reminder retry with a
  delivered reminder and escalation retry at or below the delivered level. All three fields are cloned and
  persisted. Failed reminder, escalation and webhook attempts store attempts and next-attempt instants computed as
  `min(backoffMs * 2^(attempts-1), 3600000)`; sweeps skip attempts not yet due or exhausted, successful deliveries
  clear retry state, and a higher escalation level resets attempt accounting for the new level.
- **Recipient broadcast and token rotation.** `releaseGateWebhook`/`extensionReleases.webhook` accepts one callback
  or an ordered list of 1..8 callbacks (`MAX_EXTENSION_RELEASE_GATE_WEBHOOK_RECIPIENTS`); dispatch tracks each
  recipient independently in `webhookDeliveries`, skips recipients already delivered, retries failing recipients on
  their own schedule, and records `webhookAt` only once every recipient accepted (single-recipient records retain
  the previous shape). `releaseGateCallbackToken`/`extensionReleases.callbackToken` accepts one token or 1..8
  distinct non-empty tokens of at most 256 characters (`MAX_EXTENSION_RELEASE_GATE_CALLBACK_TOKENS`); callback
  authentication compares every configured token in constant time and accepts any match, rejecting duplicates and
  malformed lists with `ConfigError`.
- **Tests and evidence.** New `release-freeze-windows.test.ts` (5 tests, 100/100/100/100) covers body parser closed
  shapes, cloning, store option/lock validation, tolerant reads with a malformed-record matrix and 64-window
  retention, and atomic update/write failures; `release-gate.test.ts` grows from 24 to 27 tests (retry budget
  parser, freeze window cloning variants, retry/webhook delivery record parsing and persistence);
  `extension-releases.test.ts` grows from 60 to 72 tests (option validation for broadcasts/token lists/retries,
  bounded in-memory windows, shared persisted windows deferring application until disabled, HTTP freeze routes,
  reminder/escalation exhaustion, escalation level reset, multi-recipient webhook progress/exhaustion, callback
  rotation, polling timer without TTL, pruned-record delivery failures and concurrent webhook progress races);
  `extension-observation.test.ts` adds retry and managed-window projection coverage. Full `npm run verify` exits 0
  with 1557 tests (1556 pass, one `psql` skip, 0 fail), 167/167 files at or above 95% on every dimension (135 at
  100%; `release-freeze-windows.ts`, `release-gate.ts`, `extension-upgrades.ts`, `extension-observation.ts`,
  `errors.ts` and `index.ts` are all 100/100/100/100), `lint: 393 modules clean` and
  `layout-gate: 11 documented packages checked, 0 known deviations`; `npm run verify:sparql` exits 0 with unchanged
  readings. Honest remaining: the freeze-window lock serialises writers on one shared filesystem only (no consensus
  lease across independent hosts), managed windows are capped at 64 with no archive, reminder/escalation/webhook
  transports remain caller-supplied callbacks, callback token rotation has no expiry or audit trail, and the D-O3
  experiment coverage gates, Workbench/AI endpoint ablations and npm release remain open.

## D-N6dd corrections (shared release approval and declaration ledgers)

- **Store locking.** `ExtensionReleaseGateStore` and `ExtensionReleaseHistoryStore` reuse
  `withExtensionLedgerLock` from `extension-ledger-lock.ts` with validated `lockTimeoutMs` (default 2000, 1..60000)
  and `lockStaleMs` (default 10000, 1..600000) budgets, exported `DEFAULT_*`/`MAX_*` constants, and an
  `update<T>(manifest, mutate)` locked read-modify-write: the callback inspects the newest shared state and returns
  `null` records/declarations to skip writing or a replacement list to replace the checkpoint atomically. Lock
  acquisition failure and failed writes surface the retryable `E_EXTENSION_RELEASE_STORE_FAILED` (HTTP 500) from
  `errors.ts` instead of silently dropping a mutation. Atomic temporary files are suffixed with
  `.${process.pid}.${sequence}.tmp`, so concurrent processes never share a temporary path, and a failed write
  removes its temporary file and releases the lock.
- **Shared declaration history.** `ExtensionReleaseHistoryEntry` gains optional `textDigest` (SHA-256 hex of the
  manifest text, non-empty, at most 64 characters; parsed and cloned). With a shared history store,
  `observeReleaseDeclaration` performs a locked update: an entry whose digest matches the observed text means the
  text was already accepted (no append, original `acceptedAt` kept, `previous` taken from the preceding stored
  entry); a different digest appends a new declaration even when the declarations are semantically identical; and a
  legacy entry without a digest is reconciled once on a node's first observation (`current === null` or
  `current.text === null`) when its slot declarations match. `syncReleaseJournal` refreshes the node's in-memory
  journal, `current`/`previous` and the newest-first history view from the shared ledger during `releases()` and
  each gate evaluation; the in-memory path keeps the 32-entry capped history without a store.
- **Gate transactions and pruning tolerance.** All gate mutations --- evaluation, completion after apply, approval
  and rejection, reminder and escalation delivery, outbound webhook dispatch and the expiry sweep --- run through
  `#gateTransaction`, which executes under the store lock, replaces `gate.records` with a fresh read and writes the
  replacement atomically (or leaves the checkpoint untouched when the callback returns `null`). Record lookup uses
  the fresh records, so a record pruned or transformed by another node yields a no-op completion, a safe
  `E_EXTENSION_RELEASE_APPROVAL_EXPIRED` answer or a skipped sweep callback instead of overwriting the other node's
  ledger. `releases()` reloads the shared declaration history and gate ledger before building its view.
- **Tests and evidence.** `release-gate.test.ts` grows from 23 to 24 tests (lock-budget validation, skipped write,
  locked append, fresh-lock timeout mapped to `E_EXTENSION_RELEASE_STORE_FAILED`, stale-lock reclamation and failed
  replacement rollback with no leftover `.tmp`/`.lock`); `extension-releases.test.ts` grows from 54 to 60 tests
  (history store `update` lock/digest/rollback, two-node shared approvals and declaration history through one
  checkpoint pair, record pruned during approval application, pruned records in reminder/escalation/webhook sweeps,
  rule-scoped freeze-window option round-trip and in-memory history trimming). Full `npm run verify` exits 0 with
  1536 tests (1535 pass, one `psql` skip, 0 fail), 166/166 files at or above 95% on every dimension (134 at 100
  percent; `release-gate.ts`, `release-history.ts`, `extension-upgrades.ts`, `errors.ts` and `index.ts` are all
  100/100/100/100), `lint: 391 modules clean` and `layout-gate: 11 documented packages checked, 0 known
  deviations`; `npm run verify:sparql` exits 0 with unchanged readings. Honest remaining: the file lock serialises
  writers on one shared filesystem only (no consensus or lease across independent hosts), declaration history
  still has no rotation beyond the 32-entry cap, and the D-O3 experiment coverage gates, endpoint ablations and
  npm release remain open.

## D-N6dc corrections (release gate rule condition expressions)

- **Module and limits.** New `packages/node/src/http/release-gate-condition.ts` (re-exported from `index.ts`) defines
  `MAX_RELEASE_GATE_CONDITION_LENGTH` (512), `MAX_RELEASE_GATE_CONDITION_TOKENS` (128),
  `MAX_RELEASE_GATE_CONDITION_LIST_ITEMS` (32), the closed fact list `RELEASE_GATE_CONDITION_FACTS` (`action`,
  `slot`, `version`, `fromVersion`, `entry`, `fromEntry`, `major`, `fromMajor`, `majorDelta`), the method list
  `RELEASE_GATE_CONDITION_METHODS` (`startsWith`, `endsWith`, `contains`), `parseReleaseGateCondition` and
  `evaluateReleaseGateCondition` plus their types.
- **Grammar and static types.** A hand-written lexer and recursive-descent parser accept string, number, boolean,
  `null` and list literals, facts, string methods, unary `!`/`-`, `*`/`/`/`%`, `+`/`-`, comparisons, `in`, `&&` and
  `||` with parentheses. Every parse step computes a static type (`string`, `number`, `bool`, `null`,
  `string-list`, `number-list` with a nullability flag) and rejects unknown identifiers, unsupported methods,
  incommensurate comparisons, non-number arithmetic, non-boolean logical operands and non-list `in` right sides with
  `ConfigError` at the supplied path; the top-level expression must be boolean. The compiled node tree and source are
  frozen; no `eval`, `Function` or regular expression is used, and evaluation is total.
- **Evaluation semantics.** `null` propagates through arithmetic, unary operators and string methods; ordering
  comparisons with `null` answer `false`; equality treats `null` only as equal to `null`; `&&`/`||`/`!` read a
  non-`true` operand as false; `in` with a `null` left side is false. `evaluateReleaseGateCondition` returns `true`
  only when the expression yields exactly `true`.
- **Integration.** `ExtensionReleaseGateRule` accepts optional `condition` (joined to `RULE_KEYS`, counted as a
  constraining predicate so a condition-only rule is valid); `ResolvedExtensionReleaseGateRule.condition` carries
  the compiled condition. `releaseGateConditionFacts` derives the facts (`major`/`fromMajor` from strict semantic
  versions, `majorDelta` when both are semantic, otherwise `null`) and `releaseGateRuleMatches` requires a matching
  condition alongside the other predicates, so condition rules share gating, quorum, TTL, rule-scoped freeze windows
  and record-level freeze resolution. `parseExtensionReleaseOptions` re-serializes rules with the condition source
  so the surface re-validates the same text. The summary uses `ExtensionReleaseGateRuleSummary` with
  `condition?: string`, observations project `condition` as `string | null`, and `ui/app.mjs` appends
  `when <condition>` when present.
- **Tests and evidence.** New `release-gate-condition.test.ts` (4 tests, 100/100/100/100) covers compilation,
  every operator and method, null propagation, escapes, and a comprehensive malformed-source and lexical error
  matrix including the token and list limits. `release-gate.test.ts` (23 tests) adds `releaseGateConditionFacts`
  for semantic, added and non-semantic versions plus condition-driven gating, quorum, TTL, rule freeze windows and
  record freeze; `extension-releases.test.ts` (54 tests) adds an option-parser round-trip and an end-to-end manifest
  where the condition gates only the matching `ai` upgrade at quorum 2 while `monitor` upgrades. Full `npm run
  verify` exits 0 with 1529 tests (1528 pass, one `psql` skip, 0 fail), 166/166 files at or above 95% on every
  dimension (133 at 100 percent; `release-gate-condition.ts`, `release-gate.ts`, `extension-upgrades.ts`,
  `extension-observation.ts`, `index.ts` and `observability.ts` are all 100/100/100/100), `lint: 391 modules clean`
  and `layout-gate: 11 documented packages checked, 0 known deviations`; `npm run verify:sparql` exits 0 with
  unchanged readings. Honest remaining: full policy expressions remain a bounded subset (no ternary, `size`,
  regular expressions, host functions or cross-node evaluation), cross-node aggregation of manifest differences and
  release approvals, durable histogram aggregation across nodes, cross-process observation push/forwarding,
  rolling-upgrade batch recomputation from dependency order and health probes, auto-recovery backoff and cross-node
  coordination, the distributed consensus ledger, the D-O3 experiment coverage gates, Workbench/AI endpoint
  ablations and the npm release.

## D-N6db corrections (PromQL classic histogram quantile)

- **Function registry and signature.** `promql.ts` appends `histogram_quantile` to `PROMQL_FUNCTIONS` (64
  functions); `functionSignature` requires exactly two arguments `(scalar, instant vector)` so the parser reuses
  the standard arity and type diagnostics, and `isScalarReturningFunction` stays unchanged because the result is a
  vector.
- **Bucket parsing and grouping.** `promql-eval.ts` adds `PromqlHistogramBucket`, `parseHistogramBucketBound` and
  `histogramBucketQuantile`. `parseHistogramBucketBound` accepts strict decimal literals (optional sign, digits
  with optional fraction or leading dot, optional exponent) and the Go infinity spellings `+Inf`, `Inf`,
  `+Infinity`, `Infinity`, `-Inf` and `-Infinity`; every other value returns `null`. `evalHistogramQuantile` reads
  the `le` label, skips samples with a missing or `null` bound, groups the rest by every label except `__name__`
  and `le` (keyed by `labelsKey`) and emits one sample per group with only the grouping labels, sorted by
  `sortInstantSamples`. Samples without `le` (for example `_sum`, `_count` or unrelated series) never contribute.
- **Quantile algorithm and edges.** For one group `histogramBucketQuantile` returns NaN for a NaN quantile, `-Inf`
  for `quantile < 0`, `+Inf` for `quantile > 1`, NaN for empty buckets, NaN when any upper bound is NaN or any
  count is non-finite, NaN without a `+Inf` bucket and NaN with only a `+Inf` bucket. It sorts ascending, coalesces
  duplicate upper bounds by summing counts, forces counts monotonic with a running maximum, computes
  `observations` from the `+Inf` bucket (NaN when `<= 0`) and `rank = quantile * observations`. A rank above every
  finite bucket returns the highest finite bound; otherwise the search finds the first bucket with
  `count >= rank`. A first bucket whose upper bound is `<= 0` returns that bound directly; otherwise the result is
  `start + (end - start) * ((rank - previousCount) / (count - previousCount))` with `start = 0` and
  `previousCount = 0` for the first bucket. A zero-width containing bucket yields NaN for the zero-rank case.
- **Tests and evidence.** `promql-functions.test.ts` adds 2 tests (hand-checked p50/p95/p100/p0/p30/p55
  interpolation, non-monotonic and duplicate buckets, negative first bound, unnamed buckets, missing `+Inf`, zero
  observations, NaN and infinite counts, zero-width first bucket, multi-label grouping, malformed `le` matrix,
  quantile edges and pure-function guards) and `promql.test.ts` updates the catalogue assertion to 64 functions
  with arity/type rejection cases. Full `npm run verify` exits 0 with 1523 tests (1522 pass, one `psql` skip, 0
  fail), 165/165 files at or above 95% on every dimension (133 at 100 percent; `promql.ts` and `promql-eval.ts`
  are 100/100/100/100), `lint: 389 modules clean` and `layout-gate: 11 documented packages checked, 0 known
  deviations`; `npm run verify:sparql` exits 0 with unchanged readings. Honest remaining: native histogram
  persistence (`histograms` on Remote-Write 2.0, `histogram_count`/`histogram_sum`/`histogram_fraction`),
  cross-node histogram aggregation, general policy expressions (Rego/CEL style), cross-node aggregation of
  manifest differences and release approvals, cross-process observation push/forwarding, rolling-upgrade batch
  recomputation, auto-recovery backoff and cross-node coordination, the distributed consensus ledger, the D-O3
  experiment coverage gates, Workbench/AI endpoint ablations and the npm release.

## D-N6da corrections (release gate rule entry path patterns)

- **Rule fields and validation.** `ExtensionReleaseGateRule` accepts `entryPatterns` and `fromEntryPatterns`
  (both joined `RULE_KEYS`); each is a non-empty array of at most `MAX_EXTENSION_RELEASE_GATE_ENTRY_PATTERNS` (16)
  patterns, each a non-empty string of at most 256 characters without surrounding whitespace, control characters or
  duplicates, refused with `ConfigError` at `rules[i].entryPatterns[j]` / `rules[i].fromEntryPatterns[j]`. A rule
  may now be constrained by path patterns alone, and a rule with none of actions, slots, major bounds or patterns
  is refused with the updated message naming `entryPatterns` and `fromEntryPatterns`.
- **Bounded glob semantics.** `matchEntryGlob` compiles a pattern into literal, `?`, `*`, `**` and `**/` tokens
  and runs a finite-state walk over UTF-16 code units with epsilon closure, so matching is linear and free of
  regular-expression backtracking. `*` and `?` stay inside a path segment, `**` crosses slashes, a `**/` token
  matches zero or more whole segments (`a/**/b` matches both `a/b` and `a/x/y/b` but not `a/xb`) and all other
  characters are literal. Any listed pattern may match; an empty or absent target entry never satisfies
  `entryPatterns`; a `null` previous entry (added changes) never satisfies `fromEntryPatterns`; both predicates on
  one rule are conjunctive.
- **Decision, TTL, quorum and freeze parity.** `releaseGateRuleMatches` takes the target entry and evaluates the
  path predicates with every other predicate, so path-matched rules widen gating, raise `quorum`, shorten `ttlMs`
  and scope `freezeWindows` identically. `extensionReleaseGateRecordFrozenUntil` accepts an optional `toEntry` on
  the record and passes it through, so record-level freeze resolution sees the same target path.
- **Summary, observation and Workbench.** The `releases()` summary copies `entryPatterns` and
  `fromEntryPatterns` when declared; observations project both as arrays (empty when unconstrained); `ui/app.mjs`
  labels path-matched rules with `entry <patterns>` and `from-entry <patterns>`.
- **Tests and evidence.** `release-gate.test.ts` (22 tests) adds pattern-list validation with a malformed matrix
  and path-matching semantics covering `*`, `?`, `**`, `**/` zero-segment matches, literal regex metacharacters,
  empty entries, added/updated/removed changes, conjunctive target/previous predicates, quorum/TTL raises and
  rule-scoped freeze windows for both decisions and records. `extension-releases.test.ts` (53 tests) adds an
  end-to-end manifest where a target pattern and a previous legacy-entry pattern gate only the `ai` slot at quorum
  3 while `monitor` upgrades, and a later path outside both patterns upgrades ungated. Observation and Workbench
  fixtures carry both lists. Full `npm run verify` exits 0 with 1521 tests (1520 pass, one `psql` skip, 0 fail),
  165/165 files at or above 95% on every dimension (133 at 100 percent; `release-gate.ts`,
  `extension-upgrades.ts`, `extension-observation.ts`, `index.ts` and `observability.ts` are all
  100/100/100/100), `lint: 389 modules clean` and `layout-gate: 11 documented packages checked, 0 known
  deviations`; `npm run verify:sparql` exits 0 with unchanged readings. Honest remaining: full policy expressions
  (Rego/CEL style), cross-node aggregation of manifest differences and release approvals, durable histogram
  aggregation across nodes, cross-process observation push/forwarding, rolling-upgrade batch recomputation from
  dependency order and health probes, auto-recovery backoff and cross-node coordination, the distributed
  consensus ledger, the D-O3 experiment coverage gates, Workbench/AI endpoint ablations and the npm release.

## D-N6cz corrections (release approval freeze windows in named time zones)

- **Zone field and validation.** `ExtensionReleaseGateWeeklyFreezeWindow` accepts an optional `timezone` field
  (`'timezone'` joined `FREEZE_WINDOW_KEYS`). The parser refuses a non-string, empty value, a value longer than 64
  characters, a value with surrounding whitespace and any identifier `Intl.DateTimeFormat` rejects, each with
  `ConfigError` at `freezeWindows[i].timezone`. A dated window that carries `timezone` is refused at the same path
  with `is only supported on weekly freeze windows`.
- **Zoned clock and end resolution.** A cached `Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', ... })`
  turns an epoch instant into its local civil date, week day, minute of day and UTC offset. The window end resolves
  the local wall-clock end with two offset lookups (offset at the wall time, then offset at the candidate instant),
  so spring-forward gaps and fall-back repeats land on the deterministic local end. Week days are computed from the
  local civil date, not from UTC.
- **Evaluation.** `extensionReleaseGateFrozenUntil` keeps the UTC path when `timezone` is omitted and uses the zoned
  clock when present; slot filtering, dated windows, overlap resolution and `extensionReleaseGateRecordFrozenUntil`
  are unchanged, so decisions, approved apply deferral and rule-scoped windows all inherit the zone.
- **Summary, observation and Workbench.** The `releases()` summary copies `timezone` for weekly policy and rule
  windows; observations project `timezone` (`null` for UTC or dated windows); `ui/app.mjs` labels weekly windows as
  `<days> HH:MM-HH:MM <zone>` (falling back to `UTC`).
- **Tests and evidence.** `release-gate.test.ts` (20 tests) adds zone parsing with a malformed zone matrix (empty,
  non-string, unknown identifier, surrounding whitespace, over-length, timezone on a dated window) and zone-aware
  evaluation (New York winter and summer offsets, Tokyo local-weekday rollover, half-hour Kolkata offset,
  spring-forward 2026-03-08 and fall-back 2026-11-01 boundaries, slot scoping and overlap with UTC windows).
  `extension-releases.test.ts` (52 tests) adds an end-to-end case where a New York window defers a slot until
  2026-01-05T22:00:00.000Z while a Tokyo rule window projects into the summary and the deferred slot applies at the
  local end. Observation and Workbench fixtures carry `timezone`. Full `npm run verify` exits 0 with 1518 tests
  (1517 pass, one `psql` skip, 0 fail), 165/165 files at or above 95% on every dimension (133 at 100 percent;
  `release-gate.ts`, `extension-upgrades.ts`, `extension-observation.ts`, `index.ts` and `observability.ts` are all
  100/100/100/100), `lint: 389 modules clean` and `layout-gate: 11 documented packages checked, 0 known
  deviations`; `npm run verify:sparql` exits 0 with unchanged readings. Honest remaining: change path conditions,
  full policy expressions (Rego/CEL style), cross-node aggregation of manifest differences and release approvals,
  durable histogram aggregation across nodes, cross-process observation push/forwarding, rolling-upgrade batch
  recomputation from dependency order and health probes, auto-recovery backoff and cross-node coordination, the
  distributed consensus ledger, the D-O3 experiment coverage gates, Workbench/AI endpoint ablations and the npm
  release.

## D-N6cy corrections (release approval dated and scoped freeze windows)

- **Window shapes.** `ExtensionReleaseGateFreezeWindow` is now
  `ExtensionReleaseGateWeeklyFreezeWindow | ExtensionReleaseGateDatedFreezeWindow`. Weekly windows keep
  `{ days, startMinute, endMinute }`; dated windows use `{ startAt, endAt }` with safe non-negative integer epoch
  milliseconds and `endAt > startAt`. Both accept an optional non-empty unique `slots` list (`parseGateSlots`) that
  scopes the window; mixed weekly/dated fields, missing halves and empty or duplicate `slots` are refused with
  `ConfigError` at the offending field path.
- **Rule-level windows.** Each conditional rule accepts an optional `freezeWindows` list validated by the same
  parser and normalized only when present; a rule still must constrain at least one of actions, slots,
  `minMajorDelta` or `toMajorAtLeast`. Rule windows apply only when the rule matches the change.
- **Evaluation.** `extensionReleaseGateFrozenUntil(windows, now, slotId?)` skips slot-scoped windows that do not
  include `slotId` when a slot is supplied, checks dated windows as
  `startAt <= now < endAt`, checks weekly windows as before, and returns the latest end among all covering
  windows. New `extensionReleaseGateRecordFrozenUntil(policy, record, now)` combines policy windows with the
  windows of every rule matching the record's change, using the same slot filter.
  `decideExtensionReleaseGate` computes slot-filtered policy windows plus matching-rule windows before its
  frozen decision, and `approveReleaseGate` uses `extensionReleaseGateRecordFrozenUntil` so an approval reaching
  quorum inside an applicable rule or slot window defers application until the next refresh after the window ends.
- **Summary, observation and Workbench.** The summary and `releases()` expose both shapes and each rule's
  `freezeWindows`; the Workbench observations project `days`/`startMinute`/`endMinute` or `startAt`/`endAt` (the
  unused shape as `null`) plus `slots` (empty for all slots), and rule observations carry `freezeWindows`.
  `ui/app.mjs` formats weekly windows as `<days> HH:MM-HH:MM UTC`, dated windows as `one-off <ISO>..<ISO> UTC`,
  appends `[slots]` when scoped, and shows `freeze ...` on rules.
- **Tests and evidence.** `release-gate.test.ts` (18 tests) adds dated/slot/rule parsing and malformed matrices,
  dated boundary and slot-filter evaluation, latest-end combination across shapes, the record helper and
  slot/rule-scoped decisions; `extension-releases.test.ts` (51 tests) adds an end-to-end case where a dated
  slot-scoped window defers only the scoped slot, a rule-scoped window defers only matching approved changes while
  another slot applies immediately, deferred approval applies after the window ends, and the summary exposes both
  shapes and rule windows; observation and Workbench fixtures project weekly, dated and scoped windows. Full
  `npm run verify` exits 0 with 1515 tests (1514 pass, one `psql` skip, 0 fail), 165/165 files at or above 95% on
  every dimension (133 at 100 percent; `release-gate.ts`, `extension-upgrades.ts`, `extension-observation.ts`,
  `index.ts` and `observability.ts` are all 100/100/100/100), `lint: 389 modules clean` and `layout-gate: 11
  documented packages checked, 0 known deviations`; `npm run verify:sparql` exits 0 with unchanged readings.
  Honest remaining: timezone-local schedule expressions, change path conditions, full policy expressions
  (Rego/CEL style), cross-node aggregation of manifest differences and release approvals, durable histogram
  aggregation across nodes, cross-process observation push/forwarding, rolling-upgrade batch recomputation from
  dependency order and health probes, auto-recovery backoff and cross-node coordination, the distributed consensus
  ledger, the D-O3 experiment coverage gates, Workbench/AI endpoint ablations and the npm release.

## D-N6cx corrections (release approval webhooks and callbacks)

- **Record fields.** `ExtensionReleaseGateRecord` gains optional `webhookAt` (safe non-negative integer not before
  `requestedAt` and never after `expiresAt` when a deadline exists) and `callbackReceipts` (one to ten unique
  `{ callbackId, decision, receivedAt, decidedBy?, reason? }` entries with `receivedAt >= requestedAt` and the
  closed key set). Cloning, checkpoint writes and strict reads preserve both; any malformed receipt or timestamp
  drops the whole record.
- **Body parser.** `parseExtensionReleaseGateCallbackBody` validates the closed set `{ callbackId, decision,
  decidedBy?, reason? }`, rejects unknown keys, empty or overlong `callbackId`, decisions outside
  `approve`/`reject`, and malformed optional fields with `E_VALIDATION_FAILED`; `EXTENSION_RELEASE_GATE_CALLBACK_DECISIONS`
  and `MAX_EXTENSION_RELEASE_GATE_CALLBACK_RECEIPTS` are exported.
- **Outbound webhooks.** `ExtensionUpgradeSurfaceOptions.releaseGateWebhook` (server
  `extensionReleases.webhook`) receives `ExtensionReleaseGateWebhook` payloads with `expiresAt: number | null`.
  `dispatchReleaseGateWebhooks()` skips non-pending records, records already delivered, records whose `requestedAt`
  is in the future and records at or past `expiresAt`; a successful callback persists `webhookAt = now` when the
  record is still pending. Synchronous throws and asynchronous rejections are swallowed and retried later; external
  concurrent calls share `#webhookRun`; a synchronous reentrant call from inside the callback returns 0; the
  release watcher timer starts when a deadline or webhook is configured and dispatches on the polling interval.
- **Inbound callbacks.** `callbackReleaseGate(approvalId, body, token)` and `POST
  /control/extensions/releases/approvals/:approvalId/callback` require `callbackToken` /
  `releaseGateCallbackToken` (non-empty string up to 256 characters, otherwise `E_EXTENSION_RELEASE_CALLBACK_UNAVAILABLE`
  503), compare `x-novadb-callback-token` with SHA-256 plus `timingSafeEqual`, return `E_UNAUTHORIZED` 401 for a
  missing or wrong token, `E_VALIDATION_FAILED` 400 for malformed bodies, `E_NOT_FOUND` 404 for unknown ids and
  `E_EXTENSION_APPROVAL_STATE` 409 for a non-pending record with a new `callbackId`. Replays of a stored
  `callbackId` answer `{ approval, receipt, replayed: true }`; concurrent deliveries of one `callbackId` share one
  in-flight run via `#releaseGateCallbackRuns` so a callback is applied and receipted exactly once. `approve` and
  `reject` delegates to the local decision methods, and accepted receipts are persisted in `callbackReceipts`.
- **Observation and Workbench.** `extension-observation.ts` projects `webhookAt` and `callbackReceipts` (optional
  actor and reason become `null`); the Workbench observations add
  `WorkbenchExtensionReleaseCallbackReceiptObservation` and `WorkbenchExtensionReleaseCallbackDecision`, and
  `ui/app.mjs` appends `[webhook <ISO>]` and `[callback <decision> <ISO>]` to pending rows.
- **Tests and evidence.** `release-gate.test.ts` (15 tests) adds the callback body matrix, durable receipt and
  `webhookAt` round-trip and malformed receipt cases; `extension-releases.test.ts` (50 tests) adds webhook delivery
  with retry/restart/decision suppression/window skips/open deadlines, authenticated callbacks with replay receipts,
  partial quorum and expiry refusal, concurrent `callbackId` deduplication, option validation and server HTTP
  wiring; observation fixtures carry receipts with and without optional fields. Full `npm run verify` exits 0 with
  1511 tests (1510 pass, one `psql` skip, 0 fail), 165/165 files at or above 95% on every dimension (133 at 100
  percent; `release-gate.ts`, `extension-upgrades.ts`, `extension-observation.ts`, `index.ts` and `observability.ts`
  are all 100/100/100/100), `lint: 389 modules clean` and `layout-gate: 11 documented packages checked, 0 known
  deviations`; `npm run verify:sparql` exits 0 with unchanged readings. Honest remaining: target-date one-off freeze
  windows and per-rule/per-slot freeze windows, timezone-local schedule expressions, change path conditions, full
  policy expressions (Rego/CEL style), cross-node aggregation of manifest differences and release approvals, durable
  histogram aggregation across nodes, cross-process observation push/forwarding, rolling-upgrade batch
  recomputation from dependency order and health probes, auto-recovery backoff and cross-node coordination, the
  distributed consensus ledger, the D-O3 experiment coverage gates, Workbench/AI endpoint ablations and the npm
  release.

## D-N6cw corrections (release approval escalation ladder)

- **Policy shape.** `release-gate.ts` accepts an optional `escalations` list of one to eight `{ beforeMs }` steps
  validated at `<field>.escalations[i]` with the closed key `beforeMs`, an integer lead time in
  `[MIN_EXTENSION_RELEASE_GATE_TTL_MS, MAX_EXTENSION_RELEASE_GATE_TTL_MS]`, no duplicate lead times, and a
  deterministic sort from the earliest threshold (level 1) to the latest. Resolved policies always carry a frozen
  `escalations` list (empty by default) and the gate summary reports it.
- **Record markers.** `ExtensionReleaseGateRecord` gains optional `escalatedLevel` (element of `1..8`) and
  `escalatedAt` (a safe non-negative integer between `requestedAt` and `expiresAt`); both must be present together
  and require `expiresAt`. Cloning, checkpoint writes and strict reads preserve the pair, and malformed pairs drop
  the whole record.
- **Surface delivery.** `ExtensionUpgradeSurfaceOptions.releaseGateEscalation` (and
  `ExtensionReleaseOptions.escalation` for the server, validated as a function or null and forwarded to the
  surface) receives `ExtensionReleaseGateEscalation` payloads. `escalateReleaseGate()` returns the number of
  delivered escalations: for each pending record with `expiresAt` inside `requestedAt <= now < expiresAt`, the
  highest step index whose `now >= expiresAt - beforeMs` holds is the reached level; a level at or below the
  recorded `escalatedLevel` is skipped. A successful callback sets `escalatedLevel = reached` and
  `escalatedAt = now` and persists the checkpoint; synchronous throws and asynchronous rejections are swallowed
  and retried by a later sweep; a record that stopped being pending inside the callback is skipped without a
  marker. External concurrent calls share one in-flight sweep; a synchronous reentrant call from inside a callback
  returns 0 for both reminders and escalations, avoiding nested sweeps. The release watcher polling timer delivers
  due escalations alongside the expiry and reminder sweeps.
- **Observation and Workbench.** `extension-observation.ts` projects policy `escalations` and record
  `escalatedLevel`/`escalatedAt` (`null` when absent); the Workbench gate and approval observations carry the same
  fields, and `ui/app.mjs` shows `escalate <durations|none>` on the Release approvals policy line and
  `[escalated L<level> <ISO>]` on pending rows.
- **Tests and evidence.** `release-gate.test.ts` (14 tests) adds step list validation/sorting and a durable
  `escalatedLevel`/`escalatedAt` round-trip with malformed pair rejection; `extension-releases.test.ts` (43 tests)
  adds level climbing with persisted markers across restart, skipped levels on a clock jump, sync/async failure
  retry, callback decision suppression, missing deadline/steps/callback, option validation and the server wiring
  with HTTP exposure, watcher-polled delivery, concurrent sharing with a reentrant call returning 0; observation
  fixtures carry the new fields. Full `npm run verify` exits 0 with 1503 tests (1502 pass, one `psql` skip, 0 fail),
  165/165 files at or above 95% on every dimension (133 at 100 percent; `release-gate.ts`, `extension-upgrades.ts`,
  `extension-observation.ts`, `index.ts` and `observability.ts` all 100/100/100/100), `lint: 389 modules clean` and
  `layout-gate: 11 documented packages checked, 0 known deviations`; `npm run verify:sparql` exits 0 with unchanged
  readings. Honest remaining: external approval-system two-way webhook callbacks and acknowledgement round-trips,
  target-date one-off freeze windows and per-slot/per-rule freeze windows, timezone-local schedule expressions,
  change path conditions, full policy expressions (Rego/CEL style), cross-node aggregation of manifest differences
  and release approvals, durable histogram aggregation across nodes, cross-process observation push/forwarding,
  rolling-upgrade batch recomputation from dependency order and health probes, auto-recovery backoff and cross-node
  coordination, the distributed consensus ledger, the D-O3 experiment coverage gates, Workbench/AI endpoint
  ablations and the npm release.

## D-N6cv corrections (release approval reminders)

- **Policy shape.** `release-gate.ts` accepts optional `remindBeforeMs` at the policy root, validated as a safe
  integer in `[MIN_EXTENSION_RELEASE_GATE_TTL_MS, MAX_EXTENSION_RELEASE_GATE_TTL_MS]` at `<field>.remindBeforeMs`
  (1000 to 604800000 ms). Resolved policies carry `remindBeforeMs` only when declared; the gate summary reports it as
  `number | null`.
- **Record marker.** `ExtensionReleaseGateRecord` gains optional `remindedAt`; cloning and persistence keep it, and
  the checkpoint parser drops a record whose `remindedAt` is not a safe non-negative integer, precedes `requestedAt`,
  follows `expiresAt`, or appears without `expiresAt`.
- **Surface delivery.** `ExtensionUpgradeSurfaceOptions.releaseGateReminder` (and `ExtensionReleaseOptions.reminder`
  for the server, validated as a function or null and forwarded to the surface) receives
  `ExtensionReleaseGateReminder` payloads. `remindReleaseGate()` returns the number of delivered reminders: a pending
  record with `expiresAt` is due when `requestedAt <= now < expiresAt` and `now >= expiresAt - remindBeforeMs`. A
  successful callback sets `remindedAt = now` and persists the checkpoint; a throwing or rejecting callback is
  swallowed and retried by the next sweep; a record that stopped being pending inside the callback is skipped without
  a marker. Concurrent calls share one in-flight sweep; without a gate, a callback, a lead time or a deadline the
  method returns 0. The release watcher polling timer delivers due reminders alongside the expiry sweep.
- **Observation and Workbench.** `extension-observation.ts` projects policy `remindBeforeMs` and record
  `remindedAt` (`null` when absent); the Workbench gate and approval observations carry the same fields, and
  `ui/app.mjs` shows `remind <duration|none>` on the Release approvals policy line and `[reminded <ISO>]` on pending
  rows.
- **Tests and evidence.** `release-gate.test.ts` (13 tests) adds `remindBeforeMs` bounds/validation and a durable
  `remindedAt` round-trip with malformed timestamp rejection; `extension-releases.test.ts` (36 tests) adds reminder
  delivery once per pending record with persisted marker, failed-delivery retry and callback decision suppression,
  ineligible-record skipping, option validation and the server wiring with HTTP exposure, watcher-polled delivery
  and concurrent sweep sharing; observation fixtures carry the new fields. Full `npm run verify` exits 0 with 1495
  tests (1494 pass, one `psql` skip, 0 fail), 165/165 files at or above 95% on every dimension (133 at 100 percent;
  `release-gate.ts`, `extension-upgrades.ts`, `extension-observation.ts`, `errors.ts`, `index.ts` and
  `observability.ts` all 100/100/100/100), `lint: 389 modules clean` and `layout-gate: 11 documented packages checked,
  0 known deviations`; `npm run verify:sparql` exits 0 with unchanged readings. Honest remaining: multi-stage
  escalation after an unacted reminder, external approval-system webhook callbacks and acknowledgement round-trips,
  target-date one-off freeze windows and per-rule freeze windows, change path conditions, full policy expressions
  (Rego/CEL style), cross-node aggregation of manifest differences and release approvals, durable histogram
  aggregation across nodes, cross-process observation push/forwarding, rolling-upgrade batch recomputation from
  dependency order and health probes, auto-recovery backoff and cross-node coordination, the distributed consensus
  ledger, the D-O3 experiment coverage gates, Workbench/AI endpoint ablations and the npm release.

## D-N6cu corrections (weekly release freeze windows)

- **Policy shape.** `release-gate.ts` exports `MAX_EXTENSION_RELEASE_GATE_FREEZE_WINDOWS` (`16`) and
  `ExtensionReleaseGateFreezeWindow` (`days`, `startMinute`, `endMinute`). `parseExtensionReleaseGatePolicy` accepts
  optional `freezeWindows` at `<field>.freezeWindows`: a non-empty array of at most 16 objects whose only keys are
  `days`, `startMinute` and `endMinute`; `days` is a non-empty duplicate-free list of integers `0`-`6`, `startMinute`
  an integer in `[0, 1439]`, `endMinute` an integer in `[1, 1440]` greater than `startMinute`. Resolved policies carry
  a frozen `freezeWindows` list (empty when omitted). `freezeWindows` is not a rule field.
- **Freeze evaluation.** `extensionReleaseGateFrozenUntil(windows, now)` evaluates the UTC week day and minute of
  day, treats `startMinute` as inclusive and `endMinute` as exclusive, ignores days outside the window and returns
  the latest window end among overlapping windows (`null` outside all windows). Windows never cross midnight.
- **Decision semantics.** `ExtensionReleaseGateDecision` gains `{ kind: 'frozen', until }`. A freeze window never
  blocks the approval process: a gated change without an actionable record still answers `required`/`expired`/
  `rejected`, so a pending record keeps collecting sign-offs. Only a change that would apply (an un-gated target, or
  an `approved`/`applied`/`failed` record, including an approved target whose change left the current diff) answers
  `frozen` while covered; after the window it answers `skip`/`allow` as before. Expiry still takes precedence over a
  freeze.
- **Surface semantics.** `parseExtensionReleaseOptions` preserves user-declared `freezeWindows`; `releases().gate`
  exposes them as `{ days, startMinute, endMinute }[]`. `#evaluateReleaseGate` translates `frozen` into
  `E_EXTENSION_RELEASE_FROZEN` (409, retryable) with message `frozen until <ISO>` and details
  `{ slotId, version, frozenUntil }`. `approveReleaseGate` records `approved` and persists the checkpoint without
  applying when the final sign-off happens inside a freeze window; the next refresh outside the window applies the
  approved target and marks the record `applied`.
- **Observation and Workbench.** `extension-observation.ts` projects `freezeWindows`; the Workbench gate observation
  carries `WorkbenchExtensionReleaseGateFreezeWindowObservation[]`, and `ui/app.mjs` renders each window as
  `<days> HH:MM-HH:MM UTC` (with `24:00` for `endMinute: 1440`) after `freeze` on the Release approvals policy line.
- **Tests and evidence.** `release-gate.test.ts` (12 tests) adds freeze-window validation, weekly UTC boundary and
  overlap evaluation, and frozen/approval-open decision matrices; `extension-releases.test.ts` (30 tests) adds a
  surface test proving a final sign-off inside a window stays `approved` until the refresh at/after the window end
  applies it, and a test proving ungated upgrades are held back and re-applied plus `freezeWindows` option parsing
  and rejection; observation and Workbench fixtures carry `freezeWindows`. Full `npm run verify` exits 0 with 1488
  tests (1487 pass, one `psql` skip, 0 fail), 165/165 files at or above 95% on every dimension (133 at 100 percent;
  `release-gate.ts`, `extension-upgrades.ts`, `extension-observation.ts`, `errors.ts`, `index.ts` and
  `observability.ts` all 100/100/100/100), `lint: 389 modules clean` and `layout-gate: 11 documented packages checked,
  0 known deviations`; `npm run verify:sparql` exits 0 with unchanged readings. Honest remaining: reminder/escalation
  before a deadline and external approval-system webhook callbacks, change path conditions, full policy expressions
  (Rego/CEL style), target-date freeze windows and per-rule freeze windows, cross-node aggregation of manifest
  differences and release approvals, durable histogram aggregation across nodes, cross-process observation
  push/forwarding, rolling-upgrade batch recomputation from dependency order and health probes, auto-recovery
  backoff and cross-node coordination, the distributed consensus ledger, the D-O3 experiment coverage gates,
  Workbench/AI endpoint ablations and the npm release.

## D-N6ct corrections (time-bounded release approvals)

- **Policy and rule TTL.** `release-gate.ts` exports `MIN_EXTENSION_RELEASE_GATE_TTL_MS` (`1000`) and
  `MAX_EXTENSION_RELEASE_GATE_TTL_MS` (`604800000`). `parseExtensionReleaseGatePolicy` accepts optional `ttlMs` at the
  policy root and on each rule, validated as a safe integer in that closed range at `<field>.ttlMs` and
  `<field>.rules[i].ttlMs`; `ttlMs` is not a rule condition, so a rule must still declare one of `actions`, `slots`,
  `minMajorDelta` or `toMajorAtLeast`. Resolved policies and rules carry `ttlMs` only when declared, and remain frozen
  and idempotent to reparse.
- **Record expiry.** `ExtensionReleaseGateRecord` gains optional `expiresAt`; `decideExtensionReleaseGate` computes
  the effective TTL as the shortest of the base policy `ttlMs` (when the base gate matched) and every matching rule's
  `ttlMs`, captures `expiresAt = input.now + ttlMs` on the opened pending record, returns `{ kind: 'expired' }` for a
  pending record at or past its deadline, and opens a fresh pending record after an `expired` record. The persisted
  state set gains `expired`; the store reads records without `expiresAt` unchanged and skips records whose
  `expiresAt` is not a safe non-negative integer or precedes `requestedAt`.
- **Surface semantics.** `#evaluateReleaseGate` transitions an expired pending record to `expired`, persists the
  checkpoint and refuses with `E_EXTENSION_RELEASE_APPROVAL_EXPIRED` (409); `approveReleaseGate` and
  `rejectReleaseGate` perform the same transition and refusal before recording any decision, keeping partial
  sign-offs. `releases().gate` exposes `ttlMs` (`number | null`), each rule's optional `ttlMs` and each record's
  `expiresAt`. While `startReleases` is running, a deadline sweep on the manifest polling interval marks due pending
  records `expired` and persists the checkpoint; it runs only when the policy declares a TTL at the base or rule
  level, never runs twice, and is stopped together with the watcher.
- **Observation and Workbench.** `extension-observation.ts` projects policy `ttlMs`, rule `ttlMs` and record
  `expiresAt` (absent values as `null`); `WorkbenchExtensionReleaseApprovalObservation`, the rule observation and the
  gate observation carry the same fields, the approval-state union includes `expired`, and `ui/app.mjs` formats the
  policy/rule TTL and appends the pending expiry timestamp in the Release approvals table.
- **Tests and evidence.** `release-gate.test.ts` (9 tests) adds TTL bounds/validation and expiry decision coverage;
  `extension-releases.test.ts` (28 tests) adds surface expiry/reopen with partial sign-offs, rejection refusal,
  real HTTP exposure with a 409 expiry after a 1.5 s deadline, polling-interval deadline sweep, rule-level TTL and
  no-TTL gate coverage; observation and Workbench fixtures carry `ttlMs`/`expiresAt`. Full `npm run verify` exits 0
  with 1483 tests (1482 pass, one `psql` skip, 0 fail), 165/165 files at or above 95% on every dimension (133 at 100
  percent; `release-gate.ts`, `extension-upgrades.ts`, `extension-observation.ts`, `errors.ts`, `index.ts` and
  `observability.ts` all 100/100/100/100), `lint: 389 modules clean` and `layout-gate: 11 documented packages checked,
  0 known deviations`; `npm run verify:sparql` exits 0 with unchanged readings. Honest remaining: cross-node
  aggregation of manifest differences and release approvals, full policy expressions (Rego/CEL style), external
  approval-system callbacks and escalation for expired approvals, change path and time-window conditions, durable
  histogram aggregation across nodes, cross-process observation push/forwarding, rolling-upgrade batch recomputation
  from dependency order and health probes, auto-recovery backoff and cross-node coordination, the distributed
  consensus ledger, the D-O3 experiment coverage gates, Workbench/AI endpoint ablations and the npm release.

## D-N6cs corrections (conditional release approval rules)

- **Policy rules.** `release-gate.ts` exports `MAX_EXTENSION_RELEASE_GATE_RULES` (`16`),
  `MAX_EXTENSION_RELEASE_GATE_MAJOR` (`1000`), `ExtensionReleaseGateRule` and
  `ResolvedExtensionReleaseGateRule`. `parseExtensionReleaseGatePolicy` accepts an optional non-empty `rules` array of
  at most 16 entries. Each rule has the closed keys `actions`, `slots`, `minMajorDelta`, `toMajorAtLeast` and
  `quorum`, must declare at least one condition, validates `actions` (non-empty, unique closed actions), `slots`
  (unique slot ids, an explicit empty list means every slot), `minMajorDelta` (integer 1-1000), `toMajorAtLeast`
  (integer 0-1000) and `quorum` (integer 1-10) at `<field>.rules[i]`, and resolves to frozen lists with defaults
  (`actions` all three kinds, `slots` empty, `quorum` 1). Parsing a resolved policy is idempotent.
- **Decision semantics.** `decideExtensionReleaseGate` keeps the base `actions`/`slots`/`quorum` gate, evaluates
  every rule against the manifest change, the slot id and the declared target version, widens the gate when any rule
  matches regardless of the base scope, and takes the highest quorum among the base gate and all matching rules.
  `minMajorDelta` and `toMajorAtLeast` parse only strict semantic `major.minor.patch` versions (optional
  prerelease/build suffixes); null or non-semantic versions and unsafe numeric majors do not satisfy a version
  predicate. The effective quorum is captured on the opened pending record.
- **Surface, summary and observation.** `parseExtensionReleaseOptions` carries a supplied `rules` array into the
  frozen gate option; `releases().gate.rules` clones the resolved rules; `ExtensionReleaseGateSummary` exposes
  `rules`; `extension-observation.ts` projects each rule as `{ actions, slots, minMajorDelta, toMajorAtLeast,
  quorum }` with absent bounds as `null`; the Workbench package adds
  `WorkbenchExtensionReleaseGateRuleObservation` and a `rules` field on the gate observation; `ui/app.mjs` shows the
  rule count and a compact rule summary in the Release approvals policy line.
- **Tests and evidence.** `release-gate.test.ts` (7 tests) adds rule shape validation, boundary/key matrix, normalized
  defaults, idempotent reparse, severity matching, non-semantic and unsafe-major handling, rule-widened gating and
  highest-quorum precedence; `extension-releases.test.ts` (23 tests) adds one end-to-end test covering an ungated
  minor update, a major-jump rule requiring two sign-offs and a target-major-floor rule requiring three, applied
  through the real HTTP and reload path; observation and Workbench fixtures carry `rules`. Full `npm run verify` exits
  0 with 1476 tests (1475 pass, one `psql` skip, 0 fail), 165/165 files at or above 95% on every dimension (133 at
  100 percent; `release-gate.ts`, `extension-upgrades.ts`, `extension-observation.ts` and `observability.ts` all
  100/100/100/100), `lint: 389 modules clean` and `layout-gate: 11 documented packages checked, 0 known deviations`;
  `npm run verify:sparql` exits 0 with unchanged readings. Honest remaining: cross-node aggregation of manifest
  differences and release approvals, full policy expressions (Rego/CEL style), external approval SLA integrations,
  durable histogram aggregation across nodes, cross-process observation push/forwarding, rolling-upgrade batch
  recomputation from dependency order and health probes, auto-recovery backoff and cross-node coordination, the
  distributed consensus ledger, the D-O3 experiment coverage gates, Workbench/AI endpoint ablations and the npm
  release.

## D-N6cr corrections (multi-approver release approval quorum)

- **Quorum policy and sign-offs.** `release-gate.ts` exports `MAX_EXTENSION_RELEASE_GATE_QUORUM` (`10`), the
  `ExtensionReleaseGateSignoff` type and an optional `quorum` policy field. `parseExtensionReleaseGatePolicy`
  accepts integers from 1 to 10 and refuses anything else at `<field>.quorum`; the resolved policy carries the
  `quorum` default `1`, and `ExtensionReleaseGateSummary` exposes the configured `quorum`. Every approval record
  gains `quorum` (captured when the record opens) and `signoffs` (oldest first, each
  `{ decidedBy?, decidedAt, reason? }`). `parseExtensionReleaseGatePolicy`'s `ExtensionReleaseOptions` path
  preserves a user-supplied `quorum` without inventing one.
- **Checkpoint compatibility.** `ExtensionReleaseGateStore.read` accepts legacy records that omit `quorum` or
  `signoffs` (reading them as quorum `1` and an empty sign-off list), and skips records whose `quorum` is outside
  1-10 or whose `signoffs` is not an array of well-formed `{ decidedBy?, decidedAt, reason? }` entries.
  `signoffs` are cloned on read, on `releases()` and on `approveReleaseGate`/`rejectReleaseGate` results so callers
  cannot mutate the store.
- **Approval semantics.** `ExtensionUpgradeSurface.approveReleaseGate` records one sign-off per distinct actor
  (`decidedBy`, or the anonymous operator when omitted) and refuses a repeat from the same actor with
  `409 E_EXTENSION_APPROVAL_DUPLICATE`. Below quorum the record stays `pending`, the checkpoint is persisted and
  the pending record is returned without calling the orchestrator; the sign-off that reaches the quorum sets
  `state: 'approved'` with `decidedAt`/`decidedBy`/`reason` from that completing decision and re-enters
  `#applyRelease`. `#completeReleaseGate` preserves `quorum` and `signoffs` on `applied`/`failed`, so a failed
  completion stays retryable and keeps every sign-off. `rejectReleaseGate` preserves partial sign-offs. An
  approved record whose manifest change is no longer visible in the current diff still allows its target.
- **Observation and UI.** `extension-observation.ts` projects `releases.gate.quorum`, per-record `quorum` and
  `signoffs` (`decidedBy`/`reason` nulled when absent). The Workbench package adds
  `WorkbenchExtensionReleaseSignoffObservation`, adds `quorum` to
  `WorkbenchExtensionReleaseGateObservation`/`WorkbenchExtensionReleaseApprovalObservation` and `signoffs` to the
  approval observation; `ui/app.mjs` shows `quorum` in the policy line, `pending signed/required` in the State
  column when a quorum exceeds one, and the signer list in the Decided column while a record is unsigned.
- **Tests and evidence.** `release-gate.test.ts` (5 tests) covers quorum policy validation, quorum capture on new
  records, legacy defaults and malformed `quorum`/`signoffs` entries; `extension-releases.test.ts` grows to 22
  tests with three quorum tests (distinct sign-offs across a restart, anonymous de-duplication and rejections with
  preserved sign-offs, a failed completion that keeps both sign-offs and retries to `applied`);
  `extension-observation.test.ts` (9 tests) and the Workbench `extension-observability.test.ts` fixtures carry
  `quorum`/`signoffs`. Full `npm run verify` exits 0 with 1473 tests (1472 pass, one `psql` skip, 0 fail), 165/165
  files at or above 95% on every dimension (133 at 100 percent; `release-gate.ts`, `extension-upgrades.ts`,
  `extension-observation.ts` and `observability.ts` all 100/100/100/100), `lint: 389 modules clean` and
  `layout-gate: 11 documented packages checked, 0 known deviations`; `npm run verify:sparql` exits 0 with unchanged
  readings. Honest remaining: cross-node aggregation of manifest differences and release approvals, policy
  expressions, external approval SLA integrations, durable histogram aggregation across nodes, cross-process
  observation push/forwarding, rolling-upgrade batch recomputation from dependency order and health probes,
  auto-recovery backoff and cross-node coordination, the distributed consensus ledger, the D-O3 experiment coverage
  gates, Workbench/AI endpoint ablations and the npm release.

## D-N6cq corrections (release manifest change approval gate)

- **Declarative gate module.** `packages/node/src/http/release-gate.ts` exports
  `EXTENSION_RELEASE_GATE_FILE` (`extension-release-gate.json`),
  `EXTENSION_RELEASE_GATE_SCHEMA` (`1`), `MAX_EXTENSION_RELEASE_GATE_RECORDS` (`200`),
  `EXTENSION_RELEASE_GATE_ACTIONS` (`added`, `removed`, `updated`),
  `EXTENSION_RELEASE_GATE_STATES` (`pending`, `approved`, `rejected`, `applied`, `failed`),
  the policy, record, document, decision and summary types, the record helpers
  `appendExtensionReleaseGateRecord`, `replaceExtensionReleaseGateRecord` and
  `findExtensionReleaseGateRecord`, and `ExtensionReleaseGateStore`.
  `parseExtensionReleaseGatePolicy` refuses a non-object, an unknown key, an empty list,
  a repeated entry, an action outside the closed set and an empty or overlong slot id with
  `ConfigError` at the supplied field path; omitted `actions` gates all three kinds and an
  omitted or empty `slots` list gates every slot. `parseExtensionReleaseGateDecisionBody`
  accepts only `decidedBy` (1-64 characters) and `reason` (1-512 characters) and refuses
  anything else with `E_VALIDATION_FAILED`. `decideExtensionReleaseGate` matches the newest
  record by `(slotId, toVersion, toEntry)`: an ungated change is `skip` unless an approved
  record exists; a gated change opens a `pending` record when none exists, reuses a pending
  one, refuses a rejected one and allows an approved, applied or failed one.
  `ExtensionReleaseGateStore.read(manifest)` returns records oldest first for the matching
  manifest and schema, skipping malformed and duplicate-id entries and keeping the newest
  200; `write` replaces the file atomically (0700 directory, 0600 temporary file, rename)
  and returns `false` after cleaning up on failure. The constructor rejects a non-object or
  empty `file` with `ConfigError('extensionReleases.gateFile', ...)`.
- **Surface integration.** `ExtensionUpgradeSurfaceOptions` gains `releaseGate` and
  `releaseGateFile`; `parseExtensionReleaseGatePolicy` validates the policy under
  `extensionUpgrades.releaseGate` and `parseSurfaceReleaseOptions` validates the checkpoint
  path as a non-empty string or `null`. `ExtensionReleaseOptions` adds `gate`; a manifest
  upgrade is evaluated against the structured diff through the exported `releaseChangeOf`
  helper (`added` and `updated` carry their change kind; removed and unchanged slots are not
  gated). Unapproved targets stay on their active lease and report a `failed` outcome whose
  reason contains `requires approval` (a reused pending record says `awaits approval`) with
  `E_EXTENSION_RELEASE_APPROVAL_REQUIRED`; rejected targets refuse with
  `E_EXTENSION_RELEASE_APPROVAL_REJECTED`. The record is persisted after the hold and
  completed as `applied` or `failed` (carrying `error`) through the same per-slot guard,
  audit trail and lease checkpoint as a direct upgrade; an approved target that fails is
  retried by a later forced refresh. `ExtensionReleaseStatus.gate` exposes
  `{ actions, slots, approvals }` (or `null`), and `approveReleaseGate`/`rejectReleaseGate`
  decide a pending record with an optional decision body; approving applies the target and
  returns the stored record, rejecting keeps the active lease. Unknown ids answer
  `E_NOT_FOUND`, non-pending records `E_EXTENSION_APPROVAL_STATE` and a surface without a
  gate `E_NOT_FOUND` with `extension release approval gate is not configured`.
  `server.ts` wires `join(dataDir, EXTENSION_RELEASE_GATE_FILE)` and adds
  `GET /control/extensions/releases/approvals`,
  `POST .../approvals/:approvalId/approve` and `POST .../approvals/:approvalId/reject`;
  `packages/node/src/index.ts` exports the module.
- **Neutral observation, summary and UI.** The Workbench package adds
  `WorkbenchExtensionReleaseApprovalObservation` and
  `WorkbenchExtensionReleaseGateObservation`; `WorkbenchExtensionReleaseObservation` gains
  `gate` and the summary gains `releaseApprovals` and `pendingReleaseApprovals` (`0` without
  a release surface). `packages/node/src/http/extension-observation.ts` projects the gate and
  its approvals, and `packages/extensions/workbench/ui/{index.html,app.mjs}` renders a Release
  approvals section with a policy/pending state line and a table (Slot, Change, Target,
  State, Decided).
- **Tests and evidence.** `packages/node/test/release-gate.test.ts` adds five tests for
  policy validation, decision-body validation, the full decision matrix, the record helpers
  and the store contract matrix; `packages/node/test/extension-releases.test.ts` grows to 19
  tests with six gate tests covering a held change and its approval, a rejected change and a
  new target, a failed approval that survives restart and is retried, approval routes without
  a gate and an in-memory gate without a checkpoint; `extension-observation.test.ts` adds a
  gate projection test and the Workbench `extension-observability.test.ts` fixtures and
  assertions cover the projected gate and both summary counts. The alarm activity HTTP test
  now uses a 60-second snooze window instead of a 10-millisecond race so its no-delivery
  assertion is deterministic. Full `npm run verify` exits 0 with 1470 tests (1469 pass, one
  `psql` skip, 0 fail), 165/165 files at or above 95% on every dimension (133 at 100 percent;
  `release-gate.ts`, `extension-upgrades.ts`, `extension-observation.ts` and `observability.ts`
  all 100/100/100/100), `lint: 389 modules clean` and
  `layout-gate: 11 documented packages checked, 0 known deviations`; `npm run verify:sparql`
  exits 0 with unchanged readings. Honest remaining: cross-node aggregation of manifest
  differences and release approvals, policy expressions, multi-approver quorum and external
  approval SLA integrations, durable histogram aggregation across nodes, cross-process
  observation push/forwarding, rolling-upgrade batch recomputation from dependency order and
  health probes, auto-recovery backoff and cross-node coordination, the distributed consensus
  ledger, the D-O3 experiment coverage gates, Workbench/AI endpoint ablations and the npm
  release.

## D-N6cp corrections (persisted release declaration history)

- **Durable history checkpoint.** A new module `packages/node/src/http/release-history.ts` exports
  `EXTENSION_RELEASE_HISTORY_FILE` (`extension-release-history.json`),
  `EXTENSION_RELEASE_HISTORY_SCHEMA` (`1`), `MAX_EXTENSION_RELEASE_HISTORY` (`32`),
  `ExtensionReleaseHistorySlot`, `ExtensionReleaseHistoryEntry`,
  `ExtensionReleaseHistoryDocument`, `ExtensionReleaseHistoryStoreOptions` and
  `ExtensionReleaseHistoryStore`. `read(manifest)` returns accepted declarations oldest first,
  answering `[]` for a missing, unparseable, non-object, wrong-schema or foreign-manifest file,
  skipping malformed entries (non-object entries, negative or non-integer `acceptedAt`, non-array
  or empty `slots`, non-object slots, empty or overlong `slotId`, empty `version` or `entry`,
  duplicate `slotId` within one declaration) while keeping valid ones, and trimming to the newest
  32 entries. `write(manifest, declarations)` writes `{ schema, manifest, declarations }`
  oldest first through a 0700 directory, a 0600 temporary file and an atomic rename, returning
  `false` after unlinking the temporary file when the destination cannot be replaced. The
  constructor rejects a non-object or empty `file` with
  `ConfigError('extensionUpgrades.releaseHistoryFile', ...)`.
- **Surface options, restore and append.** `ExtensionUpgradeSurfaceOptions` gains
  `releaseHistoryFile?: string | null`, validated by `parseSurfaceReleaseOptions` as a non-empty
  string or `null`. `ExtensionReleaseJournal` now carries `history`, `manifest`, `store` and
  `restored`; on construction the surface reads the checkpoint for its manifest, restores the
  newest entry as `current`, the second newest as `previous` and the reversed history newest
  first. Each accepted declaration unshifts `{ acceptedAt, slots }` with slots sorted by slot
  id, trims the journal to 32 entries and writes the reversed history to the store, which is
  best effort. `ExtensionReleaseStatus` gains `history`, served newest first by `releases()`
  and the status/refresh/start/stop replies, and `server.ts` wires
  `join(dataDir, EXTENSION_RELEASE_HISTORY_FILE)` by default. The first manifest read after a
  restart reconciles the restored baseline: an equivalent declaration only refreshes the cached
  text, so history is not duplicated and `acceptedAt` does not move, while a moved manifest
  (different slot set, version, entry or slot id) is accepted and appended against the restored
  parent. `packages/node/src/index.ts` re-exports the new constants, class and types.
- **Neutral observation, summary and UI.** The Workbench package adds
  `WorkbenchExtensionReleaseHistoryEntryObservation`; `WorkbenchExtensionReleaseObservation`
  gains `history` (newest first) and the observation summary gains `releaseHistory` (`0` without
  a release surface). `packages/node/src/http/extension-observation.ts` projects the history
  slot by slot, and `packages/extensions/workbench/ui/{index.html,app.mjs}` renders an Accepted
  declarations section with a state line and a table (Accepted, Slots, Declarations).
- **Tests and evidence.** `packages/node/test/extension-releases.test.ts` adds three tests
  (13 in the file): a two-refresh HTTP flow with disk-shape assertions, two restarts, an
  unchanged-manifest refresh that keeps history and timestamps and a moved-manifest append with
  full diff counts; the store contract matrix (constructor errors, missing file, manifest
  scoping, bound trimming, malformed documents, invalid entries, duplicate slot ids, write
  failures, the surface 32-entry bound and newest-entry diff); and a table-driven restored
  baseline test covering slot-set growth, changed version, changed entry and a different slot id
  plus an in-memory surface without a history file.
  `packages/node/test/extension-observation.test.ts` adds a history projection test (8 in the
  file) and updates its release fixtures, and the Workbench `extension-observability.test.ts`
  fixtures/assertions cover the projected history and `releaseHistory`. Full `npm run verify`
  exits 0 with 1458 tests (1457 pass, 1 `psql` skip, 0 fail), 164/164 files at or above 95% on
  every dimension (132 at 100 percent; `release-history.ts`, `extension-upgrades.ts`,
  `extension-observation.ts` and `observability.ts` all 100/100/100/100), `lint: 387 modules
  clean` and `layout-gate: 11 documented packages checked, 0 known deviations`;
  `npm run verify:sparql` exits 0 with unchanged readings. Honest remaining: cross-node
  aggregation of release declaration differences and approval/policy gates driven by those
  differences, durable histogram aggregation across nodes, external approval SLA and conditional
  quorum upgrades, cross-process observation push/forwarding, rolling-upgrade batch recomputation
  from dependency order and health probes, auto-recovery backoff and cross-node coordination, the
  distributed consensus ledger, the D-O3 experiment coverage gates, Workbench/AI endpoint
  ablations and the npm release.

## D-N6co corrections (structured release manifest declaration diff)

- **Accepted declaration journal.** `packages/node/src/http/extension-upgrades.ts` passes a `readFile`
  interceptor to `ExtensionReleaseWatcher` so the surface sees the exact manifest text the watcher
  reads. `observeReleaseDeclaration` parses that text with the same `parseExtensionReleaseManifest`
  rule, ignores identical text and parse failures (the watcher reports the same rejection) and
  rolls the previous declaration into `previous` while stamping `acceptedAt` with the surface
  clock. `releases()` answers `diff` through the exported pure
  `diffReleaseDeclarations(manifest, previous, current, acceptedAt)`: `added`, `removed` and
  `updated` are sorted by slot id, `updated` slots carry `versionChanged` and `entryChanged`,
  `unchanged` counts slots identical in both declarations and `changed` is false for a
  formatting-only or key-order rewrite with every slot counted unchanged. A rejected manifest and
  a forced replay of the same text do not move the journal; before the first acceptance `diff` is
  `null`. `ExtensionReleaseStatus` gains `diff`, and the module exports
  `ExtensionReleaseDeclaration`, `ExtensionReleaseUpdatedSlot` and
  `ExtensionReleaseManifestDiff`.
- **Neutral observation, summary and UI.** The Workbench package adds
  `WorkbenchExtensionReleaseDeclarationObservation`,
  `WorkbenchExtensionReleaseUpdatedObservation` and
  `WorkbenchExtensionReleaseDiffObservation`; `WorkbenchExtensionReleaseObservation` gains `diff`
  and the observation summary gains `releaseChanges` (added + removed + updated, `0` without a
  release surface or before the first acceptance). `packages/node/src/http/extension-observation.ts`
  projects `view.diff` field by field, and
  `packages/extensions/workbench/ui/{index.html,app.mjs}` renders a Manifest changes table plus a
  summary line with the acceptance time and added/removed/updated/unchanged counts.
- **Tests and evidence.** `packages/node/test/extension-releases.test.ts` adds one HTTP test
  (10 in the file) covering the null diff before the first refresh, an all-added first
  declaration, version-only/entry-only/combined updates with added, removed and unchanged counts,
  identical text and a rejected manifest keeping the accepted diff, a semantically identical
  rewrite answering `changed: false`, and a forced replay keeping `acceptedAt`;
  `packages/node/test/extension-observation.test.ts` adds a null-diff projection test (7 in the
  file) and updates its release fixtures, and the Workbench
  `extension-observability.test.ts` fixtures/assertions cover the projected diff and
  `releaseChanges`. Full `npm run verify` exits 0 with 1454 tests (1453 pass, 1 `psql` skip, 0
  fail), 163/163 files at or above 95% on every dimension (131 at 100 percent;
  `extension-upgrades.ts`, `extension-observation.ts` and `observability.ts` all
  100/100/100/100), `lint: 386 modules clean` and `layout-gate: 11 documented packages checked, 0
  known deviations`; `npm run verify:sparql` exits 0 with unchanged readings. Honest remaining:
  durable histogram aggregation across nodes, external approval SLA and conditional quorum
  upgrades, cross-process observation push/forwarding, rolling-upgrade batch recomputation from
  dependency order and health probes, auto-recovery backoff and cross-node coordination, the
  distributed consensus ledger, the D-O3 experiment coverage gates, Workbench/AI endpoint
  ablations and the npm release.

## D-N6cn corrections (rolling upgrade startup auto-recovery and trajectory merge)

- **Inherited event trajectory.** `packages/cluster/src/upgrade.ts` adds a per-plan event prefix
  map to `ClusterUpgradeSurface`. `recover()` copies the interrupted snapshot's events and sets
  them as the prefix after the controller accepts the plan (a validation refusal or conflict
  leaves no prefix behind). `status()`, `pause()`, `resume()`, `rollback()` and the status
  returned by `recover()` prepend the prefix to the live events, and `#record()` persists the
  merged snapshot so `ClusterUpgradeJournal.status()` after a restart returns the full
  trajectory; `start()` under the same plan id deletes the prefix first. A snapshot restored
  from a journal read is already merged and is not wrapped again.
  `ClusterUpgradeRecoveryResult` gains `inheritedEvents`, the number of events taken from the
  interrupted snapshot.
- **Best-effort startup recovery.** `ClusterUpgradeSurface.autoRecover()` answers `null` when
  the journal is disabled, otherwise calls `recover()` and never throws: it returns
  `{ attempted: true, recovered: false }` when nothing is recoverable,
  `{ attempted: true, recovered: true, planId, skippedNodes, inheritedEvents }` when a plan was
  resumed, or `{ attempted: true, recovered: false, error: { code, message } }` when recovery
  was refused. Refusals pass through `translateUpgradeControlError` (so a concurrent rollout is
  reported as `E_UPGRADE_IN_PROGRESS`), catalogue errors keep their code and non-catalogue
  throws are reported as `E_INTERNAL` with the thrown message.
- **Node configuration and route.** `ClusterNodeConfig` and `ResolvedNodeConfig` add the
  optional boolean `upgradeAutoRecover`; parsing rejects non-booleans and `true` without
  `upgrade` ports. When enabled the node advertises the `upgrade-auto-recovery` capability and
  `start()` calls `autoRecover()` after federation starts, storing the report in
  `#autoRecovery`. `GET /control/upgrades/recovery` returns `{ recovery }` with that report
  (`null` before an attempt or when the flag is off) and, like the other upgrade routes,
  answers `E_UPGRADE_UNAVAILABLE` on a node without upgrade ports.
- **Tests and evidence.** `packages/cluster/test/cluster-upgrade-recovery.test.ts` adds 3 tests
  (11 in the file): inherited event prefix on recovered live statuses, pause/resume/rollback,
  persisted journal, chained recovery and prefix clearing on a fresh start; the `autoRecover`
  report matrix for a disabled journal, idle journal, recovered plan, plain and string throws
  and a busy controller conflict; `upgradeAutoRecover` config validation plus two real
  `ClusterNode` HTTP starts, one auto-recovering a recorded plan and asserting the merged
  events through `GET /control/upgrades/{planId}`, the report and the `upgrade-auto-recovery`
  capability, and one refusing an invalid recorded plan while still starting and reporting
  `E_VALIDATION_FAILED`. The existing restart test also asserts `GET
  /control/upgrades/recovery` returns `null` when the flag is off. Full `npm run verify` exits
  0 with 1452 tests (1451 pass, 1 `psql` skip, 0 fail), 163/163 files at or above 95% on every
  dimension (131 at 100 percent; `upgrade.ts` 100/100/100/100, `upgrade-journal.ts`
  100/100/100/99.18 and `node.ts` 98.66/98.66/98.86/99.23 on line/statement/function/branch),
  `lint: 386 modules clean` and `layout-gate: 11 documented packages checked, 0 known
  deviations`; `npm run verify:sparql` exits 0 with unchanged readings. Honest remaining:
  cross-node recovery coordination, batch recomputation from dependency order and health
  probes, delayed/retried auto-recovery backoff and a distributed consensus ledger remain
  open, as do the Workbench/AI endpoint ablations and the npm release.

## D-N6cm corrections (durable rolling upgrade recovery and journal TTL)

- **Journal TTL retention.** `packages/cluster/src/upgrade-journal.ts` exports
  `CLUSTER_UPGRADE_JOURNAL_MIN_TTL_MS` (1000) and `CLUSTER_UPGRADE_JOURNAL_MAX_TTL_MS`
  (2592000000). `parseUpgradeJournalSettings` accepts the closed optional `ttlMs` field (integer
  in range, rejecting `null`, strings and fractions) and the `ClusterUpgradeJournal` constructor
  forwards it. A plan's retention window counts from its latest recorded activity (plan append or
  status snapshot append, tracked per plan id), so an old plan record with a fresh snapshot stays
  retained and an expired plan is hidden from `status()`, `summaries()`, `planRecord()` and
  `interruptedPlans()`. The next successful append compacts the journal as soon as any plan has
  expired, even when `maxPlans` and `compactBytes` are not crossed, and compaction drops expired
  plans before applying the newest-`maxPlans` cap while preserving the sequence numbers of
  retained records. Plan-count retention still counts plan records only, so an orphan status
  entry neither triggers count eviction nor survives compaction.
- **Recovery queries.** `planRecord(planId)` answers the first plan record for that id (or `null`)
  together with the latest snapshot or `null` when none was written. `interruptedPlans()` returns
  non-terminal plans ordered by latest activity descending, includes a plan accepted without any
  snapshot as `{ plan, status: null }`, and excludes `completed`, `failed` and `aborted` plans;
  `isTerminalUpgradePhase(phase)` names those three phases.
- **Surface recovery.** `packages/cluster/src/upgrade.ts` exports `parseUpgradeRecoveryRequest`
  (accepts an absent body, `{}` or a closed `{ planId }` with the plan-id pattern) and
  `ClusterUpgradeRecoveryResult` (`planId`, `skippedNodes`, `status`), and adds
  `ClusterUpgradeSurface.recover(planId?)`. Recovery requires a journal; without a plan id it
  picks the newest interrupted plan, and it answers `null` for an unknown or already terminal
  plan. The recorded plan is re-validated through `parseRollingUpgradePlanRequest` against the
  current members, health checks, hooks, ports and bake floor, so an unregistered hook, removed
  member or unsupported field is refused with the catalogue's `E_VALIDATION_FAILED` before any
  controller state changes. The plan restarts under its original id without appending a duplicate
  plan record; nodes whose last snapshot marked them `completed` are short-circuited by wrapped
  ports (the probe reports the target version, `requestUpgrade` returns without contacting the
  host, `drainNode` answers `{ drained: true }`), while pre/post hooks and health checks still
  run and rollback is never skipped. A controller conflict propagates the upstream
  `UpgradeControlError`, clears the recovery state and is translated to
  `E_UPGRADE_IN_PROGRESS` by the node route; the recovery state is also cleared when the
  recovered run settles and before any `start()`, so a skipped-node set never leaks into a later
  plan.
- **Control route.** `packages/cluster/src/node.ts` adds `POST /control/upgrades/recover`, which
  validates the body, runs recovery, answers `200 { recovery }`, `404 E_NOT_FOUND` for an
  anonymous or named unrecoverable plan, `400 E_VALIDATION_FAILED` for malformed bodies and `409
  E_UPGRADE_IN_PROGRESS` when another rollout is running. After recovery the controller owns the
  plan again, so `pause`, `resume` and `rollback` route to it by the same plan id.
- **Tests and evidence.** `packages/cluster/test/cluster-upgrade-recovery.test.ts` adds 8 tests:
  closed `ttlMs` settings and constructor validation; terminal-phase classification; TTL read
  filtering plus expiry-triggered compaction with sequence preservation and the quiet
  no-expiry path; recovery queries over mixed, duplicate and orphan journal records; surface
  recovery that skips completed nodes verified through host port spies and then exercises pause
  and rollback; validation refusal and conflict state clearing on a memory-only or finished
  journal; and two real `ClusterNode` HTTP tests covering `400`/`404`/`409`, anonymous and
  explicit-plan recovery and a restart scenario. Full `npm run verify` exits 0 with 1449 tests
  (1448 pass, 1 `psql` skip, 0 fail), 163/163 files at or above 95% on every dimension (`upgrade.ts`
  100/100/100/100, `upgrade-journal.ts` 100/100/100/99.18 and `node.ts` 98.64/98.64/98.86/99.21 on
  line/statement/function/branch), `lint: 386 modules clean` and `layout-gate: 11 documented
  packages checked, 0 known deviations`; `npm run verify:sparql` exits 0 with unchanged
  readings. Honest remaining: event trails restart when a recovered run begins, hooks run again,
  scheduling of recovery on node startup, and a distributed consensus ledger remain open, as do
  the Workbench/AI endpoint ablations and the npm release.

## D-N6cl corrections (offline lifecycle replay of checkpointed extension installs)

- **Local inspection and adapter.** The new `packages/node/src/http/lifecycle-replay.ts` exports
  `inspectInstalledExtension(rootDirectory, ref)` and `ExtensionReplayDownloader`.
  `inspectInstalledExtension` requires safe slot and version segments, an existing directory,
  a readable JSON-object `package.json` with a non-empty string `name` and the requested
  `version` (and the explicit package name when supplied), and an entry selected from
  `ref.entry`, `module` or `main` that stays inside the package and is a file; failures raise
  `ExtensionDownloadError` with `E_EXTENSION_PATH_UNSAFE`, `E_EXTENSION_PACKAGE_NOT_FOUND`,
  `E_EXTENSION_MANIFEST_INVALID`, `E_EXTENSION_PACKAGE_MISMATCH`,
  `E_EXTENSION_ENTRY_MISSING` or `E_EXTENSION_ENTRY_OUTSIDE`. `ExtensionReplayDownloader`
  resolves locally only during its non-nested `replay(action)` window, delegates to the
  configured downloader otherwise, and forwards `remove()` or falls back to `rm`.
- **Surface replay.** `extension-lifecycle.ts` adds `EXTENSION_LIFECYCLE_REPLAY_ACTIONS`,
  `ExtensionLifecycleReplayAction`, `ExtensionLifecycleReplayFailure` and
  `ExtensionLifecycleReplayReport`, plus `replayInstalled()` and `lastReplay()` on
  `ExtensionLifecycleSurface`. Replay walks checkpointed slots in `EXTENSION_SLOT_IDS` order,
  validates every installed version locally first, registers validated versions, starts the
  active version (then loads a distinct standby version when recorded), loads a loaded slot's
  standby version, appends lifecycle events and persists the merged checkpoint while keeping
  failed slots on their previous checkpoint entry. A missing, malformed, busy or hook-failing
  step lands in `failures` and `failed` without blocking other slots.
- **Server wiring.** `server.ts` adds `GET /control/extensions/lifecycle/replay` returning the
  report or `null`, and `listen()` awaits `replayInstalled()` before binding the listener;
  `index.ts` exports the new constants and types.
- **Tests and evidence.** `packages/node/test/extension-lifecycle-checkpoint.test.ts` grows to 9
  tests: the direct validation and adapter matrix (no base downloader call during replay,
  nested-replay refusal, remove delegation and fallback), a full active+standby/loaded/installed
  surface replay with the registry closed, a failure-isolation replay covering missing and
  malformed packages plus start/load hook failures, and a replay blocked by a concurrent
  install; the browser restart test in `workbench-extensions-browser.test.ts` now asserts the
  replayed live slot and 12 replayed events. `npm run verify` exits 0 with 1441 tests (1440
  pass, one `psql` skip, zero fail), 163/163 files at or above 95 percent in every dimension
  (132 at 100 percent; `lifecycle-replay.ts` 100/100/100/100, `extension-lifecycle.ts`
  99.68/99.68/100/99.02, `server.ts` 99.6/99.6/100/98.58, Workbench `gateway.ts`,
  `observability.ts` and `replay-store.ts` 100/100/100/100), lint clean across 385 modules and
  layout gate 11 packages with zero deviations. `npm run verify:sparql` readback is unchanged
  (positiveSyntax 68/68, negativeSyntax 41/41, queryEvaluation 327/332 with four RIF
  unsupported, updateSyntaxPositive 42/42, updateSyntaxNegative 21/21, updateEvaluation 94/94;
  entailment rdfs 36/36, d 1/1, owl-direct 18/18, owl-rdf-based 8/8).
- **Honest remaining.** Persistent histograms and cross-node aggregation, external approval
  platform SLA policy sync, conditional quorum escalation, distributed ledger consensus and the
  SuperAdmin control plane, rolling-upgrade execution recovery and log TTL, a cross-process push
  bus, structured manifest diff, D-O3 experiment package coverage gates, real-endpoint ablation
  and protocol E2E matrix CI gates, the upstream 3.3.0 Raft assembler, RIF entailment and the G8
  leaderboard, and final release/npm publication remain open.

## D-N6ck corrections (durable Workbench replay windows)

- **Implementation.** `packages/extensions/workbench/src/observability.ts` adds `exportState()` and
  `restore()` to `ExtensionObservationReplayLog` and `ExtensionAlarmReplayLog` together with
  `ExtensionObservationReplayState` and `ExtensionAlarmReplayState`. Restoring alarm state accepts only
  strictly increasing positive safe-integer sequences with closed-frame events (projected through
  `projectExtensionAlarmEvent`), evicts past capacity and keeps the sequence counter at or above the highest
  accepted sequence; restoring observation state accepts only 64-hex digests whose content still hashes to
  that digest, collapses consecutive duplicates and evicts past capacity.
- **Store.** The new `packages/extensions/workbench/src/replay-store.ts` exports
  `EXTENSION_REPLAY_STORE_FILENAME` (`extension-replay.json`), `EXTENSION_REPLAY_STORE_SCHEMA` (1),
  `ExtensionReplayStoreState` and `ExtensionReplayStore`. `save()` serializes both windows into one JSON
  document with `schema` and `savedAt`, skips identical payloads and writes through a temporary sibling plus
  a rename with mode 0600; failures are swallowed and the temporary file is removed. `load()` returns `null`
  for a missing, unreadable, non-object or wrong-schema file and returns empty windows for missing or
  malformed sections, leaving per-entry validation to the logs' `restore()`.
- **Gateway.** `gateway.ts` creates the store next to the replay logs, restores persisted windows at
  registration before serving streams, and persists after every alarm push and after every observation
  record, so both `alarm-<n>` and digest resume markers survive a restart and alarm numbering continues from
  the persisted counter.
- **Tests and evidence.** `packages/extensions/workbench/test/extension-observability.test.ts` adds 3 tests
  (44 in the file): the export/restore validation matrix for both logs, the store's defensive reads,
  deduplicated atomic writes and failed-write cleanup, and a second gateway on the same `dataDir` replaying
  persisted alarm frames, an observation delta chain and continued alarm numbering. `npm run verify` exits 0
  with 1437 tests (1436 pass, one `psql` skip, zero fail), 162/162 files at or above 95 percent in every
  dimension (131 at 100 percent; Workbench `gateway.ts`, `observability.ts` and `replay-store.ts`
  100/100/100/100, `extension-observation.ts` 100/100/100/100, `extension-approvals.ts`
  99.96/99.96/100/99.2, `extension-lifecycle.ts` 99.65/99.65/100/98.95, `server.ts`
  99.59/99.59/100/98.58), lint clean across 384 modules and layout gate 11 packages with zero deviations.
  `npm run verify:sparql` readback is unchanged (positiveSyntax 68/68, negativeSyntax 41/41,
  queryEvaluation 327/332 with four RIF unsupported, updateSyntaxPositive 42/42, updateSyntaxNegative 21/21,
  updateEvaluation 94/94; entailment rdfs 36/36, d 1/1, owl-direct 18/18, owl-rdf-based 8/8).
- **Honest remaining.** Persistent histograms and cross-node aggregation, external approval platform SLA
  policy sync, conditional quorum escalation, distributed ledger consensus and the SuperAdmin control plane,
  rolling-upgrade execution recovery and log TTL, a cross-process push bus, automatic replay of installed
  extension versions after restart, and structured manifest diff remain open.

## D-N6cj corrections (bounded replay of Workbench alarm push frames)

- **Implementation.** `packages/extensions/workbench/src/observability.ts` adds
  `DEFAULT_EXTENSION_ALARM_REPLAY_CAPACITY` (32), `MAX_EXTENSION_ALARM_REPLAY_CAPACITY` (128),
  `EXTENSION_ALARM_EVENT_ID_PREFIX`, `EXTENSION_ALARM_EVENT_ID_PATTERN`, `formatExtensionAlarmEventId`,
  `isExtensionAlarmEventId`, `parseExtensionAlarmEventId`, `WorkbenchExtensionAlarmReplayRecord` and
  `ExtensionAlarmReplayLog`. `push(event)` assigns the next monotonic sequence and freezes the record; the oldest
  record is evicted past capacity while sequence numbers keep increasing. `since(sequence)` returns retained
  records pushed strictly after `sequence`, or `null` when the marker was never assigned or the retained window
  starts more than one frame past it. `gateway.ts` keeps one gateway-scoped `ExtensionAlarmReplayLog`, writes
  `id: alarm-<sequence>` on every forwarded `alarm` frame, and accepts `Last-Event-ID` as an observation digest
  or an alarm event id; malformed markers answer `400 E_RESUME_UNAVAILABLE`. Resuming from an alarm marker
  replays every retained frame after it in order (each counting against `maxEvents`), then always emits a
  snapshot to re-synchronize the observation baseline; an evicted or never-issued marker falls back to a
  snapshot alone, and live pushes continue after the replayed prefix.
- **Workbench UI.** The reference page tracks the last alarm frame id, clears it once a `snapshot` or `delta`
  arrives, and sends it as `last-event-id` while no observation frame has superseded it; otherwise it keeps
  sending the observation digest, so delta-chain resume is unchanged.
- **Tests and evidence.** `packages/extensions/workbench/test/extension-observability.test.ts` adds 3 tests
  (41 in the file): monotonic ids, capacity validation, the `since` matrix and eviction boundaries; alarm
  marker replay with snapshot re-sync, invalid markers, future and evicted marks, frame budget and live
  continuation; and a full-capacity eviction walk. The existing alarm stream tests now assert alarm frame ids,
  and the Chromium Workbench panel tests stay green with digest reconnect markers. `npm run verify` exits 0
  with 1434 tests (1433 pass, one `psql` skip, zero fail), 161/161 files at or above 95 percent in every
  dimension (130 at 100 percent; Workbench `gateway.ts` and `observability.ts` 100/100/100/100,
  `extension-observation.ts` 100/100/100/100, `extension-approvals.ts` 99.96/99.96/100/99.2,
  `extension-lifecycle.ts` 99.65/99.65/100/98.95, `server.ts` 99.59/99.59/100/98.58), lint clean across 383
  modules and layout gate 11 packages with zero deviations. `npm run verify:sparql` readback is unchanged
  (positiveSyntax 68/68, negativeSyntax 41/41, queryEvaluation 327/332 with four RIF unsupported,
  updateSyntaxPositive 42/42, updateSyntaxNegative 21/21, updateEvaluation 94/94; entailment rdfs 36/36, d 1/1,
  owl-direct 18/18, owl-rdf-based 8/8).
- **Honest remaining.** Persistent histograms and cross-node aggregation, external approval platform SLA
  policy sync, conditional quorum escalation, distributed ledger consensus and the SuperAdmin control plane
  remain open.

## D-N6ci corrections (sequenced alarm activity pages and exports)

- **Implementation.** `packages/node/src/http/extension-approvals.ts` raises
  `EXTENSION_APPROVAL_STORE_SCHEMA` to 11 and adds `sequence` to
  `ExtensionApprovalAlarmActivity`. Schema 11 reads require positive strictly increasing sequences; schema 10
  reads number entries oldest first and the next write upgrades; schemas below 10 still reject an activity
  timeline. `#appendAlarmActivity` continues the sequence past eviction. `alarmActivityPage(query)` filters by
  `activity`, `kind`, `slotId`, `approvalId`, `actor`, `since` and `until`, bounds pages with exclusive
  `before`/`after` cursors and a `limit` in `[1, 500]` (default 500), and returns `{activity, metrics, page}` with
  `total`, `hasOlder`, `hasNewer`, `olderCursor` and `newerCursor`; `metrics` stays whole-timeline. Exports use
  `renderExtensionApprovalAlarmActivityCsv` (RFC 4180 quoting, stable header), `renderExtensionApprovalAlarmActivityNdjson`
  and `renderExtensionApprovalAlarmActivityExport`; parsers are `parseExtensionApprovalAlarmActivityQuery` and
  `parseExtensionApprovalAlarmActivityExportQuery`. `extension-lifecycle.ts` adds `approvalAlarmActivityPage`;
  `server.ts` extends `GET /control/extensions/lifecycle/approvals/alarms/activity` and adds
  `GET /control/extensions/lifecycle/approvals/alarms/activity/export` (`format=csv|ndjson`, raw attachment with
  content type, `content-disposition` and `x-nova-applied`). `extension-observation.ts` projects `sequence`.
- **Workbench.** `packages/extensions/workbench/src/observability.ts` adds
  `WORKBENCH_EXTENSION_ALARM_ACTIVITY_ACTIONS`, `WORKBENCH_EXTENSION_ALARM_ACTIVITY_KINDS`,
  `WorkbenchExtensionAlarmActivityFilter`, `WorkbenchExtensionAlarmActivityPageQuery`,
  `WorkbenchExtensionAlarmActivityPage`, `WORKBENCH_EXTENSION_ALARM_ACTIVITY_EXPORT_FORMATS`,
  `filterExtensionAlarmActivity`, `pageExtensionAlarmActivity` and
  `renderWorkbenchExtensionAlarmActivityExport`; `WorkbenchExtensionAlarmActivityObservation` gains `sequence`.
  `gateway.ts` adds `GET /workbench/extensions/alarm-activity` (limit 1-200, default 50, same filters and cursors)
  and `GET /workbench/extensions/alarm-activity/export`. The reference page adds the `Activity` and `Alarm`
  selects, `Load older`, `Export CSV`, sequenced timeline entries and live handling that refreshes an active
  filter and falls back to the observation overview when filters are cleared.
- **Tests and evidence.** `packages/node/test/extension-approval-alarm-activity-page.test.ts` adds 3 tests over
  filtered ledger pages, cursor walks, validation matrices, CSV/NDJSON escaping, the real HTTP activity and
  export routes and the lifecycle surface; the schema 11 migration and corruption matrix is covered in
  `extension-approval-alarm-activity.test.ts`; `packages/extensions/workbench/test/extension-observability.test.ts`
  adds 3 tests (38 in the file) over Workbench filtering, paging, validation, export rendering and both gateway
  routes; the Chromium panel test filters the timeline, checks the export link and restores the unfiltered view.
  `npm run verify` exits 0 with 1431 tests (1430 pass, one `psql` skip, zero fail), 161/161 files at or above 95
  percent in every dimension (130 at 100 percent; Workbench `gateway.ts` and `observability.ts` 100/100/100/100,
  `extension-observation.ts` 100/100/100/100, `extension-approvals.ts` 99.96/99.96/100/99.2,
  `extension-lifecycle.ts` 99.65/99.65/100/98.95, `server.ts` 99.59/99.59/100/98.58), lint clean across 383
  modules and layout gate 11 packages with zero deviations. `npm run verify:sparql` readback is unchanged
  (positiveSyntax 68/68, negativeSyntax 41/41, queryEvaluation 327/332 with four RIF unsupported,
  updateSyntaxPositive 42/42, updateSyntaxNegative 21/21, updateEvaluation 94/94; entailment rdfs 36/36, d 1/1,
  owl-direct 18/18, owl-rdf-based 8/8).
- **Honest remaining.** Bounded replay of pushed Workbench alarm frames, persistent histograms and cross-node
  aggregation, external approval platform SLA policy sync, conditional quorum escalation, distributed ledger
  consensus and the SuperAdmin control plane remain open.

## D-N6ch corrections (Workbench alarm push frames and quiet windows)

- **Implementation.** `packages/extensions/workbench/src/observability.ts` adds the closed
  seven-name `WORKBENCH_EXTENSION_ALARM_EVENT_TYPES`, the `WorkbenchExtensionAlarmEvent` frame,
  the `WorkbenchExtensionAlarmEventSource` host contract (`subscribe(listener)` answering a
  detach) and `projectExtensionAlarmEvent`, which validates `seq`, `type`, `kind`,
  `approvalId`, `at`, `deadlineAt`, optional `attempts`, `retryAt`, `snoozedUntil` and `actor`
  and throws `E_VIEW_BAD_INPUT` on malformed input. `createWorkbenchGateway` accepts
  `extensionAlarmEvents`; `/workbench/extensions/stream` subscribes after its initial snapshot
  or digest resume work, forwards each pushed event as an `alarm` SSE frame without an `id`
  line (leaving the digest resume marker untouched) and then refreshes the observation,
  emitting a delta (or a snapshot when `delta=true` is absent) only when the digest changed.
  Pushed frames count toward `maxEvents`; a malformed push, an observation read failure during
  refresh or a throwing `subscribe` closes the stream with `source_error`; `finish` and
  response close detach the subscription and a throwing detach is swallowed. `server.ts` wires
  `extensionAlarmEvents: extensionLifecycle.approvalAlarmStream()`. The Workbench UI adds
  `#extensions-alarm-events` (latest 12 pushed events, placeholder `No live alarm events.`),
  renders snoozed timeline entries as `| quiet <duration> until <ISO> [quiet active|quiet
  ended]` using the entry window and the browser clock, and refreshes the timeline from live
  deltas without a manual refresh.
- **Tests and evidence.** `packages/extensions/workbench/test/extension-observability.test.ts`
  adds 4 tests (35 in the file) covering the `projectExtensionAlarmEvent` valid and invalid
  matrices, forwarded `alarm` frames with and without a following delta, snapshot mode without
  `delta=true`, the `maxEvents` budget stopping right after an alarm frame and after its delta,
  malformed pushes, a throwing observation source, a throwing `subscribe`, a throwing detach,
  a no-op detach that still receives nothing after close, and detach on client close. The
  Chromium panel test asserts the `quiet 600ms until ... [quiet active|quiet ended]` entry
  text, the `No live alarm events.` placeholder, and a live session in which a delivered alarm
  scan and a near-due acknowledgement arrive as `alarm` frames and append a third timeline
  entry with matching live event lines without clicking Refresh. `npm run verify` exits 0 with
  1425 tests (1424 pass, one `psql` skip, zero fail), 161/161 files at or above 95 percent in
  every dimension (130 at 100 percent; Workbench `gateway.ts` and `observability.ts`
  100/100/100/100, `server.ts` 99.59/99.59/100/98.57, `extension-approvals.ts`
  99.96/99.96/100/99.17, `extension-lifecycle.ts` 99.64/99.64/100/98.95), lint clean across
  382 modules and layout gate 11 packages with zero deviations. `npm run verify:sparql`
  readback is unchanged (positiveSyntax 68/68, negativeSyntax 41/41, queryEvaluation 327/332
  with four RIF unsupported, updateSyntaxPositive 42/42, updateSyntaxNegative 21/21,
  updateEvaluation 94/94; entailment rdfs 36/36, d 1/1, owl-direct 18/18, owl-rdf-based 8/8).
- **Honest remaining.** Persistent histograms and cross-node aggregation, a paginated and
  exportable timeline, external approval platform SLA policy sync, conditional quorum
  escalation, distributed ledger consensus and the SuperAdmin control plane remain open.

## D-N6cg corrections (approval alarm activity timeline)

- **Implementation.** `packages/node/src/http/extension-approvals.ts` raises
  `EXTENSION_APPROVAL_STORE_SCHEMA` to 10, adds `MAX_EXTENSION_APPROVAL_ALARM_ACTIVITY` (500),
  the closed `ExtensionApprovalAlarmActivityKind` (`acknowledged`, `snoozed`),
  `ExtensionApprovalAlarmActivity`, `ExtensionApprovalAlarmActorCount`,
  `ExtensionApprovalAlarmMetrics` and `ExtensionApprovalLedgerDocument` shapes.
  `acknowledgeAlarm` and `snoozeAlarm` append one frozen entry (with `slotId`, `at`,
  optional `actor` and, for snoozes, `snoozedUntil`) inside the same locked mutation and
  the timeline is trimmed to the newest 500 entries. `ExtensionApprovalLedger.alarmActivity(limit?)`
  validates the limit in 1-500 and returns the newest entries oldest first, and
  `alarmMetrics()` aggregates totals and per-actor counts ordered by total descending,
  then actor name ascending, with unnamed (`null`) actions last. `ExtensionApprovalStore`
  reads and writes `{schema, records, alarmActivity}`: schema 1-9 documents load with an
  empty timeline (a timeline on an older schema is corrupt), schema 10 requires an array
  and validates every entry against the closed key set. `parseExtensionApprovalAlarmActivityLimit`
  parses the `limit` query parameter. `ExtensionLifecycleSurface.approvalAlarmActivity(limit?)`
  returns frozen `{activity, metrics}`; `server.ts` adds
  `GET /control/extensions/lifecycle/approvals/alarms/activity?limit=N` (400 on unknown query
  keys or invalid limits, 503 without lifecycle settings); `index.ts` exports the new
  constant, parser and types.
- **Observation and Workbench.** `extension-observation.ts` projects `alarmMetrics` and
  `alarmActivity`. `packages/extensions/workbench/src/observability.ts` adds
  `WorkbenchExtensionAlarmActivityObservation`, `WorkbenchExtensionAlarmActorObservation` and
  `WorkbenchExtensionAlarmMetricsObservation`, inserts `alarmMetrics` and `alarmActivity`
  into `EXTENSION_OBSERVATION_FIELDS` after `approvalMetrics`, carries them on the overview,
  slices entries with `sliceExtensionAlarmActivity` (limit and time window) and adds
  `alarmAcknowledgements`, `alarmSnoozes` and `alarmActors` to the summary. The Workbench UI
  adds `#extensions-alarm-summary` and `#extensions-alarm-activity`, rendering entries with
  timestamp, kind, action, slot, approval id, actor and snooze deadline.
- **Tests and evidence.** `packages/node/test/extension-approval-alarm-activity.test.ts`
  adds 5 real tests covering the in-memory ledger timeline and actor ordering, durable
  schema 10 persistence with schema 9 migration and a corrupt-document matrix, 500-entry
  eviction on read and in memory, the lifecycle surface and HTTP route with 400/503 and
  delivery suppression checks, and the observation and Workbench delta projection;
  `extension-observability.test.ts` adds a test for alarm slicing, summary and deltas;
  the Chromium panel test asserts the rendered alarm summary and entries; existing schema
  assertions and fixtures move to schema 10. `npm run verify` exits 0 with 1421 tests
  (1420 pass, one `psql` skip, zero fail), 161/161 files at or above 95 percent in every
  dimension (130 at 100 percent; `extension-approvals.ts` 99.96/99.96/100/99.17,
  `extension-lifecycle.ts` 99.64/99.64/100/98.95, `server.ts` 99.59/99.59/100/98.57,
  `extension-observation.ts` and Workbench `observability.ts` 100/100/100/100), lint clean
  across 382 modules and layout gate 11 packages with zero deviations. `npm run verify:sparql`
  readback is unchanged (positiveSyntax 68/68, negativeSyntax 41/41, queryEvaluation 327/332
  with four RIF unsupported, updateSyntaxPositive 42/42, updateSyntaxNegative 21/21,
  updateEvaluation 94/94; entailment rdfs 36/36, d 1/1, owl-direct 18/18, owl-rdf-based 8/8).
- **Honest remaining.** Persistent histograms and cross-node aggregation, a Workbench
  alarm timeline that consumes the SSE alarm push channel directly and surfaces active
  quiet windows, external SLA policy sync, conditional quorum escalation, distributed
  ledger consensus and the SuperAdmin control plane remain open.

## D-N6cf corrections (approval alarm quiet windows)

- **Implementation.** `packages/node/src/http/extension-approvals.ts` adds
  `MAX_EXTENSION_APPROVAL_QUIET_WINDOWS` (16), the closed `quietWindows` alarm setting
  and `ExtensionApprovalQuietWindow` shape (`slot?`, `days`, `startMinute`, `endMinute`),
  strict validation with sorted frozen weekday lists and frozen windows, and
  `extensionApprovalQuietWindowActive`, `resolveExtensionApprovalQuietWindows` and
  `isExtensionApprovalAlarmQuiet` evaluating UTC minutes with an exclusive end minute and
  midnight wrap. `ExtensionApprovalAlarmNotifier` accepts `quietWindows` (closed schema
  and frozen getter) and skips delivery while a matching window is active in both direct
  mode and outbox draining without recording a ledger marker or retry attempt; outbox
  entries remain `queued` for the next pass and a spent retry budget still settles
  `dead`. `ExtensionLifecycleSurface.approvalAlarmQuiet(now?)` returns frozen configured
  and active windows, the notifier receives the configured windows, and `server.ts` adds
  `GET /control/extensions/lifecycle/approvals/alarms/quiet` returning `{windows, active}`.
  `index.ts` exports the new constant, helpers and type; the ledger schema stays 9.
- **Tests and evidence.** `packages/node/test/extension-approval-alarm-quiet-windows.test.ts`
  adds 7 real tests: closed settings validation and normalisation, UTC boundary and wrap
  evaluation, slot scoping and overlap ordering, notifier option validation, direct-mode
  suppression and resume at the exclusive end minute, outbox deferral without attempts
  and dead-lettering of spent budgets during quiet, and real lifecycle-surface plus
  HTTP route coverage including 400 and 503 matrices. `npm run verify` exits 0 with
  `1415 tests (1414 pass, one `psql` skip, zero fail), 161/161 files at or above 95 percent in every dimension (130 at 100 percent; `extension-approvals.ts` 99.96/99.96/100/99.29, `extension-lifecycle.ts` 99.64/99.64/100/98.95, `server.ts` 99.59/99.59/100/98.57), lint clean across 381 modules and layout gate 11 packages with zero deviations`; `npm run verify:sparql` exits 0 with positiveSyntax 68/68,
  negativeSyntax 41/41, queryEvaluation 327/332 (four RIF unsupported),
  updateSyntaxPositive 42/42, updateSyntaxNegative 21/21, updateEvaluation 94/94 and
  entailment rdfs 36/36, d 1/1, owl-direct 18/18, owl-rdf-based 8/8 (readback unchanged).
- **Honest remaining.** Acknowledgement/snooze time series with actor dimensions, a
  Workbench alarm timeline consuming the push channel and surfacing quiet windows,
  persistent histograms and cross-node aggregation, external SLA policy sync, conditional
  quorum escalation, distributed ledger consensus and the SuperAdmin control plane remain
  open.

## D-N6ce corrections (approval alarm outbox and push stream)

- **Implementation.** `packages/node/src/http/extension-alarm-outbox.ts` adds
  `EXTENSION_APPROVAL_ALARM_OUTBOX_FILE` (`extension-alarm-outbox.json`),
  `EXTENSION_APPROVAL_ALARM_OUTBOX_SCHEMA` (1), bounded entry defaults (200, range
  1-1000), the closed four-state set (`queued`, `delivered`, `dead`, `cancelled`),
  `extensionApprovalAlarmOutboxEntryId`, and `ExtensionApprovalAlarmOutbox` with
  `enqueue` (idempotent per approval/kind/deadline window, evicting the oldest settled
  entry at capacity and answering `429 E_EXTENSION_APPROVAL_LIMIT` when every entry is
  queued), `markDelivered`, `markRetry`, `markDead`, `markCancelled`, `list`, `get`,
  `stats` and atomic locked file persistence with strict corrupt-document parsing.
  `packages/node/src/http/extension-alarm-stream.ts` adds the closed seven-type event set
  (`alarm.enqueued`, `alarm.delivered`, `alarm.failed`, `alarm.dead`, `alarm.cancelled`,
  `alarm.acknowledged`, `alarm.snoozed`), `ExtensionApprovalAlarmStream` with monotonic
  sequence numbers, a bounded replay window (default 256, range 1-4096), `publish`,
  `subscribe`, `replay`, isolated subscriber callbacks and `latestSeq`/`oldestSeq`/`size`/
  `subscriberCount`, `validateExtensionApprovalAlarmEventInput`,
  `parseExtensionApprovalAlarmStreamOptions` (closed keys `maxEvents`, `timeoutMs`,
  `heartbeatMs`; `Last-Event-ID` invalid, negative or ahead answers
  `409 E_RESUME_UNAVAILABLE`), and `pipeExtensionApprovalAlarmStream` (subscribes before
  replay, `id:`-stamped `alarm` frames, `: heartbeat` comments, id-less `closed` frame
  with `max_events` or `timeout`, subscriber and timer cleanup on close).
- **Notifier, surface and routes.** `ExtensionApprovalAlarmNotifier` accepts `outbox` and
  `stream`, queues due windows before delivery, drains queued entries due for an attempt
  (crash leftovers, pre-marked deliveries settled silently, stale windows, disabled kinds,
  vanished records, active snoozes, future retries and pre-spent retry budgets), updates
  the outbox and ledger together on delivery, retry, exhaustion and cancellation, emits
  one event per transition, and never lets subscriber or concurrent settlement failures
  reject a pass; the ledger schema stays 9. `ExtensionLifecycleSurface` accepts
  `approvalAlarmOutboxFile`, exposes `approvalAlarmOutbox()` and
  `approvalAlarmStream()`, and publishes acknowledgement and snooze events.
  `server.ts` persists `<dataDir>/extension-alarm-outbox.json` and adds
  `GET /control/extensions/lifecycle/approvals/alarms/outbox` (`{entries, stats}`) and
  `GET /control/extensions/lifecycle/approvals/alarms/stream`.
- **Tests and evidence.** `packages/node/test/extension-alarm-outbox-stream.test.ts`
  adds 15 real tests: outbox validation, idempotent enqueue, transitions and settled
  eviction; locked persistence across instances with corrupt-document and read/write
  failure matrices; event validation, bounded replay and subscriber isolation; SSE query
  and resume parsing; pipe replay/live frames, limit/timeout/heartbeat handling and
  close detachment over fake and raw socket responses; notifier durable retry across a
  simulated restart; dead-lettering with a single terminal event; stale, vanished,
  disabled, snoozed, future-retry and pre-marked outbox work; concurrent settlement
  races; direct-mode events; lifecycle surface durable outbox and ack/snooze/expired
  events; and two real HTTP suites for live streaming, `Last-Event-ID` replay, outbox
  snapshots, idle heartbeats/timeouts and route error matrices. `npm run verify` exits 0
  with 1408 tests (1407 pass, one `psql` skip, zero fail), 161/161 files at or above 95 percent in every dimension (130 at 100 percent; `extension-alarm-outbox.ts` 100/100/100/100, `extension-alarm-stream.ts` 100/100/100/99.12, `extension-approvals.ts` 99.96/99.96/100/99.26, `extension-lifecycle.ts` 99.64/99.64/100/98.94, `server.ts` 99.58/99.58/100/98.57), lint clean across 380 modules and layout gate 11 packages with zero deviations; `npm run verify:sparql` exits 0 with positiveSyntax 68/68,
  negativeSyntax 41/41, queryEvaluation 327/332 (four RIF unsupported),
  updateSyntaxPositive 42/42, updateSyntaxNegative 21/21, updateEvaluation 94/94 and
  entailment rdfs 36/36, d 1/1, owl-direct 18/18, owl-rdf-based 8/8 (readback unchanged).
- **Honest remaining.** Quiet-hour windows and acknowledgement/snooze time series with
  actor dimensions, a Workbench alarm timeline consuming the push channel, persistent
  histograms and cross-node aggregation, external SLA policy sync, distributed ledger
  consensus and the SuperAdmin control plane remain open.

## D-N6cd corrections (approval alarm snooze policies and acknowledgement metrics)

- **Implementation.** `packages/node/src/http/extension-approvals.ts` adds
  `DEFAULT_EXTENSION_APPROVAL_ALARM_SNOOZE_MS` (300000) and materializes
  `ExtensionApprovalAlarmSettings.defaultSnoozeMs` (default 300000, bounded
  `[1, 604800000]`) and `snoozeTemplates` (known extension slot ids mapped to bounded
  durations, at most seven entries) on `ResolvedExtensionApprovalAlarm`.
  `ExtensionApprovalAlarmSnoozeBody.snoozeMs` becomes optional; the parser validates
  explicit durations in `[1, 604800000]` and closed keys, and
  `resolveExtensionApprovalAlarmSnoozeMs(alarms, slotId)` selects the slot template,
  then the deployment default, then the built-in default. `ExtensionLifecycleSurface.snoozeApprovalAlarm`
  accepts an omitted duration, resolves it from the record slot (unknown id
  `E_NOT_FOUND`) and keeps an explicit duration authoritative; the HTTP snooze route
  forwards omission. `ExtensionApprovalMetrics` adds `nearDueAcknowledged`,
  `nearDueSnoozed`, `expiredAcknowledged` and `expiredSnoozed` counting only
  current-window acknowledgements and unelapsed snoozes. The ledger schema stays 9.
- **Surface, observation and Workbench.** `extension-observation.ts` and Workbench
  `WorkbenchExtensionApprovalMetricsObservation` project the four counters;
  `summarizeExtensionObservation` adds `acknowledgedApprovals` and `snoozedApprovals`;
  `ui/app.mjs` extends the pending summary to `(expired N, near due N, acked A, snoozed S)`.
  `index.ts` and `extension-lifecycle.ts` export the new constant and resolver.
- **Tests and evidence.** `packages/node/test/extension-approval-alarm-snooze-policy.test.ts`
  adds 5 tests: closed settings parsing with bounds and slot validation; snooze body
  omission and explicit-duration validation; real HTTP snooze resolution across slot
  template, global default, explicit override, invalid duration and unknown id; ledger
  metrics with active and elapsed snoozes, current and stale windows; real lifecycle
  surface, observation counters and delivery suppression. Updated settings assertions
  in `extension-approval-alarms.test.ts` and `extension-approval-alarm-retries.test.ts`,
  metrics expectations in `extension-approval-sla.test.ts`, observation fixtures in
  `extension-observation.test.ts` and Workbench `extension-observability.test.ts`,
  summary expectations in the Workbench unit test and the browser summary assertion.
  `npm run verify` exits 0 with 1393 tests (1392 pass, one `psql` skip, zero fail), 159/159 files at or above 95% in every dimension (129 at 100%; `extension-approvals.ts` 100/100/100/99.52, `extension-lifecycle.ts` 99.62/99.62/100/98.91, `extension-observation.ts`, workbench `observability.ts` and `gateway.ts` all 100/100/100/100, `server.ts` 99.58/99.58/100/98.56), lint clean across 377 modules and layout gate 11 packages with zero deviations; `npm run verify:sparql` exits 0 with
  positiveSyntax 68/68, negativeSyntax 41/41, queryEvaluation 327/332 (4 RIF unsupported), updateSyntaxPositive 42/42, updateSyntaxNegative 21/21, updateEvaluation 94/94 and entailment rdfs 36/36, d 1/1, owl-direct 18/18, owl-rdf-based 8/8.
- **Honest remaining.** Quiet-hour windows, acknowledgement/snooze time series,
  persistent outbound queue workers, push/SSE alarm channels, persistent histograms,
  cross-node aggregation, external SLA policy sync, distributed ledger consensus and
  the SuperAdmin control plane remain open.

## D-N6cc corrections (approval alarm acknowledgements and snooze windows)

- **Implementation.** `packages/node/src/http/extension-approvals.ts` raises
  `EXTENSION_APPROVAL_STORE_SCHEMA` to 9 (`LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V8` is
  8; schemas 1 through 8 still load and rewrite as 9 on the next mutation; alarm retry
  fields remain valid from schema 8 while acknowledgements and snoozes are accepted only
  in schema 9 and reject the whole record as corrupt earlier). `STORED_APPROVAL_KEYS`
  gains `nearDueAlarmAck`, `expiredAlarmAck`, `nearDueAlarmSnooze` and
  `expiredAlarmSnooze`. New exported types: `ExtensionApprovalAlarmAck`
  (`{deadlineAt, acknowledgedAt, acknowledgedBy?}`), `ExtensionApprovalAlarmSnooze`
  (`{deadlineAt, snoozedUntil, snoozedBy?}`), `ExtensionApprovalAlarmAckBody` and
  `ExtensionApprovalAlarmSnoozeBody`; constants `MIN_EXTENSION_APPROVAL_ALARM_SNOOZE_MS`
  1 and `MAX_EXTENSION_APPROVAL_ALARM_SNOOZE_MS` 604800000. Parsing validates closed keys,
  integer timestamps at or after `requestedAt`, optional actor text at 128 characters,
  pending vs expired state, exact expiry windows and delivered markers: an
  acknowledgement requires the delivered alarm marker for its window, a snooze requires
  that the window is not yet delivered, and an expired form requires
  `deadlineAt === expiredAt`. `ExtensionApprovalLedger.acknowledgeAlarm(approvalId, kind,
  deadlineAt, acknowledgedBy?)` validates arguments, the deadline floor, projection
  state, exact deadline and delivered marker, refuses a repeat acknowledgement with
  `E_EXTENSION_APPROVAL_STATE` and stamps the ledger clock. `snoozeAlarm(approvalId,
  kind, deadlineAt, snoozeMs, snoozedBy?)` bounds `snoozeMs` to
  `[1, MAX_EXTENSION_APPROVAL_ALARM_SNOOZE_MS]`, stores `now + snoozeMs`, replaces an
  earlier snooze for the same window and refuses delivered windows. `withoutAlarmState`
  clears retries, acknowledgements and snoozes on `decide` (rejected and approved),
  `markEscalated`, `markAlarmed`, `markAlarmFailed` and the pending-to-expired
  projection. `ExtensionApprovalAlarmNotifier.alarmDueNow` skips a window while
  `now < snoozedUntil` and ignores snoozes keyed to another window.
  `ExtensionLifecycleSurface` adds `acknowledgeApprovalAlarm` and `snoozeApprovalAlarm`;
  `parseExtensionApprovalAlarmAckBody` and `parseExtensionApprovalAlarmSnoozeBody`
  validate closed request bodies; `server.ts` registers
  `POST /control/extensions/lifecycle/approvals/{approvalId}/alarms/ack` and
  `.../alarms/snooze` with the request principal as actor fallback;
  `extension-observation.ts` and workbench `observability.ts` project
  `nearDueAlarmAcknowledgedAt`, `nearDueAlarmSnoozedUntil`,
  `expiredAlarmAcknowledgedAt` and `expiredAlarmSnoozedUntil`; `ui/app.mjs` appends
  ` [alarm snoozed]` and ` [alarm ack]` after the retry suffix; `index.ts` exports the
  new constants, parsers and types.
- **Semantics and boundaries.** Acknowledgements and snoozes are keyed by the deadline
  window like retries, so an escalation or decision clears stale state and a new window
  never inherits an acknowledgement or snooze from its predecessor. A snooze only delays
  delivery: the retry budget continues to belong to failed attempts, a snooze that
  elapses lets the next pass deliver, and a successful delivery clears the snooze. A
  delivered window refuses further snoozes and accepts one acknowledgement; acknowledgement
  timestamps, snooze boundaries and actors are persisted for audit. Suppression remains
  per window and per record with no global quiet-hours window, no persistent outbound
  queue worker, no push/SSE alarm channel and no cross-node aggregation; the distributed
  ledger consensus, SuperAdmin control plane, remaining D-O3 experiment packages,
  Workbench/AI ablations and the npm release remain open.
- **Tests and evidence.** `packages/node/test/extension-approval-alarm-acks.test.ts`
  adds 9 tests: body and bound validation; ledger acknowledgement state (argument, floor,
  unknown id, wrong state/window, delivered-marker requirement, repeat refusal, payload
  persistence across reloads and both kinds); ledger snooze state (bounds, floor, state
  and window errors, delivered-window refusal, replacement, clearing on failure and
  delivery, both kinds); notifier suppression until `snoozedUntil`, clearing on delivery
  and expired windows; stale snoozes from an earlier window ignored; schema-8 migration to
  9, four valid schema-9 shapes and 40 malformed ack/snooze corrupt cases; transitions and
  expiry projections clearing stale state; real lifecycle surface, real HTTP control
  routes with validation and conflict statuses, observation projections and the
  browser snoozed-to-alarmed-to-acked label flow with zero axe violations. Updated
  schema assertions in eight approval test files and observation fixtures in
  `extension-observation.test.ts` and `extension-observability.test.ts`. `npm run verify`
  exits 0 with 1388 tests (1387 pass, one `psql` skip, zero fail), 159/159 files at or above 95% in every dimension (129 at 100%; `extension-approvals.ts` 100/100/100/99.57, `extension-lifecycle.ts` 99.62/99.62/100/98.9, `extension-observation.ts`, workbench `observability.ts` and `gateway.ts` all 100/100/100/100, `server.ts` 99.58/99.58/100/98.56), lint clean across 376 modules and layout gate 11 packages with zero deviations; `npm run verify:sparql` exits 0 with positiveSyntax 68/68, negativeSyntax 41/41, queryEvaluation 327/332 (4 RIF unsupported), updateSyntaxPositive 42/42, updateSyntaxNegative 21/21, updateEvaluation 94/94 and entailment rdfs 36/36, d 1/1, owl-direct 18/18, owl-rdf-based 8/8.

## D-N6cb corrections (approval SLA alarm retries and ledger schema 8)

- **Gap.** After D-N6ca a failed alarm delivery left the record unmarked, so a failing
  sink re-sent on every scan with no attempt bound, no backoff, no persisted failure
  state and no way to tell from the ledger that a window was retrying or exhausted. A
  compatibility bug also surfaced: D-N6ca gated the schema-6 `escalationCount` check on
  the current schema constant, so schema 6 ledgers that already stored an escalation
  count (as written since schema 6 shipped) were rejected as corrupt.
- **Implementation.** `packages/node/src/http/extension-approvals.ts`: new exported type
  `ExtensionApprovalAlarmRetry` (`{deadlineAt, attempts, retryAt}`); constants
  `DEFAULT_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS` 3,
  `MIN_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS` 1,
  `MAX_EXTENSION_APPROVAL_ALARM_MAX_ATTEMPTS` 10,
  `DEFAULT_EXTENSION_APPROVAL_ALARM_BACKOFF_MS` 1000,
  `MAX_EXTENSION_APPROVAL_ALARM_BACKOFF_MS` 3600000 and internal
  `MAX_STORED_APPROVAL_ALARM_ATTEMPTS` 1000; `EXTENSION_APPROVAL_STORE_SCHEMA` raised to
  8 with `LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V7` 7 in the accepted read schemas;
  schema guards are explicit (`escalationCount` required from schema 6, alarm markers
  required from schema 7, retry state only in schema 8). `APPROVAL_ALARM_KEYS` gains
  `maxAttempts` and `backoffMs`, parsed by `parseApprovalAlarmSettings` with bounds
  `[1, 10]` and `[0, 3600000]` and frozen into `ResolvedExtensionApprovalAlarm`; the
  notifier options, getters and constructor validate the same bounds under
  `extensionApprovalAlarm.maxAttempts` / `.backoffMs`. `STORED_APPROVAL_KEYS` gains
  `nearDueAlarmRetry` and `expiredAlarmRetry`; `parseStoredAlarmRetry` validates the
  closed `{deadlineAt, attempts, retryAt}` shape (integer deadline at or after
  `requestedAt`, attempts in `[1, 1000]`, non-negative integer retry time) and
  `parseStoredApprovalRecord` accepts a near-due retry only on a pending record whose
  window differs from a delivered near-due marker, an expired retry only on an expired
  record whose window equals `expiredAt` and differs from a delivered expired marker,
  and rejects retry fields in schema 7 or below. `withoutAlarmRetries` strips retry state
  on `decide`, `markEscalated`, `markAlarmed` and the expiry projection in `#project`.
  `ExtensionApprovalLedger.markAlarmFailed(approvalId, kind, deadlineAt, retryAt)`
  validates arguments and floor (`E_VALIDATION_FAILED`), looks the record up
  (`E_NOT_FOUND`), requires the projected state matching the kind and the exact window
  deadline, refuses an already-alarmed window (`E_EXTENSION_APPROVAL_STATE`), increments
  `attempts` for the same window or restarts at one for a new one, refuses more than
  1000 stored attempts (`E_EXTENSION_APPROVAL_LIMIT`) and writes atomically.
  `ExtensionApprovalAlarmNotifier` gates due records on `attempts < maxAttempts` and
  `now >= retryAt`, records a failed delivery with
  `retryAt = now + min(backoffMs * 2 ^ (attempts - 1), 3600000)` and swallows retry
  write failures caused by concurrent decisions, escalations or window moves as well as
  marker write failures after a successful call. `extension-lifecycle.ts` passes both
  options from configuration; `extension-observation.ts` and workbench `observability.ts`
  project `nearDueAlarmAttempts`/`nearDueAlarmRetryAt`/`expiredAlarmAttempts`/
  `expiredAlarmRetryAt` (zero / `null` when not retrying); `ui/app.mjs` appends
  ` [alarm retry <attempts>]` after ` [alarmed]` when `nearDueAlarmRetryAt` is a number;
  `index.ts` exports the new constants and type.
- **Semantics and boundaries.** Retry state is keyed by the deadline window, so a second
  process sharing the ledger sees the same attempt budget and a restart continues where
  the failed attempt stopped; an escalation that moves the deadline starts a fresh budget
  at one attempt while keeping the old delivery marker. The budget counts failed
  attempts only: once `attempts` reaches `maxAttempts`, no later `retryAt` re-opens the
  window even if the gate recovers. `backoffMs: 0` retries on the next pass. A failure
  that races a decision or escalation writes nothing instead of overwriting newer state.
  Retries remain in-process best effort with no acknowledgement, no suppression window
  beyond the per-window budget, no durable outbound queue worker, no push/SSE alarm
  channel and no cross-node aggregation; the distributed ledger consensus, SuperAdmin
  control plane, remaining D-O3 experiment packages, Workbench/AI ablations and the npm
  release remain open.
- **Tests and evidence.** `packages/node/test/extension-approval-alarm-retries.test.ts`
  adds 8 tests: retry settings bounds and defaults; notifier option validation and
  getters; ledger retry state (argument, floor, state and window errors, same-window
  increments, persistence across reloads, clearing on `markAlarmed`, escalation restart,
  expired retries, schema-7 migration, schema-6 escalation-count compatibility and the
  malformed retry corrupt matrix); the 1000-attempt storage bound; notifier exponential
  backoff (1111/1000/2000/4000 timing), budget exhaustion, zero-backoff recovery and
  expired retries; concurrent decisions during an in-flight gate call; the real
  lifecycle surface with observation projection, and observation ignoring retry
  state that belongs to another window. Updated fixtures and assertions: schema
  constants in six approval test files, observation fixtures in
  `extension-observation.test.ts` and workbench `extension-observability.test.ts`, and
  `workbench-extensions-browser.test.ts` (failing alarm pass, ` [alarm retry 1]` label,
  successful delivery and ` [alarmed]`, zero axe violations). `npm run verify` exits 0
  with 1379 tests (1378 pass, one `psql` skip, zero fail), 159/159 files at or above 95% in every dimension (129 at 100%; `extension-approvals.ts` 99.97/99.97/100/99.51, `extension-lifecycle.ts` 99.61/99.61/100/98.9, `extension-observation.ts`, workbench `observability.ts` and `gateway.ts` all 100/100/100/100, `server.ts` 99.58/99.58/100/98.56), lint clean across 375 modules and layout gate 11 packages with zero deviations; `npm run verify:sparql` exits 0 with positiveSyntax 68/68, negativeSyntax 41/41, queryEvaluation 327/332 (4 RIF unsupported), updateSyntaxPositive 42/42, updateSyntaxNegative 21/21, updateEvaluation 94/94 and entailment rdfs 36/36, d 1/1, owl-direct 18/18, owl-rdf-based 8/8.

## D-N6ca corrections (approval SLA alarm delivery and ledger schema 7)

- **Gap.** After D-N6k the near-due signal lived only in the Workbench summary and label;
  nothing delivered a due-date alert to the configured gate, a restart or second process
  had no per-window delivery state, and the ledger could not remember which deadline
  window had already been alarmed.
- **Implementation.** `packages/node/src/http/extension-approvals.ts` raises
  `EXTENSION_APPROVAL_STORE_SCHEMA` to 7 (`LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V6` is
  6; schemas 1 through 6 still load; a schema-6 ledger has no alarm markers and is
  rewritten as schema 7 on the next mutation), adds `nearDueAlarmDeadlineAt` and
  `expiredAlarmDeadlineAt` to `STORED_APPROVAL_KEYS` and validates them on read (both only
  in schema 7 and above; `nearDueAlarmDeadlineAt` an integer at or after `requestedAt`;
  `expiredAlarmDeadlineAt` an integer equal to the stored `expiredAt`, which must be
  present; any violation rejects the whole record as corrupt). New exported types:
  `ExtensionApprovalAlarmKind` (`'near-due' | 'expired'`),
  `ExtensionLifecycleApprovalAlarm` (`{approvalId, kind, requestedAt, deadlineAt,
  emittedAt, remainingMs}`), `ExtensionApprovalAlarmSettings` (`{intervalMs?, nearDue?,
  expired?}`), `ResolvedExtensionApprovalAlarm`, `ExtensionApprovalAlarmNotifierOptions`,
  and the optional `ExtensionLifecycleGate.alarm?(request, alarm)`. Constants:
  `DEFAULT_EXTENSION_APPROVAL_ALARM_INTERVAL_MS` 30000,
  `MIN_EXTENSION_APPROVAL_ALARM_INTERVAL_MS` 100,
  `MAX_EXTENSION_APPROVAL_ALARM_INTERVAL_MS` 3600000. `APPROVAL_SETTINGS_KEYS` gains
  `alarms`; `parseApprovalAlarmSettings` enforces the closed `APPROVAL_ALARM_KEYS`
  (`intervalMs`, `nearDue`, `expired`) with `ConfigError` paths under
  `extensionLifecycle.approvals.alarms`, defaults `intervalMs` to 30000 and both booleans
  to `true`, freezes the resolved object, and `parseExtensionApprovalSettings` answers
  `ConfigError('extensionLifecycle.approvals.alarms', 'requires a gate with an alarm
  function')` when `alarms` is configured without a gate `alarm` function.
  `ExtensionApprovalLedger.markAlarmed(approvalId, kind, deadlineAt)` validates its
  arguments (`E_VALIDATION_FAILED`), looks the record up inside `#mutate` (`E_NOT_FOUND`),
  projects it at the ledger clock, rejects a deadline before
  `max(requestedAt, escalatedAt ?? 0)` (`E_VALIDATION_FAILED`), requires the projected
  state to match the kind (`pending` for `near-due` at exactly `deadlineAt(record)`,
  `expired` for `expired` at exactly `expiredAt`; any other state, a mismatched window or
  an already marked window answers `E_EXTENSION_APPROVAL_STATE`), and writes the marker
  through the existing atomic lock-and-rename mutation. `createWebhookExtensionGate`
  returns an `alarm(request, alarm)` that POSTs the request body with
  `x-nova-approval-id`, `x-nova-approval-alarm` (`near-due` or `expired`) and
  `x-nova-approval-deadline`, reusing the bearer token and timeout and ignoring the answer
  body; a non-2xx answer throws `approval webhook answered HTTP <status>`.
  `ExtensionApprovalAlarmNotifier` (`ALARM_NOTIFIER_OPTION_KEYS`: `ledger`, `gate`,
  `intervalMs`, `nearDue`, `expired`, `nearDueMs`, `now`) validates every option, exposes
  `running`, `intervalMs`, `nearDue`, `expired` and `nearDueMs`, starts an idempotent
  unref'ed `setInterval` guarded by an in-flight flag (`start()`/`stop()` idempotent), and
  implements `alarmDueNow()`: one clock read and one `ledger.list()` pass queue a
  `near-due` alarm for a pending record whose `deadlineAt - now <= nearDueMs` and whose
  `nearDueAlarmDeadlineAt` differs from that deadline, and an `expired` alarm for an
  expired-projected record whose `expiredAlarmDeadlineAt` differs from its deadline; each
  queued alarm is built with a fresh `now()`, frozen, delivered through
  `gate.alarm(request, alarm)`, marked through `ledger.markAlarmed` only on success, and
  failures are isolated so remaining records still run and the returned count only counts
  delivered alarms. `extension-lifecycle.ts` constructs and starts the notifier when
  `parsed.approvals?.alarms` exists, stops it in `close()`, and adds
  `ExtensionLifecycleSurface.deliverApprovalAlarms()` (0 when unconfigured).
  `extension-observation.ts` projects `nearDueAlarmDeadlineAt` and
  `expiredAlarmDeadlineAt` (`null` when absent); workbench `observability.ts` adds both
  required fields to `WorkbenchExtensionApprovalObservation`; `ui/app.mjs` appends
  ` [alarmed]` after ` [due soon]` when `typeof approval.deadlineAt === 'number' &&
  approval.nearDueAlarmDeadlineAt === approval.deadlineAt`; `server.ts` registers
  `POST /control/extensions/lifecycle/approvals/alarms` (no query keys, `{delivered}`,
  before `:approvalId`, `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE` without a lifecycle);
  `index.ts` exports the new constants, class and types.
- **Semantics and boundaries.** Markers are keyed by the exact deadline window, so a
  process restart, a second process sharing the ledger or a repeated manual pass delivers
  nothing twice, while an escalation that moves the deadline re-arms both alarm kinds for
  the new window without clearing the old marker. Expired alarms use the expiry-projected
  `ledger.list()` view, so they fire without waiting for a sweep, and the sweep itself
  never resets an alarm marker. Markers are written only after the gate call resolves; a
  rejected gate call leaves the record unchanged for the next pass. Timer ticks that throw
  at the ledger-read level (for example a corrupt file) are swallowed by the notifier and
  the next tick resumes once the ledger is readable again; `alarmDueNow()` still rejects
  the caller on such a read failure. Alarms remain best effort: there is no retry budget,
  backoff, acknowledgement, suppression window or durable outbound queue, no persisted
  histogram or cross-node aggregation, no external approval-platform SLA policy, no
  push/SSE alarm channel, and the distributed ledger consensus, SuperAdmin control plane,
  remaining D-O3 experiment packages, Workbench/AI ablations and the npm release remain
  open.
- **Tests and evidence.** `packages/node/test/extension-approval-alarms.test.ts` adds 7
  tests: settings validation over the closed `alarms` object (defaults, bounds, malformed
  matrix, unknown keys, missing gate `alarm`); notifier option validation and
  `start()`/`stop()` idempotence; ledger alarm markers under an injected clock (argument,
  state and window errors, persistence across reloads, re-arming after `markEscalated`,
  schema-6 migration and the malformed-marker corrupt matrix); delivery windows (failed
  gate leaves no marker, near-due and expired payloads with exact `remainingMs`, one
  delivery per window, boundary ticks at deadline-1 and deadline, kind toggles); real
  timer ticks (overlapping-tick guard, marker write, corrupt-ledger tick swallowed and
  recovery after the file is restored); a real HTTP server for the webhook gate (headers,
  body, bearer token, 503 failure and recovery); and a real lifecycle surface plus
  `createNovaServer` route (manual delivery, observation projection, `{delivered}`,
  repeat pass 0, query rejection 400 and `503` without a lifecycle). Updated fixtures and
  assertions: schema constants in six approval test files, observation fixtures in
  `extension-observation.test.ts` and workbench `extension-observability.test.ts`, and the
  browser label in `workbench-extensions-browser.test.ts` (asserts ` [alarmed]` and zero
  axe violations). `npm run verify` exits 0 with 1371 tests (1370 pass, one `psql` skip, zero fail), 159/159 files at or above 95% in every dimension (129 at 100%; `extension-approvals.ts` 99.97/99.97/100/99.47, `extension-lifecycle.ts` 99.61/99.61/100/98.9, `extension-observation.ts`, workbench `observability.ts` and `gateway.ts` all 100/100/100/100, `server.ts` 99.58/99.58/100/98.56), lint clean across 374 modules and layout gate 11 packages with zero deviations; `npm run verify:sparql`
  exits 0 with positiveSyntax 68/68, negativeSyntax 41/41, queryEvaluation 327/332 (4 RIF unsupported), updateSyntaxPositive 42/42, updateSyntaxNegative 21/21, updateEvaluation 94/94 and entailment rdfs 36/36, d 1/1, owl-direct 18/18, owl-rdf-based 8/8.

## D-N6k corrections (approval SLA metrics and near-due alarms)

- **Gap.** After D-N6j operators could see each approval's `deadlineAt`, but nothing
  summarised how many pending approvals were about to expire or when the next deadline
  fell, control API responses still omitted `deadlineAt`, and the Workbench had no
  near-due signal beyond the per-record countdown.
- **Implementation.** `packages/node/src/http/extension-approvals.ts` adds
  `DEFAULT_EXTENSION_APPROVAL_NEAR_DUE_MS` (300000) and
  `MAX_EXTENSION_APPROVAL_NEAR_DUE_MS` (aliased to `MAX_EXTENSION_APPROVAL_TTL_MS`,
  604800000), adds `nearDueMs` to the closed `APPROVAL_SETTINGS_KEYS` and parses it via
  `parseBoundedInteger` under `extensionLifecycle.approvals.nearDueMs` (`[0, 604800000]`,
  default 300000). `ExtensionApprovalLedger.metrics(nearDueMs)` reads the clock once,
  snapshots `#records` through `#project` at that instant and returns the frozen
  `ExtensionApprovalMetrics` (`total`, `pending`, `approved`, `rejected`, `failed`,
  `expired`, `nearDue`, `nextDeadlineAt`, `oldestPendingAt`, `nearDueMs`); `#project` and
  `#snapshot` now take an optional `now`. `extension-lifecycle.ts` adds
  `ExtensionLifecycleSurface.approvalMetrics()` (passing the effective `nearDueMs`) and
  `#approvalView`, and every approval-returning surface call returns an
  `ExtensionApprovalView` (`ExtensionApprovalRecord` plus the derived `deadlineAt`):
  the pending gate outcome, approve/reject results, `approvals()`, `approval(id)`,
  `remindApproval`, `escalateApproval` and `sweepExpiredApprovals()`. `server.ts` adds
  `GET /control/extensions/lifecycle/approvals/metrics` (no query keys, `{metrics}`,
  registered before the `:approvalId` routes, `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE`
  without a lifecycle), and every existing control approval response carries
  `deadlineAt` through the view. `extension-observation.ts` adds
  `projectApprovalMetrics` and `approvalMetrics` (`null` without a lifecycle).
  Workbench `observability.ts` adds `WorkbenchExtensionApprovalMetricsObservation`,
  `WorkbenchExtensionObservation.approvalMetrics`, `EXTENSION_OBSERVATION_FIELDS` entry
  `approvalMetrics` (after `summary`), `WorkbenchExtensionOverview.approvalMetrics` and
  summary fields `nearDueApprovals`, `nextApprovalDeadlineAt` and
  `oldestPendingApprovalAt`. `ui/app.mjs` renders `(expired N, near due N)` in the
  summary line and appends ` [due soon]` with `.approval-due-soon`; `ui/style.css` adds
  that class.
- **Semantics and boundaries.** Metrics come from one clock read and one projected
  snapshot, so a record expiring at `now` is counted as `expired`, never both `pending`
  and `expired`. `nearDue` counts pending records with `deadlineAt - now <= nearDueMs`
  (an exact equality counts), so a zero window reports only records expiring now and a
  window at or beyond the maximum TTL counts every pending record. `nextDeadlineAt` and
  `oldestPendingAt` are `null` when nothing is pending; `total` counts every stored
  record. `deadlineAt` stays derived and is never written to the ledger (schema 6); the
  `ExtensionApprovalView` wraps records in frozen objects at the surface boundary only.
  Workbench delta frames report `summary` and `approvalMetrics` together when either
  changes; without a lifecycle surface `approvalMetrics` is `null`, summary fields fall
  back to `0`/`null`, and the UI's `nearDueMs` fallback of `0` keeps ` [due soon]` from
  appearing because the check also requires a positive remaining time.
- **Tests and evidence.** `packages/node/test/extension-approval-sla.test.ts` adds 4
  real tests: near-due configuration (default, `0`, maximum, malformed matrix) and
  `metrics()` under an injected clock (buckets, exact boundary, next/oldest bounds,
  expiration rollover, empty bounds after expiry); a real lifecycle surface across
  two escalation levels and rejection (view `deadlineAt`, `approvalMetrics()`); the
  observation projection matching `surface.approvalMetrics()` and approval deadlines;
  and a real HTTP server (pending 202, list, detail, `metrics`, query rejection `400`,
  post-reject `deadlineAt`, `503` without a lifecycle). `extension-observation.test.ts`
  and workbench `extension-observability.test.ts` update fixtures and assert empty
  summaries, `approvalMetrics: null`, the `EXTENSION_OBSERVATION_FIELDS` order, a
  `['summary', 'approvalMetrics']` delta and overview fallback; the browser test asserts
  `(expired 0, near due 1)`, a ` [due in ...] [due soon]` label and one
  `.approval-due-soon` element with zero axe violations. `npm run verify` exits 0 with
  1364 tests (1363 pass, one `psql` skip, zero fail), 159/159 files at or above 95% in
  every dimension (129 at 100%; `extension-approvals.ts` 99.97/99.97/100/99.41,
  `extension-lifecycle.ts` 99.6/99.6/100/98.88, `extension-observation.ts`, workbench
  `observability.ts` and `gateway.ts` all 100/100/100/100, `server.ts`
  99.57/99.57/100/98.56), lint clean across 373 modules and layout gate 11 packages with
  zero deviations; `npm run verify:sparql` exits 0 with positiveSyntax 68/68,
  negativeSyntax 41/41, queryEvaluation 327/332 (4 RIF unsupported), updateSyntaxPositive
  42/42, updateSyntaxNegative 21/21, updateEvaluation 94/94 and rdfs 36/36, d 1/1,
  owl-direct 18/18, owl-rdf-based 8/8.
- **Honest remaining.** Metrics are process-local and computed on demand (no persisted
  histogram snapshots or cross-node aggregation); near-due alarms exist only in the
  Workbench summary and label (no webhook or push delivery), external approval-platform
  SLA policies, conditional quorum escalation, distributed ledger consensus, a
  SuperAdmin control plane, the remaining D-O3 experiment packages, Workbench/AI
  ablations and the npm release remain open.

## D-N6j corrections (approval deadline metrics and Workbench countdown)

- **Gap.** The Workbench approval trace had no deadline metric: an operator could see
  `requestedAt`, `ttlMs` (when set) and `expiredAt` only after expiry, but not when a
  pending request's window closes, and the ledger's expiry rule lived privately inside
  the projection. Escalated records and per-level TTL overrides had no visible deadline.
- **Implementation.** `packages/node/src/http/extension-approvals.ts` adds
  `ExtensionApprovalLedger.deadlineAt(record)` returning
  `(record.escalatedAt ?? record.requestedAt) + (record.ttlMs ?? this.#ttlMs)` and
  reuses it inside `#project`, so expiry and the reported deadline cannot drift.
  `extension-lifecycle.ts` adds `ExtensionLifecycleSurface.approvalDeadline(approvalId)`
  (`null` for unknown ids). `extension-observation.ts` passes
  `lifecycle.approvalDeadline(record.id)` into `projectApproval` and adds `deadlineAt` to
  every projected approval. Workbench `observability.ts` adds the required
  `deadlineAt: number` field to `WorkbenchExtensionApprovalObservation`, and `ui/app.mjs`
  adds `formatDeadline` plus a ` [due in ...]` label suffix.
- **Semantics and boundaries.** The deadline is derived, never stored, so the ledger
  schema stays 6 with no migration; it uses the record's TTL when present (request
  policy, escalation template policy or a D-N6i level override) and the ledger default
  TTL otherwise. Pending records expire at exactly `deadlineAt`; settled records keep
  the deadline of their window. The countdown is computed at render time as
  `max(0, deadlineAt - Date.now())`, rounded up to whole seconds and rendered with the
  largest unit that keeps the value below its base (seconds, minutes, hours, days), so a
  past deadline floors at `0s`; labels omit the suffix when `deadlineAt` is not a
  number. Control API responses keep their existing record shape; the Workbench
  observation and the surface API expose the deadline.
- **Tests and evidence.** `packages/node/test/extension-approval-deadline.test.ts` adds
  3 real tests: ledger deadlines for default, explicit, escalation and override TTLs
  under an injected clock with expiry at exactly the deadline and settled records
  keeping the value; surface deadlines across manual escalation and unknown ids;
  observation deadlines before and after two escalation levels. `extension-observation.test.ts`
  and workbench `extension-observability.test.ts` carry the new field in their fixtures
  (the fake lifecycle answers `approvalDeadline`), and `workbench-extensions-browser.test.ts`
  asserts the ` [due in ...]` label suffix with zero axe violations. `npm run verify`
  exits 0 with 1360 tests (1359 pass, one `psql` skip, zero fail), 159/159 files at or
  above 95% in every dimension (129 at 100%; `extension-approvals.ts`
  99.97/99.97/100/99.4, `extension-lifecycle.ts` 99.59/99.59/100/98.87,
  `extension-observation.ts`, workbench `observability.ts` and `gateway.ts` all
  100/100/100/100, `server.ts` 99.57/99.57/100/98.55), lint clean across 372 modules and
  layout gate 11 packages with zero deviations; `npm run verify:sparql` readback is
  unchanged.
- **Honest remaining.** Deadline metrics are not yet exposed on the control approval API
  routes, there is no calendar-aware SLA or overdue alerting beyond reminders, external
  approval-platform SLA policies, conditional quorum escalation, distributed ledger
  consensus, a SuperAdmin control plane, the remaining D-O3 experiment packages,
  Workbench/AI ablations and the npm release remain open.

## D-N6i corrections (per-level ttl and quorum overrides)

- **Gap.** Escalation levels could override reminder cadence and add an age gate, but they
  inherited the template's `ttlMs` and `requiredApprovals` unchanged: an operator could not
  give a director level a shorter expiry window or a wider quorum without defining a
  separate template per combination. `ExtensionApprovalReminderLevel` carried only cadence
  fields and `markEscalated` always wrote the template policy's TTL and quorum.
- **Implementation.** `packages/node/src/http/extension-approvals.ts` extends
  `ExtensionApprovalReminderLevel` with `ttlMs?` and `requiredApprovals?`, adds
  `ExtensionApprovalEscalationOverride` (`Pick<ExtensionApprovalReminderLevel, 'ttlMs' |
  'requiredApprovals'>`), closes `REMINDER_LEVEL_KEYS` to five fields and extends
  `parseReminderLevels` with bounded parsing (`ttlMs` in `[1000, 604800000]`,
  `requiredApprovals` in `[1, 5]`) and the "at least one of five fields" rule; every entry
  is still frozen and only carries the fields it sets. `ExtensionApprovalLedger.markEscalated`
  gains an optional sixth `override` argument, validates each present field before opening
  the mutation (after the existing policy checks, before any record lookup), writes
  `requiredApprovals: Math.max(projected.requiredApprovals, override?.requiredApprovals ??
  policy.requiredApprovals)` and `ttlMs: override?.ttlMs ?? policy.ttlMs`.
  `ExtensionApprovalReminder.escalateDueNow()` passes `this.#levels[nextLevel - 1]` and
  `ExtensionLifecycleSurface.escalateApproval()` passes
  `settings.reminder?.levels?.[nextLevel - 1]`. `index.ts` exports the new type.
- **Semantics and boundaries.** Overrides are positional like the chain: entry `i` applies
  when the record enters level `i + 1`, on top of the template policy for the action.
  `ttlMs` replaces the template value and the expiry window counts from `escalatedAt`, so a
  shorter window expires the record earlier while a longer one extends it; bounds are the
  same as the ledger and policy TTL bounds. `requiredApprovals` sets the level's target but
  quorum stays monotonic: the written value is never below the quorum already in force, so
  lowering a later override cannot drop signatures already collected, and the record needs
  at least that many signatures to execute. Omitting either field falls back to the template
  policy for that level; omitting the override entirely keeps the D-N6g behaviour. Manual
  and automatic escalation apply the same override. A legacy `markEscalated` call without a
  level applies an override to level one. Ledger schema stays 6 with no migration because
  `ttlMs` and `requiredApprovals` are existing record fields; no new error codes are
  introduced.
- **Tests and evidence.** `packages/node/test/extension-approval-level-policies.test.ts`
  adds 6 real tests: parsing with frozen entries and indexed rejection of malformed
  `ttlMs`/`requiredApprovals` (both in reminder settings and reminder options);
  `markEscalated` overrides checked with an injected clock (expiry at
  `escalatedAt + ttlMs`, monotonic quorum, template fallback, legacy level-one application,
  malformed overrides refused before state inspection); a real reminder applying overrides
  at two automatic levels; a real HTTP server advancing both manual levels, gating
  execution at the overridden quorum of three and reporting `requiredApprovals` and
  `escalationCount` in Workbench observation; and a lifecycle surface forwarding overrides.
  `npm run verify` exits 0 with 1357 tests (1356 pass, one `psql` skip, zero fail), 159/159
  files at or above 95% in every dimension (129 at 100%; `extension-approvals.ts`
  99.97/99.97/100/99.4, `extension-lifecycle.ts` 99.59/99.59/100/98.86,
  `extension-observation.ts`, workbench `observability.ts` and `gateway.ts` all
  100/100/100/100, `server.ts` 99.57/99.57/100/98.55), lint clean across 371 modules and
  layout gate 11 packages with zero deviations; `npm run verify:sparql` readback is
  unchanged.
- **Honest remaining.** External approval-platform SLA policies and deadline metrics,
  conditional quorum escalation beyond monotonic overrides, distributed ledger consensus,
  a SuperAdmin control plane, the remaining D-O3 experiment packages, Workbench/AI
  ablations and the npm release remain open.

## D-N6h corrections (per-level reminder cadence and conditional escalation)

- **Gap.** Every escalation level of a chain shared one reminder `intervalMs` and
  `maxAttempts`: escalating to a director could not shorten or slow the cadence, there
  was no minimum pending age before a hand-off, and the final template entered by the
  last escalation received no reminder budget at all because `remindDueNow()` capped
  stages at `min(level + 1, chainLength)` (so a one-level `escalateTo` chain never
  reminded after its single hand-off), contradicting the documented guarantee that each
  level grants `maxAttempts` reminders again.
- **Implementation.** `packages/node/src/http/extension-approvals.ts` adds
  `MAX_EXTENSION_APPROVAL_ESCALATION_AFTER_MS` (aliased to
  `MAX_EXTENSION_APPROVAL_TTL_MS`, 604800000), `ExtensionApprovalReminderLevel`
  (`intervalMs?`, `maxAttempts?`, `escalateAfterMs?`), the `levels` key on reminder
  settings and options (`REMINDER_LEVEL_KEYS` closed to the three fields) and
  `parseReminderLevels(raw, chainLength, path)`. The parser requires an array of 1 to
  `chainLength` plain-object entries, rejects unknown keys, entries without a configured
  field and out-of-range integers (`intervalMs` `[100, 86400000]`, `maxAttempts`
  `[1, 10]`, `escalateAfterMs` `[0, 604800000]`) with indexed paths, and returns frozen
  entries carrying only the configured fields. `reminder.levels` requires `escalateTo`
  or `escalationChain` (`ConfigError` `'requires escalateTo or escalationChain'`);
  `ResolvedExtensionApprovalReminder` and `ExtensionApprovalReminderOptions` carry the
  optional array and `ExtensionApprovalReminder.levels` returns the frozen array (empty
  when unconfigured). The reminder resolves `intervalMs`/`maxAttempts` per level (level
  0 global, level `i` from `levels[i - 1]` with global fallback), computes cumulative
  budgets through the active level (`min(level, chainLength)` stages summed from each
  stage's attempts), and reads `escalateAfterMs` from the target level measured against
  `requestedAt`; `remindDueNow()` and `escalateDueNow()` use those readers, the final
  level receives its own budget, and the interval timer ticks at the smallest of the
  global and configured level intervals. `extension-lifecycle.ts` forwards parsed
  `levels` when constructing the reminder; `index.ts` exports the constant and type.
- **Semantics and boundaries.** `levels` is positional, at most as long as the chain,
  and requires an escalation target; the single `escalateTo` form accepts one entry.
  Omitted fields inherit the global `intervalMs`/`maxAttempts`; `escalateAfterMs`
  defaults to zero. Automatic escalation from level L still requires the cumulative
  budget through L to be exhausted and one active-level interval since the latest
  reminder, escalation or request, and additionally requires the request age to reach
  the target level's gate; a record waiting on the gate is neither reminded (its budget
  is spent) nor escalated until the gate passes. Manual escalation keeps bypassing both
  cadence and gate. Because budgets are derived from persisted `reminders` and
  `escalationCount`, no ledger schema change is needed (still schema 6) and editing
  `levels` keeps working against existing ledgers. No new error codes are introduced.
- **Tests and evidence.** `packages/node/test/extension-approval-reminder-levels.test.ts`
  adds 5 real tests: configuration and option parsing matrices with indexed paths and
  frozen getters; per-level cadence and budgets including the final level's own two
  reminders; `escalateAfterMs` gating on the first and on a later level; a real interval
  timer ticking at the smallest configured interval plus lifecycle forwarding of parsed
  levels. `extension-approval-escalation-chain.test.ts` and
  `extension-approval-escalation.test.ts` adjust their final-level budget assertions.
  `npm run verify` exits 0 with 1351 tests (1350 pass, one `psql` skip, zero fail),
  159/159 files at or above 95% in every dimension (129 at 100%;
  `extension-approvals.ts` 99.97/99.97/100/99.38, `extension-lifecycle.ts`
  99.59/99.59/100/98.85, `extension-observation.ts`, workbench `observability.ts` and
  `gateway.ts` all 100/100/100/100, `server.ts` 99.57/99.57/100/98.55), lint clean
  across 370 modules and layout gate 11 packages with zero deviations;
  `npm run verify:sparql` readback is unchanged.
- **Honest remaining.** Per-level TTL/quorum overrides beyond template policies, external
  approval-platform SLA policies and deadline metrics, distributed ledger consensus,
  a SuperAdmin control plane, the remaining D-O3 experiment packages, Workbench/AI
  endpoint ablations, RIF and the npm release remain open.

## D-N6g corrections (multi-level approval escalation chains)

- **Gap.** A pending approval could escalate only once to a single `escalateTo`
  template: after the reminder budget was spent and one hand-off happened, a still
  unanswered request had no higher tier to climb and no way to hand off step by step,
  while the stored record had no escalation level to distinguish a first hand-off from
  later ones.
- **Implementation.** `packages/node/src/http/extension-approvals.ts` bumps
  `EXTENSION_APPROVAL_STORE_SCHEMA` to 6 (`LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V5` 5;
  schemas 1/2/3/4/5 still load and are rewritten as 6 on the next mutation), adds
  `MAX_EXTENSION_APPROVAL_ESCALATION_CHAIN` (8) and adds `escalationCount` to
  `STORED_APPROVAL_KEYS` and `ExtensionApprovalRecord` (integer in `[1, 8]`, required
  together with `escalatedAt` and `escalatedTemplate` in schema 6; schema 5 escalation
  stamps read as level one; schemas 1 through 4 reject escalation fields and schema 5
  rejects `escalationCount`; every partial or malformed shape rejects the whole record
  as `E_EXTENSION_APPROVAL_STORE_CORRUPT`). `APPROVAL_REMINDER_KEYS` adds
  `escalationChain`; `parseEscalationChain` validates an ordered duplicate-free list of
  1 to 8 defined template names (non-array, empty, oversize, invalid or repeated names
  and unknown templates answer `ConfigError` on
  `extensionLifecycle.approvals.reminder.escalationChain` or its `[index]` path), is
  mutually exclusive with `escalateTo` (`ConfigError` on the chain path) and requires
  `gate.escalate` like `escalateTo`. `ResolvedExtensionApprovalReminder` and
  `ExtensionApprovalReminderSettings` add `escalationChain`, and
  `extensionApprovalEscalationChain(reminder)` resolves the configured chain (or a
  singleton `escalateTo`). `ExtensionLifecycleApprovalEscalation` adds `level`
  (one-based chain level). `ExtensionApprovalLedger.markEscalated(approvalId,
  escalatedAt, template, policy, level?)` keeps the legacy no-level conflict for a
  second hand-off, validates an explicit `level` in `[1, 8]`, accepts only
  `currentLevel + 1` (a level at or below the current one answers `409
  E_EXTENSION_APPROVAL_STATE` with `context.level`, a skipped level or the same
  template answers `E_VALIDATION_FAILED`), floors `escalatedAt` at the request, last
  reminder and previous escalation, keeps the quorum monotonic, adopts the template
  `ttlMs`, writes `escalatedAt`/`escalatedTemplate`/`escalationCount` and lets expiry
  run from the latest `escalatedAt`; `markReminded` also floors at the last escalation.
  `ExtensionApprovalReminderOptions` adds `escalationChain` (validated like the
  configuration path, requiring every referenced template and `gate.escalate`), the
  reminder exposes a frozen `escalationChain` getter and `escalateTo` returns the first
  template; `escalateDueNow()` targets `chain[(record.escalationCount ?? 0) + 1]` when a
  pending record has at least `maxAttempts * (level + 1)` reminders and one `intervalMs`
  since its last reminder, escalation or request, sends the new `level` in the gate
  context and calls `markEscalated` with the target level; failures leave the level
  untouched for the next pass. `remindDueNow()` grants `maxAttempts` reminders per
  level using `min(level + 1, chainLength)` stages (one stage without escalation), so
  an exhausted chain stops reminding once its final level's budget is spent.
  `ExtensionLifecycleSurface.escalateApproval` resolves the next chain level per call,
  advances it through `gate.escalate` with `level`, answers `409` with
  `context.state: 'escalated'` when the chain is exhausted and `502` when no chain or
  escalation gate is configured. `extension-observation.ts` projects
  `escalationCount: record.escalationCount ?? 0`; workbench `observability.ts` adds
  required `escalationCount: number` and `ui/app.mjs` appends ` #N` to
  ` [escalated <template>]` only when the count exceeds one. `index.ts` exports
  `MAX_EXTENSION_APPROVAL_ESCALATION_CHAIN`.
- **Semantics and boundaries.** Escalation levels are one-way and one step at a time:
  manual and automatic hand-offs share the same chain, an explicit level must equal the
  stored count plus one, quorum never drops, TTL restarts at each `escalatedAt` and the
  chain stops after its last template. Each level grants a fresh `maxAttempts` budget
  counted cumulatively in `reminders`, and auto-escalation additionally waits one
  interval since the latest reminder, escalation or request. The single-escalation
  `escalateTo` form is a one-level chain and keeps its existing semantics, including
  `409 context.state: 'escalated'` on repeat. Decided, failed, expired and
  already-exhausted records are never escalated; failures consume neither attempts nor
  a level. No new error codes are introduced; the ledger schema is 6 and Workbench
  labels stay byte-identical for single-level escalations.
- **Tests and evidence.** `packages/node/test/extension-approval-escalation-chain.test.ts`
  adds 5 real tests (chain parsing and validation; ledger level transitions, monotonic
  quorum, timestamp floors and expiry; schema-5 read and schema-6 round-trip with a
  malformed-shape matrix; reminder per-level budgets, failure retry and exhausted-chain
  stop; real HTTP server three-level escalation, allowlist switch, Workbench
  `escalationCount` projection, schema-6 file and restart). Existing approval suites
  move to schema 6 and the `level` escalation context, observation fixtures add
  `escalationCount`, and the Chromium/axe panel asserts first-level and second-level
  labels. `npm run verify` exits 0 with 1346 tests (1345 pass, one `psql` skip, zero fail), 159/159 files at or above 95% in every dimension (129 at 100%; `extension-approvals.ts` 99.96/99.96/100/99.35, `extension-lifecycle.ts` 99.59/99.59/100/98.85, `extension-observation.ts`, workbench `observability.ts` and `gateway.ts` all 100/100/100/100, `server.ts` 99.57/99.57/100/98.55), lint clean across 369 modules and layout gate 11 packages with zero deviations; `npm run verify:sparql` exits 0 unchanged; cost ¥0.

## D-N6f corrections (approval role inheritance, conditional routing and automatic escalation)

- **Gap.** Approver groups and templates could express nested members and per-slot
  policies but not reusable roles inheriting from one another, no policy could react to
  request facts (version, requester, action) beyond the slot, and a pending approval
  whose reminders were exhausted still waited until expiry or a manual decision with
  nobody escalated.
- **Implementation.** `packages/node/src/http/extension-approvals.ts` bumps
  `EXTENSION_APPROVAL_STORE_SCHEMA` to 5 (`LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V4`
  4; schema 1/2/3/4 still load and are rewritten as 5 on the next mutation), adds
  `escalatedAt` (integer at or after `requestedAt`) and `escalatedTemplate` (matching
  `APPROVER_GROUP_NAME_PATTERN`) to `STORED_APPROVAL_KEYS` and requires both together
  with those bounds, else the whole record is `E_EXTENSION_APPROVAL_STORE_CORRUPT`.
  `ExtensionApprovalSettings` adds `roles` (closed keys `inherits`/`members`, at most
  `MAX_EXTENSION_APPROVAL_ROLES` 16, names matching the group pattern and disjoint from
  `approverGroups`; `inherits` is a non-empty duplicate-free list of at most 16 role
  names, `members` a non-empty duplicate-free list of at most 64 actor names or `@group`
  references to defined groups, at least one present; unknown roles, cycles and
  expansions past `MAX_EXTENSION_APPROVAL_APPROVERS` 64 answer `ConfigError`, cycles
  naming their `<roles>.<name>` path) and `routing` (array of at most
  `MAX_EXTENSION_APPROVAL_ROUTES` 32 closed `{when, template}` rules, `[]` allowed;
  `when` has at least one of `slotId` in the closed seven slots, `action` in the
  configured `actions`, `version` matching `EXTENSION_VERSION_PATTERN` or `requestedBy`
  in 1 to 128 characters; `template` names a defined template).
  `parseApproverRoles`/`expandApproverRoles` resolve inheritance transitively (cached,
  cycle-detected) and `mergeApproverRefs` merges the expanded role table with
  `approverGroups` before `approvers`, `policies` and `templates` resolve `@name`;
  `parseApprovalRouting`, `matchesApprovalRoute` and `resolveApprovalTemplate` pick the
  first rule whose conditions all match. `resolveExtensionApprovalPolicy(settings,
  action, slotId?, context?)` takes a new `ExtensionApprovalPolicyContext {version?,
  requestedBy?, template?}` and prefers an explicit template (unknown names ignored),
  then the first matching route, then `slotTemplates[slotId]`, then the global policy;
  the lifecycle gate passes `{version, requestedBy}` and the decider passes the record's
  `escalatedTemplate`. `ExtensionLifecycleGate` adds optional `escalate(request,
  escalation)` with `ExtensionLifecycleApprovalEscalation {approvalId, template,
  attempt, requestedAt, escalatedAt}`; `reminder.escalateTo` names a defined template
  and requires the function, else `ConfigError('extensionLifecycle.approvals.reminder',
  'requires a gate with an escalate function')`; `createWebhookExtensionGate.escalate`
  POSTs the same request JSON with `x-nova-approval-id` and
  `x-nova-approval-escalation: <template>` headers, bearer token and timeout, ignoring
  the body and failing on non-2xx. `ExtensionApprovalLedger.markEscalated(approvalId,
  escalatedAt, template, policy)` validates time, template and policy bounds
  (`requiredApprovals` in `[1, 5]`, `ttlMs` in `[1000, 604800000]`), requires a pending
  record (`409 E_EXTENSION_APPROVAL_STATE`), refuses a second escalation (`409`,
  `context.state: 'escalated'`) and an `escalatedAt` before the last reminder or
  request, keeps the quorum monotonic (`max(current, policy.requiredApprovals)`),
  adopts the template `ttlMs` and writes both fields under the lock; expiry now runs
  from `record.escalatedAt ?? record.requestedAt`. `ExtensionApprovalReminder` adds
  `escalateTo`/`templates` options (validated) and `async escalateDueNow(): Promise<number>`
  delivering one escalation per pending record whose `reminders >= maxAttempts`, whose
  last reminder (or request) is at least `intervalMs` ago and that was not escalated,
  counting only successful sends and leaving failures for the next tick; its timer runs
  `remindDueNow()` then `escalateDueNow()` without re-entry.
  `ExtensionLifecycleSurface.escalateApproval(approvalId)` returns the escalated record
  and answers `E_NOT_FOUND` for unknown ids, `409 E_EXTENSION_APPROVAL_STATE` for
  non-pending or escalated records and `502 E_EXTENSION_APPROVAL_GATE_FAILED`
  (`context.gateError`) for a missing or throwing gate with the record unchanged;
  `server.ts` registers `POST /control/extensions/lifecycle/approvals/{approvalId}/escalate`.
  `extension-observation.ts` and workbench `observability.ts` project
  `escalatedAt`/`escalatedTemplate` (nullable) and `ui/app.mjs` appends
  ` [escalated <template>]` after `[reminded Nx]`. `index.ts` exports the new constants
  and types.
- **Semantics and boundaries.** Policy resolution is deterministic and layered: explicit
  template (only escalated records) beats routing, routing beats the slot template, and
  an unmatched slot keeps the global policy; `routing: []` is valid and changes nothing.
  Roles are a configuration-time expansion only; a role may inherit another role or
  list actors and groups, never a group name as a role, and cycles fail with the full
  path. Escalation is one-way per record: the first successful escalation pins the
  template for the remaining lifetime of the request, the quorum never drops, TTL is
  measured from `escalatedAt`, and a decided, failed, expired or already escalated
  record is never escalated. Reminder budget exhaustion is a precondition computed on
  the stored counters; failed gate calls consume neither attempts nor a cooldown, and
  a record decided while an escalation is in flight is never revived because
  `markEscalated` re-checks state under the ledger lock. Escalated approvals stay
  decidable by the escalated template's allowlist, quorum and self-approval rule. The
  webhook escalation reuses the request payload and authentication and ignores the
  response body. No new error codes are introduced; the ledger schema is 5.
- **Tests and evidence.** `packages/node/test/extension-approval-escalation.test.ts`
  adds 4 real tests (ledger escalation matrix, TTL renewal and schema-4 read/schema-5
  write; reminder escalation with exhaustion, cooldown, failure retry and timer; real
  webhook headers, bearer token, body and failures; real server restart, HTTP route
  200/404/409/502, Workbench projection and schema-5 file),
  `packages/node/test/extension-approvals-policies.test.ts` adds 4 (role inheritance
  through allowlists and templates; route matching ahead of slot bindings; role,
  routing and escalation validation; roles and routing through the lifecycle surface),
  and the approval suites, observation fixtures and Workbench tests move to schema 5 /
  the new fields, with the Chromium/axe test asserting
  ` [reminded 1x] [escalated reviewer]`. `npm run verify` exits 0 with 1341 tests (1340 pass, one `psql` skip, zero fail), 159/159 files at or above 95% in every dimension (129 at 100%; `extension-approvals.ts` 100/100/100/99.39, `extension-lifecycle.ts` 99.59/99.59/100/98.84, `extension-observation.ts`, workbench `observability.ts` and `gateway.ts` all 100/100/100/100, `server.ts` 99.57/99.57/100/98.55), lint clean across 368 modules and layout gate 11 packages with zero deviations;
  `npm run verify:sparql` exits 0 unchanged; cost ¥0.

## D-N6e corrections (nested approver groups, slot approval templates and reminder resends)

- **Gap.** Approver groups were a single flat layer, every lifecycle action shared one
  global approval policy (or a per-action override) with no way to bind a workflow to a
  slot, and a pending approval could wait until expiry with nobody reminded.
- **Implementation.** `packages/node/src/http/extension-approvals.ts` bumps
  `EXTENSION_APPROVAL_STORE_SCHEMA` to 4 (`LEGACY_EXTENSION_APPROVAL_STORE_SCHEMA_V3` 3;
  schema 1/2/3 still load) and stores optional `reminders` (integer in `[1, 1000]`) and
  `lastRemindedAt` (integer at or after `requestedAt`) together, capped at 1000; a
  partial or malformed pair rejects the record as `E_EXTENSION_APPROVAL_STORE_CORRUPT`.
  `parseApproverGroups` accepts `@group` members and `expandApproverGroups` resolves
  them recursively with a cache and cycle detector (unknown reference, cycle or expansion
  past `MAX_EXTENSION_APPROVAL_APPROVERS` 64 -> `ConfigError`); all lookups use
  `Object.hasOwn`. `ExtensionApprovalSettings` adds `templates` (at most
  `MAX_EXTENSION_APPROVAL_TEMPLATES` 16 closed templates with
  `requiredApprovals?/approvers?/ttlMs?/forbidSelfApproval?/policies?`), `slotTemplates`
  (closed seven slot ids mapped to template names) and `reminder` (`intervalMs` in
  `[100, 86400000]` default 300000, `maxAttempts` in `[1, 10]` default 3, requiring a
  gate with a `remind` function). `resolveExtensionApprovalPolicy(settings, action,
  slotId?)` prefers the mapped slot's template (template action policy, else template
  defaults inheriting the global policy) and falls back to the global policy, and
  `ExtensionLifecycleSurface` passes the record's `slotId` from the gate and the decider.
  `ExtensionLifecycleGate` adds optional `remind(request, reminder)` with
  `ExtensionLifecycleApprovalReminder`; `createWebhookExtensionGate` POSTs the same JSON
  plus `x-nova-approval-id` and `x-nova-approval-reminder: <attempt>` headers.
  `ExtensionApprovalLedger.markReminded(approvalId, remindedAt)` validates the time,
  requires a pending record (`409 E_EXTENSION_APPROVAL_STATE`), enforces the 1000 cap
  (`429 E_EXTENSION_APPROVAL_LIMIT`) and monotonic time and writes the counters inside
  the lock. `ExtensionApprovalReminder` (closed options `ledger|gate|intervalMs|
  maxAttempts`) runs an unref'd idempotent timer and `remindDueNow()` delivers due
  pending records below `maxAttempts` through `extensionApprovalRequestFromRecord`,
  counting only successful sends. `ExtensionLifecycleSurface` starts/stops the reminder
  with the lifecycle and adds `remindApproval(approvalId)` and
  `POST /control/extensions/lifecycle/approvals/{approvalId}/remind` (`404`, `409`, or
  `502 E_EXTENSION_APPROVAL_GATE_FAILED` with `context.gateError` and the record
  unchanged). `extension-observation.ts` projects `reminders`/`lastRemindedAt`,
  workbench `observability.ts` types carry both and `ui/app.mjs` appends
  ` [reminded Nx]`.
- **Semantics and boundaries.** A template replaces the global policy only for the slots
  mapped to it: template defaults inherit global fields, a template policy wins for its
  action, and unmapped slots keep the existing global behaviour. Reminder attempts are
  bounded per record (`maxAttempts`), spaced by `intervalMs`, only sent while the record
  is pending and below the budget, never counted when the gate throws, and delivered at
  most once per tick (no re-entrant delivery). A reminder racing a decision never
  revives the record; a ledger whose reminder fields are corrupt fails closed. Reminders
  reuse the same request payload and authentication as the gate; the webhook response
  body is ignored. No new error codes are introduced; the ledger schema is 4.
- **Tests and evidence.** `packages/node/test/extension-approval-reminders.test.ts` adds
  4 real tests and `extension-approvals-policies.test.ts` 4 (nested groups with cycle,
  unknown and size guards; slot templates with inheritance and slot-scoped resolution;
  template and reminder validation with config paths; slot-template policy through the
  lifecycle surface), with schema-4 updates in `extension-approvals.test.ts`,
  `extension-observation.test.ts` and workbench `extension-observability.test.ts`, and
  the Chromium/axe browser test asserts `[reminded 1x]`. `npm run verify` exits 0 with
  1333 tests (1332 pass, one `psql` skip, zero fail), 159/159 files at or above 95% in
  every dimension (129 at 100%; `extension-approvals.ts` 100/100/100/99.59,
  `extension-lifecycle.ts` 100/100/100/99.18, `extension-observation.ts`, workbench
  `observability.ts` and `gateway.ts` all 100/100/100/100, `server.ts`
  99.57/99.57/100/98.55), lint clean across 367 modules and layout gate 11 packages with
  zero deviations; `npm run verify:sparql` exits 0 unchanged; cost ¥0.

## D-N6d corrections (durable lifecycle checkpoint)

- **Gap.** The upstream `ExtensionLifecycleManager` kept every slot snapshot and its
  event trail in memory only, so after a restart the node forgot which slots it had
  installed, loaded or started and why, and the activity timeline and histogram lost
  the history that explained the deployment.
- **Implementation.** `packages/node/src/http/lifecycle-checkpoint.ts` adds
  `EXTENSION_LIFECYCLE_CHECKPOINT_FILE` (`extension-lifecycle.json`),
  `EXTENSION_LIFECYCLE_CHECKPOINT_SCHEMA` 1, `MIN_EXTENSION_LIFECYCLE_CHECKPOINT_SCHEMA`
  1, `MAX_EXTENSION_LIFECYCLE_CHECKPOINT_EVENTS` (500),
  `EXTENSION_LIFECYCLE_CHECKPOINT_STATES`, `EXTENSION_LIFECYCLE_CHECKPOINT_EVENT_TYPES`,
  `ExtensionLifecycleSlotCheckpoint`, `ExtensionLifecycleEventCheckpoint`,
  `ExtensionLifecycleCheckpoint`, `ExtensionLifecycleCheckpointDraft` and
  `ExtensionLifecycleCheckpointStore`. The store writes atomically (sibling temp file,
  mode 0600) and reads strictly: missing/non-JSON/wrong-schema/non-object/invalid
  `savedAt` answers `null`; malformed slot entries are skipped (slot in the seven-family
  closed set and matching the key, closed state, `EXTENSION_VERSION_PATTERN` versions,
  non-negative safe `updatedAt`); malformed event entries are dropped (closed event
  type, non-negative safe timestamp, closed slot, non-empty `nodeId` <= 128 chars,
  non-empty `version` <= 64 chars, plain-object `details`); the newest 500 events are
  kept. `extension-lifecycle.ts` adds `ExtensionLifecycleSlotStatus` and
  `ExtensionLifecycleSurfaceOptions.lifecycleFile`/`lifecycleEventTtlMs`; every
  lifecycle action (`#runAction`) and approved action checkpoints snapshots and the
  merged trail, best effort; `status()` returns live slots first (`restored: false`)
  then restored-only slots in closed slot-id order (`restored: true`, `busy: false`,
  `resources: []`); `snapshot()` falls back to the restored entry; `events()` merges
  the restored trail and fresh manager events without duplicates and honours the TTL;
  `close()` flushes. `server.ts` wires `<dataDir>/extension-lifecycle.json`;
  `extension-observation.ts` projects `restored` into
  `WorkbenchExtensionSlotObservation.restored`; the Workbench UI prints
  `<state> (restored)`.
- **Semantics and boundaries.** A restored snapshot is the last state observed before
  the restart, not live process state: restored slots answer `resources: []`,
  `busy: false` and `restored: true` until this process mutates them. Modules, tracked
  resources and busy flags remain process-local; only unpacked files and the checkpoint
  survive. Checkpoint writes are best effort and never fail an action; a malformed file
  or unwritable path never prevents startup. Event TTL is optional (omitted keeps every
  event); expired events vanish from reads and from subsequent writes. Restored slots
  can be mutated normally (for example a fresh `install` moves them to
  `restored: false`), and the trail continues without duplicate entries. No new error
  codes are introduced.
- **Tests and evidence.** `packages/node/test/extension-lifecycle-checkpoint.test.ts`
  adds 5 real tests (store round-trip and malformed matrices with 500-event trimming and
  empty-path `ConfigError`; real-registry surface persistence, restart restoration, TTL
  and duplicate-free continuation; option bounds, unwritable path and malformed file
  tolerance; real server restart over the HTTP lifecycle routes; Workbench observation
  and histogram over restored events). `workbench-extensions-browser.test.ts` adds 1
  real Chromium/axe test asserting the `active (restored)` cell and `events 6` summary
  after a restart. `extension-observation.test.ts` and workbench
  `extension-observability.test.ts` fixtures carry `restored`. `npm run verify` exits 0
  with 1325 tests (1324 pass, one `psql` skip, zero fail), 159/159 files at or above 95%
  in every dimension (130 at 100%; `lifecycle-checkpoint.ts` 100/100/100/100,
  `extension-lifecycle.ts` 100/100/100/99.57, `extension-observation.ts`, workbench
  `observability.ts` and `gateway.ts` all 100/100/100/100, `server.ts`
  99.57/99.57/100/98.55), lint clean across 366 modules and layout gate 11 packages with
  zero deviations; `npm run verify:sparql` exits 0 unchanged; cost ¥0.

## D-N6c corrections (lease history, interactive timelines and activity histogram)

- **Gap.** The lease checkpoint stored only the current two-version pair, so a version
  that left the lease disappeared from every surface, and the Workbench lease timeline
  was a snapshot of active and retiring bars with no zoom or pan controls. The
  activity timeline could zoom but not pan, and there was no server-side aggregation
  of activity over time.
- **Implementation.** `packages/node/src/http/upgrade-lease.ts` bumps
  `EXTENSION_UPGRADE_LEASE_SCHEMA` to 3 (with `LEGACY_EXTENSION_UPGRADE_LEASE_SCHEMA_V2`
  2 and `MIN_EXTENSION_UPGRADE_LEASE_SCHEMA` 1), adds
  `EXTENSION_LEASE_HISTORY_OUTCOMES` (`replaced`, `retired`),
  `MAX_EXTENSION_LEASE_HISTORY` (32) and `ExtensionLeaseHistoryEntry`
  (`{version, outcome, since: number | null, until: number}`) and `parseLeaseHistory`.
  A missing `history` reads as `[]`; a non-array or any malformed entry skips the
  whole slot; `since` is `null` or a non-negative safe integer, `until` a non-negative
  safe integer, `outcome` is closed, and more than 32 entries keep the newest 32.
  `history` is written only when non-empty; schema-1 and schema-2 checkpoints load.
  `extension-upgrades.ts` adds `ExtensionLeaseView.history`, records every version
  leaving the active/retiring pair as `{version, outcome, since, until}` in
  `#refreshLeaseTimes(outcome)`, and persists it in `#commitLease(outcome)`: upgrades,
  rollbacks and release passes use `replaced`, `retire()` uses `retired`. `lease()`
  projects `history` (empty when none). `extension-observation.ts` projects `history`
  into `WorkbenchExtensionLeaseObservation.history`. Workbench
  `observability.ts` adds `extensionObservationHistogram(observation, query)` with
  `DEFAULT_EXTENSION_HISTOGRAM_BUCKET_MS` (60000), `MIN_EXTENSION_HISTOGRAM_BUCKET_MS`
  (1), `MAX_EXTENSION_HISTOGRAM_BUCKET_MS` (86400000) and
  `MAX_EXTENSION_HISTOGRAM_BUCKETS` (240); `gateway.ts` serves
  `GET /workbench/extensions/histogram` with closed query keys `bucketMs` (default
  60000), `since`, `until` and non-empty `slotId` on `novadb.view:read`. The
  Workbench UI adds grey history bars, lease zoom (1-8), pan and reset controls,
  activity panning and a histogram SVG with request-token guarding.
- **Semantics and boundaries.** History entries record only versions that leave the
  active/retiring pair; swapping active and retiring on rollback and draining the
  retiring version on retirement record nothing, so the history is a record of
  completed occupancy, not of every mutation. History is bounded per slot to the
  newest 32 entries and survives reload, restart and further mutations. Histogram
  buckets are epoch-aligned and contiguous, empty buckets are zero-filled, bounds are
  inclusive, and sources are filtered by `slotId` before bucketing (release events
  have no slot and only appear when no slot filter is set); empty selections keep the
  requested bounds with no buckets. Over 240 buckets and malformed bounds answer
  `E_VIEW_BAD_INPUT`; unknown query keys answer `E_VALIDATION_FAILED`. Lease and
  activity windows remain presentation state: zoom and pan never change the served
  observation or the routes. History is read-only on the Workbench and not persisted
  by the Workbench itself; the only writer is the node checkpoint.
- **Tests and evidence.** `packages/node/test/extension-lease-history.test.ts` adds 5
  real tests covering checkpoint persistence and schema-2 compatibility, the malformed
  history matrix, 32-entry truncation, Surface replaced/retired history with restart,
  no history on rollback swaps and drain-only retirements, bounded growth over 34
  upgrades, and a real HTTP `/control/extensions/{slotId}/lease` response.
  `extension-upgrade-durability.test.ts`, `extension-observation.test.ts` and
  `workbench-extensions-http.test.ts` move schema assertions to 3 and history
  assertions. `packages/extensions/workbench/test/extension-observability.test.ts`
  adds 4 tests (bucket aggregation, empty/rejection matrix and route, overview history
  projection); `workbench-extensions-browser.test.ts` adds 1 real Chromium/axe test
  with lease history bars, timeline zoom/pan/reset and histogram bars. `npm run verify`
  exits 0 with 1319 tests (1318 pass, one `psql` skip, zero fail), 158/158 files at or
  above 95% in every dimension (130 at 100%; `upgrade-lease.ts`,
  `extension-upgrades.ts`, `extension-observation.ts`, workbench `observability.ts`
  and `gateway.ts` all 100/100/100/100, `server.ts` 99.57/99.57/100/98.55), lint clean
  across 364 modules and layout gate 11 packages with zero deviations; `npm run
  verify:sparql` exits 0 unchanged; cost ¥0.

## D-N6bz corrections (approver groups, per-action policies and per-record TTL)

- **Gap.** Approval governance was one global gate configuration: every gated action
  shared a single quorum, TTL, approver allowlist and self-approval rule, deployments
  could not name reusable approver groups, and the ledger stored only a ledger-wide
  TTL, so an action that needed a stricter quorum, narrower approvers or a shorter
  expiry window could not express it. The storage schema also had no record-level
  TTL, so an action-scoped TTL could not survive reloads or drive expiry sweeps.
- **Implementation.** `packages/node/src/http/extension-approvals.ts` adds
  `MAX_EXTENSION_APPROVAL_GROUPS` (32), `ExtensionApprovalPolicy`,
  `ResolvedExtensionApprovalPolicy`, `ResolvedExtensionApprovalSettings.policies`
  and `approverGroups`, and `resolveExtensionApprovalPolicy(settings, action)`. Named
  `approverGroups` map a `^[A-Za-z][A-Za-z0-9._-]{0,63}$` name to a non-empty,
  duplicate-free actor array of at most 64 actors that cannot use `@` references;
  `approvers` entries starting with `@` expand to a group's members, overlapping
  groups deduplicate, and literal duplicates, unknown groups, empty lists or lists
  expanding past 64 actors raise `ConfigError`. `policies` maps a gated lifecycle
  action to `{requiredApprovals?, approvers?, ttlMs?, forbidSelfApproval?}`; omitted
  fields inherit the globals, unknown actions, actions outside `actions`, unknown
  fields and out-of-range values raise `ConfigError`. `OpenExtensionApprovalInput` and
  `ExtensionApprovalRecord` gain optional `ttlMs`; `ExtensionApprovalLedger.open`
  validates it, schema 3 persists it, projection and `sweepExpired()` use
  `record.ttlMs ?? ledger ttlMs` for `expiredAt`, and schema-1/schema-2 documents
  without `ttlMs` still load. `ExtensionLifecycleSurface` opens pending records with
  the action policy's quorum and TTL and applies that action's expanded allowlist,
  self-approval guard and quorum when resolving a decision, falling back to the
  globals for unknown records and an unconfigured surface.
- **Semantics and boundaries.** Globals remain the default for every action without a
  policy entry; a policy `approvers` replaces (does not extend) the global allowlist
  and expands groups at parse time so decision checks are plain frozen-list includes.
  Quorum accumulation, duplicate-signature refusal, expiry refusal, sweep idempotence
  and error codes are unchanged; an overridden `forbidSelfApproval` is applied per
  action when the pending request is opened and when decisions are resolved. Named
  groups are configuration-time sugar with no runtime role and cannot be nested, so
  no cycles are possible. Policy lookup uses the recorded action only, so a policy
  change applies to pending records on their next decision, matching the existing
  governance model.
- **Tests and evidence.** `packages/node/test/extension-approvals-policies.test.ts`
  adds 5 real tests: group expansion, overlap deduplication, policy inheritance and
  defaults; the closed validation matrix for malformed groups, references, policies,
  fields and bounds; per-record TTL validation, projection, schema-3 persistence,
  reload, sweep, schema-2 legacy load and corrupt `ttlMs`; a real-registry surface
  exercising per-action quorum, allowlist, self-approval guard and TTL on install,
  load and restart plus an unconfigured surface and unknown ids; and real HTTP routes
  enforcing per-action policy on pending/approve/reject/sweep with schema-3
  persistence. `extension-approvals.test.ts` moves its schema assertions to 3.
  `npm run verify` exits 0 with 1309 tests (1308 pass, one `psql` skip, zero fail),
  158/158 files at or above 95% in every dimension (130 at 100%;
  `extension-approvals.ts`, `extension-ledger-lock.ts`, `extension-lifecycle.ts` and
  `extension-rollout-ledger.ts` all 100/100/100/100, `server.ts`
  99.57/99.57/100/98.55), lint clean across 363 modules and layout gate 11 packages
  with zero deviations; `npm run verify:sparql` exits 0 unchanged; cost ¥0.

## D-N6by corrections (shared approval ledger, expiry sweep and background sweeper)

- **Gap.** The durable approval ledger was still a single-process mirror of
  `<dataDir>/extension-approvals.json`: it read once at construction, overwrote the whole
  document from memory on each mutation and took no cross-process lock, so two nodes
  sharing a data directory lost each other's pending requests and quorum signatures.
  Expiry was lazy projection only, with no durable settlement or background sweep, and
  a restart approval on a slot without a snapshot persisted `version: ""` which the
  schema rejected on reload as corrupt.
- **Implementation.** `packages/node/src/http/extension-ledger-lock.ts` extracts the
  cross-process lock shared by both durable ledgers: `parseExtensionLedgerLockBudget`,
  `withExtensionLedgerLock`, timeout defaults 2000 ms (max 60000), stale default
  10000 ms (max 600000), parent directory creation, exclusive `0600` `<file>.lock`
  with the holder pid, lock waiting, stale and dangling-symlink reclamation and
  caller-supplied retryable store error codes; `extension-rollout-ledger.ts` reuses it
  with unchanged behaviour. `extension-approvals.ts` adds
  `DEFAULT/MAX_EXTENSION_APPROVAL_LOCK_TIMEOUT_MS` (2000/60000),
  `DEFAULT/MAX_EXTENSION_APPROVAL_LOCK_STALE_MS` (10000/600000),
  `ExtensionApprovalLedgerOptions.lockTimeoutMs`/`lockStaleMs`,
  `DEFAULT_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS` (60000),
  `MIN/MAX_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS` (100/3600000),
  `ExtensionApprovalSweepResult`, `ExtensionApprovalSweeperOptions` and
  `ExtensionApprovalSweeper` (`start`/`stop` idempotent, `running`, `intervalMs`,
  `sweepNow()` returning the expired count or `null` after `onError`/ignore), and
  `ExtensionApprovalLedger.sweepExpired()`. Reads reload the document; mutations take
  the shared lock, reload, apply, rename a `0600` temporary file into place and only
  then swap memory, so a failed lock, read or write leaves the document and view
  unchanged and answers `E_EXTENSION_APPROVAL_STORE_FAILED` or
  `E_EXTENSION_APPROVAL_STORE_CORRUPT` (no new error codes). Stored records accept
  `version: ""` for slot-less restart requests. `ExtensionLifecycleSurfaceOptions`
  gains `approvalSweepIntervalMs`; the surface adds `sweepExpiredApprovals()` and
  `close()`. `packages/node/src/http/server.ts` starts the default sweeper, stops it on
  close and registers `POST /control/extensions/lifecycle/approvals/sweep` returning
  `{swept, approvals}`. `packages/node/src/index.ts` exports the sweeper, constants and
  option types.
- **Semantics and boundaries.** Governance, quorum accumulation, duplicate-signature
  and self-approval/allowlist refusals, state transitions and expiry projection are
  unchanged; the lock only serializes them over one shared document, so two actors
  voting on one quorum collect both signatures and exactly the signature reaching the
  quorum executes an action. `sweepExpired()` settles every pending record past
  `ttlMs` as `expired` with `expiredAt = requestedAt + ttlMs`, preserves concurrent
  records and decided entries, returns `0` without rewriting an already-settled
  document, and returns the changed count. Background sweeps use an unref'd interval
  and swallow or report failures without crashing the server. Sharing still depends on
  reliable exclusive create in a shared filesystem, holds no distributed consensus,
  does not fsync the lock and leaves a crashed holder to `lockStaleMs`; approval
  policies remain one global gate configuration without per-action policy groups or
  flow templates.
- **Tests and evidence.** `packages/node/test/extension-approvals-shared.test.ts` adds
  6 real-file, real-lock and real-surface tests: cross-process reload and quorum
  serialization, durable sweep preserving concurrent records and approved entries with
  an unchanged file on a zero sweep, failed sweep write-back, lock option bounds and
  held/stale/dangling/unremovable/uncreatable locks plus directory creation failure,
  sweeper validation with on-demand/on-interval/`onError`/silent paths, and surface
  sweep plus `close()` with and without a sweeper; `extension-approvals.test.ts` grows
  to 30 with the HTTP sweep round-trip and the reload expectation. `npm run verify`
  exits 0 with 1304 tests (1303 pass, one `psql` skip, zero fail), 158/158 files at or
  above 95% in every dimension (130 at 100%; `extension-approvals.ts`,
  `extension-ledger-lock.ts`, `extension-lifecycle.ts` and
  `extension-rollout-ledger.ts` 100/100/100/100, `server.ts`
  99.57/99.57/100/98.55), lint clean across 362 modules and layout gate 11 packages
  with zero deviations; `npm run verify:sparql` readback is unchanged.
- **Honest remaining.** Cross-node approval sharing still relies on a shared filesystem
  and exclusive file create rather than a distributed coordination service; approval
  flow templates and approver groups, lifecycle slot-state persistence, rolling-upgrade
  execution resume and log TTL, lease retirement history/zoom/pan/server histograms,
  the upstream 3.3.0 Raft assembly and SuperAdmin control plane, RIF entailment, the
  remaining D-O3 coverage gates, endpoint ablations and the npm release remain open.

## D-N6bx corrections (durable shared extension rollout ledger)

- **Gap.** Rollout confirmations lived only in an in-process
  `ExtensionRolloutCoordinator`: a restart forgot which nodes already confirmed a target,
  a second node could not see the first node's report, and the node had no way to resume
  a half-collected rollout after a crash even though lease checkpoints and the upgrade
  audit trail were already durable. The honest remaining list kept cross-node rollout
  coordination blocked on this gap.
- **Implementation.** `packages/node/src/http/extension-rollout-ledger.ts` adds
  `ExtensionRolloutLedger`, an `IExtensionRolloutCoordinator` backed by a JSON document
  (`EXTENSION_ROLLOUT_FILE = 'extension-rollouts.json'`, `EXTENSION_ROLLOUT_STORE_SCHEMA = 1`).
  Every mutation takes a sibling `<file>.lock` created exclusively with mode `0600`
  (waiting up to `lockTimeoutMs`, reclaiming a lock older than `lockStaleMs` or a
  dangling lock symlink), reloads the document, applies the upstream coordinator logic
  and atomically renames a per-process `<file>.<pid>.<n>.tmp` file into place before
  releasing the lock; `verdict` and `list` reload on every call. A missing document is
  an empty ledger; unreadable files, malformed JSON, schema mismatches, malformed or
  duplicate verdicts and verdicts that do not replay to the stored canonical shape fail
  with `E_EXTENSION_ROLLOUT_STORE_FAILED` or `E_EXTENSION_ROLLOUT_STORE_CORRUPT`.
  `packages/node/src/errors.ts` adds both codes (500, failed retryable).
  `ExtensionLifecycleSurfaceOptions` gains `rolloutFile`: without a custom `coordinator`
  the surface wraps the file in an `ExtensionRolloutLedger`, while a custom coordinator
  still takes precedence. `packages/node/src/http/server.ts` passes
  `join(config.dataDir, EXTENSION_ROLLOUT_FILE)` and `packages/node/src/index.ts` exports
  the ledger, its constants and option type.
- **Semantics and boundaries.** Policy evaluation, phases (`collecting`, `ready`,
  `promoted`, `failed`), failure reasons, idempotent promotion, closed-rollout refusals
  and upstream `E_ROLLOUT_*` codes come unchanged from the upstream coordinator: the
  ledger replays every stored verdict through a fresh coordinator at load time and
  refuses a document whose replay differs from the stored shape. Cross-process sharing
  is lock-serialised per mutation over a shared file, so nodes that can see the same
  directory see each other's confirmations; it is not a distributed consensus service
  and a network filesystem without reliable exclusive create may still race. The lock
  is not fsynced and a crashed holder is only reclaimed after `lockStaleMs`.
- **Tests and evidence.** `packages/node/test/extension-rollout-ledger.test.ts` adds 8
  real-file tests: persistence and promotion across instances, quorum and explicit
  failures with reason restoration, upstream refusal codes, corrupt document matrices
  (JSON, schema, every field, duplicate rollouts, non-replaying verdicts), option
  validation, failed writes that keep the previous document, lock-path creation
  failure, and lock contention, stale locks, dangling symlink locks and an unremovable
  lock directory; `extension-lifecycle.test.ts` grows to 11 tests with a two-surface
  shared rollout and a default server restart over real HTTP. `npm run verify` exits 0
  with 1298 tests (1297 pass, one `psql` skip, zero fail), 157/157 files at or above 95%
  in every dimension (129 at 100%; `extension-rollout-ledger.ts` and
  `extension-lifecycle.ts` 100/100/100/100), lint clean across 360 modules and layout
  gate 11 packages with zero deviations; `npm run verify:sparql` readback is unchanged.
- **Honest remaining.** The ledger shares rollout confirmations only through a local or
  network-shared file; there is no Raft/SuperAdmin control plane, no cross-node
  install/load/start orchestration beyond the upstream manager call, and lifecycle slot
  state, events, resources, approval ledger sharing, background expiry sweeping,
  rolling-upgrade resume and log TTL remain open, along with RIF, the remaining D-O3
  packages, endpoint ablations and the npm release.

## D-N6bw corrections (Workbench extension lease timeline Gantt with activation and retirement timestamps)

- **Gap.** Upgrade lease projections exposed only `active`, `retiring` and `revoked`
  versions, so the Workbench had no start or end time for a lease and could not draw a
  lease timeline; the durable lease checkpoint also dropped any notion of when the active
  or retiring version took the lease. The honest remaining list kept the lease Gantt
  blocked on the missing timestamp projection.
- **Implementation.** `packages/node/src/http/upgrade-lease.ts` raises
  `EXTENSION_UPGRADE_LEASE_SCHEMA` to 2 (with `MIN_EXTENSION_UPGRADE_LEASE_SCHEMA = 1`)
  and adds optional `activeSince`/`retiringSince` to `ExtensionSlotLease`; reads accept
  schema 1 and record valid non-negative safe-integer timestamps while skipping entries
  with malformed values, and writes always emit schema 2. `packages/node/src/http/extension-upgrades.ts`
  adds `activeSince`/`retiringSince` to `ExtensionLeaseView` and `now` to
  `ExtensionUpgradeSurfaceOptions`; `#refreshLeaseTimes` records the clock when the
  active or retiring version changes and preserves it while unchanged, and `#commitLease`
  persists both timestamps. Restored schema 2 leases keep their timestamps, schema 1
  leases restore `null`, and audit records use the injected clock. `packages/node/src/http/extension-observation.ts`
  projects both fields into `WorkbenchExtensionLeaseObservation`, and
  `packages/extensions/workbench/src/observability.ts` adds the corresponding fields to
  the public observation shape. The reference page adds a **Lease timeline** heading,
  status line, and SVG Gantt under Upgrade leases with active and retiring bars, `<title>`
  tooltips, ISO start/end labels, singular/plural-aware status text and an empty state.
- **Semantics and boundaries.** A lease timestamp is observation time, not the extension
  package build time: it is set when NovaDB commits a successful upgrade, rollback,
  retire or release-manifest pass that changes the lease, retained across refusals and
  idempotent replays, cleared when the version leaves that state, and restored only from
  a checkpoint whose active version still matches `configuredVersion`. Schema 1
  checkpoints are upgraded lazily when a later mutation commits; until then the view
  honestly reports `null`. A retiring bar spans `retiringSince` to the render time and
  does not keep historical revoked spans, and the Gantt is a live snapshot without
  zoom, panning or server-side aggregation.
- **Tests and evidence.** `extension-upgrade-durability.test.ts` grows from 9 to 10
  tests: schema 2 round trips, schema 1 reads, malformed timestamp matrices, timestamp
  transitions across first mutation, pending retire, no-op retire, rollback, final
  retire, checkpoint restore, legacy schema 1 promotion and a first-mutation retirement;
  `extension-observation.test.ts` asserts projected timestamps; `workbench-extensions-http.test.ts`
  checks them over real HTTP; `workbench-extensions-browser.test.ts` asserts the rendered
  Gantt, active bar, tooltip, status line, empty state, axe findings and 420px layout.
  `npm run verify` exits 0 with 1288 tests (1287 pass, one `psql` skip, zero fail),
  156/156 files at or above 95% in every dimension (128 at 100%; `upgrade-lease.ts`
  100/100/100/100), lint clean across 358 modules and layout gate 11 packages with zero
  deviations; `npm run verify:sparql` readback is unchanged.
- **Honest remaining.** The Gantt shows only current active and retiring spans with
  `null` timestamps from legacy checkpoints; there is no historical span archive across
  revoked leases, no zoom/pan or server-side histogram, and no cross-node lease
  aggregation. Durable lease storage remains a single-node file without fsync. The
  earlier Workbench/upstream items (push bus, persistent replay, cross-node coordination,
  approval ledger sharing, lifecycle persistence, rolling-upgrade resume, RIF, D-O3,
  endpoint ablations and npm release) remain open.

## D-N6bv corrections (Workbench extension audit cursor pagination and durable history browsing)

- **Gap.** The durable extension audit trail could only be read as the newest
  `limit` entries per slot (`GET /control/extensions/{slotId}/audit`), and the
  Workbench audit view exposed one bounded tail with a client-side slot filter,
  so an operator could neither page back through older operations nor browse
  forward again after paging back; without a durable page source the panel could
  not see beyond the observed window.
- **Implementation.** `packages/node/src/http/upgrade-audit.ts` adds
  `ExtensionUpgradeAuditCursorQuery`, `ResolvedExtensionUpgradeAuditCursorQuery`,
  `ExtensionUpgradeAuditCursorPage`, `resolveExtensionUpgradeAuditCursorQuery`
  and `ExtensionUpgradeAuditLog.page(slotId | null, query)`; pages are ascending
  by `seq`, walk backward from the newest when `after` is absent (bounded above
  by `before`) or forward from `after` up to `before`, and filter by slot and
  inclusive `since`/`until` before counting `total` and resolving edge cursors.
  `packages/node/src/http/extension-upgrades.ts` adds
  `parseExtensionAuditCursor(url, name)` and `ExtensionUpgradeSurface.auditPage`,
  keeping the closed-slot `404 E_NOT_FOUND` guard and answering an empty page
  when persistence is disabled. `packages/node/src/http/server.ts` widens the
  control audit route to closed query keys `limit`, `before` and `after`,
  validates `after < before` and returns `{audit, page}`. The node composition
  adds `observeExtensionAuditPage` and injects it into the Workbench gateway as
  `extensionAuditPage`. `packages/extensions/workbench/src/observability.ts`
  adds `WorkbenchExtensionAuditPageQuery`, `WorkbenchExtensionAuditPage`,
  `WorkbenchExtensionAuditPageSource` and `pageExtensionAudits` over the
  observation window; `gateway.ts` adds closed `before`/`after` keys to
  `GET /workbench/extensions/audits`, returns `{available, audits, page}`, and
  falls back to the observation page when no durable source answers `null`. The
  reference panel adds Newer audits and Older audits buttons and a `role="status"`
  readout (`Showing N of M audits (seq A-B).`) over a five-entry page.
- **Semantics and boundaries.** `before` must be a positive safe integer, `after`
  a non-negative safe integer, and `after < before`; cursors are exclusive
  sequence bounds. `hasOlder`/`hasNewer` describe matching entries below/above the
  returned page and `olderCursor`/`newerCursor` are present only when a further
  page exists in that direction, so an empty page carries neither cursor.
  `total` counts slot- and time-window-matching entries before paging. Workbench
  invalid limits, malformed or unsafe cursors and inverted ranges answer `422
  E_VIEW_BAD_INPUT`, unknown query keys stay `400 E_VALIDATION_FAILED`; an
  unknown Workbench slot answers an empty page while a control unknown slot
  still answers `404 E_NOT_FOUND`. Cursors are plain sequence numbers, not
  opaque or expiring tokens, and there is no HTTP `Link` header or cross-replica
  cursor snapshot isolation. The panel pages server-side five entries at a time,
  re-queries on slot filter change, and refreshes the latest page on a live
  newest-audit change without clobbering a paged-back view.
- **Tests and evidence.** `packages/node/test/extension-upgrade-audit.test.ts` (7
  tests) covers direct log pages (slot/all-slot, forward/backward/bounded ranges,
  inclusive time windows, invalid queries) and the real control route `page`
  metadata and 400 matrix; `packages/node/test/extension-observation.test.ts` (6
  tests) covers durable page projection and query forwarding;
  `packages/extensions/workbench/test/extension-observability.test.ts` (26 tests,
  no mocks) covers `pageExtensionAudits` validation/filtering/cursors, route
  fallback and invalid-cursor matrix plus the injected source and its `null`
  fallback; `packages/node/test/workbench-extensions-http.test.ts` (10 real HTTP
  tests) drives older/newer/bounded/empty pages and 422 errors;
  `packages/node/test/workbench-extensions-browser.test.ts` (3 Chromium/axe
  tests) seeds six audits, pages older/newer, checks the status/disabled states,
  filters server-side and restores with zero axe violations and the 420px
  viewport. `npm run verify` exits 0 with 1287 tests (1286 pass, one `psql` skip,
  zero fail), 156/156 files at or above 95 percent in every dimension (128 at 100
  percent; `upgrade-audit.ts`, `extension-upgrades.ts`, `extension-observation.ts`,
  `observability.ts` and `gateway.ts` 100/100/100/100, `server.ts`
  99.57/99.57/100/98.54), lint clean across 358 modules and layout gate 11
  packages with zero deviations; `npm run verify:sparql` is unchanged.
- **Honest remaining.** Cursors are numeric `seq` bounds over a linear JSONL scan
  with no opaque/expiring signed cursor, HTTP `Link` pagination header or
  cross-replica snapshot isolation; lease gantt durations, timeline drag/pan and
  server-side histogram aggregation, persistent observation replay and cross-
  replica sharing, a push bus, cross-node action coordination/idempotency/dry-run,
  shared approval ledgers with workflow templates/approver groups/background
  expiry sweeps, persisted lifecycle state, rolling-upgrade execution recovery,
  RIF entailment, the remaining D-O3 packages, real endpoint ablations/E2E matrix
  and the npm release remain open.

## D-N6bu corrections (Workbench extension activity timeline time window and zoom controls)

- **Gap.** Observation slices returned only the newest tail with no time-window
  narrowing, and the activity timeline was a static full-range SVG, so an operator
  could not focus on a time range, inspect its bounds or see which markers stayed
  in view.
- **Implementation.** `packages/extensions/workbench/src/observability.ts` adds
  `WorkbenchExtensionTimeWindow` and `extensionWithinTimeWindow`, inclusive on
  both bounds with open `null` sides; `sliceExtensionEvents`,
  `sliceExtensionApprovals` (requested time) and `sliceExtensionAudits` (audit
  timestamp) take an optional window after their existing filters and tail limit,
  and `extensionObservationOverview` forwards it to those three collections while
  the summary and non-timestamped collections keep describing the full observation.
  `packages/extensions/workbench/src/gateway.ts` accepts the closed query keys
  `since` and `until` on the overview, events, approvals and audits routes,
  rejecting non-numeric, negative, exponent or unsafe integers and `since > until`
  with `E_VIEW_BAD_INPUT`. The reference page adds an accessible group of Zoom in,
  Zoom out and Reset window buttons and a `role="status"` readout; zoom doubles or
  halves between 1 and 8 around the mid-range, renders only in-window markers with
  window-bounded axis labels, updates the SVG `aria-label`, and disables
  unavailable directions (at the zoom bounds, on a single timestamp or with no
  markers).
- **Semantics and boundaries.** Windows are inclusive on both ends (`since <= t <=
  until`) and apply to the newest `limit` entries after the existing state/slot
  filter; `since` and `until` are independent, so one bound may be omitted and a
  zero-width window matches only entries at that exact instant. The summary, slots,
  rollouts, leases and release watcher are never narrowed by the time window, and
  the extension observation stream still samples the full overview. Timeline zoom
  is a client-side view over the loaded markers (1, 2, 4 or 8 times around the
  mid-range) with no server round trip, no drag/pan and no persisted zoom state
  across reloads; it is not a historical replay or a lease duration gantt.
- **Tests and evidence.** `packages/extensions/workbench/test/extension-observability.test.ts`
  (24 tests, no mocks) covers inclusive bounds, zero-width and single-bound
  windows, windows combined with state and slot filters on events, approvals (by
  `requestedAt`) and audits, overview windowing with an unwindowed summary,
  route-level window forwarding and the invalid-bound matrix;
  `packages/node/test/workbench-extensions-http.test.ts` (10 real HTTP tests) uses
  real lifecycle actions and audit timestamps to assert narrow, zero-width and
  empty windows plus 422 errors; `packages/node/test/workbench-extensions-browser.test.ts`
  (3 real Chromium/axe tests) exercises zoom-in, max zoom, zoom-out, reset,
  visible marker and aria-label counts, the unconfigured `Window: no activity`
  state with disabled controls, zero axe violations and the 420px mobile viewport.
  `npm run verify` exits 0 with 1283 tests (1282 pass, one `psql` skip, zero fail),
  156/156 files at or above 95 percent in every dimension (128 at 100 percent;
  `observability.ts` and `gateway.ts` both 100/100/100/100), lint clean across 358
  modules and layout gate 11 packages with zero deviations; `npm run verify:sparql`
  readback is unchanged.
- **Honest remaining.** Timeline zoom is client-side around the marker mid-range
  without drag/pan or server-driven windowing in the panel; lease gantt durations,
  audit cursor pagination, a push bus and cross-replica replay, durable
  observation history, cross-node coordination, upstream 3.3.0 lifecycle features,
  RIF, the remaining D-O3 packages, Workbench/AI endpoint ablations and the npm
  release remain open.

## D-N6bt corrections (Workbench extension release target projection and drift views)

- **Gap.** The release watcher parsed a declarative manifest into per-slot targets,
  but the Workbench observation only exposed the raw manifest text, so an operator
  could not see the declared target version per slot, compare it with the active
  version or tell an invalid declaration from an empty one without reading JSON by
  eye.
- **Implementation.** `packages/node/src/http/extension-observation.ts` adds
  `EXTENSION_OBSERVATION_MANIFEST_PARSE_LIMIT` (65536), the `ExtensionReleaseTargets`
  shape and `parseExtensionReleaseTargets(text, path, currentVersion)`, which parses
  through the upstream `parseExtensionReleaseManifest` (same reader as the watcher)
  and returns sorted targets or `valid: false` with no targets for absent, oversized
  or rejected text. Manifest text is read once; `boundReleaseManifestBody` bounds the
  preview and `projectReleases` projects `targets` plus `targetsValid`.
  `currentVersion` resolves through the slot lease only for members of the closed
  `EXTENSION_SLOT_IDS` set and answers `null` otherwise, so a declaration naming an
  unknown slot cannot throw during observation. `observability.ts` adds
  `WorkbenchExtensionReleaseTargetObservation`,
  `WORKBENCH_EXTENSION_RELEASE_TARGET_STATES`, `extensionReleaseTargetState` and the
  `releaseTargets`/`releaseDrift` summary counts. The reference panel adds a Release
  targets table with per-slot state labels and explicit unconfigured, empty and
  invalid declarations.
- **Semantics and boundaries.** `targetsValid` is `true` only for readable text
  within the parse limit accepted by the upstream parser, including an empty `slots`
  object; an unreadable manifest projects `manifestBody: null`, no targets and
  `targetsValid: false`. Entry paths are the upstream parser's absolute resolution
  against the manifest directory; NovaDB does not open or validate them. Drift counts
  every declared target whose state is not `satisfied` (`out-of-sync` and
  `not-installed`). Targets are derived from the file at each observation read, not
  from the watcher's last applied pass, so a declaration that differs from the active
  version appears as `pending` before any refresh. There is no per-target rollout
  status, history, ordering or cross-node target view.
- **Tests and evidence.** `extension-observation.test.ts` (5 tests) covers sorted
  targets with an active lease and an unknown declared slot, empty declarations,
  invalid JSON, padded valid manifests beyond the 4096-character body preview window,
  oversized parse refusal and direct manifest reads;
  `extension-observability.test.ts` (23 tests, no mocks) covers the target state
  helper, drift counts in the summary and target fields through overview and stream
  payloads; `workbench-extensions-browser.test.ts` (3 real Chromium/axe tests) drives
  a real manifest through `in sync`, `pending`, `not installed` and invalid states in
  the Release targets table. `npm run verify` exits 0 with 1282 tests (1281 pass, one
  `psql` skip, zero fail), 156/156 files at or above 95 percent in every dimension
  (128 at 100 percent; `extension-observation.ts` and `observability.ts` both
  100/100/100/100), lint clean across 358 modules and layout gate 11 packages with
  zero deviations; `npm run verify:sparql` readback is unchanged.
- **Honest remaining.** Targets are a single-node read-time projection (no watcher
  checkpoint or per-target apply state, no cross-node target view, no tenant
  dimension), interactive timeline zoom, lease gantt durations, audit cursor
  pagination, a push bus and cross-replica replay remain open, along with the
  remaining P1/P2 items, OWL/RIF, federation invalidation background subscriptions,
  Workbench/AI endpoint ablations and the npm release.

## D-N6bs corrections (Workbench extension stream heartbeat, replay buffer and Last-Event-ID delta replay)

- **Gap.** The extension observation stream had no traffic while the node was
  idle, so proxies could time out or buffer an otherwise healthy SSE stream,
  and a client reconnecting with `Last-Event-ID` after missing changes
  received a full snapshot instead of the deltas it missed. A change outside
  the requested `limit` slice also advanced the server's delta baseline,
  making the next visible delta's `from` unknown to the client and forcing a
  full reload.
- **Implementation.** `packages/extensions/workbench/src/observability.ts` adds
  `DEFAULT_EXTENSION_STREAM_HEARTBEAT_MS` (15000), `MIN_EXTENSION_STREAM_HEARTBEAT_MS`
  (50), `MAX_EXTENSION_STREAM_HEARTBEAT_MS` (60000), `DEFAULT_EXTENSION_REPLAY_CAPACITY`
  (16), `MAX_EXTENSION_REPLAY_CAPACITY` (64), the `WorkbenchExtensionReplayRecord`
  shape and `ExtensionObservationReplayLog` (validated capacity, `record`
  digest deduplication and oldest-record eviction, `since` returning the
  retained record through the newest or `null`). `packages/extensions/workbench/src/gateway.ts`
  adds the `heartbeatMs` query key (`[50, 60000]`, default 15000), the
  `x-accel-buffering: no` response header, an idle heartbeat that writes
  `: heartbeat\n\n` comment frames without changing the digest or counting
  toward `maxEvents`, a per-gateway replay log fed by every initial and polled
  observation, chained delta replay for a retained `Last-Event-ID` when
  `delta=true`, and a delta baseline that only advances when a visible delta
  is emitted.
- **Semantics and boundaries.** The replay log is in-process, per gateway,
  bounded to 16 observations by default (64 maximum) and lost on restart; it is
  not shared across replicas. Only observations the stream actually sampled
  are retained, so a state change between polls is never replayed on its own.
  A resume digest that is unknown, evicted or used with `delta=false` answers a
  full `snapshot`; a digest equal to the current digest still suppresses the
  first frame. Replay uses the reconnecting request's `limit`, and replay
  frames count toward `maxEvents` so a long absence closes with `max_events`
  and continues on the next reconnect. Heartbeats are SSE comment frames with
  no event id or JSON payload and stop when the stream finishes or the client
  closes. Polling remains the change source; there is no push bus or cross-tab
  sharing.
- **Tests and evidence.** `extension-observability.test.ts` (22 tests) covers
  the replay log contract, chained `Last-Event-ID` replay across a hidden-slice
  step, replay capped by `maxEvents`, the `delta=false` snapshot fallback,
  idle heartbeats and heartbeats skipped while frames flow;
  `workbench-extensions-http.test.ts` (10 real HTTP tests) covers idle
  heartbeat comments and reconnect replay of retained deltas over real HTTP
  with a real registry and lifecycle actions. `npm run verify` exits 0 with
  1280 tests (1279 pass, one `psql` skip, zero fail), 156/156 files at or
  above 95 percent in every dimension (128 at 100 percent), lint clean across
  358 modules and layout gate 11 packages with zero deviations;
  `npm run verify:sparql` readback is unchanged.
- **Honest remaining.** The replay log is memory-only per gateway (no
  persistence, cross-replica sharing or cross-tab sharing), the stream still
  polls instead of a push bus, heartbeats carry no timestamps or server
  metadata, and audit cursor pagination, lease gantt durations, interactive
  timeline zoom and the remaining P1/P2 items stay open.

## D-N6br corrections (Workbench extension activity timeline and release manifest body)

- **Gap.** The extension panel showed release state only as a manifest path and
  event list, so an operator could not read what the configured release
  manifest declares, and lifecycle events, upgrade audits and release events
  were three flat lists with no shared time view. Audit projection also sorted
  by timestamp, slot id and sequence rather than the log's monotonic sequence,
  which would make cursor pagination fragile.
- **Implementation.** `packages/node/src/http/extension-observation.ts` adds
  `EXTENSION_OBSERVATION_MANIFEST_BODY_LIMIT` (4096) and
  `readExtensionReleaseManifest(path)`: a readable manifest projects its text
  bounded to 4096 characters with `manifestTruncated` set when the file is
  longer, and an unreadable manifest projects `manifestBody: null` with
  `manifestTruncated: false`; `projectReleases` carries both fields and the
  audit projection sorts strictly by monotonic `seq`.
  `packages/extensions/workbench/src/observability.ts` adds `manifestBody` and
  `manifestTruncated` to `WorkbenchExtensionReleaseObservation`. The reference
  page adds an Activity timeline SVG (one lane per slot plus a `node` lane for
  slotless release events; distinct marker classes for lifecycle events,
  successful and failed audits and release events; ISO start/end axis labels;
  per-marker `<title>`; `role="img"` with a marker/lane summary label; fixed
  640-unit viewBox scaled to the panel width) and a Release manifest body
  `<pre>` preview beneath the Release watcher summary.
- **Semantics and boundaries.** Reading the manifest is best effort: a missing
  or unreadable file never fails the observation and instead renders `No
  manifest body available.`. The preview is bounded to 4096 characters so a
  large manifest cannot inflate every stream frame; oversize text is cut at the
  limit and marked `manifestTruncated: true`, which the panel prints as
  `... (truncated)`. Audit `audits` remains a top-level observation field in the
  nine-field delta set, so the timeline markers and the audit table update from
  the same merged overview. The timeline is a static SVG (no zoom, drag or
  selection); an empty observation or a node with no events, audits or release
  events renders `No activity timeline.`. The stream remains polled with no
  push bus or heartbeat.
- **Tests and evidence.** `extension-observation.test.ts` (4 tests) covers the
  manifest body projection for a readable file, an oversize file truncated at
  the limit and an unreadable path; `extension-observability.test.ts` (19 tests)
  keeps the overview/delta/route coverage with the two new release fields.
  `workbench-extensions-browser.test.ts` (3 Chromium tests) renders the
  timeline SVG (role, summary label, event/release markers, lane labels, x
  bounds), the release manifest body text from a real file, the truncated
  suffix after **Refresh extensions**, the unconfigured empty states, axe 0
  violations and `scrollWidth <= 420` at 420px. `npm run verify` exits 0 with
  1275 tests (1274 pass, one `psql` skip, zero fail), 156/156 files at or above
  95 percent in every dimension (128 at 100 percent), lint clean across 358
  modules and layout gate 11 packages with zero deviations; `npm run
  verify:sparql` readback is unchanged.
- **Honest remaining.** The timeline is a static marker plot without zoom,
  selection or duration bands (audit and event entries carry instants, not
  intervals), lease gantt bands and upgrade audit cursor pagination remain
  open, the release manifest is a text preview rather than a structured
  per-slot diff, and the observation stream still polls in-process with no push
  bus, heartbeat comments, replay log or cross-tab sharing.

## D-N6bq corrections (Workbench extension upgrade audit, release watcher and rollout progress views)

- **Gap.** The durable extension upgrade audit trail (D-N6bd) was readable only
  through `GET /control/extensions/{slotId}/audit`, so the Workbench observation
  and delta stream never carried upgrade, rollback or retire history. The
  Release watcher status was projected into the overview since D-N6bk but the
  reference page never rendered it, and rollouts appeared only as a table without
  a visual composition of confirmed, failed and missing nodes.
- **Implementation.** `packages/extensions/workbench/src/observability.ts` adds
  the `WorkbenchExtensionAuditObservation` and
  `WorkbenchExtensionAuditEventObservation` shapes, extends the observation and
  overview with `audits`, appends `audits` to `EXTENSION_OBSERVATION_FIELDS`,
  adds `audits`/`failedAudits` to the summary, adds
  `sliceExtensionAudits(observation, limit, slotId?)` and carries audits in
  `extensionSlotDetail`. `packages/extensions/workbench/src/gateway.ts` adds
  `GET /workbench/extensions/audits` with the closed `{limit, slotId}` query
  set and returns `audits` from the slot detail route.
  `packages/node/src/http/extension-observation.ts` projects up to
  `EXTENSION_OBSERVATION_AUDIT_LIMIT` (20) audit entries per closed slot and
  sorts them by timestamp, slot id and sequence. The reference page adds a
  Rollout progress list, an Upgrade audit table with a slot filter, and a
  Release watcher summary and event list.
- **Semantics and boundaries.** An empty `slotId` is refused with
  `422 E_VIEW_BAD_INPUT`; an unknown slot simply yields an empty audit list.
  Audit entries are read newest-first per slot and then sorted oldest-first
  across slots for deterministic rendering and digests; the observation window
  is bounded at 20 entries per slot while the durable log keeps its own retention
  and rotation. `audits` is a top-level delta field like every other overview
  field, so a change to an audit entry produces a delta containing `audits` and
  `summary` when the failed count changes. Rollout progress bars are marked
  `aria-hidden`; the same counts are printed as text so assistive technology and
  the audit table expose the same facts. The stream remains polled with no push
  bus or heartbeat.
- **Tests and evidence.** `extension-observability.test.ts` (19 tests) covers
  audit slicing, filtering, summary counts, slot detail, the new route's closed
  query validation and delta emission; `extension-observation.test.ts` (3 tests)
  covers the per-slot read limit, projection and tie-breaking sort;
  `workbench-extensions-http.test.ts` (8 real HTTP tests) drives a real upgrade
  and reads the audit through overview, slot detail and the new route;
  `workbench-extensions-browser.test.ts` (2 Chromium tests) asserts progress
  segments, audit rows, filter switching, release watcher empty states, axe 0
  violations and 420px overflow. `npm run verify` exits 0 with 1273 tests,
  156/156 files at or above 95 percent in every dimension (128 at 100 percent),
  lint clean across 358 modules and layout gate 11 packages with zero
  deviations; `npm run verify:sparql` readback is unchanged.
- **Honest remaining.** The observation still polls in-process with no push bus,
  heartbeat comments, replay log or cross-tab sharing; the audit view is a table
  rather than an interactive time chart; lease gantt bands, upgrade audit page
  pagination and full release manifest content remain open.

## D-N6bp corrections (Workbench extension observation stream resume and field deltas)

- **Gap.** The D-N6bl stream sent monotonic sequence ids and only full snapshots,
  so a reconnecting client could not resume from the last frame it saw, and every
  change re-sent the whole overview. The reference panel also showed only the
  slot table and pending approvals, so rollouts, upgrade leases and lifecycle
  events were fetched and projected but never visible, and a live stream that
  ended simply stopped updating the panel.
- **Implementation.** `packages/extensions/workbench/src/observability.ts` adds
  the frozen `EXTENSION_OBSERVATION_FIELDS` tuple (`available`, `summary`,
  `slots`, `rollouts`, `events`, `approvals`, `leases`, `releases`), the
  `WorkbenchExtensionObservationField` type, `EXTENSION_OBSERVATION_EVENT_ID_PATTERN`
  (`/^[0-9a-f]{64}$/`), `isExtensionObservationEventId`, the
  `WorkbenchExtensionStreamDelta` interface (`from`, `digest`, `changed`,
  `patch`) and `extensionObservationDelta(previous, next)`, which compares the
  eight fields canonically, returns `null` when all are equal and otherwise
  returns a frozen delta whose `patch` contains only changed fields in fixed
  order. `packages/extensions/workbench/src/gateway.ts` extends
  `GET /workbench/extensions/stream`: the closed query key set adds `delta`
  (only `true` or `false`, otherwise `422 E_VIEW_BAD_INPUT`); the
  `Last-Event-ID` header must be a 64-hex digest or the route answers
  `409 E_RESUME_UNAVAILABLE` with the marker in `detail` and
  `context.lastEventId`; data frames use the observation digest as their SSE
  `id`; a resume marker equal to the current initial digest suppresses the first
  frame and only later changes emit, while a stale valid digest receives a full
  `snapshot`; with `delta=true` later changes emit `event: delta` with
  `{from, digest, changed, patch}`, otherwise a full `snapshot`; `closed` frames
  stay id-less, `maxEvents` counts only emitted data frames, and
  `WorkbenchStreamResponse` gains an optional `flushHeaders` hook called after
  `writeHead` so a suppressed-first-frame resume completes headers immediately.
  The reference page (`ui/index.html`, `app.mjs`, `style.css`) adds Rollouts
  (`Slot`, `Version`, `Policy`, `Phase`, `Confirmed`, `Ready`, `Reason`),
  Upgrade leases (`Slot`, `Active`, `Retiring`, `Revoked`) and Recent events
  (`ISO | slotId | type | version | nodeId`) views, `renderExtensionTable` with
  empty rows (`No slots.`, `No rollouts.`, `No upgrade leases.`, `No recent
  events.`) and keyboard-focusable, labelled table regions. Live mode consumes
  `delta=true`, keeps the local overview and digest, applies a delta only when
  `payload.from` matches the local digest (otherwise clears state and reloads
  via `GET /workbench/extensions`), reconnects in a loop while not aborted with
  `last-event-id`, and turns JSON error envelopes into `code: detail` messages.
- **Semantics and boundaries.** Event ids are content-addressed SHA-256 digests
  of the canonical observation, so a client can only resume from a state the
  node still holds; a digest that is valid but stale gets a fresh full snapshot
  rather than an invented diff, and a malformed marker is refused before the
  stream opens. Deltas are top-level field replacements: a changed array is
  replaced whole, not merged element by element, and an observation change that
  does not alter any field visible under the request `limit` advances the digest
  without emitting a frame. Resume does not replay missed frames: the first
  frame after a matching marker is the next actual change, and if nothing
  changes the stream ends on `timeout`. The source is still polled at
  `intervalMs` inside one process (no push bus), and the response keeps the
  existing read permission and closed query-key rules.
- **Tests and evidence.** `packages/extensions/workbench/test/extension-observability.test.ts`
  grows from 15 to 18 tests: canonical field-order delta, `null` for identical
  observations, digest validator matrix (`1`, uppercase and 65 characters
  refused), resume error `E_RESUME_UNAVAILABLE`, suppressed first frame followed
  by a delta frame whose patch reproduces the next snapshot, stale digest
  snapshot fallback, digest-only changes outside the visible limit emitting no
  frame and ending on `timeout`. `packages/node/test/workbench-extensions-http.test.ts`
  grows from 6 to 8 real HTTP tests: real streams assert digest ids, the
  `409 E_RESUME_UNAVAILABLE` envelope, stale snapshot fallback, suppressed first
  frame and a field delta merged to the next full overview, and `delta=maybe`
  answering `422 E_VIEW_BAD_INPUT`. The two Chromium tests cover the new
  Rollouts, Upgrade leases and Recent events views (with a real upgrade lease),
  a form-driven rolling update producing a promoted rollout, a delta-pushed
  pending approval, a forced reconnect observed with a 64-hex `last-event-id`,
  zero axe violations and a 420px viewport without horizontal overflow with
  populated tables. `npm run verify` exits 0 with 1272 tests (1271 pass, one
  `psql` skip, zero fail), 156/156 files at or above 95 percent in every
  dimension (128 at 100 percent; `workbench/src/gateway.ts` and
  `workbench/src/observability.ts` 100/100/100/100, `node/src/http/server.ts`
  99.56/99.56/100/98.53), lint clean across 358 modules and layout gate 11
  packages with zero deviations; `npm run verify:sparql` readback is unchanged
  (68/68, 41/41, 327/327 with four RIF, 42/42, 21/21, 94/94; `rdf 3/3`,
  `rdfs 36/36`, `d 1/1`, `owl-direct 18/18`, `owl-rdf-based 8/8`).
- **Honest remaining.** The stream still polls the in-process observation
  without a push bus or retained event log, so resume is state-reconciliation
  (current digest) rather than replay of missed frames, and it carries no
  heartbeat comments; deltas replace whole top-level arrays; the panel shows
  rollout and lease tables plus an event list but no rollout timeline chart,
  lease Gantt chart, upgrade audit page or release manifest body; single-node
  URL/actions remain without cross-node coordination, idempotency keys or
  dry-run previews, and upstream 3.3.0 lifecycle features, RIF, D-O3 packages,
  real-endpoint ablations and the npm release remain open.

## D-N6bo corrections (Workbench extension lifecycle action routes and panel form)

- **Gap.** D-N6bl let the Workbench panel observe extensions and decide pending
  approvals, but the panel could not originate an install, load, start, stop,
  unload, restart, uninstall or rolling-update request at all, so an operator needed
  a separate control HTTP route to start every workflow and the Workbench stayed a
  read-and-approve surface rather than a complete operator console.
- **Implementation.** `packages/extensions/workbench/src/extension-lifecycle.ts` is
  new and exports the neutral `WORKBENCH_EXTENSION_LIFECYCLE_ACTIONS` closed tuple
  (`install`, `load`, `start`, `stop`, `unload`, `restart`, `uninstall`,
  `rolling-update`), `WorkbenchExtensionLifecycleAction`,
  `WorkbenchExtensionLifecycleControlResult` (`{status: 'pending' | 'completed',
  results}`) and `WorkbenchExtensionLifecycleControl`
  (`act(slotId, action, body, actor?)`), re-exported from the package index.
  `packages/extensions/workbench/src/gateway.ts` adds the optional
  `WorkbenchGatewayOptions.extensionLifecycleControl` and registers one
  `POST /workbench/extensions/slots/:slotId/{action}` route per action. Each route
  enforces closed query keys, answers `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE` when no
  control is injected, calls the port with the parsed slot id, action, request body
  and `ctx.principal`, and replies `202` for `pending` or `200` for `completed` with
  `{results, applied}`. `dataPlaneOperation` maps every action path to
  `novadb.table:write` through `EXTENSION_LIFECYCLE_ACTION_PATH`, matching the
  approval decision routes; unknown actions keep `novadb.view:read` and fall through
  to `404`. `packages/node/src/http/server.ts` adds
  `WORKBENCH_LIFECYCLE_RUNNERS` (seven lifecycle methods) and
  `createWorkbenchLifecycleControl(lifecycle)`, which returns `{approval}` as
  `results` for a pending outcome and `{snapshot}` (or `{rollout}` for
  `rolling-update`) for a completed one, and wires it into `createWorkbenchGateway`
  as `extensionLifecycleControl`. The reference page
  (`packages/extensions/workbench/ui/index.html`, `app.mjs`, `style.css`) adds
  `form#extensions-action-form` with `select#extensions-action-slot` (seven slot
  ids), `select#extensions-action-name` (eight actions), `input#extensions-action-version`,
  `input#extensions-action-nodes` and `button#extensions-action-submit`; `app.mjs`
  builds `{version?}` plus `nodes` for `rolling-update`, posts to the selected route
  with `x-nova-tenant`, reloads the panel, and prints `Approval requested: <id>.` on
  `202`, `Action <action> on <slot> completed.` on `200` or `Extensions action
  failed.` with the inline error on refusal.
- **Semantics and boundaries.** The Workbench package still imports no node package:
  the neutral port is the only contact surface. Version is sent only when non-empty
  and rollout nodes only for `rolling-update` (comma-separated, trimmed, empty entries
  dropped), so a lifecycle action whose body schema is `{}` such as `load` or
  `start` receives exactly `{}` unless a version was typed. The node bridge forwards
  the authenticated principal unchanged, so install/upgrade/rolling-update requests
  enter the same approval gate, quorum, allowlist, self-approval guard, durable
  ledger, slot state machine, upgrade leases and error catalogue as the control
  routes; a pending request returns the approval record and creates no registry
  request until it is approved. Every route refuses query parameters (`400
  E_VALIDATION_FAILED`), an unknown action or wrong method never matches the action
  set, and a missing lifecycle surface answers `503`.
- **Tests and evidence.** `packages/extensions/workbench/test/extension-observability.test.ts`
  grows from 14 to 15 tests: the new test asserts the closed action order, all eight
  registered routes, `novadb.table:write` for every action path, `202` pending and
  `200` completed replies with exact `{slotId, action, body, actor}` forwarding,
  `400` on query keys, `novadb.view:read` for an unknown action, `503
  E_EXTENSION_LIFECYCLE_UNAVAILABLE` without a control and verbatim propagation of a
  `NovaError`. `packages/node/test/workbench-extensions-http.test.ts` grows from 5
  to 6 real HTTP tests: the new test starts the real server, installs through the
  Workbench route (pending `202`, `requestedBy: "root@platform"`, zero registry
  downloads), approves through `POST /workbench/extensions/approvals/{id}/approve`
  and observes the real download, then drives load, start, restart, stop, unload and
  uninstall through the action routes and checks each slot state, repeats install and
  start on the `mqs` slot, runs a pending `rolling-update` through `202` rejection
  and approval to a completed `200` promoting `2.0.0`, checks a `load` with an
  unexpected version, a query key, unknown slots and actions, and the `503` without a
  lifecycle surface. `packages/node/test/workbench-extensions-browser.test.ts` (2
  Chromium tests) exercises the form for a pending unload (`Approval requested:` and
  pending list `ai unload 1.0.0`), approves, starts the slot to `active` and submits
  an invalid empty-version load to see `Extensions action failed.` and the inline
  `E_VALIDATION_FAILED` text with zero axe violations. `npm run verify` exits 0 with
  1267 tests (1266 pass, one `psql` skip, zero fail), 156/156 files at or above 95
  percent in every dimension (128 at 100 percent; `workbench/src/gateway.ts`,
  `workbench/src/extension-lifecycle.ts` and `workbench/src/observability.ts`
  100/100/100/100, `node/src/http/server.ts` 99.56/99.56/100/98.53), lint clean
  across 358 modules and layout gate 11 packages with zero deviations;
  `npm run verify:sparql` readback is unchanged (68/68, 41/41, 327/327 with four RIF,
  42/42, 21/21, 94/94; `rdf 3/3`, `rdfs 36/36`, `d 1/1`, `owl-direct 18/18`,
  `owl-rdf-based 8/8`).
- **Honest remaining.** The form covers the eight lifecycle actions one at a time
  with no dry-run preview, no diff of what a rolling update would change and no
  dedicated status for a rejected action beyond the inline error; Workbench actions
  remain single-node HTTP calls (no cross-node coordination or idempotency key),
  lifecycle slot state stays process-local, approval decisions are still not pushed
  back to other tabs, the stream still polls the in-process observation without a
  push bus or `Last-Event-ID` resume, and upstream 3.3.0 lifecycle features, RIF,
  D-O3 packages, real-endpoint ablations and the npm release remain open.

## D-N6bn corrections (approval governance with quorum, approver allowlist and self-approval guard)

- **Gap.** D-N6bj and D-N6bm made approvals durable and expiring, but every approval
  was a single-person decision by any actor: there was no way to require two or more
  distinct approvers (four-eyes), restrict who may approve at all, or stop the
  requester from approving its own request, and the ledger had no record of who asked
  for an action or of partial approvals collected so far.
- **Implementation.** `packages/node/src/http/extension-approvals.ts` adds
  `MIN_EXTENSION_APPROVAL_QUORUM` (1), `MAX_EXTENSION_APPROVAL_QUORUM` (5),
  `MAX_EXTENSION_APPROVAL_APPROVERS` (64), the `ExtensionApprovalSignature` shape and
  `EXTENSION_APPROVAL_STORE_SCHEMA` 2 (schema 1 still loads; its single decision is
  derived into one signature and the next write upgrades the file).
  `parseExtensionApprovalSettings` accepts the closed `requiredApprovals`, `approvers`
  and `forbidSelfApproval` keys; `ExtensionApprovalRecord` gains `requestedBy`,
  `requiredApprovals` and `signatures`. `ExtensionLifecycleSurface` takes an optional
  `actor` on all eight lifecycle actions and on `approve`/`reject`, with a private
  `#resolveDecider` enforcing the policy. Control routes and Workbench approval routes
  pass `ctx.principal`; `WorkbenchExtensionApprovalControl` gains an optional actor
  argument. `packages/node/src/errors.ts` adds `E_EXTENSION_APPROVAL_FORBIDDEN` (403)
  and `E_EXTENSION_APPROVAL_DUPLICATE` (409), mirrored in the Workbench catalogue;
  observations add `requestedBy`, `requiredApprovals` and `signatures`, and the panel
  label prints `[n/m approvals]` for multi-approval records.
- **Semantics and boundaries.** A gated request freezes `requiredApprovals` at open
  time. `ExtensionApprovalLedger.decide` appends one signature per approval: with a
  quorum above one a missing `decidedBy` answers `400 E_VALIDATION_FAILED`, a repeated
  actor answers `409 E_EXTENSION_APPROVAL_DUPLICATE`, the record stays `pending` until
  the quorum is met, and reaching the quorum sets `state: "approved"`, `decidedAt` and
  the last decider; a reject vetoes immediately while keeping collected signatures,
  and an expired record keeps partial signatures with `state: "expired"`. Stored
  records validate that `signatures.length` matches the lifecycle state (pending,
  rejected and expired below quorum; approved and failed at quorum), that multi-actor
  records carry distinct named approvers, and that closed signature keys hold; a
  violation answers `500 E_EXTENSION_APPROVAL_STORE_CORRUPT`. With `approvers` or
  `forbidSelfApproval` configured the authenticated actor is authoritative and a
  conflicting `body.decidedBy` answers `400 E_VALIDATION_FAILED`; an actor outside the
  allowlist answers `403 E_EXTENSION_APPROVAL_FORBIDDEN` with `reason:
  "actor_not_allowed"`, a pending request created without a requester under
  `forbidSelfApproval` answers `403` with `reason: "requester_unknown"`, and a
  decision by the requester answers `403` with `reason: "self_approval"`. Approving
  below quorum returns `{approval}` only and runs nothing; only the signature that
  reaches the quorum executes the action and returns the snapshot or rollout.
- **Tests and evidence.** `extension-approvals.test.ts` grows from 19 to 24 real
  tests: governance parsing bounds, quorum collection and duplicate refusal, veto with
  retained signatures, partial-signature expiry, schema-1 load and schema-2 rewrite,
  surface allowlist/self-approval/conflict/quorum flows including missing-id refusal,
  and a real HTTP multi-approver flow where the default principal and the requester
  are forbidden, a conflicting body decider answers `400`, two distinct approvers are
  needed before a real registry download happens, and the restored record keeps
  `requestedBy`, `requiredApprovals` and both signatures. Workbench observation tests
  cover the new fields and actor forwarding. `npm run verify` exits 0 with 1265 tests
  (1264 pass, one `psql` skip, zero fail), 155/155 files at or above 95 percent in
  every dimension (127 at 100 percent), lint clean across 357 modules and layout gate
  11 packages with zero deviations; `npm run verify:sparql` readback is unchanged.
- **Honest remaining.** Governance is still single-node: there is no cross-node
  shared ledger, no background expiry sweep, no distinct requester/approver identity
  proof beyond the node's principal header, and no notification when an approval is
  requested or reaches quorum; lifecycle slot state remains process-local, the
  Workbench panel still cannot trigger install/load/start or rollout actions, and
  cross-node upgrade coordination, RIF, D-O3, real-endpoint ablations and the npm
  release remain open.

## D-N6bm corrections (durable extension approval ledger with TTL expiry)

- **Gap.** D-N6bj and D-N6bl kept every approval record in process memory, so a
  restart forgot pending requests and the whole decision history, and a pending
  request stayed actionable forever even after its change window closed.
- **Implementation.** `packages/node/src/http/extension-approvals.ts` adds
  `EXTENSION_APPROVAL_FILE` (`extension-approvals.json`),
  `EXTENSION_APPROVAL_STORE_SCHEMA` (1), `DEFAULT_EXTENSION_APPROVAL_TTL_MS`
  (86400000), `MIN_EXTENSION_APPROVAL_TTL_MS` (1000),
  `MAX_EXTENSION_APPROVAL_TTL_MS` (604800000), `ExtensionApprovalStore`
  (`read`/`write`/`file`), `ExtensionApprovalLedgerOptions` (`maxRecords`, `ttlMs`,
  `file`, `now`) and the `expired` state plus `expiredAt` on
  `ExtensionApprovalRecord`. `parseExtensionApprovalSettings` accepts the closed
  `ttlMs` key (default 86400000, integer in `[1000, 604800000]`) and materialises it
  on `ResolvedExtensionApprovalSettings`. `ExtensionLifecycleSurface` takes
  `ExtensionLifecycleSurfaceOptions.approvalFile`, and `server.ts` passes
  `<dataDir>/extension-approvals.json`. `packages/node/src/errors.ts` adds
  `E_EXTENSION_APPROVAL_STORE_CORRUPT` (500, non-retryable) and
  `E_EXTENSION_APPROVAL_STORE_FAILED` (500, retryable); the Workbench error
  catalogue mirrors both and `WORKBENCH_EXTENSION_APPROVAL_STATES` gains `expired`;
  `WorkbenchExtensionApprovalObservation` gains `expiredAt` and the summary gains
  `expiredApprovals`, shown by the panel summary line.
- **Semantics and boundaries.** The store reads a missing file as an empty ledger,
  rejects read errors as failed, and rejects malformed JSON, a wrong schema,
  duplicate ids and any record that breaks the closed key set, slot/action/version
  validation, failure-code catalogue membership or state/field invariants as
  corrupt, so a damaged ledger stops startup instead of silently forgetting
  approvals. Writes go through `<file>.tmp` and an atomic rename with mode `0600`;
  every mutation persists before memory changes, and a failed write rolls memory
  back and answers `500 E_EXTENSION_APPROVAL_STORE_FAILED`. Pending records past
  `requestedAt + ttlMs` project as `expired` with `expiredAt = requestedAt + ttlMs`
  (deterministic across restarts), refuse approve, reject, complete and fail with
  `409 E_EXTENSION_APPROVAL_STATE` and `context.state: "expired"`, count as
  evictable at the record cap, and are materialised into the file by the next
  mutation.
- **Tests and evidence.** `extension-approvals.test.ts` grows from 11 to 19 real
  tests: durable round-trip and mode check, restoration truncation to `maxRecords`,
  TTL boundary projection and eviction, a corrupt-document and malformed-record
  matrix, write-failure rollback for blocked temporary files and rename targets,
  option validation, a real HTTP server restart where a restored pending approval
  approves once with a real registry download and survives a third start, a real
  HTTP request past the TTL answering `409` and staying expired after restart, and
  a real HTTP persistence failure answering `500` with nothing queued and
  succeeding after the blocker is removed. `extension-observability.test.ts` and
  `extension-observation.test.ts` cover the expired state filter, `expiredAt` and
  `expiredApprovals`. `npm run verify` exits 0 with 1260 tests (1259 pass, one
  `psql` skip, zero fail), 155/155 files at or above 95 percent in every dimension
  (127 at 100 percent), lint clean across 357 modules and layout gate 11 packages
  with zero deviations; `npm run verify:sparql` readback is unchanged.
- **Honest remaining.** The ledger is one node-local file (no cross-node shared
  ledger, approver RBAC or four-eyes policy), expiry is derived lazily rather than
  swept in the background, lifecycle slot state is still in process memory without
  restoration, and the Workbench panel still cannot trigger install/load/start or
  rollout actions or render a rollout timeline or lease chart; cross-node upgrade
  coordination, RIF, D-O3, real-endpoint ablations and the npm release remain open.

## D-N6bl corrections (Workbench extension controls and live observation stream)

- **Gap.** D-N6bk made extension lifecycle, approval, rollout, lease and release state
  observable on the Workbench, but the panel was read-only (operators still had to call
  `/control/extensions/lifecycle/approvals` to decide) and every view was pull-only
  (operators had to click Refresh), so the Workbench could not drive the approval
  workflow or reflect lifecycle changes as they happened.
- **Implementation.** `packages/extensions/workbench/src/observability.ts` adds
  `DEFAULT_EXTENSION_STREAM_INTERVAL_MS` (1000), `MIN_EXTENSION_STREAM_INTERVAL_MS`
  (50), `MAX_EXTENSION_STREAM_INTERVAL_MS` (60000),
  `DEFAULT_EXTENSION_STREAM_TIMEOUT_MS` (30000), `MIN_EXTENSION_STREAM_TIMEOUT_MS` (1),
  `MAX_EXTENSION_STREAM_TIMEOUT_MS` (120000), `DEFAULT_EXTENSION_STREAM_MAX_EVENTS` (10),
  `MAX_EXTENSION_STREAM_MAX_EVENTS` (100), `MAX_EXTENSION_APPROVAL_DECIDER_LENGTH`
  (128), `MAX_EXTENSION_APPROVAL_REASON_LENGTH` (1024),
  `parseWorkbenchExtensionApprovalDecision`, `canonicalExtensionObservation`,
  `extensionObservationDigest`, `extensionObservationOverview`,
  `extensionObservationStreamSnapshot` and the `WorkbenchExtensionApprovalDecision`,
  `WorkbenchExtensionApprovalControl`, `WorkbenchExtensionOverview` and
  `WorkbenchExtensionStreamSnapshot` types. `gateway.ts` adds
  `WorkbenchGatewayOptions.extensionControl`, `POST
  /workbench/extensions/approvals/:approvalId/approve` and `/reject` (closed body
  `{decidedBy?, reason?}`, `400 E_VALIDATION_FAILED` on extra keys or bad values, `503
  E_EXTENSION_LIFECYCLE_UNAVAILABLE` without a control, lifecycle errors propagated
  unchanged, both mapped to `novadb.table:write`) and `GET /workbench/extensions/stream`
  (closed query keys `limit` `[1, 200]`, `intervalMs` `[50, 60000]` default 1000,
  `timeoutMs` `[1, 120000]` default 30000, `maxEvents` `[1, 100]` default 10; initial
  `event: snapshot` with `id: 1` and `{digest, overview}`, further snapshots only when
  the SHA-256 digest of the key-sorted canonical observation changes, final `event:
  closed` with `{reason}` in `max_events`, `timeout` or `source_error`); `GET
  /workbench/extensions` now shares `extensionObservationOverview`.
  `packages/extensions/workbench/src/errors.ts` mirrors `E_EXTENSION_LIFECYCLE_UNAVAILABLE`
  (503), `E_EXTENSION_APPROVAL_DENIED` (403), `E_EXTENSION_APPROVAL_GATE_FAILED` (502),
  `E_EXTENSION_APPROVAL_LIMIT` (429) and `E_EXTENSION_APPROVAL_STATE` (409). The node
  composition root injects `extensionControl` (approve delegates to
  `extensionLifecycle.approve`; reject returns `{approval: extensionLifecycle.reject(...)}`)
  and omits it when no lifecycle surface exists. The reference page
  (`packages/extensions/workbench/ui/`) adds Approve/Reject buttons to each pending
  approval (posting `{decidedBy: 'workbench'}` and reloading) and a `Live updates`
  toggle (`aria-pressed`) that consumes `/workbench/extensions/stream` with streaming
  `fetch` and re-renders on every snapshot.
- **Semantics and boundaries.** The decision parser mirrors the node rules exactly
  (undefined body is `{}`, non-object or extra key is `400`, empty or overlong strings
  are `400`); the digest is key-order independent so a rebuilt observation does not
  trigger spurious pushes; the stream reads the injected observation source on every
  tick and never mutates node state; a client close stops further frames and a source
  failure ends the stream with `closed`/`source_error` instead of crashing; the stream
  still maps to `novadb.view:read`, while approval decisions require
  `novadb.table:write`; replayed approvals still go through the single lifecycle
  surface, so the second decision on an approval answers `409
  E_EXTENSION_APPROVAL_STATE` and the pending install still makes zero registry
  requests until approved. Legacy `/control/extensions/lifecycle/approvals` routes stay
  unchanged.
- **Tests and evidence.** `extension-observability.test.ts` grows to 14 tests (stream
  constants and decision parser matrix, canonical digest and change tracking, overview
  and snapshot builders, approval route control delegation and validation, unavailable
  control and control failures, stream bounds and pushed snapshots until max events,
  timeout / source error / client close). `workbench-extensions-http.test.ts` grows to 5
  real HTTP tests (approve and reject pending install/load through the Workbench routes
  with zero registry requests before approval and real download after approval, second
  decision `409`, unknown id `404`, invalid body and query `400`, `503` without a
  lifecycle surface; a real SSE stream receiving `install` as a second snapshot and
  closing on `max_events`, plus unconfigured stream and query bounds).
  `workbench-extensions-browser.test.ts` keeps 2 real Chromium tests and now approves
  and rejects from the panel, toggles `Live updates`, observes a live pending approval
  without Refresh, and still passes axe-core with zero violations and the 420px
  viewport check. `npm run verify` exits 0 with 1252 tests (1251 pass, one `psql` skip,
  zero fail), 155/155 files at or above 95 percent in every dimension (127 at 100
  percent), lint clean across 357 modules and layout gate 11 packages with zero
  deviations; `npm run verify:sparql` readback unchanged.
- **Honest remaining.** The stream polls the in-process observation source on a fixed
  interval (no server push bus or `Last-Event-ID` resume), the panel still cannot
  install/start/load/rollout actions directly, the digest compares the whole observation
  (no per-field diffing), approvals remain process-local without durable storage or
  approver RBAC, and the Workbench panel still has no rollout timeline or lease chart;
  durable approval storage, cross-node shared ledgers, SuperAdmin routes, RIF, D-O3,
  real-endpoint ablations and the npm release remain open.

## D-N6bk corrections (extension observability on the Workbench)

- **Gap.** D-N6bj made extension lifecycle actions approvable but only through
  `/control/extensions/*`; neither the Workbench extension nor its reference page could
  observe extension lifecycle state, pending approvals, rollout verdicts, upgrade leases
  or release-watcher state, and the composition root had no read-side projection from
  node surfaces into Workbench.
- **Implementation.** `packages/extensions/workbench/src/observability.ts` adds
  `DEFAULT_EXTENSION_OBSERVATION_LIMIT` (50), `MAX_EXTENSION_OBSERVATION_LIMIT` (200),
  `WORKBENCH_EXTENSION_APPROVAL_STATES` (`pending`, `approved`, `rejected`, `failed`),
  `isWorkbenchExtensionApprovalState`, `summarizeExtensionObservation`,
  `sliceExtensionEvents`, `sliceExtensionApprovals`, `extensionSlotDetail` and the
  `WorkbenchExtensionObservation`, `WorkbenchExtensionSlotObservation`,
  `WorkbenchExtensionRolloutObservation`, `WorkbenchExtensionEventObservation`,
  `WorkbenchExtensionApprovalObservation`, `WorkbenchExtensionLeaseObservation`,
  `WorkbenchExtensionReleaseObservation` and `WorkbenchExtensionObservationSummary`
  types; `WorkbenchGatewayOptions` gains `extensionObservation?: () =>
  WorkbenchExtensionObservation | null`. `gateway.ts` adds four read routes:
  `GET /workbench/extensions` (closed key `limit`), `GET
  /workbench/extensions/slots/:slotId` (closed key `limit`; unknown slot answers `404
  E_NOT_FOUND` with `context.slotId`), `GET /workbench/extensions/approvals` (closed
  keys `state` and `limit`) and `GET /workbench/extensions/events` (closed key
  `limit`); `limit` is an integer in `[1, 200]` and every route answers `available:
  false` with empty collections when no source is injected.
  `packages/node/src/http/extension-observation.ts` adds `observeExtensionLifecycle`
  (`ExtensionObservationInputs {lifecycle, upgrades}`), projecting the lifecycle
  surface (all seven closed slots with `absent` placeholders for untouched ones,
  resource views, rollouts, up to 500 events and approval ledger records) and the
  upgrade surface (seven leases and the release watcher), omitting approval `details`;
  it answers `null` when neither surface is configured. `packages/node/src/http/server.ts`
  injects the projector into `createWorkbenchGateway`, and `packages/node/src/index.ts`
  exports `observeExtensionLifecycle` and `ExtensionObservationInputs`. The reference
  page (`packages/extensions/workbench/ui/`) adds an Extensions section with a Refresh
  button, live status, summary, a five-column slot table (inside an overflow-safe
  wrapper) and a pending-approval list; it loads once on open and again on refresh.
- **Semantics and boundaries.** Observation is read-only: it never mutates lifecycle,
  approval or lease state. Slots come from the closed seven-id set, so a slot never
  touched appears as `absent` rather than missing. Events and approvals are projected
  without `details`, so package names, registry URLs, entry paths and rollout node
  lists are not exposed through the Workbench; approval `reason` and `decidedBy` are
  shown because they are the decision record operators need. Overview `summary` counts
  slots (including `busy` and per-state counts), approvals (with pending count),
  rollouts (with ready count), events, leases and `releaseRunning` (`null` without a
  release manifest). `limit` defaults to 50 and is bounded at 200; slices keep the
  newest records oldest first. Every route maps under the Workbench `novadb.view:read`
  data-plane operation. The observation remains process-local, is read from live node
  surfaces on every request (no cache), and answers `available: false` when neither
  `extensionLifecycle` nor `extensionUpgrades` is configured.
- **Tests and evidence.** `packages/extensions/workbench/test/extension-observability.test.ts`
  adds 7 tests covering constants and the approval-state guard, summary counting for
  empty/configured/no-release/idle observations, event and approval slicing with and
  without a state, slot narrowing (known slot, unknown slot, missing lease and rollout,
  last recorded rollout), closed query-key and limit/state rejection matrices, the
  unconfigured host matrix and the full overview/slot/approvals/events responses.
  `packages/node/test/extension-observation.test.ts` adds 3 tests for the `null`
  contract, lifecycle projection (absent placeholders, resources, rollouts, events,
  approvals and the 500-event request bound) and upgrade projection (leases and release
  events with and without slot metadata). `packages/node/test/workbench-extensions-http.test.ts`
  adds 3 real HTTP tests: an unconfigured node, a node with a real local npm registry
  driving install/load/start/upgrade and observing state, resources and leases, and a
  gated node where a pending install makes zero registry requests, appears in the
  pending filter and disappears after approval replay. `packages/node/test/workbench-extensions-browser.test.ts`
  adds 2 real Chromium tests driving the reference page (observed table with seven
  rows, pending list, refresh after approval, unconfigured state) and asserting
  axe-core zero violations plus no 420px horizontal overflow. `npm run verify` exits 0
  with 1243 tests (1242 pass, one `psql` skip, zero fail), 155/155 files at or above 95
  percent in every dimension (127 at 100 percent; `extension-observation.ts`,
  `workbench/observability.ts` and `workbench/gateway.ts` 100/100/100/100, `server.ts`
  99.55/99.55/100/98.49), lint clean across 357 modules and layout gate 11 packages with
  zero deviations; `npm run verify:sparql` readback is unchanged (68/68, 41/41, 327/327
  with four RIF, 42/42, 21/21, 94/94; `rdf 3/3`, `rdfs 36/36`, `d 1/1`, `owl-direct
  18/18`, `owl-rdf-based 8/8`).
- **Honest remaining.** Observation is process-local and uncached, has no push stream
  (the page reloads on demand instead of subscribing), and does not expose upgrade
  audit pages or release-manifest text; pending approvals can be listed but not approved
  from the Workbench page (the approval routes remain the control path); the Workbench
  panel renders slots and pending approvals only, with no rollout timeline, lease chart
  or release history view; durable approval storage, cross-node shared ledgers,
  SuperAdmin routes, RIF, D-O3, real-endpoint ablations and the npm release remain open.

## D-N6bj corrections (extension lifecycle approval gates: human-in-the-loop and external-system authorization)

- **Gap.** D-N6bi drove every lifecycle action straight from the control route into the
  upstream manager, so a deployment could not require a human review or an external
  change-management system to approve an install before the tarball download, nor gate
  load, start, stop, restart, unload, uninstall or rolling update per action.
- **Implementation.** `packages/node/src/http/extension-approvals.ts` adds
  `EXTENSION_LIFECYCLE_ACTIONS` (the eight upstream actions),
  `DEFAULT_EXTENSION_APPROVAL_TIMEOUT_MS` (10000), `MAX_EXTENSION_APPROVAL_TIMEOUT_MS`
  (60000), `MAX_EXTENSION_APPROVAL_RECORDS` (500), `parseExtensionApprovalSettings`
  (closed `{gate, actions?}`; `gate` must provide `authorize`; `actions` is a non-empty
  unique subset of the eight actions and defaults to all of them),
  `parseExtensionApprovalDecisionBody` (closed `{decidedBy?, reason?}` with length
  bounds 128/1024), `parseExtensionGateDecision` (closed
  `{decision: "allow" | "deny" | "pending", reason?}`),
  `createWebhookExtensionGate` (closed `{url, token?, timeoutMs?, fetch?}`: validates an
  absolute `http`/`https` URL, a non-empty token, an integer timeout in `[1, 60000]` and
  an optional fetch; POSTs the approval request JSON, sends the token only as
  `authorization: Bearer`, enforces the timeout with an `AbortController`, rejects
  non-2xx answers and validates the decision) and `ExtensionApprovalLedger` (in-process
  immutable records kept in insertion order; at the 500-record cap it evicts the oldest
  decided record and refuses a new pending record with `E_EXTENSION_APPROVAL_LIMIT` when
  every record is pending). `ExtensionLifecycleSettings.approvals` is parsed by
  `parseExtensionLifecycleSettings` and stored on `ExtensionLifecycleSurface`. Before any
  manager call, a gated action has `gate.authorize(request)` invoked with `{id,
  slotId, action, version, nodeId, requestedAt, details}`; `allow` runs the action,
  `deny` raises `403 E_EXTENSION_APPROVAL_DENIED` with `context.reason`, `pending`
  stores a pending approval (with `requestReason` when the gate gave a reason) and
  answers `202 {approval}`, and a throwing, non-Error or malformed gate answer raises
  `502 E_EXTENSION_APPROVAL_GATE_FAILED` with `context.gateError` and never runs the
  action. `ExtensionLifecycleOutcome<T>` makes action methods return
  `{status: "completed", value}` or `{status: "pending", approval}`. Four routes are
  added under `/control/extensions/lifecycle/approvals`: `GET` list, `GET /:approvalId`,
  `POST /:approvalId/approve` and `POST /:approvalId/reject`. Approving moves the record
  to `approved` before executing, replays the deferred action through the same
  closed-body parsers and returns `{approval, snapshot}` or `{approval, rollout}` with
  `executedAt`; when replay refuses, the record becomes `failed` with `executedAt` and
  `failureCode` (the NovaError code, or `E_INTERNAL` for non-NovaError failures) and the
  refusal is rethrown unchanged. Rejecting stores `rejected` with `decidedAt`,
  `decidedBy` and `reason` and returns `{approval}`. A decision on a non-pending record
  raises `409 E_EXTENSION_APPROVAL_STATE` with `context.state`; unknown ids raise `404
  E_NOT_FOUND` with `context.approvalId`. `packages/node/src/errors.ts` adds
  `E_EXTENSION_APPROVAL_DENIED` (403), `E_EXTENSION_APPROVAL_STATE` (409),
  `E_EXTENSION_APPROVAL_GATE_FAILED` (502, retryable) and `E_EXTENSION_APPROVAL_LIMIT`
  (429, retryable); `packages/node/src/index.ts` exports the new API.
  `packages/node/test/extension-approvals.test.ts` adds 11 real tests with no mocks.
- **Semantics and boundaries.** The gate runs before the lifecycle manager, so a pending
  or denied install writes no file and sends no registry request; `allow` and an
  un-gated action keep the D-N6bi response. Gated actions are selected by the parsed
  `actions` list; an action outside it bypasses the gate entirely. The gate covers all
  eight actions (install, load, start, stop, unload, restart, uninstall, rollingUpdate)
  and the approval never re-consults the gate when replayed, so approval executes once.
  A restart without a version records the current snapshot version, or the empty string
  when the slot has no record yet. Approval records, like lifecycle state, are
  process-local and lost on restart; a deployment that needs durable decisions or
  multi-node consistency supplies its own gate that persists or consults the external
  system before answering `allow`/`deny`/`pending`, and the HTTP webhook gate is the
  built-in integration point. The webhook token is sent only in the request header and
  never echoed into decisions, records or error contexts. When the ledger is full of
  pending records new gated requests answer `429 E_EXTENSION_APPROVAL_LIMIT`; decided
  records are evicted oldest-first. The upstream SuperAdmin control routes, durable
  approval storage and cross-node shared approval ledgers remain unwired.
- **Tests and evidence.** The new test file covers the settings, decision-body and
  gate-decision parser matrices, provider validation and an injected fetch, a real
  external webhook HTTP server driving allow, pending, deny, non-2xx, invalid JSON,
  invalid decision and timeout, ledger capacity eviction and every state transition,
  a pending install making zero registry requests until approved and then completing
  through a real local npm registry, deny/allow/malformed/throwing gate answers mapped
  to catalogue problems, all eight actions deferring and replaying after approval
  (including rolling update with and without package options), action filtering,
  missing-lifecycle 503 and unknown-id 404 responses, malformed approve/reject bodies,
  and both failed-execution branches (`E_INTERNAL` and
  `E_EXTENSION_LIFECYCLE_UNKNOWN_VERSION`). `npm run verify` exits 0 with 1228 tests
  (1227 pass, one `psql` skip, zero fail), 153/153 source files at or above 95 percent
  in every dimension (125 at 100 percent; `extension-approvals.ts`,
  `extension-lifecycle.ts` and `errors.ts` 100/100/100/100, `server.ts`
  99.55/99.55/100/98.49), lint clean across 351 modules and layout gate 11 packages with
  zero deviations; `npm run verify:sparql` readback is unchanged.
- **Honest remaining.** Approval records are process-local with no durable store, no
  TTL, no per-actor authorization beyond the caller-supplied `decidedBy`, and no shared
  cross-node ledger; the webhook gate is request/response only with no callback-based
  asynchronous approval beyond the pending-then-decide flow; lifecycle state, rollout
  ledgers, SuperAdmin routes, RIF, D-O3, Workbench/AI ablations and the npm release
  remain open.

## D-N6bi corrections (extension lifecycle control over the upstream manager)

- **Gap.** D-N6bg wired the upstream release manifest watcher, but the 3.3.0
  `NpmExtensionDownloader`, `ExtensionLifecycleManager` and `ExtensionRolloutCoordinator`
  were still unwired: a host could upgrade a slot through its own `load` callback but had
  no catalogue-controlled path to download a package version, drive standby/serving
  hooks, release tracked resources or gate promotion on cross-node confirmations.
- **Implementation.** `packages/node/src/http/extension-lifecycle.ts` adds
  `EXTENSION_HOST_IDENTITY`, `EXTENSION_LIFECYCLE_ROOT_DIRECTORY` (`extensions`),
  `DEFAULT_EXTENSION_LIFECYCLE_EVENT_LIMIT` (100), `MAX_EXTENSION_LIFECYCLE_EVENT_LIMIT`
  (500), `EXTENSION_LIFECYCLE_QUERY_KEYS`, `ExtensionLifecycleSettings`,
  `ResolvedExtensionLifecycleSettings`, the install/version/restart/rolling-update body
  types, `ExtensionLifecycleStatus`, the five body parsers,
  `parseExtensionLifecycleEventLimit`, `translateExtensionLifecycleError` and
  `ExtensionLifecycleSurface`. Settings are closed; `nodeId` defaults to `node`,
  `rootDirectory` defaults to `<dataDir>/extensions`, registries accept `{url, name?,
  scope?, auth?}` with bearer or basic auth, and either non-empty `registries` or a
  custom `downloader` is required; `defaultRegistry` must name a configured registry and
  `maxTarballBytes` is an integer in `[1, 1073741824]`, both only with the default
  downloader; an injected `coordinator` must implement the seven rollout methods.
  The surface constructs `NpmExtensionDownloader` (or uses the injected downloader) and
  wraps `ExtensionLifecycleManager` with `createExtensionContext({host:
  EXTENSION_HOST_IDENTITY})`. Slots are the closed seven extension families and the
  request bodies are closed. `translateExtensionLifecycleError` maps `ExtensionLifecycleError`
  codes onto the new catalogue codes `E_EXTENSION_LIFECYCLE_UNKNOWN_SLOT`,
  `E_EXTENSION_LIFECYCLE_UNKNOWN_VERSION`, `E_EXTENSION_LIFECYCLE_STATE`,
  `E_EXTENSION_LIFECYCLE_IN_PROGRESS`, `E_EXTENSION_LIFECYCLE_HOOK_FAILED` and
  `E_EXTENSION_LIFECYCLE_ROLLOUT_FAILED` with `context.lifecycleError`, maps
  `ExtensionLoadError` onto `E_EXTENSION_LOAD_FAILED` with `context.loadError` and
  `ExtensionDownloadError` onto `E_EXTENSION_DOWNLOAD_FAILED` with
  `context.downloadError`, and passes anything else through. `packages/node/src/errors.ts`
  adds the seven codes plus `E_EXTENSION_LIFECYCLE_UNAVAILABLE` (503).
  `packages/node/src/http/server.ts` adds `NovaServerOptions.extensionLifecycle`,
  validated by `parseExtensionLifecycleSettings` before `Engine.open` (so invalid
  options leave the data directory empty), the `extension-lifecycle` capability and
  eleven routes under `/control/extensions/lifecycle`. `packages/node/src/index.ts`
  exports the parser, surface, constants and types.
  `packages/node/test/extension-lifecycle.test.ts` adds 10 real tests with no mocks.
- **Semantics and boundaries.** The lifecycle surface is independent of the upgrade
  surface: it owns its own manager, registry-free hook context and rollout coordinator,
  and it does not move two-version upgrade leases or write the upgrade audit trail.
  Lifecycle state (installed versions, runtimes, tracked resources, events and in-process
  rollout verdicts) is process-local; unpacked version directories under the root
  directory survive a restart but loaded modules, resources and rollouts do not. A
  rolling update opens a rollout for `slotId@version`, loads the version in standby,
  reports this node and promotes only when the configured `all`/`quorum` policy is
  satisfied; a load failure marks the rollout failed and later calls for the same
  target answer `409 E_EXTENSION_LIFECYCLE_ROLLOUT_FAILED`. Concurrent actions on one
  slot are serialised per slot and answer `409 E_EXTENSION_LIFECYCLE_IN_PROGRESS`.
  Installed packages are trusted only after the upstream downloader verifies tarball
  integrity and manifest identity; registry credentials never appear in errors. The
  upstream SuperAdmin control routes remain unwired, there is no restart recovery of
  lifecycle state, no persistence of the rollout ledger across processes (a custom
  coordinator is the extension point) and no cross-node execution of lifecycle hooks.
- **Tests and evidence.** The new test file builds a local npm-compatible registry HTTP
  server and real gzipped ustar tarballs in process, writes real ESM extension modules
  that register tracked resources and can fail chosen hooks or omit `activate`, and
  drives real NovaDB servers over HTTP. It covers the settings and body contract
  matrices, error translation for every upstream refusal class, the 503 matrix and
  pre-engine config validation, the full install/load/start/restart/stop/unload/uninstall
  sequence with resources and events, package/version/integrity/tarball-size download
  failures, unknown slot/version, every state conflict, hook and loader failures, body
  and query validation, bearer auth, custom fetch and root directory, a custom
  downloader with `remove`, a custom coordinator, a withholding two-node policy, an
  idempotent promoted rollout, a failed rollout and concurrent-action refusal with a
  slow hook. `npm run verify` exits 0 with 1217 tests (1216 pass, one `psql` skip, zero
  fail), 152/152 source files at or above 95 percent in every dimension (124 at 100
  percent; `extension-lifecycle.ts` and `errors.ts` 100/100/100/100, `server.ts`
  99.55/99.55/100/98.48), lint clean across 349 modules and layout gate 11 packages with
  zero deviations; `npm run verify:sparql` readback is unchanged.
- **Honest remaining.** Lifecycle state and rollouts are process-local, the upstream
  SuperAdmin control routes and real external registry publication remain unwired,
  cross-node rollout confirmations require a host-supplied coordinator, and federation
  invalidation background subscriptions, a RIF engine, the remaining D-O3 packages,
  Workbench/AI ablations and the npm release remain open.

## D-N6bh corrections (bounded rolling upgrade journal: retention, compaction and fsync)

- **Gap.** D-N6bf shipped an append-only rolling upgrade journal and recorded its honest
  remaining: no retention limit, no rotation, no fsync, and a latest snapshot carrying the
  full event trail so the file grew quadratically with the number of events while plans
  accumulated forever.
- **Implementation.** `packages/cluster/src/upgrade-journal.ts` adds
  `CLUSTER_UPGRADE_JOURNAL_DEFAULT_MAX_PLANS` (100), `CLUSTER_UPGRADE_JOURNAL_MAX_PLANS`
  (1000), `CLUSTER_UPGRADE_JOURNAL_DEFAULT_COMPACT_BYTES` (1_048_576),
  `CLUSTER_UPGRADE_JOURNAL_MIN_COMPACT_BYTES` (128),
  `CLUSTER_UPGRADE_JOURNAL_MAX_COMPACT_BYTES` (16_777_216),
  `ClusterUpgradeJournalSettings {maxPlans?, compactBytes?, fsync?}` and
  `parseUpgradeJournalSettings` (closed keys, integer bounds, boolean `fsync`).
  `ClusterUpgradeJournalOptions` accepts the same three fields. The journal tracks its
  byte size and the plan ids it holds: after an append that leaves it above `compactBytes`
  or holding more than `maxPlans` plans it rewrites the file atomically (a `writeFileSync`
  of the retained records into `<file>.tmp` followed by `renameSync`) to one `plan` record
  plus the latest `status` snapshot per retained plan. Sequence numbers of retained records
  are preserved, so numbering stays monotonic within the file and resumes from the highest
  retained record after a restart; a reused plan id keeps its first plan record and an
  orphan snapshot (no matching plan record) is dropped on the rewrite. With `fsync` on,
  each append syncs the file and each compaction syncs the replacement file and its
  directory through `nodeDurableFileSystem`. A failed rewrite (for instance a directory
  occupying `<file>.tmp`) removes the temporary path best effort, leaves the appended line
  in place and retries on the next append; a failed sync is swallowed because the line is
  already appended. `packages/cluster/src/upgrade.ts` adds
  `ClusterUpgradeSurfaceOptions.journalSettings` (validated even when the journal is
  disabled) and `packages/cluster/src/node.ts` adds `ClusterNodeConfig.upgradeJournal`,
  validated by `parseUpgradeJournalSettings` in `parseClusterNodeConfig` and forwarded to
  the journal. `packages/cluster/src/index.ts` exports the new constants, parser and type.
  `packages/cluster/test/cluster-upgrade-journal-retention.test.ts` adds 8 real tests with
  no mocks.
- **Semantics and boundaries.** Compaction runs synchronously right after the append that
  crosses a threshold, so one appended line may briefly exceed `compactBytes` before the
  rewrite. The newest `maxPlans` plans by first-seen order are kept; evicted plans and
  superseded snapshots are no longer returned by `status` or `summaries` (and therefore by
  `GET /control/upgrades` or `GET /control/upgrades/{planId}`). The retained snapshot is
  still a full `RollingUpgradeStatus` including its `events` trail, so per-plan storage is
  linear in the latest snapshot rather than quadratic in the event count. A
  reused plan id after eviction starts a fresh retention slot. There is no fsync by default
  (crash durability matches the previous append-only behaviour), deduping and malformed
  line tolerance are unchanged, and execution state is still not reconstructed after a
  restart. Retention applies per journal file; there is no tenant dimension and no offline
  compaction tool.
- **Tests and evidence.** The new test file covers the parser's accepted and rejected
  shapes, constructor validation for all three options, default journal behaviour,
  surface validation with the journal disabled, byte-threshold compaction over 30 growing
  snapshots (exactly two lines and a bounded maximum file size), continuation after
  restart, plan eviction with orphan and status-less plans, reused plan ids, a blocking
  `<file>.tmp` directory with recovery, fsync on append and compaction plus the
  unsyncable `/dev/null` target, surface retention across two real plans and a restart,
  and `parseClusterNodeConfig` validation plus a real single-node cluster whose second plan
  evicts the first and stays listed after restart. `npm run verify` exits 0 with 1207 tests
  (1206 pass, one `psql` skip, zero fail), 151/151 source files at or above 95 percent in
  every dimension (123 at 100 percent; `upgrade-journal.ts` and `upgrade.ts`
  100/100/100/100, `node.ts` 98.62/98.62/98.86/99.2), lint clean across 347 modules and
  layout gate 11 packages with zero deviations; `npm run verify:sparql` readback is
  unchanged.
- **Honest remaining.** Rewrites are synchronous on the append path and there is no
  background compactor or offline tool; fsync is opt-in and not the default; cross-node
  upgrade coordination and execution recovery from a journaled running plan, upstream 3.3.0
  lifecycle features, federation invalidation background subscriptions, RIF, the remaining
  D-O3 packages, Workbench/AI ablations and the npm release remain open.

## D-N6bg corrections (declarative extension release manifest watcher)

- **Gap.** D-N6bf recorded that upstream 3.3.0 release-watcher capability was not wired
  into NovaDB and that extension upgrades could only be driven by one HTTP call per slot,
  so a deployment could not declare desired slot versions in one file, apply them through
  the same audited lease path, and let the node converge on that declaration.
- **Implementation.** `packages/node/src/http/extension-upgrades.ts` extends
  `ExtensionUpgradePorts.load` with the optional upstream `ExtensionUpgradeLoadOptions`
  third argument (the manifest `entry` reaches the host loader), adds
  `ExtensionUpgradeSurfaceOptions.releaseManifest` (omitted or `null` disables) and
  `releasePollMs` (integer in `[1, 60000]`), and exports `ExtensionReleaseOptions`,
  `ExtensionReleaseRefreshBody`, `ExtensionReleaseStatus`, `parseExtensionReleaseOptions`
  (closed `{manifest, pollMs?}` shape, `manifest` a non-empty string),
  `parseExtensionReleaseRefreshBody` (empty body means `force: false`),
  `translateExtensionReleaseError` (upstream `ExtensionReleaseManifestError` becomes
  `NovaError('E_EXTENSION_MANIFEST_INVALID', message, {path, manifestError})`) and
  `translateExtensionUpgradeError` mapping `E_EXTENSION_UPGRADE_IN_PROGRESS` to the
  catalogue's `409 E_UPGRADE_IN_PROGRESS`. When a manifest is configured the surface
  constructs the upstream 3.3.0 `ExtensionReleaseWatcher` with the same registry and a
  guarded orchestrator facade that routes each manifest slot upgrade through
  `#applyRelease`: a known closed-set slot, a valid version string and a known or
  configured slot are checked before the per-slot in-flight guard, audit trail, lease
  checkpoint and `orchestrator.upgrade(plan, options)` run. The surface exposes `releases()`,
  `refreshReleases(force?)`, `startReleases()`, `stopReleases()` and `close()`.
  `packages/node/src/http/server.ts` accepts `NovaServerOptions.extensionReleases`
  (`{manifest, pollMs?}`), validates it before `Engine.open`, requires
  `extensionUpgrades` ports (otherwise `ConfigError` with `dataDir` untouched), passes it
  to the surface, stops the watcher on `close()` and registers `GET
  /control/extensions/releases`, `POST /control/extensions/releases/refresh`, `POST
  /control/extensions/releases/start` and `POST /control/extensions/releases/stop`; all
  four answer `503 E_UPGRADE_UNAVAILABLE` without ports, `404 E_NOT_FOUND` without a
  configured manifest, `400 E_VALIDATION_FAILED` for unknown query keys or invalid
  bodies, and `400 E_EXTENSION_MANIFEST_INVALID` for an unreadable or invalid manifest.
  `packages/node/src/errors.ts` adds `E_EXTENSION_MANIFEST_INVALID` (400, non-retryable)
  and `packages/node/src/index.ts` exports the new surface API and types.
  `packages/node/test/extension-releases.test.ts` adds 9 real HTTP and unit tests with no
  mocks.
- **Semantics and boundaries.** Upgrades coming from a manifest are audited and lease
  checkpointed exactly like HTTP upgrades, and they share the per-slot guard with HTTP
  upgrades in both directions (`409 E_UPGRADE_IN_PROGRESS` for the loser). A manifest slot
  that is unknown, unconfigured or carries a malformed version fails before any lease
  moves and is not audited, matching the HTTP path, where validation-level refusals are
  not recorded. A failed load restores the previous active version and records a failed
  audit entry. Manifest polling starts only through `startReleases()` (or `POST .../start`)
  and stops through `stopReleases()`, `POST .../stop` or server close; the watcher keeps
  its event trail in memory only and the node does not auto-start polling on listen, so a
  missing manifest at boot surfaces as a `400` on the first start or refresh instead of a
  background failure. Manifest `entry` paths are resolved by the upstream parser relative
  to the manifest directory and forwarded to the host `load` port; NovaDB does not
  validate or open them. The upstream downloader, lifecycle manager, rollout coordinator
  and SuperAdmin control routes remain unwired.
- **Tests and evidence.** `packages/node/test/extension-releases.test.ts` covers release
  option and refresh-body closed shapes, catalogue translation for manifest and in-flight
  errors, surface option validation before any state exists, the 503/404/400 route matrix
  without ports and without a manifest, manifest refresh applying two slots (one handover
  with `entry` forwarding, one first activation without `fromVersion`), unchanged no-op
  and forced re-application with `already-active` skips, failed load with failed audit and
  retaining lease, unknown slot, malformed version and unconfigured slot outcomes, retiring
  upgrade with `pendingVersion`/`E_EXTENSION_RETIRE_TIMEOUT` and audit outcome, unreadable
  and invalid manifest translation, real 5 ms polling applying a file edit and stopping
  cleanly, per-slot exclusion between HTTP and manifest upgrades in both directions, and
  `extensionReleases` validation before `Engine.open`. `npm run verify` exits 0 with 1199
  tests (1198 pass, one `psql` skip, zero fail), 151/151 source files at or above 95 percent
  in every dimension (123 at 100 percent; `extension-upgrades.ts` and `errors.ts`
  100/100/100/100, `server.ts` 99.53/99.53/100/98.42), lint clean across 346 modules and
  layout gate 11 packages with zero deviations; `npm run verify:sparql` readback is
  unchanged.
- **Honest remaining.** Polling is opt-in and in-memory (no manifest watch checkpoint, no
  automatic start on boot, no watcher event persistence or rotation), manifest upgrades are
  not broadcast across nodes, upstream downloader/lifecycle-manager/rollout-coordinator
  and SuperAdmin routes are not wired, and cross-node upgrade coordination, journal
  rotation, federation invalidation background subscriptions, RIF, the remaining D-O3
  packages, Workbench/AI ablations and the npm release remain open.

## D-N6du corrections (named alarm subscribers with durable cursors and tenant quotas)

- **Problem observed.** Alarm streams already persisted events, replayed by cursor and
  replicated across nodes, but a consumer had to remember its own `Last-Event-ID`, there was
  no per-tenant record of which events one consumer had acknowledged, and a tenant could not
  bound how many alarm consumers it declared or how many events those consumers read.
- **Implementation.** `packages/node/src/http/extension-alarm-subscribers.ts` adds
  `ExtensionApprovalAlarmSubscriberRegistry` over `EXTENSION_APPROVAL_ALARM_SUBSCRIBERS_SCHEMA`
  1 in `EXTENSION_ALARM_SUBSCRIBERS_FILE` (`extension-alarm-subscribers.json`). Each record
  holds `tenant`, `name`, monotonic `cursor`, an optional closed `types` filter and
  `createdAt`/`updatedAt`; `declare`, `read`, `ack`, `remove`, `list`, `get`, `quotaStatus`,
  `setQuota` and `clearQuota` form the surface, and `parseExtensionAlarmSubscriberDeclareBody`,
  `parseExtensionAlarmSubscriberAckBody`, `parseExtensionAlarmSubscriberQuotaBody` and
  `parseExtensionAlarmSubscriberLimit` parse and validate request inputs. File-backed
  registries hold the shared ledger lock around reload and atomic `0600` write-back through a
  renamed temporary file; a missing file starts empty, malformed or foreign documents refuse
  with `E_EXTENSION_ALARM_SUBSCRIBER_CORRUPT`, and read, write or lock failures refuse with
  retryable `E_EXTENSION_ALARM_SUBSCRIBER_FAILED` (both registered in `errors.ts`).
  `extension-alarm-stream.ts` widens `EXTENSION_APPROVAL_ALARM_STREAM_QUERY_KEYS` with
  `tenant` and `subscriber` and adds optional `types` filtering plus `onDeliver` to
  `pipeExtensionApprovalAlarmStream`; a throwing callback closes the connection with
  `commit_failed`. `extension-lifecycle.ts` adds `approvalAlarmSubscriberFile` and
  `approvalAlarmSubscriberQuota`, exposes the registry and lifecycle subscriber methods and
  syncs the journal before subscriber operations. `NovaServerOptions.extensionAlarmSubscribers`
  (`enabled?`, `quota?`) persists under `dataDir` by default, disables persistence in memory
  with `enabled: false`, and serves the eight subscriber and quota routes beside the existing
  alarm routes; the SSE route with `tenant` and `subscriber` uses the stored cursor or a valid
  `Last-Event-ID`, filters replay and live frames by the subscriber's types and acknowledges
  each written frame without moving backwards. `index.ts` re-exports the new API.
- **Semantics and boundaries.** A subscriber belongs to one tenant; `declare` defaults its
  cursor to the stream head and refuses with `E_QUOTA_EXCEEDED` when the tenant already holds
  its `subscribers` limit. Updating an existing subscriber keeps its cursor unless the supplied
  cursor equals it (any other move requires `ack`) and an unchanged filter is idempotent
  without touching `updatedAt`. `read` never moves the cursor, filters retained events above
  the cursor, and charges returned events to a fixed 60-second tenant window persisted beside
  the cursors; a page that would exceed the remaining `eventsPerMinute` refuses with
  `E_QUOTA_EXCEEDED` (including `retryAfterSeconds` and `scope`) and charges nothing. `ack`
  refuses backwards cursors and cursors beyond `latestSeq` with `E_VALIDATION_FAILED` and is
  idempotent at the current cursor. Named SSE streams acknowledge each written frame; frames
  already at or below the stored cursor (for example after an older `Last-Event-ID` override)
  are delivered but never move it backwards, and a stored cursor ahead of the stream refuses
  with `E_RESUME_UNAVAILABLE`. Quotas bound page reads and subscriber counts only; SSE
  connections keep their existing `maxEvents`, `timeoutMs` and `heartbeatMs` bounds.
- **Tests and evidence.** `packages/node/test/extension-alarm-subscribers.test.ts` adds 7 real
  tests: closed registry option, config quota, body, limit and quota-shape validation; an
  in-memory matrix over declaration, type filters, cursor pages, idempotent and rejecting
  acknowledgements, tenant subscriber limits, a fixed-window event quota with retries across
  window expiry, quota merge and clear, and ordered listing; a file round-trip plus a
  corruption matrix (JSON, schema, subscriber, quota and usage shapes), a hand-authored valid
  document, directory and write failures and a held and stale lock; three real child processes
  acknowledging distinct subscribers and three more competing for a two-subscriber quota; SSE
  pipe type filtering and `commit_failed`; HTTP routes over a real server with durable pages,
  quota and validation errors, named SSE reconnect including live external writes,
  `Last-Event-ID` overrides, filtered timeouts and a cursor-ahead refusal; and lifecycle
  wiring, default persistence, memory-only mode and 503 without the lifecycle surface.
  `npm run verify` exits 0 with 1697 tests (1696 pass, one `psql` skip, zero fail), 175/175
  source files at or above 95 percent in every dimension (138 at 100 percent;
  `extension-alarm-subscribers.ts` 100/100/100/100, `extension-alarm-stream.ts`
  99.87/99.87/100/99.51, `extension-lifecycle.ts` 99.73/99.73/100/99.12, `server.ts`
  99.37/99.37/100/98.55, `errors.ts` and `index.ts` 100/100/100/100), total lines 99.83
  percent, statements 99.83 percent, functions 99.95 percent, branches 99.41 percent; lint
  clean across 412 modules and layout gate 11 packages with zero deviations.
- **Honest remaining.** Subscriber cursors are not yet leased between competing consumers of
  the same name, the quota window is fixed rather than sliding, subscriber state is not exposed
  in Workbench panels, archive encryption, object-storage tiering and rehydration, manifest
  diffs, lifecycle rollback and execution recovery, policy templates, the SuperAdmin control
  plane, network-level consensus and the real Raft assembler, the remaining D-O3 package gates,
  real-endpoint ablations, RIF entailment and the G8 public leaderboard, automatic product
  default back-feeding and the npm release remain open.

## D-N6dv corrections (subscriber leases, fencing epochs and rolling quota windows)

- **Problem observed.** D-N6du stored durable subscriber cursors and a tenant quota, but
  nothing stopped two consumers of the same subscriber name from acknowledging past each
  other, and a refused consumer waited for a fixed minute boundary even when an older batch
  had already aged out. The honest remaining list of D-N6du named both: no consumption lease
  between competing consumers and a fixed rather than sliding quota window.
- **Implementation.** `packages/node/src/http/extension-alarm-subscribers.ts` raises
  `EXTENSION_APPROVAL_ALARM_SUBSCRIBERS_SCHEMA` to 2 and adds
  `EXTENSION_APPROVAL_ALARM_SUBSCRIBER_LEASE_OWNER_PATTERN`,
  `DEFAULT_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS` (30000),
  `MIN_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS` (1000),
  `MAX_EXTENSION_ALARM_SUBSCRIBER_LEASE_TTL_MS` (600000),
  `MAX_EXTENSION_ALARM_SUBSCRIBER_USAGE_BATCHES` (65536) and
  `EXTENSION_ALARM_SUBSCRIBER_LEASE_QUERY_KEYS` (`owner`). Subscriber records carry
  `lease: {owner, expiresAt} | null` and a monotonic `leaseEpoch`; a schema 1 document is
  accepted and migrated in memory (no lease, epoch 0, its fixed usage becomes one batch, a
  zero-count batch is dropped) before any write rewrites it as schema 2. `claim(tenant, name,
  {owner, ttlMs?})` answers `{subscriber, lease}`: an unclaimed or lapsed subscriber receives
  `leaseEpoch + 1`, the current holder renews to `max(existing, now + ttlMs)` without advancing
  the epoch, and any other owner refuses with `E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD` (409,
  retryable, details `owner`/`expiresAt`/`epoch`). `release(tenant, name, owner)` clears a live
  lease held by `owner` and advances the epoch, clears a lapsed lease only for its owner, and
  returns a subscriber without a lease unchanged. `ack` accepts `{cursor, epoch?}`: a live
  lease requires the matching epoch and any mismatched epoch is fenced, while an epoch-less
  acknowledgment succeeds again once the lease is gone. Event quota usage is persisted as
  timestamped batches `entries: [{at, count}]`: batches older than sixty seconds lapse
  individually, batches charged in the same millisecond merge, a page charges only the events
  it returns, and a refusal reports `used` plus `retryAfterSeconds` computed from the oldest
  batch whose lapse frees enough capacity (60 seconds when no batch is active and the page
  alone exceeds the quota). `quotaStatus.usage.windowResetAt` reports the oldest live batch,
  and `setQuota`/`clearQuota` prune stale batches. `parseExtensionAlarmSubscriberLeaseBody`,
  `parseExtensionAlarmSubscriberLeaseOwner` and `parseExtensionAlarmSubscriberEpoch` validate
  the new inputs. `extension-alarm-stream.ts` adds `epoch` to
  `EXTENSION_APPROVAL_ALARM_STREAM_QUERY_KEYS`; the named SSE route rejects `epoch` without
  `tenant` and `subscriber`, binds the epoch into every automatic acknowledgment, and an
  unbound connection against another consumer's live lease writes its first frame and closes
  with `commit_failed`. `extension-lifecycle.ts` adds `claimApprovalAlarmSubscriberLease` and
  `releaseApprovalAlarmSubscriberLease`; `server.ts` adds `POST
  .../subscribers/:tenant/:name/lease` and `DELETE .../subscribers/:tenant/:name/lease?owner=`
  and accepts the optional `epoch` on the ack route; `errors.ts` registers
  `E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD` and `index.ts` re-exports the new API.
- **Semantics and boundaries.** A lease is a time-bounded hint with a fencing token, not a
  lock on reads: `read` stays available to any caller and still charges the tenant quota, while
  `ack` is what a lease fences. Expiry is evaluated against the injected clock, so a lapsed
  lease can be taken over immediately at `expiresAt` without an explicit release. Renewal of a
  longer lease returns the unchanged record (same object in memory, no write) and never
  updates `updatedAt`, which still tracks cursor and filter changes. `release` of a lapsed
  lease held by someone else is an idempotent no-op that leaves the stored lease visible until
  its owner releases or another owner claims. Rolling usage batches are capped when read back
  (`MAX_EXTENSION_ALARM_SUBSCRIBER_USAGE_BATCHES`), keeping the document bounded while a
  window can hold at most sixty thousand distinct millisecond timestamps. The quota error
  contract (`tenant`, `scope`, `limit`, `used`, `retryAfterSeconds`) is unchanged from D-N6du.
- **Tests and evidence.** `packages/node/test/extension-alarm-subscribers.test.ts` grows to
  ten tests: parser matrices for lease bodies, owners, epochs and ack epochs; a leasing matrix
  (default and explicit TTLs, renewal idempotence and extension, competing-owner 409,
  epoch-required and stale-epoch fencing, release fencing, expiry takeover, lapsed-lease
  release semantics) beside a rolling-window matrix (per-batch expiry, merged same-millisecond
  batches, exact `retryAfterSeconds` at thirty and one second, page larger than quota, pruning
  on `setQuota`/`clearQuota`); a schema 1 migration test asserting the rewritten schema 2
  document; schema 2 corrupt matrices for lease fields and usage batches; three real child
  processes racing to claim one lease (exactly one winner at epoch 1, two
  `E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD`); a real HTTP test covering the lease claim,
  renewal, release and conflict routes, ack epoch fencing, named SSE with and without the
  bound epoch (`commit_failed` versus resume and advance), and `epoch` query validation.
  `npm run verify` exits 0 with 1700 tests (1699 pass, 1 `psql` skip, 0 fail), 175/175 files
  at or above 95 percent on all four dimensions (138 files at 100 percent;
  `extension-alarm-subscribers.ts` 100/100/100/100, `extension-alarm-stream.ts`
  99.87/99.87/100/99.51, `extension-lifecycle.ts` 99.74/99.74/100/99.12, `server.ts`
  99.38/99.38/100/98.66), lint clean across 412 modules and layout gate 11 packages with zero
  deviations.
- **Honest remaining.** Subscriber state is not exposed in Workbench panels yet, a lease does
  not expire a consumer's partial read, the rolling window has no token-bucket burst allowance,
  the watcher has no list fallback and SSE has no backpressure, archive encryption, object
  storage and rehydration, maintenance timer jitter and backoff, rollback and execution
  recovery with log TTL, policy templates, the SuperAdmin control plane, network-level
  consensus and the real Raft assembler, the remaining D-O3 package gates, real-endpoint
  ablations, RIF entailment and the G8 public leaderboard, automatic product default
  back-feeding and the npm release remain open.

## D-N6dw corrections (Workbench subscriber, lease and quota observation)

- **Problem observed.** D-N6du and D-N6dv added named alarm subscribers, durable cursors,
  rolling quotas and fenced consumption leases on the lifecycle surface, and the Workbench
  extension panel observed approvals, alarms, rollouts and upgrade leases, but a subscriber's
  cursor, lease holder and quota usage were visible only through the control HTTP routes. The
  honest remaining list of D-N6dv named the missing Workbench subscriber panel.
- **Implementation.** `packages/extensions/workbench/src/observability.ts` adds
  `WorkbenchExtensionAlarmSubscriberLeaseObservation` (`owner`, `expiresAt`),
  `WorkbenchExtensionAlarmSubscriberObservation` (`tenant`, `name`, `cursor`, `types`,
  `createdAt`, `updatedAt`, `lease`, `leaseEpoch`) and
  `WorkbenchExtensionAlarmSubscriberQuotaObservation` (`tenant`, `subscribers`,
  `eventsPerMinute`, `subscriberCount`, `eventsUsed`, `windowResetAt`); extends
  `WorkbenchExtensionObservation` and `WorkbenchExtensionOverview` with `alarmSubscribers` and
  `alarmSubscriberQuotas`; appends both to `EXTENSION_OBSERVATION_FIELDS` so stream digests
  and field-level deltas cover them; adds `sliceExtensionAlarmSubscribers` and
  `sliceExtensionAlarmSubscriberQuotas`; and extends the summary with `alarmSubscribers`,
  `leasedAlarmSubscribers` and `alarmSubscriberTenants`. Missing fields on legacy restored
  observations project as empty instead of failing the overview.
  `packages/node/src/http/extension-alarm-subscribers.ts` adds `quotaStatuses()` returning one
  sorted status per tenant holding subscribers, a quota override or usage batches;
  `extension-lifecycle.ts` exposes `approvalAlarmSubscriberQuotas()`; and
  `extension-observation.ts` projects both lists onto the Workbench observation. The Workbench
  page adds an Alarm subscribers table, a Subscriber quotas table and a summary line.
- **Semantics and boundaries.** The observation stays passive and tenant-global: it never
  evaluates lease expiry against a clock, so the digest does not churn as time passes; the
  page marks a stored lease `[active]` or `[expired]` against the browser clock at render
  time, and `leasedAlarmSubscribers` counts stored leases whether live or lapsed. Both lists
  are bounded by the overview `limit` (default 50, maximum 200) after deterministic ordering
  by tenant then name (quotas by tenant), while the summary always counts the full
  observation. Quota rows include tenants with only an override or only active usage so a
  quota can be inspected before the first subscriber is declared.
- **Tests and evidence.** `packages/extensions/workbench/test/extension-observability.test.ts`
  adds a test for slices and limits, summary counts, legacy observations without the fields,
  and deltas carrying summary, `alarmSubscribers` and `alarmSubscriberQuotas`;
  `packages/node/test/extension-observation.test.ts` asserts the lifecycle projection of
  subscriber records, leases, type filters and quota rows; `extension-alarm-subscribers.test.ts`
  covers `quotaStatuses()` across subscriber, override-only and usage-only tenants;
  `workbench-extensions-http.test.ts` adds a real HTTP test that declares a subscriber, claims
  and releases a lease, charges one event, verifies the observation, summary and limit before
  and after release; `workbench-extensions-browser.test.ts` asserts the Chromium panel - render
  of the summary, both tables, live lease state and axe accessibility. `npm run verify` exits 0
  with 1702 tests (1701 pass, 1 `psql` skip, 0 fail), 175/175 files at or above 95 percent on
  all four dimensions (138 files at 100 percent; `workbench/src/observability.ts`
  100/100/100/100), lint clean across 412 modules and layout gate 11 packages with zero
  deviations.
- **Honest remaining.** A lease does not expire a consumer's partial read, the rolling window
  has no token-bucket burst allowance, the watcher has no list fallback and SSE has no
  backpressure, archive encryption, object storage and rehydration, maintenance timer jitter
  and backoff, rollback and execution recovery with log TTL, policy templates, the SuperAdmin
  control plane, network-level consensus and the real Raft assembler, the remaining D-O3
  package gates, real-endpoint ablations, RIF entailment and the G8 public leaderboard,
  automatic product default back-feeding and the npm release remain open.

## D-N6dx corrections (Alarm watcher polling fallback, retry and SSE backpressure)

- **Problem observed.** D-N6dt added `fs.watch` journal following, but a watcher that
  could not start or stopped on an error only recorded `watchError` and stayed dead, with
  no dedicated polling fallback unless a follow interval happened to be configured and no
  way to recover. `pipeExtensionApprovalAlarmStream` wrote every frame and heartbeat
  unconditionally, so a slow SSE client could accumulate unbounded response buffers and
  named subscriber acknowledgements could advance ahead of frames the client had not
  received.
- **Implementation.** `extension-alarm-stream.ts` adds
  `DEFAULT/MIN/MAX_EXTENSION_APPROVAL_ALARM_WATCH_RETRY_MS` (1000/20/60000),
  `MAX_EXTENSION_APPROVAL_ALARM_STREAM_PENDING_FRAMES` (256), the `watchRetryMs` option
  (requires `followMode: 'watch'`) and the `watchRetries` and `fallbackPolling` getters.
  A failed or errored watcher now calls `#handleWatchFailure`, which records `watchError`,
  stops the watcher, ensures polling coverage (the configured follow timer or a dedicated
  one-second fallback timer) and schedules a retry on `watchRetryMs`; a successful retry
  clears `watchError`, resets `watchRetries` and stops the fallback timer, and `dispose()`
  cancels both timers. `ExtensionApprovalAlarmFederationStatus.stream` exposes
  `watchRetries` and `fallbackPolling`, the lifecycle surface accepts
  `approvalAlarmWatchRetryMs`, and the server option `extensionAlarmWatch.retryMs` passes
  it through. `pipeExtensionApprovalAlarmStream` tracks `blocked` and a bounded `pending`
  queue: `write` returning `false` pauses heartbeats and queues further alarm frames up to
  the bound, `onDeliver` runs only as frames are handed to the response, `drain` flushes
  queued frames in order, a stuck client closes with `closed` reason `backpressure`
  without acknowledging dropped frames, and `max_events` flushes queued frames before the
  terminal frame.
- **Semantics and boundaries.** Polling fallback keeps `fallbackPolling` true while a
  watcher is unavailable and a dedicated fallback timer or configured follow interval is
  active; a configured follow interval is reused instead of starting a second timer. A
  watcher error handler remains defensive for non-Error failures. Backpressure queueing
  preserves frame order and acknowledgement ordering: frames still in the queue are not
  acknowledged until written, `commit_failed` from an acknowledgement failure closes the
  response, and heartbeat writes that report backpressure mark the connection blocked so
  subsequent alarm frames queue.
- **Tests and evidence.** `packages/node/test/extension-alarm-push.test.ts` validates the
  new option bounds and server pass-through, asserts the new status fields, and adds a
  real-filesystem test covering a broken watcher covered by the dedicated fallback timer,
  a configured poll-interval fallback, automatic retry recovery, ignored unrelated files
  and frozen retry counts after dispose. `packages/node/test/extension-alarm-outbox-stream.test.ts`
  adds bounded backpressure scenarios: delayed drain, paused heartbeats, `max_events`
  flush while blocked, `backpressure` overflow without dropped acknowledgements and
  `commit_failed` during drain. `npm run verify` exits 0 with 1704 tests (1703 pass, 1
  `psql` skip, 0 fail), 175/175 files at or above 95 percent on all four dimensions (138
  files at 100 percent; `extension-alarm-stream.ts` 99.94/99.94/100/97.63), lint clean
  across 412 modules and layout gate 11 packages with zero deviations.
- **Honest remaining.** A lease still does not interrupt an in-flight partial read,
  `ack_wait` redelivery and cross-node lease coordination, token-bucket burst allowance,
  archive encryption/object-storage tiering/rehydration, maintenance timer jitter/backoff,
  rollback and execution recovery with log TTL, policy templates and the SuperAdmin control
  plane, network-level consensus and the real Raft assembler, the remaining D-O3 package
  gates, real-endpoint ablations and protocol E2E matrix CI gates, RIF entailment and the
  G8 public leaderboard, automatic product default back-feeding and the npm release remain
  open.

## D-N6dy corrections (Subscriber ack-wait redelivery and burst token buckets)

- **Problem observed.** D-N6dv gave subscribers leases, fencing epochs and a rolling
  event quota, but an unacknowledged page could be read repeatedly without any visibility
  timeout or redelivery counter, so consumers could not distinguish fresh delivery from
  replay after a crash, and the rolling sixty-second window could not burst above its
  per-minute rate. The registry document had no durable in-flight or bucket state.
- **Implementation.** `extension-alarm-subscribers.ts` raises
  `EXTENSION_APPROVAL_ALARM_SUBSCRIBERS_SCHEMA` to 3 (reads schema 1, 2 and 3; schema 1
  migrates lease-less fixed windows, schema 2 migrates rolling windows, schema 3 adds and
  validates `inflight` and `buckets`) and adds
  `MIN/MAX_EXTENSION_ALARM_SUBSCRIBER_ACK_WAIT_MS` (1000/600000),
  `MIN/MAX_EXTENSION_ALARM_SUBSCRIBER_BURST_EVENTS` (1/1000000),
  `MAX_EXTENSION_ALARM_SUBSCRIBER_INFLIGHT` (4096), the `ackWaitMs` registry option and
  getter, and the optional `burstEvents` quota field across config parsing, quota override
  bodies, stored overrides and quota status. A burst-capable tenant uses a persisted token
  bucket `{tokens, updatedAt, remainder}` that starts full, refills at `eventsPerMinute`
  with exact millisecond remainders, allows bursts up to capacity and refuses pages short
  of tokens with `E_QUOTA_EXCEEDED` carrying `used`, `capacity`, `tokens` and
  `retryAfterSeconds`. With `ackWaitMs`, `read` records delivered events as in-flight
  moving entries to fresh expiry, hides live entries from later pages, redelivers lapsed
  entries incrementing `deliveries` and reporting `redelivered`, reports hidden accepted
  events in `inflight` and visible outstanding events in `pending`/`more`, drops in-flight
  entries up to an acknowledged cursor, and abandons them on lease takeover, release or a
  filter change; without `ackWaitMs` reads stay stateless peeks and report zeroed
  counters. `quotaStatus` adds `bucket: {tokens, capacity}` and bucket-mode
  `eventsUsed`/`windowResetAt`, `setQuota` refills with the previous quota before clamping
  tokens to a changed capacity, switching to a non-burst quota drops the bucket, and
  `clearQuota` clamps or removes stored buckets and stale rolling batches. The lifecycle
  surface accepts `approvalAlarmSubscriberAckWaitMs`, the server accepts
  `extensionAlarmSubscribers.ackWaitMs`, and `extension-observation.ts` projects optional
  `burstEvents`/`bucketTokens` onto Workbench quota rows.
- **Semantics and boundaries.** Refused pages charge nothing and persist no partial
  refill, so `retryAfterSeconds` is computed from the last successful bucket state.
  In-flight entries only track accepted, retained events above the cursor and are bounded
  by the stream's 4096-event capacity; stale entries for evicted events are ignored on
  read. Ack wait leases abandon in-flight state whenever the lease epoch advances
  (takeover, expired re-claim or release) and when a subscriber's type filter changes.
  Schema 1 and 2 documents keep their stored usage semantics until the next mutation
  rewrites schema 3.
- **Tests and evidence.** `packages/node/test/extension-alarm-subscribers.test.ts`
  extends option, quota and request validation for `ackWaitMs` and `burstEvents` and adds
  five tests: in-flight hiding, expiry redelivery and abandonment; token-bucket burst,
  millisecond refill, remainder carry, oversized page refusal, capacity changes and rolling
  switches; schema 3 persistence across instances; a schema 3 corruption matrix plus
  hand-authored loading and schema 2 migration; and real HTTP routes covering in-flight
  fields, bucket exhaustion and quota switches. `packages/node/test/extension-observation.test.ts`
  asserts optional `burstEvents`/`bucketTokens` projection. `npm run verify` exits 0 with
  1709 tests (1708 pass, 1 `psql` skip, 0 fail), 175/175 files at or above 95 percent on
  all four dimensions (138 files at 100 percent; `extension-alarm-subscribers.ts`
  100/100/100/100), lint clean across 412 modules and layout gate 11 packages with zero
  deviations.
- **Honest remaining.** Archive encryption/object-storage tiering/rehydration, maintenance
  timer jitter/backoff, rollback and execution recovery with log TTL, policy templates and
  the SuperAdmin control plane, network-level consensus and the real Raft assembler, the
  remaining D-O3 package gates, real-endpoint ablations and protocol E2E matrix CI gates,
  RIF entailment and the G8 public leaderboard, automatic product default back-feeding and
  the npm release remain open.

## D-N6dz corrections (Encrypted alarm archive, cursor rehydration and jittered maintenance)

- **Problem observed.** Alarm archive segments were compressed and locked against
  concurrent writers (D-N6ds), but they were stored in plaintext on disk with no
  integrity digest, archived events could only be read back through the archive query
  and never re-entered the active stream after journal loss, and the maintenance loop
  ran on a fixed `setInterval` with no jitter against synchronized runs and no backoff
  after repeated archive failures.
- **Implementation.** `extension-alarm-archive.ts` adds
  `ExtensionAlarmArchiveEncryption` (`'none'`/`'aes-256-gcm'`),
  `DEFAULT_EXTENSION_ALARM_ARCHIVE_ENCRYPTION`, `EXTENSION_ALARM_ARCHIVE_ENCRYPTION_KEY_BYTES`
  (32), `DEFAULT/MIN/MAX_EXTENSION_ALARM_MAINTENANCE_JITTER_RATIO` (0.2/0/1),
  `DEFAULT/MIN/MAX_EXTENSION_ALARM_MAINTENANCE_BACKOFF_MAX_MS` (300000/20/86400000) and
  `computeExtensionAlarmMaintenanceDelayMs`. `ExtensionApprovalAlarmArchive` accepts an
  optional `encryptionKey` (32-byte `Uint8Array` or 64 hexadecimal characters), validates
  it through `ConfigError('extensionApprovalAlarmArchive.encryptionKey')`, exposes an
  `encryption` getter, appends encrypted segments as
  `alarm-archive-<firstSeq>-<lastSeq>.jsonl.enc` or `.jsonl.gz.enc` using AES-256-GCM with
  a random 12-byte nonce and the segment file name as additional authenticated data, and
  reports `encrypted` and a SHA-256 `digest` of the stored bytes on every readable segment.
  The scanner detects encryption and compression by suffix, decrypts only when a key is
  configured, skips missing keys, wrong keys, tampered payloads, renamed copies and
  malformed headers, and still accepts plain and gzip segments beside encrypted ones.
  `ExtensionApprovalAlarmMaintainer` accepts `jitterRatio`, `backoffMaxMs`, `now` and
  `random`, schedules chained timeouts instead of `setInterval`, jitters every delay
  symmetrically, doubles the delay for each consecutive failed run up to
  `max(intervalMs, backoffMaxMs)` without going below `intervalMs`, resets the streak on a
  clean run, and reports `jitterRatio`, `backoffMaxMs`, `consecutiveFailures` and
  `nextRunAt` from `status()`.
  `ExtensionLifecycleSurfaceOptions` adds `approvalAlarmArchiveEncryptionKey`,
  `approvalAlarmMaintenanceJitterRatio` and `approvalAlarmMaintenanceBackoffMaxMs` (all
  requiring `approvalAlarmArchiveDirectory`), `ExtensionApprovalAlarmArchiveStatus` adds
  `encryption`, and `rehydrateApprovalAlarmArchive(query)` ingests one archived page into
  the active stream (idempotently merging by sequence, persisting newly ingested events to
  the journal, notifying subscribers) and returns `{scanned, rehydrated, more}` or refuses
  with `E_EXTENSION_LIFECYCLE_UNAVAILABLE` without an archive. `NovaServerOptions.extensionAlarmArchive`
  accepts `encryptionKey`, `jitterRatio` and `backoffMaxMs`, and the server serves
  `POST /control/extensions/lifecycle/approvals/alarms/archive/rehydrate` with the archive
  query keys. `index.ts` exports the new constants, helper and types.
- **Semantics and boundaries.** Encryption keys are parsed on construction, never stored
  in status or logs; encrypted files begin with `NAE1` followed by nonce, authentication
  tag and ciphertext. A segment copy under another valid file name fails GCM
  authentication because the name is bound as AAD, while password rotation is not
  implicit: segments written under an old key are skipped rather than re-encrypted.
  Rehydration treats archived pages as input to the stream's existing idempotent merge, so
  conflicts with a different retained payload still refuse with `E_VALIDATION_FAILED`,
  `rehydrated` counts only newly ingested events, and events older than the active
  retention window notify subscribers and journal once but are not retained in the replay
  window. Backoff never shortens below the configured interval even when `backoffMaxMs`
  is smaller, and normal jitter is capped at the maximum maintenance interval.
- **Tests and evidence.** `packages/node/test/extension-alarm-archive.test.ts` grows from
  10 to 14 real tests: key validation, encrypted gzip and plain segments, `NAE1`
  inspection, digest equality, mixed plain/gzip/encrypted reads, cross-tier dedupe,
  wrong/missing/tampered/renamed segment skipping, duplicate and out-of-order segment
  timestamps, blocked temporary path cleanup and encrypted pruning; lifecycle rehydration
  paging, subscriber notification, journal persistence, idempotent replay, option
  validation and no-archive refusal; pure jitter/backoff computation, real chained timer
  failure growth and recovery, `nextRunAt` and failure precedence; and real HTTP status
  encryption/backoff fields, rehydration pages, repeat idempotency, replay convergence
  and query validation. `npm run verify` exits 0 with 1713 tests (1712 pass, 1 `psql`
  skip, 0 fail), 175/175 files at or above 95 percent on all four dimensions (138 files
  at 100 percent; `extension-alarm-archive.ts` 99.21/99.21/100/98.35), lint clean across
  412 modules and layout gate 11 packages with zero deviations.
- **Honest remaining.** Object-storage tiering and remote segment indexing, cross-node
  lease coordination, rollback and execution recovery with log TTL, policy templates and
  the SuperAdmin control plane, network-level consensus and the real Raft assembler, the
  remaining D-O3 package gates, real-endpoint ablations and protocol E2E matrix CI gates,
  RIF entailment and the G8 public leaderboard, automatic product default back-feeding and
  the npm release remain open.

## D-N6ea corrections (Object store registry, declarative locations and deterministic arbitration)

- **Problem observed.** The storage placement contract defines declarative target locations
  and deterministic multi-backend arbitration over the frozen six-method `IStorageBackend`,
  but the product had no registry, no location parser and no audit surface: custom storage
  implementations could not be injected, `x-` extension schemes had no fail-closed admission
  rule, and backend selection had no tie-breaking contract.
- **Implementation.** `packages/node/src/http/storage-registry.ts` adds `STORAGE_TIER_IDS`,
  `OBJECT_STORE_BUILTIN_SCHEMES`, `MAX_OBJECT_STORE_BACKENDS` (64),
  `MAX_OBJECT_STORE_BACKEND_SCHEMES` (16), `MAX_OBJECT_STORE_LOCATION_LENGTH` (2048),
  `MAX_OBJECT_STORE_PREFIX_LENGTH` (1024), `MAX_OBJECT_STORE_LOCATION_QUERY_KEYS` (32),
  `parseObjectStoreLocation`, `isObjectStoreScheme` and `ObjectStoreRegistry` with the
  `ObjectStoreLocation`, `ObjectStoreBackendRegistration`, `ObjectStoreBackendSummary`,
  `ObjectStoreResolution`, `ObjectStoreResolutionReason` and `ObjectStoreResolveRequest`
  types. Locations parse into frozen `{scheme, bucket, prefix, region, query}` values with
  lower-cased schemes, built-in or `x-` schemes only, strict file-host/path rules, bucket
  validation for non-file schemes, traversal and encoded-separator rejection, control
  character rejection, per-segment percent decoding, sorted query keys and `region`
  projection. `ObjectStoreRegistry` validates backend descriptors, stores frozen summaries,
  lists them sorted with a deterministic code-unit comparator, returns backend instances
  through `backend(name)`, freezes explicitly or on the first `resolve` call, and resolves by
  priority, configuration epoch and global epoch with `E_TIE_BROKEN` on exact ties and
  `E_NO_BACKEND` when no backend claims the scheme. `server.ts` adds
  `NovaServerOptions.objectStoreRegistry` (`ConfigError('objectStoreRegistry')` otherwise),
  the `storage` capability bit, `GET /admin/storage/backends` and
  `POST /admin/storage/resolve`; `errors.ts` registers `E_LOCATION_MALFORMED` (400),
  `E_BUCKET_REQUIRED` (400), `E_SCHEME_UNKNOWN` (400), `E_NO_BACKEND` (503),
  `E_TIE_BROKEN` (409), `E_DUPLICATE_BACKEND` (409) and `E_REGISTRY_FROZEN` (409).
  `index.ts` exports the module surface.
- **Semantics and boundaries.** Registration is open until the first resolution, which
  freezes first so a rejected resolution can never be followed by a registration that
  changes its meaning; listings and resolutions return frozen values, and listings never
  serialize backend internals. `file` locations have `bucket: null`, forbid a host and a
  root-only path, and reject trailing slashes; bucket schemes accept an empty prefix for
  the bucket root. Query keys are sorted and duplicate keys are refused; unknown schemes
  without the `x-` prefix fail at parse time, while valid `x-` schemes with no registered
  backend fail with `E_NO_BACKEND`. A tie on all three ranking fields is always refused,
  never broken by name or registration order; names only order non-top ties in listings
  and candidate arrays. Storage tier configuration, table-level archive overrides and
  snapshot execution are not implemented yet and remain on the same contract.
- **Tests and evidence.** `packages/node/test/storage-registry.test.ts` adds six real
  tests covering scheme parsing, the rejection matrix, registration validation and
  freeze paths, ranking and tie refusal, a real filesystem backend round trip and real
  HTTP routes with an injected registry. `npm run verify` exits 0 with **1719** tests
  (1718 pass, 1 `psql` skip, 0 fail), 176/176 files at or above 95 percent on all four
  dimensions (139 files at 100 percent; `storage-registry.ts` 100/100/100/100), lint
  clean across 414 modules and layout gate 11 packages with zero deviations.
- **Honest remaining.** Storage tier declarations and `/admin/storage/tiers`, table-level
  archive location overrides with `backendPriority`, snapshot creation/restore/physical
  recycle, remote segment indexing, alarm stream leases, rollback/execution recovery,
  policy templates, the SuperAdmin control plane, network-level consensus, the remaining
  D-O3 package gates, real-endpoint ablations and protocol E2E CI gates, RIF entailment
  and the G8 leaderboard, automatic product default back-feeding and the npm release
  remain open.

## D-N6eb corrections (Declarative storage tiers, per-tier arbitration inputs and tier listing)

- **Problem observed.** The storage placement contract declares `storage.tiers[]`
  (`tier`, `location`, `backendPriority`, `objectStoreRequestBudget`) and
  `GET /admin/storage/tiers`, but users could not declare tiers, the configuration
  parser rejected the field, per-tier arbitration inputs had no effect, and no route
  listed the resolved tiers.
- **Implementation.** `packages/node/src/http/storage-tiers.ts` adds
  `DEFAULT_STORAGE_TIER_LOCATIONS`, `MIN_OBJECT_STORE_REQUEST_BUDGET` (1),
  `MAX_OBJECT_STORE_REQUEST_BUDGET` (1024), `MAX_DERIVED_OBJECT_STORE_REQUEST_BUDGET`
  (16), `deriveObjectStoreRequestBudget`, `StorageTierCatalog` and the
  `StorageTierDeclaration`, `StorageTierDescriptor` and `StorageTierStatus` types.
  `storage-registry.ts` adds `MAX_STORAGE_TIER_BACKEND_PRIORITIES` (64),
  `StorageTierBackendPriority`, `validateStorageTierBackendPriority` and an optional
  `backendPriority` second argument on `ObjectStoreRegistry.resolve`. `config.ts` parses
  `storage.tiers` (tiers, declared locations, `backendPriority` entries, budgets) into
  frozen specs `StorageTierConfig` objects sorted canonically; `specs` exports
  `StorageTierName`, `StorageTierBackendPriorityConfig` and `StorageTierConfig` with an
  optional `tiers` field on `StorageConfig`. `server.ts` adds
  `NovaServerOptions.storageTiers` (`ConfigError('storageTiers')` otherwise), builds the
  catalog from `config.storage.tiers` when not injected and serves
  `GET /admin/storage/tiers`. `index.ts` exports the new surface.
- **Semantics and boundaries.** Omitted `storage.tiers` leaves the parsed storage config
  unchanged and the catalog uses the four built-in local tiers
  `file:///var/lib/novadb/<tier>`; explicit declarations replace the defaults and may
  name any non-empty subset. Per-tier `backendPriority` entries override the matching
  package's `priority`, `configEpoch` and `globalEpoch` for that tier's resolution;
  unlisted packages keep their registration values and still compete. Effective values
  drive ranking, tie refusal and the returned candidates. Tier listing is a resolution:
  the first call freezes the registry, errors (`E_NO_BACKEND` 503, `E_TIE_BROKEN` 409)
  propagate with `engineWriteDelta` 0, and no backend state is written.
  `objectStoreRequestBudget` is validated to 1..1024 and defaults to half the host's
  available parallelism clamped to 1..16. Per-table archive locations, snapshot
  execution, physical recycle and tier migration remain open.
- **Tests and evidence.** `packages/node/test/storage-tiers.test.ts` adds seven real
  tests (budget derivation bounds and default catalog; declaration rejection matrix;
  catalog resolution with overrides and freezing; registry override validation and
  ranking outcomes; `parseUserConfig` validation and canonical ordering; config-driven
  HTTP listing and fail-closed `E_NO_BACKEND`; injected catalog listing and
  `E_TIE_BROKEN` mapping). `npm run verify` exits 0 with **1726** tests (1725 pass,
  1 `psql` skip, 0 fail), 177/177 files at or above 95 percent on all four dimensions
  (140 files at 100 percent; `storage-tiers.ts`, `storage-registry.ts` and `config.ts`
  100/100/100/100), lint clean across 416 modules and layout gate 11 packages with zero
  deviations.
- **Honest remaining.** Table-level archive location overrides with `backendPriority`,
  snapshot creation/restore/physical recycle, remote segment indexing and tier
  migration, real S3/GCS/Azure protocol backends, storage leases, rollback/execution
  recovery, policy templates, the SuperAdmin control plane, network-level consensus,
  the remaining D-O3 package gates, real-endpoint ablations and protocol E2E CI gates,
  RIF entailment and the G8 leaderboard, automatic product default back-feeding and the
  npm release remain open.

## D-N6ec corrections (Per-table archive overrides and resolved backend echo)

- **Problem observed.** The storage placement contract declares a table-level
  `archive.location` with an optional `backendPriority` and a read-only
  `archive.backendId` echo, set through `PATCH /tables/{table}`, but the engine
  rejected `archive` as an unsupported field and `GET /tables/{table}` could not
  echo an effective archive backend.
- **Implementation.** `packages/specs/src/core/table.ts` adds `TableArchiveConfig`
  (`location`, optional `backendPriority`, read-only `backendId`) and an optional
  `archive` field on `TableDefinition`. `packages/node/src/store/engine.ts` accepts
  `archive` (object or `null`) in `updateTable`, validates unknown fields, the
  shared declarative location parser, per-package `backendPriority` entries and
  any `backendId` through the exported `isObjectStoreBackendName`, and persists the
  frozen declaration in `TableDefinition.archive` through `UPDATE_TABLE` WAL.
  `packages/node/src/http/server.ts` adds `resolveTableArchiveBody`, which resolves
  table overrides against the object store registry for the `archive` tier and
  stores the selected `backendId`; `tableView` echoes the stored `archive`.
  `packages/cluster/src/engine-gateway.ts` echoes `archive` in its table view.
- **Semantics and boundaries.** A valid `archive` payload carries `location`,
  optional `backendPriority` and the arbitration-selected `backendId`; a client
  supplied `backendId` or unknown field is rejected with `E_VALIDATION_FAILED`.
  `archive: null` clears the override so the table inherits the `archive` tier.
  Declarations are parsed and validated before arbitration, so malformed
  declarations never freeze the registry; valid declarations freeze it on
  resolution and ties or missing backends answer `409 E_TIE_BROKEN` /
  `503 E_NO_BACKEND` with `engineWriteDelta` 0 without writing the table.
  `POST /tables` does not accept `archive`; snapshot creation, restore, physical
  recycle, remote archive segment indexing and tier migration remain open.
- **Tests and evidence.** `packages/node/test/table-archive.test.ts` adds four real
  tests over HTTP and the engine: resolution, priority override, persistence and
  clearing; a rejection matrix that keeps the registry unfrozen; fail-closed tie
  and missing backend outcomes; and engine validation plus WAL replay. The cluster
  gateway test asserts the echoed override. `npm run verify` exits 0 with
  **1730** tests (1729 pass, 1 `psql` skip, 0 fail), 177/177 files at or above
  95 percent on all four dimensions (140 at 100 percent), lint 417 modules and
  layout gate 11 packages with zero deviations.
- **Honest remaining.** Snapshot creation/restore/physical recycle, remote archive
  segment indexing and tier migration, real S3/GCS/Azure protocol backends,
  storage leases, rollback/execution recovery and log TTL, policy templates and
  the SuperAdmin control plane, network-level consensus, the remaining D-O3
  package gates, real-endpoint ablations and protocol E2E CI gates, RIF entailment
  and the G8 leaderboard, automatic product default back-feeding and the npm
  release remain open.

## D-N6ed corrections (Archive snapshot capture, restore and logical/physical recycle)

- **Problem observed.** The storage contract declares `POST /snapshots` with an applied
  LSN guard, chunked archive documents and `{snapshotId, location, applied}`,
  `GET /snapshots/{id}` descriptors carrying `location`, `backendId`, `fencingToken`
  and chunk records, `POST /snapshots/{id}/restore`, a logical `DELETE /snapshots/{id}`
  that reports `physicalRecycle: false`, and independent physical object removal after
  `archiveRetentionSeconds`. None of these routes existed, so archive tiers could not
  hold or restore table snapshots.
- **Implementation.** `packages/node/src/http/storage-snapshots.ts` adds constants
  `STORAGE_SNAPSHOTS_FILE` (`storage-snapshots.json`), `STORAGE_SNAPSHOTS_SCHEMA` (1),
  `MAX_STORAGE_SNAPSHOTS` (256), `MIN_SNAPSHOT_CHUNKS` (1), `MAX_SNAPSHOT_CHUNKS` (64),
  `MAX_SNAPSHOT_ENTRIES` (100000), `MAX_SNAPSHOT_DOCUMENT_BYTES` (64 MiB),
  `DEFAULT_SNAPSHOT_ARCHIVE_RETENTION_SECONDS` (604800),
  `SNAPSHOT_DOCUMENT_FORMAT_VERSION` (1) and `SNAPSHOT_ID_PATTERN`; types
  `SnapshotChunkRecord`, `SnapshotDescriptor`, `SnapshotTableSnapshot`,
  `SnapshotDocument`, `SnapshotTarget`, `SnapshotCreateRequest` and
  `SnapshotCatalogOptions`; and functions `parseSnapshotsCreateBody`,
  `assertSnapshotDocumentBytes`, `buildSnapshotDocument`, `splitSnapshotChunks`,
  `parseSnapshotDocument`, `formatSnapshotLocation`, `snapshotChunkKey`,
  `resolveSnapshotTarget`, `snapshotRetentionSeconds`, `planSnapshotRestore` and the
  persistent `SnapshotCatalog`. `storage-registry.ts` adds
  `ObjectStoreRegistry.resolveTarget` and the `ObjectStoreResolvedTarget` type.
  `errors.ts` adds eleven catalogued codes: `E_SNAPSHOT_LSN_MISMATCH` (409),
  `E_SNAPSHOT_DEFINITION_MISMATCH` (409), `E_SNAPSHOT_CORRUPT` (409),
  `E_SNAPSHOT_WRITE_FAILED` (502, retryable), `E_SNAPSHOT_READ_FAILED` (502,
  retryable), `E_SNAPSHOT_RECYCLE_FAILED` (502, retryable), `E_SNAPSHOT_STATE_FAILED`
  (500, retryable), `E_SNAPSHOT_STATE_CORRUPT` (500), `E_SNAPSHOT_LIMIT` (409),
  `E_SNAPSHOT_TOO_LARGE` (413) and `E_SNAPSHOT_BACKEND_UNAVAILABLE` (503, retryable).
  `server.ts` constructs the catalog at startup, authorizes `/snapshots*` through
  `dataPlaneOperation` (`GET` requires `novadb.table:read`, other methods require
  `novadb.table:write`) and serves `POST /snapshots`, `GET /snapshots/:id`,
  `POST /snapshots/:id/restore`, `DELETE /snapshots/:id` and `POST /snapshots/recycle`.
  `index.ts` exports the new constants, functions and types.
- **Semantics and boundaries.** Capture requires `lsn` equal to the current applied
  LSN, reads the table and its revision, resolves the target from the table `archive`
  override or the `archive` tier, writes a canonical JSON document (format 1, unique
  row keys, at most 100000 entries and 64 MiB), splits it into the requested 1..64
  balanced chunks (a document shorter than the chunk count yields one byte per chunk
  and an empty document one empty chunk), uploads each chunk and records `index`, `key`,
  `bytes` and `sha256`. Upload failures delete already uploaded chunks on a best-effort
  basis and surface `502 E_SNAPSHOT_WRITE_FAILED` with `{snapshotId, chunk}`; a failed
  capture leaves the catalog and engine untouched. Descriptors carry the sequential
  `snapshotId`, tenant, table, LSN, revision, location, `backendId`, fencing token
  `<sequence>:<lsn>`, chunk records, total bytes, creation time and retention derived
  from `lifecycleRule.archiveRetentionSeconds` (invalid or absent values fall back to
  seven days). Catalog state is written atomically to `storage-snapshots.json` with
  mode `0600`, reloaded strictly at startup and rolled back in memory when persistence
  fails. Restore downloads every chunk to a temporary directory, verifies size and
  SHA-256, parses and validates the document, checks the identity fields and key schema
  against the current table, computes the row diff (`PUT` changed or missing rows,
  `DELETE` rows absent from the snapshot) and applies it through `engine.batchWrite`
  in `limits.maxBatchItems` batches, returning `{applied, restoredTier: "hot"}`; a
  snapshot with no differences performs no write. Logical `DELETE` only records a
  tombstone and returns `{applied, physicalRecycle: false}`. `POST /snapshots/recycle`
  scans the caller tenant's tombstones whose `deletedAt + retentionSeconds` has
  elapsed, deletes each chunk through the recorded backend, reports unrecycled
  snapshots in `failed` (`E_SNAPSHOT_BACKEND_UNAVAILABLE` or
  `E_SNAPSHOT_RECYCLE_FAILED`), stops at the first chunk failure for that snapshot and
  removes catalog records only for snapshots whose chunks were all deleted. Remote
  archive segment indexing, tier migration execution and real S3/GCS/Azure protocol
  backends remain open.
- **Tests and evidence.** `packages/node/test/storage-snapshots.test.ts` adds 12 real
  tests covering create-body validation, chunk splitting and byte limits, location and
  key derivation, document round-trip plus malformed-shape rejection, restore diff
  planning, target resolution (table override, tier fallback, arbitration mismatch and
  missing tier), retention fallback, in-memory catalog behavior, capacity, atomic
  persistence/reload, corrupt state and I/O failures and rollback.
  `packages/node/test/storage-snapshots-http.test.ts` adds 8 real HTTP tests covering
  capture/read/restore/logical delete, empty-table restore and restart, request and
  route validation without engine writes, tier and override resolution failures, upload
  rollback, corrupt chunks/documents/definitions, physical recycle with retention,
  failure, missing backend and restart, and corrupt catalog startup refusal. `npm run
  verify` exits 0 with **1750** tests (1749 pass, 1 `psql` skip, 0 fail), 178/178 files
  at or above 95 percent on all four dimensions (140 at 100 percent;
  `storage-snapshots.ts` 100/100/100/99.65, `server.ts` 99.44/99.44/100/98.53),
  total lines 99.83 / statements 99.83 / functions 99.95 / branches 99.41 percent,
  lint 420 modules and layout gate 11 packages with zero deviations.
- **Honest remaining.** Remote archive segment indexing and tier migration execution,
  real S3/GCS/Azure protocol backends, storage leases, rollback/execution recovery and
  log TTL, policy templates and the SuperAdmin control plane, network-level consensus,
  the remaining D-O3 package gates, real-endpoint ablations and protocol E2E CI gates,
  RIF entailment and the G8 leaderboard, automatic product default back-feeding and the
  npm release remain open.

## D-N6ee corrections (Built-in object store backends and default composition-root registration)

- **Problem observed.** The storage contract declares built-in `file` and `memory` schemes and
  four default tiers at `file:///var/lib/novadb/<tier>`, but `createNovaServer` built an empty
  registry whenever no registry was injected. The default configuration therefore answered
  `503 E_NO_BACKEND` on `GET /admin/storage/tiers` and could not capture a snapshot without a
  caller-supplied backend.
- **Implementation.** `packages/node/src/http/storage-backends.ts` adds constants
  `MAX_OBJECT_STORE_KEY_LENGTH` (1024), `FILE_OBJECT_STORE_PARTIAL_SUFFIX` (`.partial`),
  `BUILTIN_OBJECT_STORE_PACKAGE` (`@agentix-e/novadb-node`),
  `BUILTIN_MEMORY_BACKEND_NAME` (`novadb-memory`), `BUILTIN_FILE_BACKEND_NAME`
  (`novadb-file`), `BUILTIN_OBJECT_STORE_PRIORITY` (0),
  `BUILTIN_OBJECT_STORE_CONFIG_EPOCH` (0), `BUILTIN_OBJECT_STORE_GLOBAL_EPOCH` (0), the
  `FileObjectStoreOptions` and `BuiltinObjectStoreOptions` types, the
  `FileObjectStoreBackend` class implementing the six `IStorageBackend` methods,
  `createBuiltinObjectStoreRegistrations` and `createDefaultObjectStoreRegistry`.
  `server.ts` imports the module and uses `createDefaultObjectStoreRegistry()` when
  `NovaServerOptions.objectStoreRegistry` is omitted; the option documentation states the
  built-in registration behavior. `index.ts` exports the constants, class, functions and
  types.
- **Semantics and boundaries.** Keys and prefixes are validated against absolute paths,
  backslashes, control characters, overlong values, empty segments and `.`/`..`, answering
  `400 E_VALIDATION_FAILED`; roots reject empty values and unsafe characters. Uploads and
  downloads stage through a `.partial` sibling and rename into place, removing the staging
  file when a copy fails so a partial object never appears. `list(prefix)` walks only the
  directory the prefix names, filters keys by prefix, skips `.partial` files and non-regular
  entries (including symlinks), and sorts keys; `health()` checks write access on the root;
  `getUsageBytes()` sums regular non-partial files. The root defaults to `/`, mapping
  `file:///var/lib/novadb/archive` to the absolute filesystem path, while `fileRoot` scopes
  a deployment or test. The memory backend wraps the upstream `InMemoryStorageBackend`
  (`in-memory`). Built-ins register under `@agentix-e/novadb-node` with priority 0 and zero
  epochs, so an extension backend with a positive priority or epoch wins arbitration, and an
  injected registry replaces the built-ins completely. `s3`, `gs`, `azure` and `x-*`
  schemes remain fail-closed with `503 E_NO_BACKEND` until contributed.
- **Tests and evidence.** `packages/node/test/storage-backends.test.ts` adds 3 real tests
  covering key, prefix and root validation, filesystem round-trips with atomic staging
  cleanup, scoped listing and deterministic order, `.partial` and symlink exclusion, health
  and usage accounting, default `/` root mapping, built-in registration fields, `fileRoot`
  scoping, default registry resolution and fail-closed schemes, extension priority override
  and both default-option paths. `packages/node/test/storage-backends-http.test.ts` adds 3
  real HTTP tests proving backend and tier listings, resolution evidence, a full file-tier
  snapshot capture/read/restore/delete/recycle cycle with real chunk files, fail-closed `s3`
  tiers and snapshots leaving no catalog state, memory-tier snapshot round-trips and the
  four default tiers resolving to `novadb-file`. `npm run verify` exits 0 with **1756**
  tests (1755 pass, 1 `psql` skip, 0 fail), 179/179 files at or above 95 percent on all four
  dimensions (141 at 100 percent; `storage-backends.ts` 100/100/100/100, `server.ts`
  99.44/99.44/100/98.53), total lines 99.83 / statements 99.83 / functions 99.95 / branches
  99.41 percent, lint 423 modules and layout gate 11 packages with zero deviations.
- **Honest remaining.** Built-in S3/GCS/Azure protocol clients with request signing, snapshot
  compression/encryption/incremental chains, remote archive segment indexing and tier
  migration execution, storage leases, rollback/execution recovery and log TTL, policy
  templates and the SuperAdmin control plane, network-level consensus, the remaining D-O3
  package gates, real-endpoint ablations and protocol E2E CI gates, RIF entailment and the
  G8 leaderboard, automatic product default back-feeding and the npm release remain open.

## D-N6ef corrections (S3-compatible protocol backend with SigV4, retries and request budget)

- **Problem observed.** The storage contract declares `s3` as a built-in object store scheme and
  documents `s3://` locations, tiers and table archive overrides, but the node package shipped
  no protocol client for it: `s3` tiers stayed fail-closed with `E_NO_BACKEND`, and the documented
  S3/GCS/Azure clients with request signing, retries and compatibility evidence remained open.
- **Implementation.** `packages/node/src/http/storage-s3.ts` adds constants
  `S3_DEFAULT_REGION` (`us-east-1`), `S3_DEFAULT_REQUEST_BUDGET` (4),
  `S3_DEFAULT_REQUEST_TIMEOUT_MS` (30000), `S3_DEFAULT_MAX_ATTEMPTS` (3),
  `S3_DEFAULT_RETRY_BASE_DELAY_MS` (100), `S3_DEFAULT_RETRY_MAX_DELAY_MS` (5000),
  `S3_MAX_ATTEMPTS` (8), `S3_MAX_REQUEST_TIMEOUT_MS` (600000),
  `S3_MAX_RETRY_DELAY_MS` (60000), `S3_MAX_LIST_KEYS` (1000) and
  `S3_REGISTRATION_NAME` (`novadb-s3`); the `S3Credentials`, `S3CredentialsProvider`,
  `S3AddressingStyle`, `S3ObjectStoreOptions` and `S3ObjectStoreRegistrationOptions` types; the
  `S3ObjectStoreBackend` class (`name` `s3`) implementing the six `IStorageBackend` methods; the
  exported `S3ObjectStoreError` (`status`, `code`); and `createS3ObjectStoreRegistration`, which
  defaults to name `novadb-s3`, package `@agentix-e/novadb-node`, scheme `s3` and zero priority,
  `configEpoch` and `globalEpoch`. `index.ts` exports the new constants, classes, function and
  types. No default registry, server route or error catalogue entry changes.
- **Semantics and boundaries.** Options are validated eagerly: bucket pattern, optional region,
  endpoint origin (`http` or `https`, no embedded credentials, query, fragment or path; default
  `https://s3.<region>.amazonaws.com`), `path` or `virtual` addressing, static or provider-backed
  credentials, `requestBudget` 1..1024 (default 4), `requestTimeoutMs` 1..600000 (default 30000),
  `maxAttempts` 1..8 (default 3), `retryBaseDelayMs` and `retryMaxDelayMs` 0..60000 (defaults 100
  and 5000, base must not exceed max) and optional non-empty PEM `tlsCa`; static credentials and
  provider results are validated, and violations answer `400 E_VALIDATION_FAILED`. Keys and
  prefixes mirror the file backend rules (relative non-empty segments, no `.`/`..`, no backslash
  or control characters, at most 1024 characters; prefixes may be empty or end with `/`). Every
  attempt resolves credentials and signs the request with AWS Signature Version 4: RFC 3986
  encoded path, sorted canonical query, signed `host`, `x-amz-content-sha256`, `x-amz-date`,
  optional `content-length` for uploads and `x-amz-security-token`, and the `AWS4-HMAC-SHA256`
  authorization scoped to `date/region/s3/aws4_request`. Uploads require a regular source file,
  stream-hash it with SHA-256 and stream the body on `PUT`; downloads stream into a `<dest>.partial`
  sibling and rename into place, removing the staging file on failure; `list(prefix)` requests
  `ListObjectsV2` pages (`list-type=2`, `max-keys=1000`, optional `prefix` and
  `continuation-token`), decodes named and numeric XML entities, rejects malformed pages with
  non-retryable `MalformedListResponse`, rejects repeated continuation tokens with
  `ListPaginationLoop` and sorts keys; `delete` treats `404` as idempotent success; `health()`
  sends one `HEAD` bucket request and returns `{ok, message}` without throwing; `getUsageBytes()`
  sums listed sizes. Retryable statuses (`408`, `429`, `5xx`) and transport failures (whitelisted
  errno codes, `aborted`, `socket hang up`, premature close) retry up to `maxAttempts` using
  integer-second `Retry-After` or exponential backoff capped by `retryMaxDelayMs`; a per-attempt
  abort timer maps to `ETIMEDOUT`, and a semaphore enforces `requestBudget` across concurrent
  attempts. Final failures raise `S3ObjectStoreError` with HTTP `status` or `null` and the S3 or
  transport `code`; the server's snapshot routes wrap them into the existing `E_SNAPSHOT_*`
  problems. Virtual-hosted addressing places the bucket in the `Host` header and TLS servername;
  path addressing prefixes the request path. The default registry still leaves `s3` fail-closed
  until a registration is injected.
- **Tests and evidence.** `packages/node/test/storage-s3.test.ts` adds 9 real tests against an
  independently written SigV4-verifying local S3-compatible HTTP/HTTPS server: option, key and
  prefix validation without network traffic; registration defaults and overrides; the upstream
  `runStorageBackendConformance` report passing all eight checks plus XML entity keys and
  wrong-secret, wrong-token and missing-token `403` refusals; virtual-hosted addressing with
  rotating async credential providers; private-CA HTTPS, wrong-bucket and provider-failure health
  reporting and closed-port failures; retry matrices for `503` with `Retry-After`, invalid
  `Retry-After`, `408`, `429`, empty-body `500` exhaustion, socket resets, truncated download with
  `.partial` cleanup, timeout recovery, `ETIMEDOUT` exhaustion and bounded delays; three-page
  prefix listings, malformed XML matrix, entity decoding and token loops; a barrier-driven
  concurrency test capping five uploads at two active requests with `requestBudget: 2`; and
  idempotent `DELETE` `404`. `packages/node/test/storage-s3-http.test.ts` adds 2 real HTTP tests
  with `createNovaServer`: backend and tier listings, signed snapshot capture/descriptor/restore/
  logical delete/recycle, per-table archive override under a second prefix, corrupt and missing
  chunk restore problems, upload rollback after exhausted retries and retryable failed recycle
  recovery. `npm run verify` exits 0 with **1767** tests (1766 pass, 1 `psql` skip, 0 fail),
  180/180 files at or above 95 percent on all four dimensions (141 at 100 percent;
  `storage-s3.ts` 99.79/99.79/100/97.41), total lines 99.83 / statements 99.83 / functions 99.95 /
  branches 99.39 percent, lint 427 modules and layout gate 11 packages with zero deviations.
- **Honest remaining.** Multipart upload and resumable transfer, checksum/ETag conditional writes,
  GCS JSON/XML and Azure SharedKey protocol backends, snapshot compression/encryption/incremental
  chains, remote archive segment indexing and tier migration execution, storage leases,
  rollback/execution recovery and log TTL, policy templates and the SuperAdmin control plane,
  network-level consensus, the remaining D-O3 package gates, real-endpoint ablations and protocol
  E2E CI gates, RIF entailment and the G8 leaderboard, automatic product default back-feeding and
  the npm release remain open.

## D-N6eg corrections (GCS-compatible protocol backend with bearer auth, retries and request budget)

- **Problem observed.** The storage contract declares `gs` as a built-in object store scheme and
  documents `gs://` locations, tiers and table archive overrides, but the node package shipped no
  GCS client: `gs` tiers stayed fail-closed with `E_NO_BACKEND`, and the documented GCS/Azure
  clients with protocol evidence remained open after S3 landed. This iteration adds the GCS JSON
  API backend with the same retry, timeout and concurrency discipline as the S3 backend.
- **Implementation.** `packages/node/src/http/storage-gcs.ts` adds constants
  `GCS_DEFAULT_ENDPOINT` (`https://storage.googleapis.com`), `GCS_DEFAULT_REQUEST_BUDGET` (4),
  `GCS_DEFAULT_REQUEST_TIMEOUT_MS` (30000), `GCS_DEFAULT_MAX_ATTEMPTS` (3),
  `GCS_DEFAULT_RETRY_BASE_DELAY_MS` (100), `GCS_DEFAULT_RETRY_MAX_DELAY_MS` (5000),
  `GCS_MAX_ATTEMPTS` (8), `GCS_MAX_REQUEST_TIMEOUT_MS` (600000),
  `GCS_MAX_RETRY_DELAY_MS` (60000), `GCS_MAX_LIST_RESULTS` (1000) and
  `GCS_REGISTRATION_NAME` (`novadb-gcs`); the `GcsCredentials`, `GcsCredentialsProvider`,
  `GcsObjectStoreOptions` and `GcsObjectStoreRegistrationOptions` types; the
  `GcsObjectStoreBackend` class (`name` `gcs`) implementing the six `IStorageBackend` methods; the
  exported `GcsObjectStoreError` (`status`, `code`); and `createGcsObjectStoreRegistration`, which
  defaults to name `novadb-gcs`, package `@agentix-e/novadb-node`, scheme `gs` and zero priority,
  `configEpoch` and `globalEpoch`. `index.ts` exports the new constants, classes, function and
  types. No default registry, server route or error catalogue entry changes.
- **Semantics and boundaries.** Options are validated eagerly: bucket pattern (3..63 lowercase
  alphanumeric, dots, dashes or underscores starting and ending alphanumeric), endpoint origin
  (`http` or `https`, no embedded credentials, query, fragment or path; default
  `https://storage.googleapis.com`), static or provider-backed bearer credentials with a non-empty
  token free of whitespace and control characters, `requestBudget` 1..1024 (default 4),
  `requestTimeoutMs` 1..600000 (default 30000), `maxAttempts` 1..8 (default 3), `retryBaseDelayMs`
  and `retryMaxDelayMs` 0..60000 (defaults 100 and 5000, base must not exceed max) and optional
  non-empty PEM `tlsCa`; static credentials and provider results are validated, and violations
  answer `400 E_VALIDATION_FAILED`. Keys and prefixes mirror the file backend rules. Every attempt
  resolves credentials and sends `Authorization: Bearer <token>` and `accept: application/json`
  through the JSON API: uploads `POST /upload/storage/v1/b/<bucket>/o?uploadType=media&name=...`
  stream a regular source file with `content-length` and `content-type`; downloads
  `GET /storage/v1/b/<bucket>/o/<encoded key>?alt=media` stream into a `<dest>.partial` sibling
  and rename, removing the staging file on failure; `list(prefix)` paginates
  `GET /storage/v1/b/<bucket>/o` (`maxResults=1000`, optional `prefix` and `pageToken`), decodes
  JSON `items` with int64 sizes as decimal strings or numbers and `updated` timestamps, rejects
  malformed pages with non-retryable `MalformedListResponse`, rejects repeated tokens with
  `ListPaginationLoop` and sorts keys; `delete` treats `404` as idempotent success; `health()`
  sends one bucket metadata `GET` and returns `{ok, message}` without throwing; `getUsageBytes()`
  sums listed sizes. Retryable statuses (`408`, `429`, `5xx`) and whitelisted transport failures
  retry up to `maxAttempts` using integer-second `Retry-After` or exponential backoff capped by
  `retryMaxDelayMs`; a per-attempt abort timer maps to `ETIMEDOUT`, and a semaphore enforces
  `requestBudget` across concurrent attempts. Final failures raise `GcsObjectStoreError` with HTTP
  `status` or `null` and the GCS reason or transport `code`; the server's snapshot routes wrap them
  into the existing `E_SNAPSHOT_*` problems. The default registry still leaves `gs` fail-closed
  until a registration is injected.
- **Tests and evidence.** `packages/node/test/storage-gcs.test.ts` adds 9 real tests against an
  independently written bearer-verifying local GCS-compatible HTTP/HTTPS server: option, key,
  prefix and token validation without network traffic; registration defaults and overrides; the
  upstream `runStorageBackendConformance` report passing all eight checks plus RFC 3986 encoded
  special-character keys, download and list round-trips and wrong-token `401` refusals;
  per-attempt credential rotation across a retry and invalid provider rejection; private-CA HTTPS
  with untrusted-CA, wrong-bucket, provider-error, string-rejection and closed-port health
  reporting; retry matrices for `503` with `Retry-After`, invalid `Retry-After`, `408`, `429`, a
  13-case JSON error-body matrix, empty-body `500` exhaustion, socket resets, truncated download
  with `.partial` cleanup, timeout recovery, `ETIMEDOUT` exhaustion and bounded delays;
  three-page prefix listings, a 15-case malformed-JSON matrix, int64 size decoding, empty pages
  and token loops; a barrier-driven concurrency test capping five uploads at two active requests
  with `requestBudget: 2`; and idempotent `DELETE` `404` plus forbidden delete propagation.
  `packages/node/test/storage-gcs-http.test.ts` adds 2 real HTTP tests with `createNovaServer`:
  backend and tier listings, bearer-authorized snapshot capture/descriptor/restore/logical
  delete/recycle, per-table archive override under a second prefix, corrupt and missing chunk
  restore problems, upload rollback after exhausted retries and retryable failed recycle
  recovery. `npm run verify` exits 0 with **1778** tests (1777 pass, 1 `psql` skip, 0 fail),
  181/181 files at or above 95 percent on all four dimensions (141 at 100 percent;
  `storage-gcs.ts` 99.77/99.77/100/97.32), total lines 99.83 / statements 99.83 / functions 99.95 /
  branches 99.38 percent, lint 431 modules and layout gate 11 packages with zero deviations.
- **Honest remaining.** Azure SharedKey protocol backend, multipart upload and resumable
  transfer, checksum/ETag conditional writes, GCS XML API and service-account token exchange,
  snapshot compression/encryption/incremental chains, remote archive segment indexing and tier
  migration execution, storage leases, rollback/execution recovery and log TTL, policy templates
  and the SuperAdmin control plane, network-level consensus, the remaining D-O3 package gates,
  real-endpoint ablations and protocol E2E CI gates, RIF entailment and the G8 leaderboard,
  automatic product default back-feeding and the npm release remain open.

## D-N6eh corrections (Azure Blob-compatible protocol backend with Shared Key auth, retries and request budget)

- **Problem observed.** The storage registry declares `azure` as a built-in scheme and accepts
  `azure://` tier and table archive locations, and the external documents name an Azure Blob
  client, but the node package only shipped the file, memory, S3 and GCS backends. After D-N6eg
  the honest remaining list still named the Azure SharedKey protocol backend; `azure` tiers stayed
  fail-closed with `503 E_NO_BACKEND`.
- **Implementation.** `packages/node/src/http/storage-azure.ts` adds constants
  `AZURE_BLOB_ENDPOINT_SUFFIX` (`.blob.core.windows.net`), `AZURE_STORAGE_API_VERSION`
  (`2021-12-02`), `AZURE_DEFAULT_REQUEST_BUDGET` (4), `AZURE_DEFAULT_REQUEST_TIMEOUT_MS` (30000),
  `AZURE_DEFAULT_MAX_ATTEMPTS` (3), `AZURE_DEFAULT_RETRY_BASE_DELAY_MS` (100),
  `AZURE_DEFAULT_RETRY_MAX_DELAY_MS` (5000), `AZURE_MAX_ATTEMPTS` (8),
  `AZURE_MAX_REQUEST_TIMEOUT_MS` (600000), `AZURE_MAX_RETRY_DELAY_MS` (60000),
  `AZURE_MAX_LIST_RESULTS` (1000) and `AZURE_REGISTRATION_NAME` (`novadb-azure`); the
  `AzureCredentials`, `AzureCredentialsProvider`, `AzureObjectStoreOptions` and
  `AzureObjectStoreRegistrationOptions` types; the `AzureObjectStoreBackend` class (`name`
  `azure`) implementing the six `IStorageBackend` methods; the exported `AzureObjectStoreError`
  (`status`, `code`); and `createAzureObjectStoreRegistration`, which defaults to name
  `novadb-azure`, package `@agentix-e/novadb-node`, scheme `azure` and zero priority,
  `configEpoch` and `globalEpoch`. `index.ts` re-exports the new surface. No default registry,
  server route or error catalogue entry changes.
- **Semantics and boundaries.** Options are validated eagerly: storage account name (3..24
  lowercase alphanumeric), container name (3..63 lowercase alphanumeric or single hyphens
  starting and ending alphanumeric), endpoint origin (`http` or `https`, no embedded
  credentials, query, fragment or path; default
  `https://<account>.blob.core.windows.net`), static or provider-backed credentials whose
  `accountKey` is non-empty base64, `requestBudget` 1..1024 (default 4), `requestTimeoutMs`
  1..600000 (default 30000), `maxAttempts` 1..8 (default 3), `retryBaseDelayMs` and
  `retryMaxDelayMs` 0..60000 (defaults 100 and 5000, base must not exceed max) and optional
  non-empty PEM `tlsCa`; violations answer `400 E_VALIDATION_FAILED` and rejected input causes no
  network request. Keys and prefixes mirror the file backend rules. Every attempt resolves the
  account key, sends `x-ms-version: 2021-12-02` and an RFC 1123 `x-ms-date`, and signs the
  Shared Key string-to-sign (method, content headers with empty length for zero, sorted
  normalized `x-ms-*` headers and `/<account><encoded path>` plus sorted lower-case query pairs)
  with HMAC-SHA256. Uploads stream a regular file as a `BlockBlob` `PUT`; downloads `GET` into
  `<dest>.partial` and rename, removing the staging file on failure; `list(prefix)` paginates
  container XML with `restype=container`, `comp=list`, `maxresults=1000` and `marker`, decodes
  `Blob/Name`, `Properties/Content-Length` and `Properties/Last-Modified` with named and
  numeric XML entities, rejects malformed pages with non-retryable `MalformedListResponse`,
  rejects repeated markers with `ListPaginationLoop` and sorts keys; `delete` treats `404` as
  idempotent success; `health()` sends one container metadata `GET` and reports `{ok, message}`
  without throwing; `getUsageBytes()` sums listed sizes. Retryable statuses (`408`, `429`, `5xx`)
  and whitelisted transport failures retry up to `maxAttempts` using integer-second
  `Retry-After` or exponential backoff capped by `retryMaxDelayMs`; a per-attempt abort timer
  maps to `ETIMEDOUT`, and a semaphore enforces `requestBudget` across concurrent attempts.
  Final failures raise `AzureObjectStoreError` with HTTP `status` or `null` and the XML or
  `x-ms-error-code` code, and snapshot routes wrap them into the existing `E_SNAPSHOT_*`
  problems. The default registry leaves `azure` fail-closed until a registration is injected.
- **Tests and evidence.** `packages/node/test/support/fake-azure.ts` is an independently written
  Shared Key-verifying local server with container and blob operations, paginated XML listings,
  key rotation, fault injection and private TLS. `packages/node/test/storage-azure.test.ts` adds
  9 real tests covering the option, account, container, key and prefix validation matrix with
  zero network requests on refused input; registration defaults and overrides; the upstream
  `runStorageBackendConformance` report passing all eight checks plus percent-encoded
  special-character keys and wrong-key `403` refusals; per-attempt key rotation across a retry
  and invalid provider rejection; private-CA HTTPS, untrusted CA, wrong-container, provider
  error, string rejection and closed-port health; retry matrices for `503` with valid and
  invalid `Retry-After`, `408`, `429`, a 13-case XML error matrix with `x-ms-error-code`
  fallback and entity decoding, empty-body `500`, socket resets, truncated download with
  `.partial` cleanup, timeout recovery, `ETIMEDOUT` and capped delays; three-page prefix
  listings, a 14-case malformed XML matrix, entity decoding, empty pages and marker loops; a
  barrier-driven `requestBudget: 2` concurrency test; and idempotent `DELETE` plus forbidden
  deletion propagation. `packages/node/test/storage-azure-http.test.ts` adds 2 real HTTP tests
  with `createNovaServer` covering backend and tier listings, Shared Key authorized snapshot
  capture, descriptor, restore, logical delete and recycle, per-table archive override,
  corrupt and missing chunk problems, upload rollback after retry exhaustion and failed recycle
  recovery. `npm run verify` exits 0 with **1789** tests (1788 pass, 1 `psql` skip, 0 fail),
  182/182 files at or above 95 percent on all four dimensions (141 at 100 percent;
  `storage-azure.ts` 99.79/99.79/100/96.21), total lines
  99.83 / statements 99.83 / functions 99.95 / branches 99.35 percent, lint 435 modules and
  layout gate 11 packages with zero deviations.
- **Honest remaining.** Multipart upload and resumable transfer, checksum/ETag conditional
  writes, GCS XML API and service-account token exchange, Azure SAS/Entra ID authentication,
  snapshot compression/encryption/incremental chains, remote archive segment indexing and tier
  migration execution, storage leases, rollback/execution recovery and log TTL, policy templates
  and the SuperAdmin control plane, network-level consensus, the remaining D-O3 package gates,
  real-endpoint ablations and protocol E2E CI gates, RIF entailment and the G8 leaderboard,
  automatic product default back-feeding and the npm release remain open.

## D-N6ei corrections (snapshot chunk compression and application-layer AES-256-GCM encryption)

- **Problem observed.** Archive snapshots stored canonical JSON chunks verbatim, so repetitive
  documents paid full object-store size and restore cost and no application-layer confidentiality
  or per-chunk authentication existed. The D-N6eh honest remaining list named snapshot
  compression and encryption; snapshots had no codec metadata, no key handling and no
  failed-closed path for encrypted restores without a key.
- **Implementation.** `packages/node/src/http/storage-snapshot-codec.ts` adds constants
  `SNAPSHOT_COMPRESSION_VALUES` (`identity`, `gzip`), `SNAPSHOT_ENCRYPTION_VALUES` (`none`,
  `aes-256-gcm`), `DEFAULT_SNAPSHOT_COMPRESSION` (`identity`), `DEFAULT_SNAPSHOT_ENCRYPTION`
  (`none`), `SNAPSHOT_AES_KEY_BYTES` (32), `SNAPSHOT_AES_IV_BYTES` (12),
  `SNAPSHOT_AES_TAG_BYTES` (16), `SNAPSHOT_GZIP_LEVEL` (6),
  `SNAPSHOT_CODEC_MAX_DOCUMENT_BYTES` (67108864), `SNAPSHOT_CODEC_KEY_PATTERN`,
  `SNAPSHOT_CODEC_IV_PATTERN` and `SNAPSHOT_CODEC_TAG_PATTERN`; types `SnapshotCompression`,
  `SnapshotEncryption`, `SnapshotCodecOptions`, `SnapshotCodec`, `EncodedSnapshotChunk` and
  `SnapshotChunkDecodeContext`; guards `isSnapshotCompression`, `isSnapshotEncryption`,
  `isSnapshotCodecIv` and `isSnapshotCodecTag`; `parseSnapshotCodecOptions`; and
  `encodeSnapshotChunk`/`decodeSnapshotChunk`. `NovaServerOptions` adds `snapshotCodec`;
  `createNovaServer` validates it before opening data. `storage-snapshots.ts` adds `compression`
  and `encryption` to `SnapshotDescriptor`, `iv`/`tag` to `SnapshotChunkRecord`, bumps
  `STORAGE_SNAPSHOTS_SCHEMA` to 2, exports `STORAGE_SNAPSHOTS_READABLE_SCHEMAS` (`[1, 2]`) and
  parses schema 1 records without codec fields as `identity`/`none`. `errors.ts` adds
  `E_SNAPSHOT_KEY_UNAVAILABLE` (409, not retryable). `index.ts` re-exports the new surface.
- **Semantics and boundaries.** Options are validated eagerly: `compression` defaults to
  `identity` and accepts `identity`/`gzip`; `encryption` defaults to `none` and accepts
  `none`/`aes-256-gcm`; `encryptionKey` is a canonical base64 32-byte key required exactly when
  encryption is enabled and rejected when encryption is `none`; malformed options raise
  `ConfigError` paths under `snapshotCodec`. Encoding compresses first (gzip level 6) and then
  encrypts each chunk with a fresh random 12-byte IV and a 16-byte authentication tag whose
  additional authenticated data is `<snapshotId>:<index>`. Descriptor `compression` and
  `encryption` are authoritative on restore; encrypted chunks persist `iv` and `tag` while
  unencrypted chunks reject those fields. Stored chunk `bytes` and `sha256` describe the encoded
  object bytes, keeping size and digest checks aligned with the object store. Restore rejects an
  encrypted descriptor on a server with no key via `E_SNAPSHOT_KEY_UNAVAILABLE`; wrong keys,
  tampered ciphertext, malformed IV/tag metadata, decompression failures and decompressed
  documents above the 64 MiB limit answer `E_SNAPSHOT_CORRUPT`. Compression is descriptor-driven,
  so gzip-only and legacy snapshots restore on servers configured with encryption. The key is
  held only in memory and never appears in `storage-snapshots.json`. Persisted state remains
  schema 2 for new writes; schema 1 files load and are rewritten with codec fields.
- **Tests and evidence.** `packages/node/test/storage-snapshot-codec.test.ts` adds 8 real tests
  covering defaults, malformed option/key matrices, value guards, identity round-trips, gzip
  compression plus corrupt and oversized decompression rejection, IV uniqueness and key/tamper
  rejection, encrypted gzip metadata gaps and additional-data binding to snapshot id and chunk
  index. `packages/node/test/storage-snapshots.test.ts` adds legacy schema 1 loading and
  encrypted descriptor persistence plus corrupt metadata cases. `packages/node/test/storage-snapshots-codec-http.test.ts`
  adds 4 real `createNovaServer` HTTP tests across server restarts covering encrypted gzip chunk
  storage size reduction, descriptor codec metadata, restore of encrypted rows after restart,
  missing-key and wrong-key problems, gzip-only restore under an encrypted server, invalid
  server options, tampered stored chunks and absence of the key from persisted state.
  `npm run verify` reports **1802** tests (1801 pass, 1 `psql` skip, 0 fail), 183/183 files at or
  above 95 percent on all four dimensions (142 at 100 percent; `storage-snapshot-codec.ts`
  100/100/100/100, `storage-snapshots.ts` 100/100/100/99.67, `server.ts` 99.44/99.44/100/98.55),
  total lines 99.83 / statements 99.83 / functions 99.95 / branches 99.35 percent, lint 438
  modules clean and layout gate 11 packages with zero deviations.
- **Honest remaining.** Snapshot incremental chains and deduplication, scheduled capture and
  object lock/PITR, multipart/resumable upload, checksum/ETag conditional writes, GCS XML API and
  service-account token exchange, Azure SAS/Entra ID authentication, remote archive segment
  indexing and tier migration execution, storage leases, rollback/execution recovery and log TTL,
  policy templates and the SuperAdmin control plane, network-level consensus, the remaining D-O3
  package gates, real-endpoint ablations and protocol E2E CI gates, RIF entailment and the G8
  leaderboard, automatic product default back-feeding and the npm release remain open.

## D-N6ej corrections (snapshot content-addressed deduplication, content-defined chunking and parent chains)

- **Scope.** `packages/node/src/http/storage-snapshot-dedup.ts` (new) adds
  `SNAPSHOT_CHUNKING_VALUES` (`fixed`, `cdc`), `DEFAULT_SNAPSHOT_CHUNKING` (`cdc`),
  `SNAPSHOT_CONTENT_KEY_PREFIX` (`objects`), `SNAPSHOT_CDC_MIN_CHUNK_BYTES` (4096),
  `SNAPSHOT_CDC_MAX_CHUNK_BYTES` (65536), `SNAPSHOT_CDC_MASK` (0x3fff),
  `SNAPSHOT_CDC_MAX_CHUNKS` (16384), the `SnapshotChunking` type, `isSnapshotChunking`,
  `chunkSnapshotDocument`, `snapshotContentKey` and `snapshotChunkReferenceKey`.
  `storage-snapshots.ts` raises `STORAGE_SNAPSHOTS_SCHEMA` to 3 (readable schemas 1, 2 and 3),
  adds `chunking`, `parentSnapshotId` and `reusedChunks` to descriptors, extends
  `parseSnapshotsCreateBody`, and adds `allDescriptors`, `hasObject` and `latestActive` to
  `SnapshotCatalog`. `server.ts` switches capture to content keys and reuse, updates the
  response, validates parents and rewrites recycle to reference-count shared objects. `errors.ts`
  adds `E_SNAPSHOT_PARENT_INVALID` (409, not retryable). `index.ts` re-exports the new module.
- **Semantics and boundaries.** Request `chunking` defaults to `cdc` when `chunks` is absent;
  `fixed` requires `chunks` in 1..64; `cdc` rejects `chunks`. Content-defined chunking uses a
  deterministic gear rolling hash bounded by 4096 and 65536 bytes with mask `0x3fff`; the
  concatenation of chunks reproduces the document and empty documents yield one empty chunk.
  Stored bytes are keyed by `<prefix>/objects/<sha256 of stored bytes>`, making objects
  immutable and identical stored content shared across snapshots and chunk positions; with
  random-IV encryption identical plaintext chunks produce different stored bytes and do not
  deduplicate, while identity and gzip do. Reuse consults every catalog record (active or
  tombstoned) for the same backend and key, plus objects uploaded earlier in the same request;
  a reused chunk is never uploaded and a failing request deletes only objects it uploaded
  itself. `parentSnapshotId` omitted chains to the latest active snapshot of the same tenant
  table; `null` disables chaining; an explicit id must be active and belong to the same table,
  otherwise `E_SNAPSHOT_PARENT_INVALID`. Recycle computes retained references from all records
  that stay in the catalog (non-due records plus due records whose backend is unavailable), so
  a shared object is never deleted while any surviving snapshot references it; objects are
  deleted exactly once per pass and failures fail every still-referencing snapshot without
  dropping their records. Old snapshots keep their legacy per-snapshot keys and restore
  unchanged; schema 1 and 2 records acquire `fixed`, `null` and `0` defaults.
- **Tests and evidence.** `storage-snapshot-dedup.test.ts` adds 4 real unit tests;
  `storage-snapshots.test.ts` adds 2 (schema 3 cdc record above 64 chunks and catalog
  queries); `storage-snapshots-http.test.ts` adds 2 real HTTP tests (default cdc chain with
  reuse, explicit fixed/`parentSnapshotId` paths and parent refusal matrices; shared-object
  reference-counted recycle with delete failure and retry). S3, GCS, Azure and built-in backend
  HTTP tests were updated to assert content keys and descriptor-ordered reconstruction.
  `npm run verify` reports **1810** tests (1809 pass, 1 `psql` skip, 0 fail), 184/184 files at
  or above 95 percent on all four dimensions (143 at 100 percent; `storage-snapshot-dedup.ts`
  100/100/100/100, `storage-snapshots.ts` 100/100/100/99.72, `server.ts` 99.45/99.45/100/98.5),
  total lines 99.83 / statements 99.83 / functions 99.95 / branches 99.35 percent, lint 440
  modules clean and layout gate 11 packages with zero deviations.
- **Honest remaining.** Key rotation and envelope encryption/KMS, zstd levels, object lock/WORM
  and PITR, multipart/resumable upload and checksum/ETag conditional writes, scheduled snapshot
  capture, GCS XML API and service-account token exchange, Azure SAS/Entra ID, tier migration
  execution and remote archive segment indexing, storage leases, rollback recovery and log TTL,
  policy templates and SuperAdmin controls, network-level consensus, the remaining D-O3 gates,
  real-endpoint ablations and protocol E2E CI gates, RIF entailment and the G8 leaderboard,
  automatic default back-feeding and the npm release remain open.

## D-N6ek corrections (snapshot listing, immutability locks and integrity verification)

- **Scope.** `packages/node/src/http/storage-snapshot-lock.ts` (new) adds
  `SNAPSHOT_LOCK_MAX_SECONDS` (315360000), `SNAPSHOT_LOCK_BODY_KEYS` (`seconds`),
  the `SnapshotLockRequest` and `SnapshotLockOutcome` types, `parseSnapshotLockBody`,
  `nextSnapshotLockUntil` and `isSnapshotLocked`. `storage-snapshots.ts` raises
  `STORAGE_SNAPSHOTS_SCHEMA` to 4 (readable schemas 1, 2, 3 and 4), adds
  `lockedUntil` (`ISO timestamp | null`, legacy default `null`) to descriptors, and adds
  `list(tenant)` and `lock(tenant, snapshotId, lockedUntil)` to `SnapshotCatalog`.
  `server.ts` adds `GET /snapshots`, `POST /snapshots/{id}/lock` and
  `POST /snapshots/{id}/verify`, checks active locks in `DELETE /snapshots/{id}`, and
  extracts one `loadSnapshotDocument` helper shared by restore and verify. `errors.ts`
  adds `E_SNAPSHOT_LOCKED` (409, not retryable). `index.ts` re-exports the new module.
- **Semantics and boundaries.** `POST /snapshots/{id}/lock` accepts only `seconds`, an
  integer in 1..315360000. The effective deadline is the later of the existing
  `lockedUntil` and `now + seconds`; `extended` is true only when the deadline moved, so
  a shorter or equal request is a persisted no-op that returns the current deadline.
  Locks only apply to active snapshots: unknown, foreign-tenant and tombstoned
  snapshots answer `404 E_NOT_FOUND`. `DELETE /snapshots/{id}` answers
  `409 E_SNAPSHOT_LOCKED` while `lockedUntil` is in the future and otherwise falls
  through to the existing tombstone path; recycle is unaffected because locked
  snapshots cannot be tombstoned. `GET /snapshots` lists only active snapshots of the
  caller tenant ordered by snapshot sequence. `POST /snapshots/{id}/verify` requires an
  empty object body, reuses the restore download path (size, SHA-256, codec decode,
  document parse, identity and definition checks) and returns chunk, byte and entry
  counts without writing to the engine. Restore keeps its previous responses and error
  codes because both routes share the same loader.
- **Tests and evidence.** `storage-snapshot-lock.test.ts` adds 3 real unit tests;
  `storage-snapshots.test.ts` adds schema 4 assertions, `lockedUntil` corrupt-state and
  legacy-default cases, and a listing/lock persistence and rollback test;
  `storage-snapshots-http.test.ts` adds 2 real HTTP tests (listing, lock matrix,
  extension/no-op, refusal, expiry, recycle with shared objects, verify success and
  errors; tampered and missing chunk verification); the codec HTTP test verifies
  encrypted snapshots on the right, missing and wrong key paths. `npm run verify`
  reports **1816** tests (1815 pass, 1 `psql` skip, 0 fail), 185/185 files at or above
  95 percent on all four dimensions (144 at 100 percent; `storage-snapshot-lock.ts`
  100/100/100/100, `storage-snapshots.ts` 100/100/100/99.74, `server.ts`
  99.42/99.42/100/98.44), total lines 99.83 / statements 99.83 / functions 99.95 /
  branches 99.35 percent, lint 442 modules clean and layout gate 11 packages with zero
  deviations.
- **Honest remaining.** Multipart and resumable upload with checksum/ETag conditional
  writes, scheduled snapshot capture and retention-policy scheduling, point-in-time
  recovery, KMS envelope encryption and key rotation, zstd compression and CDC tuning
  benchmarks, GCS XML API and service-account token exchange, Azure SAS/Entra ID,
  remote archive segment indexing, tier migration execution and lifecycle timers,
  storage leases and rollback recovery, snapshot operation HITL approval gates and a
  Workbench storage panel, policy templates and SuperAdmin controls, network-level
  consensus, the remaining D-O3 gates, real-endpoint ablations and protocol E2E CI
  gates, RIF entailment and the G8 leaderboard, automatic default back-feeding and the
  npm release remain open.

## Rules for future iterations

- No external document may describe a prototype as the target design. If implementation and
  design differ, the external document states the design and records the gap in this file.
- Every conformance claim names the package, source path, test and evidence file that proves
  it.
- Coverage gates, lint and documentation gates remain unchanged; a remediation step is
  complete only when all four coverage dimensions stay at or above 95 percent per source
  file and the CI jobs are green.

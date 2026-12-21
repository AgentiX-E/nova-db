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
| Deployment packages | Three installable packages `@agentix-e/novadb-node`, `@agentix-e/novadb-cluster` and `@agentix-e/novadb-federation` in the one-way chain `node <- cluster <- federation`; cluster builds on `@agentix-e/db-cluster`, federation on `@agentix-e/db-federation` | Cluster and federation runtimes live in `packages/node/src/cluster`; no cluster or federation workspace package exists; the published `@agentix-e/db-cluster@3.0.0` and `@agentix-e/db-federation@3.0.0` packages are not dependencies | P0 |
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
  `@agentix-e/db-node@3.0.0` only.
- Dependency edges follow the frozen chain: `novadb-cluster` depends on the npm-registered
  `@agentix-e/db-cluster@3.0.0` and lower delivery packages, and `novadb-federation` depends
  on the npm-registered `@agentix-e/db-federation@3.0.0` and `@agentix-e/novadb-cluster`.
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

## Remaining remediation sequence

1. **P0 package and base-dependency restoration — DONE (D-N8b).** Workspace packages exist,
   base packages are npm dependencies with real runtime imports, node no longer exports the
   upper runtimes, and the one-way chain is enforced by tests.
2. **P0 cluster runtime replacement — OPEN.** Replace the in-package Raft, storage, transport
   and snapshot runtime with adapters over the base cluster package, keeping authority
   boundaries, fencing, read proof and idempotency semantics in the NovaDB layer, and
   connect consensus groups to the same committed-log data plane used by the node package.
   Until this lands, the cluster runtime is still a package-local implementation that only
   reuses `db-cluster` helpers.
3. **P0 federation contract replacement — OPEN.** Replace the home/mirror prototype with the
   design contract: per-DC independent groups, immutable reference envelopes, dual
   deduplication, durable outbox and inbox, anti-entropy over missing deltas, mTLS transport
   and explicit refusal of cross-DC fan-out sums. Until this lands, the federation runtime is
   still a non-conforming one-way prototype that only reuses `db-federation` helpers.
4. **P1 transport and topology evidence.** mTLS on cluster and federation transports, a
   real multi-process active-active topology test, fault injection against real processes,
   and published evidence per the evaluation protocol.
5. **P1 remaining protocol surfaces.** Cross-group atomic coordinator, OWL 2 DL offline
   classification and frozen entailment sets, remaining PostgreSQL wire features and the
   remaining extension surfaces listed in the README status table.

## Rules for future iterations

- No external document may describe a prototype as the target design. If implementation and
  design differ, the external document states the design and records the gap in this file.
- Every conformance claim names the package, source path, test and evidence file that proves
  it.
- Coverage gates, lint and documentation gates remain unchanged; a remediation step is
  complete only when all four coverage dimensions stay at or above 95 percent per source
  file and the CI jobs are green.

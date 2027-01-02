# @agentix-e/novadb-extension-dvs

This package provides the NovaDB DVS extension: the connector registry and protocol gateway.

## Installation

```sh
npm install @agentix-e/novadb-extension-dvs
```

## Entry points

- `@agentix-e/novadb-extension-dvs`

## Connectors and data plane

The extension owns a deterministic connector registry and a port-based connector data
plane. Built-in kinds are `novadb`, `postgres`, `mysql`, `duckdb`, `trino`, `aws-s3` and
`gcp-gcs`, plus `x-*` third-party kinds. Registrations accept the closed fields `id`,
`kind`, `location`, `tenant` (`*` default, shared with every tenant, or a tenant name
matching `^[a-z0-9][a-z0-9-]{0,63}$`), `credentialsRef`, `priority`, `pullApproval`
(`none` or `required`, default `none`) and the optional policy overrides
`pullApprovalQuorum` (`1`-`5`), `pullApprovalApprovers` (`1`-`64` unique principals of at
most 128 characters) and `pullApprovalTtlMs` (`1000`-`86400000`), which are accepted only
when `pullApproval` is `required` and stored on the registration; `novadb` locations use
`novadb://host[:port]`. The registry filters `list` and `resolve` by the request tenant
(shared connectors stay visible to every tenant, and resolving a kind that exists only for
another tenant answers `403 E_DVS_TENANT_FORBIDDEN`); a registration without `tenant`
restored from an older schema-1 snapshot reads as `*`.

A node policy matrix sets pull approval defaults by tenant and kind. `policyMatrix` is a
closed array of at most 64 rules with the fields `tenant` and `kind` (`*` wildcard or a
valid tenant name / connector kind) plus the same pull approval policy fields;
duplicated `(tenant, kind)` coordinates are rejected with
`422 E_VIRTUALIZATION_BAD_REQUEST` and the matrix is validated when the gateway is
created. Rules match from `(tenant, kind)` to `(tenant, *)` to `(*, kind)` to `(*, *)`,
so a tenant rule can shadow a broader kind rule. Composition only tightens: a requirement
from the connector or the matched rule is kept, the effective quorum is the largest
provided value, the lifetime the smallest and the allowlist the intersection of both
lists; disjoint allowlists or a quorum above the effective allowlist answer
`409 E_DVS_POLICY_CONFLICT`. The effective policy drives the pull approval flow.

Routes registered by `createVirtualizationGateway`:

- `GET` / `POST /control/connectors` and `POST /control/connectors/resolve` list (with
  `location` and `credentialsRef` redacted and filtered by the request tenant), register
  and resolve connectors. `resolve` rejects a tied top priority with `409 E_TIE_BROKEN`,
  rejects a kind visible only outside the request tenant with `403
  E_DVS_TENANT_FORBIDDEN`, and the first successful resolve freezes the registry so later
  mutations answer `409 E_REGISTRY_FROZEN`. Creating a connector scoped to another tenant
  is refused with `403 E_DVS_TENANT_FORBIDDEN`.
- `PUT` / `DELETE /control/connectors/:id` replace (`{connector}`) or remove (`{id,
  removed: true}`) a registration before the registry freezes; absent ids answer `404
  E_CONNECTOR_UNKNOWN` and connectors scoped to another tenant `403
  E_DVS_TENANT_FORBIDDEN`.
- `GET /control/policy-matrix` returns the declared rules and `GET
  /control/connectors/:id/policy` returns the effective pull policy for the request
  tenant (`{connectorId, kind, tenant, connectorTenant, pullApproval,
  pullApprovalQuorum, pullApprovalApprovers, pullApprovalTtlMs, matchedRule}`); neither
  takes query parameters, and an invisible connector answers `403 E_DVS_TENANT_FORBIDDEN`.
- `POST /control/connectors/:id/health`, `POST /control/connectors/:id/pull` (`{table,
  reason?}`) and `POST /control/connectors/:id/push` (`{items}`) run the connector data
  plane scoped to the request tenant. When the effective pull policy is `pullApproval:
  'required'`, a pull without the `x-novadb-dvs-pull-approval` header answers `202
  {approval}` with a pending approval instead of touching the driver, and a pull carrying
  the header redeems an approved approval once for the same connector, table and
  requester, returning `approvalId` beside the rows.
- `GET /control/pull-approvals` pages records newest first with the closed query
  `state`, `connectorId`, `table`, `limit` and `offset`; `GET
  /control/pull-approvals/:approvalId` reads one record; `POST
  /control/pull-approvals/:approvalId/approve`, `reject` and `withdraw` decide it with a
  closed `{reason?}` body. Approvals require distinct principals (never the requester),
  honor quorum and an approver allowlist, expire after their TTL, are redeemed exactly
  once by the requester, and transition `pending`, `approved`, `rejected`, `withdrawn`,
  `consumed` or `expired`.
- `GET /control/pull-approvals/audit` pages the hash-chained approval lifecycle log
  (`approvalId`, `event`, `connectorId`, `after`, `limit`, `format=json` or `jsonl`) and
  `GET /control/pull-approvals/audit/verify` verifies the chain and its trimmed-prefix
  anchor.
- `GET /control/usage`, `GET /control/decisions` and `GET /control/decisions/:id` expose
  per-connector counters and deterministic pull decisions; usage counters and decisions are
  persisted across restarts through the data-plane snapshot.
- `GET /control/connectors/audit` pages the connector mutation audit chain (`action`,
  `connectorId`, `after`, `limit`, `format=json` or `jsonl`) and `GET
  /control/connectors/audit/verify` verifies the hash chain and its head anchor.

`createDvsDrivers(overrides)` supplies the built-in `novadb` driver (a read-only HTTP
peer driver with paginated table pulls, canonical replay digests and health probes) and
accepts driver overrides per kind. `createVirtualizationGateway` accepts
`{registry?, drivers?, tokenSource?, requestTimeoutMs?, policyMatrix?, connectorPersistence?,
pullApprovals?, pullApprovalTtlMs?, pullApprovalQuorum?, pullApprovalApprovers?, now?}`;
embedders inject a `DvsTokenSource` to attach `Authorization: Bearer` tokens without
persisting them. `createDvsPullApprovals({now?, ttlMs?, quorum?, approvers?, snapshot?,
onChange?})` exposes the same pull approval ledger without a gateway, persisting its
schema-1 snapshot `{schema, nextSeq, approvals, audit}` where every lifecycle transition
appends a SHA-256 hash-chained audit entry (bounded at 512 entries with a `{seq, hash}`
anchor) and error codes `E_DVS_BAD_APPROVAL` (422), `E_DVS_PULL_APPROVAL_NOT_FOUND`
(404), `E_DVS_PULL_APPROVAL_CONFLICT` (409), `E_DVS_PULL_APPROVAL_FORBIDDEN` (403),
`E_DVS_PULL_APPROVAL_LIMIT` (409), `E_DVS_PULL_APPROVAL_EXPIRED` (410),
`E_DVS_POLICY_CONFLICT` (409) and `E_DVS_TENANT_FORBIDDEN` (403). The registry
exports a schema-1 snapshot `{schema, frozen, connectors, audit}` restored through
`createConnectorRegistry({snapshot, onChange})`, and the node
host persists it atomically in `dvs-connectors.json` plus an immutable audit archive
(`dvs-connector-audit.jsonl`) and head anchor (`dvs-connector-audit.anchor.json`) through
`DvsConnectorRegistryStore` injected as `connectorPersistence`. Pull approvals are
persisted by `DvsPullApprovalStore` in `dvs-pull-approvals.json` with an immutable
`dvs-pull-approval-audit.jsonl` archive and `dvs-pull-approval-audit.anchor.json` head
anchor, injected as `pullApprovals`. Registry mutations, freeze state, pending approvals
and both audit chains therefore survive restarts. Data-plane usage counters and pull
decisions persist through `DvsDataPlanePersistence` (`load()` / `save(snapshot)`), injected
as `dataPlanePersistence`; the schema-1 snapshot `{schema, usage, decisions}` is restored
through `parseDvsDataPlaneSnapshot`, which validates every entry, deduplicates usage by
connector id (sorted, at most 256 connectors) and decisions by id (newest-first, at most
500 entries), and treats a malformed container as empty state. `createConnectorDataPlane`
also accepts `snapshot` and `onChange` directly and exposes `snapshot()`. The node host
persists the snapshot atomically in `dvs-data-plane.json` through `DvsDataPlaneStore`.

## Requirements

Node.js >= 22.18.

## License

Apache-2.0. See [LICENSE](LICENSE).

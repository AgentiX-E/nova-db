# @agentix-e/novadb-extension-aws

This package provides the NovaDB AWS extension: credential chain descriptors, the AWS
connector registry and the connector data plane over the official AWS SDK v3 clients and
the OpenSearch client.

## Installation

```sh
npm install @agentix-e/novadb-extension-aws
```

## Entry points

- `@agentix-e/novadb-extension-aws`

## Routes

- `GET`/`POST /admin/aws/credentials` - describe or update the credential provider
  (`default`, `env`, `ini`, `instance-metadata`, `token-file`) and expiry.
- `GET`/`POST /admin/connectors` - list or register connectors. Registration is a closed
  schema: `id`, `kind`, `location`, optional `credentialsRef` (`aws://default`), `priority`
  (`100`, range `0`-`1000`), `approval` (`none` by default or `required`) and, when
  `approval` is `required`, optional per-connector policy overrides: `approvalQuorum`
  (integer `1`-`5`), `approvalApprovers` (array of `1`-`64` unique non-empty principals of
  at most 256 characters) and `approvalTtlMs` (integer `1000`-`2592000000`). Policy
  fields on a connector whose `approval` is not `required` and a quorum above the
  override allowlist size answer `422 E_AWS_BAD_CONNECTORS`. Omitted policy fields are
  `null` and inherit the node settings; the listing echoes them.
- `PUT /admin/connectors/:id` - replace an existing connector with the same closed schema
  (body `id` optional but must match the route id; absent ids answer
  `404 E_AWS_CONNECTOR_NOT_FOUND`), returning `{connector}`.
- `DELETE /admin/connectors/:id` - remove a connector, returning `{id, removed: true}`.
- `GET /admin/connectors/audit` - page and filter the hash-chained connector mutation audit
  log with the closed query set `action` (`register`/`update`/`remove`), `connectorId`,
  `after` (`0`-`9999999999`), `limit` (`1`-`200`, default `100`) and `format` (`json` or
  `jsonl`); unknown keys or bad values answer `422 E_AWS_BAD_CONNECTORS`. JSON answers
  `{audit: {entries, nextAfter, matched, head, anchor, intact}}`; `jsonl` answers the page
  as `application/x-ndjson` with `content-disposition: attachment;
  filename="aws-connector-audit.jsonl"` and `x-nova-applied`.
- `GET /admin/connectors/audit/verify` - recompute the mutation chain from its prefix
  anchor and answer `{verification: {valid, checked, head, anchor, brokenAt, reason}}`
  (no query keys; any key answers `422 E_AWS_BAD_CONNECTORS`).
- `POST /connectors/:id/pull` - read rows with `{query, cursor}` from kinds that declare
  `batch-read`.
- `POST /connectors/:id/push` - write `{items, reason?}` (1-100 objects) to kinds that
  declare `batch-write`. The kind driver validates the complete batch against its item
  schema and connector target before an approval is recorded or any item is sent, so a
  malformed batch answers `422 E_AWS_BAD_QUERY` without creating an approval and without
  partially writing earlier items. With `approval: "none"` it returns
  `{applied, degraded}`; with `approval: "required"` it records a pending approval for
  the requesting principal and answers `202 {approval}` without calling the driver.
- `GET /aws/push-approvals` - list push approvals projected without their items, filtered
  by `state` (`pending`, `approved`, `completed`, `failed`, `rejected` or `expired`),
  `connectorId` and `limit` (1-128, default 50). Reads settle due pending approvals as
  `expired` before answering.
- `POST /aws/push-approvals/:approvalId/approve` - approve a pending push with a different
  principal from the effective allowlist (explicit approvers plus members of the groups
  the approval names; self-approval or an unlisted principal answers
  `403 E_AWS_APPROVAL_FORBIDDEN`), record a grant towards the approval's `quorum` and
  execute its stored items once when the quorum is reached. A grant below the quorum
  answers `200` with a still-`pending` approval and does not call the driver; a repeated
  grant from the same principal answers `409 E_AWS_APPROVAL_CONFLICT`. An expired
  approval answers `410 E_AWS_APPROVAL_EXPIRED`; a connector or driver failure settles
  the approval as `failed` and rethrows the mapped error.
- `POST /aws/push-approvals/:approvalId/reject` - reject a pending push or withdraw one's
  own request and return the rejected approval; unlisted principals answer
  `403 E_AWS_APPROVAL_FORBIDDEN` and expired approvals answer
  `410 E_AWS_APPROVAL_EXPIRED`.

Pending approvals expire after `ttlMs` (ledger option, default 24 hours; configured from
`aws.pushApprovalTtlMs`, 1000-2592000000 ms). Every approval projection includes
`expiresAt` and a bounded `history` timeline of `{event, at, actor, reason}` steps
(`requested`, `approved`, `rejected`, `completed`, `failed`, `expired`). `quorum`
(ledger option, default 1, range 1-5; configured from `aws.pushApprovalQuorum`) sets how
many distinct grants an approval needs, and `approvers` (ledger option, default empty;
configured from `aws.pushApprovers`, at most 64 unique principals) restricts approvals
and rejections to listed principals. Every approval projection also carries `quorum`
and `approvals` (one `{actor, at, reason}` entry per grant). A connector's
`approvalQuorum`, `approvalApprovers` and `approvalTtlMs` override those node settings
for approvals requested on that connector: the record captures the quorum, the
connector allowlist (which then replaces the node allowlist for its decisions) and the
computed `expiresAt`. The ledger rejects malformed overrides or an effective quorum
above the effective allowlist size with `422 E_AWS_BAD_APPROVAL`. Named approval groups
(`groups` ledger option, configured from `aws.pushApprovalGroups`, at most 16 unique
names matching `^[a-z][a-z0-9-]{0,31}$` with 1-64 unique members each) let a connector's
`approvalGroups` (1-16 registered names, `approval: "required"` only) and each approval
name reusable approver sets. The effective allowlist is the explicit approvers followed by
the deduplicated members of every named group; overlap counts once towards the quorum, an
unknown group name answers `422 E_AWS_BAD_APPROVAL` with `context.group`, and a group
removed from the registry contributes zero members on restore.
- `GET /aws/push-approvals/audit` - page and filter the hash-chained approval audit log.
  Closed query keys: `approvalId`, `event` (`requested`, `approved`, `rejected`,
  `completed`, `failed` or `expired`), `after` (`0`-`9999999999`), `limit` (`1`-`200`,
  default `100`) and `format` (`json`, `jsonl` or `csv`, default `json`); unknown keys or
  bad values answer `422 E_AWS_BAD_APPROVAL`. JSON answers
  `{audit: {entries, nextAfter, matched, head, anchor, intact}}`; `jsonl` and `csv`
  answer the page's entries as `application/x-ndjson` or `text/csv` with an attachment
  filename.
- `GET /aws/push-approvals/audit/verify` - recompute the chain from its anchor and answer
  `{verification: {valid, checked, head, anchor, brokenAt, reason}}` (no query keys; any
  key answers `422 E_AWS_BAD_APPROVAL`).
- `GET /connectors/:id/health` - probe the backing service and answer `{ok, message}`.

Every approval transition appends a frozen audit entry
`{seq, at, approvalId, connectorId, connectorKind, event, state, actor, reason, prev, digest}`:
`prev` is the previous digest (64 zeros at genesis) and `digest` is the lowercase hex
SHA-256 of the JSON array of the ten fields before `digest` in that order. The log keeps
at most 512 entries and trims the oldest into an anchor `{seq, digest}` that the next
entry chains to.

The node host persists approval transitions atomically to `aws-connector-approvals.json`
in the configured `dataDir` (schema 6:
`{schema, nextSeq, approvals, audit: {anchor, entries, intact}}`, mode `0600`) and appends
every new audit entry to the immutable `aws-push-approval-audit.jsonl` archive with an
`aws-push-approval-audit.anchor.json` head anchor; omitted, the gateway keeps approvals in
memory. Each schema 6 record carries an `approvers`
override that is `null` when the node allowlist applies and a `groups` list that is `null`
when the approval names no groups (malformed schema 6 `groups` skip the record); loading
a schema 1 snapshot derives `expiresAt` from `requestedAt + 24 hours` and rebuilds the
history from the stored fields; schema 1 and 2 snapshots load with `quorum: 1`, grants
derived from `decidedBy`, `decidedAt` and `decisionReason` and `approvers: null`; schema 1
to 5 snapshots load with `groups: null`; schema 1, 2 and 3 snapshots load with an audit
chain synthesized from their approval histories (schema 4, 5 and 6 keep their stored log,
and a missing or malformed log marks verification `valid: false`); schema 4 snapshots load
with `approvers: null`.

Every accepted `register`, `update` and `remove` appends a hash-chained audit entry
`{seq, at, action, connectorId, connectorKind, digest, prev, hash}`: `digest` is the
SHA-256 of the canonical JSON of the stored registration (`id`, `kind`, `location`,
`credentialsRef`, `priority`, `approval`, `approvalQuorum`, `approvalApprovers`,
`approvalGroups`, `approvalTtlMs`), `prev` chains to the previous entry hash (64 zeros at genesis) and
`hash` is the SHA-256 of the canonical JSON of the entry without `hash`. The log keeps
at most 512 entries and trims the oldest into a prefix anchor `{seq, hash}` that the next
entry chains to; verification reports `audit sequence gap`, `previous digest mismatch` or
`digest mismatch`, and a snapshot whose stored audit log is missing or malformed verifies
`valid: false` with `audit log was missing or malformed in the stored snapshot`.

Connector registrations persist through `AwsGatewayOptions.connectorPersistence`
(`load(): unknown` and `save(snapshot: AwsConnectorSnapshot)`); the node host supplies a
`AwsConnectorRegistryStore` that writes the snapshot `{schema: 3, connectors, audit}`
atomically to `aws-connectors.json` in the configured `dataDir` (mode `0600`).
`createAwsConnectorRegistry` accepts `{snapshot?, onChange?, now?, auditCapacity?}`,
`snapshot()` returns the registry sorted as listed plus the audit snapshot, `audit(query?)`
and `verifyAudit()` expose the chain, and `parseAwsConnectorSnapshot` restores
registrations while skipping malformed entries, duplicate ids, entries beyond 64
connectors and snapshot containers that match neither schema 3, schema 2 nor legacy
schema 1; schema 1 and 2 snapshots load with `approvalGroups: null` and legacy schema 1
snapshots still load with an empty audit log marked `intact: false`. A
missing, unreadable or corrupt file restores an empty registry; an id already restored
answers `409 E_AWS_CONNECTOR_CONFLICT`. `update(id, body)` and `remove(id)` re-validate
and mutate an existing registration (or answer `404 E_AWS_CONNECTOR_NOT_FOUND`) and fire
`onChange` so the node persists updated and deleted connectors atomically. After each
successful snapshot rename the store also appends new audit entries to an immutable JSONL
archive (`aws-connector-audit.jsonl`, mode `0600`) and atomically rewrites a head anchor
(`aws-connector-audit.anchor.json`, `{schema: 1, seq, hash}`), skipping sequence numbers
already archived by a previous process. Without a `connectorPersistence` option the
registry stays in memory.

`observeAwsPushApprovalSnapshot(snapshot, {now?})` projects one persisted approval
snapshot for read-only observers such as another process's Workbench without mutating
or settling it: an approval stored as claimed-but-unfinished stays `approved` (a restore
settles it `failed` as interrupted), a pending approval whose lifetime elapsed is
reported as `expired` with the appended history entry, views come newest first by
request time then sequence, and the stored audit chain is verified against its anchor.
`parseAwsPushApprovalSnapshot(snapshot, {settleInterrupted?})` keeps the default restore
semantics and accepts `settleInterrupted: false` for that verbatim projection.

The node host also exposes the connector plane through the Workbench extension:
`GET /workbench/aws/connectors` and `GET /workbench/aws/push-approvals` list registered
connectors and projected approvals, while `POST /workbench/aws/push-approvals/:approvalId/approve`
and `/reject` apply decisions through `AwsGateway.approvePush` and `rejectPush`. The
connector listing also carries `audit: {entries, head, anchor, valid}` from the approval
ledger's chain verification. The connector projection also carries
`approvalQuorum`, `approvalApprovers` and `approvalTtlMs`. The Workbench page renders the
tables (including the `Approvals` column shown as `n/quorum` and a `Policy` column
showing `-`, `node defaults` or the configured `quorum`, `approvers` count and `ttl`),
inline Approve/Reject buttons and an `Audit:` summary line in its AWS connectors panel,
and follows changes through
`GET /workbench/aws/connectors/stream`, an SSE stream that emits a `ready` frame and
digest-gated `change` frames. The Workbench package never imports this package; the node
composition root wires both observation and decisions.

## Connector kinds and locations

| Kind | Location grammar | Read | Write |
|---|---|---|---|
| `s3` | `s3://<bucket>` | `GetObject` | `PutObject` |
| `sqs` | absolute http(s) queue URL | `ReceiveMessage` | `SendMessage` |
| `sns` | `arn:aws:sns:<region>:<account>:<topic>` | not supported | `Publish` |
| `dynamodb` | `dynamodb://<table>` | `GetItem` | `PutItem` |
| `kinesis` | `kinesis://<stream>` | `GetShardIterator` + `GetRecords` | `PutRecord` |
| `cloudwatch-metrics` | `cloudwatch://<namespace>` | `GetMetricData` | `PutMetricData` |
| `cloudwatch-logs` | `cloudwatch-logs://<group>[:<stream>]` | `FilterLogEvents` | `PutLogEvents` |
| `aurora` | `aurora://<database>/<cluster-arn>/<secret-arn>` | `ExecuteStatement` | `ExecuteStatement` |
| `opensearch` | absolute http(s) domain URL with one index segment | search | index |

Every call is signed with AWS Signature Version 4 by the official clients. The extension
accepts the region, endpoint and request timeout from the `aws` configuration section and
lets a second-party package wrap the credential chain or replace drivers through
`defineAwsExtension({credentials, overrides})`. Every default driver implements the
optional `validatePush(items, context)` hook of `AwsConnectorDriver`, which performs the
same full-batch item and target validation as `push` without side effects; the gateway
calls it before recording a push approval or calling the driver. An overriding driver may
implement its own `validatePush` to keep a custom item schema enforced before approval.

## Requirements

Node.js >= 22.18.

## License

Apache-2.0. See [LICENSE](LICENSE).

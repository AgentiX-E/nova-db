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
  (`100`, range `0`-`1000`) and `approval` (`none` by default or `required`), at most 64
  connectors.
- `POST /connectors/:id/pull` - read rows with `{query, cursor}` from kinds that declare
  `batch-read`.
- `POST /connectors/:id/push` - write `{items, reason?}` (1-100 objects) to kinds that
  declare `batch-write`. With `approval: "none"` it returns `{applied, degraded}`; with
  `approval: "required"` it records a pending approval for the requesting principal and
  answers `202 {approval}` without calling the driver.
- `GET /aws/push-approvals` - list push approvals projected without their items, filtered
  by `state` (`pending`, `approved`, `completed`, `failed`, `rejected` or `expired`),
  `connectorId` and `limit` (1-128, default 50). Reads settle due pending approvals as
  `expired` before answering.
- `POST /aws/push-approvals/:approvalId/approve` - approve a pending push with a different
  principal from the approver allowlist (self-approval or an unlisted principal answers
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
and `approvals` (one `{actor, at, reason}` entry per grant).
- `GET /connectors/:id/health` - probe the backing service and answer `{ok, message}`.

The node host persists approval transitions atomically to `aws-connector-approvals.json`
in the configured `dataDir` (schema 3, mode `0600`); omitted, the gateway keeps approvals
in memory. Loading a schema 1 snapshot derives `expiresAt` from `requestedAt + 24 hours`
and rebuilds the history from the stored fields; schema 1 and 2 snapshots load with
`quorum: 1` and grants derived from `decidedBy`, `decidedAt` and `decisionReason`.

The node host also exposes the connector plane through the Workbench extension:
`GET /workbench/aws/connectors` and `GET /workbench/aws/push-approvals` list registered
connectors and projected approvals, while `POST /workbench/aws/push-approvals/:approvalId/approve`
and `/reject` apply decisions through `AwsGateway.approvePush` and `rejectPush`. The
Workbench page renders the tables (including the `Approvals` column shown as
`n/quorum`) and inline Approve/Reject buttons in its AWS connectors panel and follows
changes through `GET /workbench/aws/connectors/stream`, an SSE stream that emits a
`ready` frame and digest-gated `change` frames. The Workbench package never
imports this package; the node composition root wires both observation and decisions.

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
`defineAwsExtension({credentials, overrides})`.

## Requirements

Node.js >= 22.18.

## License

Apache-2.0. See [LICENSE](LICENSE).

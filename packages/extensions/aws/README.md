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
  schema: `id`, `kind`, `location`, optional `credentialsRef` (`aws://default`) and
  `priority` (`100`, range `0`-`1000`), at most 64 connectors.
- `POST /connectors/:id/pull` - read rows with `{query, cursor}` from kinds that declare
  `batch-read`.
- `POST /connectors/:id/push` - write `{items}` (1-100 objects) to kinds that declare
  `batch-write`.
- `GET /connectors/:id/health` - probe the backing service and answer `{ok, message}`.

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

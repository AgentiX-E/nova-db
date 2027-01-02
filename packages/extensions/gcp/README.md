# @agentix-e/novadb-extension-gcp

This package provides the NovaDB GCP extension: credential chain descriptors, a
connector registry with per-kind location grammars and zero-dependency REST drivers for
Pub/Sub, BigQuery and Cloud Storage.

## Connectors

Connector kinds are `pubsub`, `bigquery` and `gcs`. Each kind owns one closed location
grammar: `pubsub://<project>/<topic>`, `bigquery://<project>/<dataset>/<table>` and
`gs://<bucket>[/<prefix>]`. Registrations accept `{id, kind, location, credentialsRef?,
priority?}` with a `gcp://<name>` credential reference and a priority in `0..1000`.
`createGcpConnectorRegistry` lists connectors sorted by kind, priority and id, resolves a
kind to its winner (top-priority ties answer `409 E_TIE_BROKEN`), updates or removes a
registration by id (`update(id, body)`, `remove(id)`, re-validating the closed schema and
firing `onChange`; absent ids answer `404 E_GCP_CONNECTOR_NOT_FOUND`) and exports a
schema-2 snapshot that the node persists atomically in `gcp-connectors.json`. Every
accepted registration, update and removal appends a hash-chained audit entry (`seq`, `at`,
`action`, `connectorId`, `connectorKind`, `credentialsRef`, `digest`, `prev`, `hash`)
anchored at an optional head `{seq, hash}`; schema-1 snapshots still load, with an empty
audit log marked `intact: false`.

## Gateway routes

- `GET`/`POST /admin/gcp/credentials` - describe or update the credential descriptor.
- `GET`/`POST /admin/gcp/connectors` - list or register connectors.
- `PUT /admin/gcp/connectors/:id` - replace an existing connector (`{connector}`).
- `DELETE /admin/gcp/connectors/:id` - remove a connector (`{id, removed: true}`).
- `POST /admin/gcp/connectors/resolve` - resolve a kind to its selected connector.
- `GET /admin/gcp/connectors/audit` - page the audit chain (`{audit}`) with the closed
  query parameters `action`, `connectorId`, `after`, `limit` and `format`; `format=jsonl`
  downloads `gcp-connector-audit.jsonl` as `application/x-ndjson`.
- `GET /admin/gcp/connectors/audit/verify` - verify the full chain and anchor
  (`{verification}` with `valid`, `checked`, `head`, `anchor`, `brokenAt`, `reason`).
- `POST /gcp/connectors/:id/pull` - read through the kind's REST driver
  (`{query, cursor?}`).
- `POST /gcp/connectors/:id/push` - write through the kind's REST driver (`{items}`).
- `GET /gcp/connectors/:id/health` - probe the upstream bucket, table or topic.

Drivers use Node's global `fetch` against the official GCP hosts unless
`GcpGatewayOptions.endpoint` overrides the base URL. An injected `GcpTokenSource`
supplies `Authorization: Bearer` tokens; the extension never stores tokens.
`defineGcpExtension({credentials, overrides})` lets second-party packages wrap the
credential chain or replace a kind's driver.

## Installation

```sh
npm install @agentix-e/novadb-extension-gcp
```

## Entry points

- `@agentix-e/novadb-extension-gcp`

## Requirements

Node.js >= 22.18.

## License

Apache-2.0. See [LICENSE](LICENSE).

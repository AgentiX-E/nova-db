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
`kind`, `location`, `credentialsRef` and `priority`; `novadb` locations use
`novadb://host[:port]`.

Routes registered by `createVirtualizationGateway`:

- `GET` / `POST /control/connectors` and `POST /control/connectors/resolve` list (with
  `location` and `credentialsRef` redacted), register and resolve connectors. `resolve`
  rejects a tied top priority with `409 E_TIE_BROKEN`, and the first successful resolve
  freezes the registry so later mutations answer `409 E_REGISTRY_FROZEN`.
- `PUT` / `DELETE /control/connectors/:id` replace (`{connector}`) or remove (`{id,
  removed: true}`) a registration before the registry freezes; absent ids answer `404
  E_CONNECTOR_UNKNOWN`.
- `POST /control/connectors/:id/health`, `POST /control/connectors/:id/pull` (`{table}`)
  and `POST /control/connectors/:id/push` (`{items}`) run the connector data plane.
- `GET /control/usage`, `GET /control/decisions` and `GET /control/decisions/:id` expose
  per-connector counters and deterministic pull decisions.
- `GET /control/connectors/audit` pages the connector mutation audit chain (`action`,
  `connectorId`, `after`, `limit`, `format=json` or `jsonl`) and `GET
  /control/connectors/audit/verify` verifies the hash chain and its head anchor.

`createDvsDrivers(overrides)` supplies the built-in `novadb` driver (a read-only HTTP
peer driver with paginated table pulls, canonical replay digests and health probes) and
accepts driver overrides per kind. `createVirtualizationGateway` accepts
`{registry?, drivers?, tokenSource?, requestTimeoutMs?, connectorPersistence?}`;
embedders inject a `DvsTokenSource` to attach `Authorization: Bearer` tokens without
persisting them. The registry exports a schema-1 snapshot `{schema, frozen, connectors,
audit}` restored through `createConnectorRegistry({snapshot, onChange})`, and the node
host persists it atomically in `dvs-connectors.json` plus an immutable audit archive
(`dvs-connector-audit.jsonl`) and head anchor (`dvs-connector-audit.anchor.json`) through
`DvsConnectorRegistryStore` injected as `connectorPersistence`. Registry mutations,
freeze state and the audit chain therefore survive restarts. Usage counters and decisions
remain process-local in-memory state.

## Requirements

Node.js >= 22.18.

## License

Apache-2.0. See [LICENSE](LICENSE).

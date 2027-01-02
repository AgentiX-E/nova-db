# @agentix-e/novadb-node

This package provides the single-node NovaDB runtime: configuration parsing, the committed log and storage engine, the HTTP gateway, and the bundled ontology projection workers.

## Installation

```sh
npm install @agentix-e/novadb-node
```

## Entry points

- `@agentix-e/novadb-node`

## Hosted bins

- `novadb` - start a NovaDB node or verify audit archives (`verify-audit --data-dir <path>`)
- `ontology-worker` - stdio worker for the ontology capability
- `federated-worker` - stdio worker for the federated service capability

## Requirements

Node.js >= 22.18.

## License

Apache-2.0. See [LICENSE](LICENSE).

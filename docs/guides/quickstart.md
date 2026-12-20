# Quick Start

This guide runs the single-node NovaDB package locally and exercises the data plane with
real HTTP requests.

## Prerequisites

- Node.js 22.18 or newer
- pnpm

## Install and verify

```bash
pnpm install --registry=https://registry.npmjs.org
pnpm run verify
```

`pnpm run verify` performs three gates in order:

1. `tsc -b` typechecks every package and test.
2. `node scripts/lint.mjs` checks syntax-level hygiene and forbids secrets, disabled checks
   and coverage-ignore annotations.
3. `node scripts/coverage-gate.mjs` runs the test suite under V8 coverage and fails if any
   source file falls below 95% in lines, statements, functions or branches.

## Start the server

```bash
pnpm run start -- --data-dir ./nova-data --host 127.0.0.1 --port 8080
```

The server prints `novadb listening on http://127.0.0.1:8080` and persists its WAL and epoch
under `./nova-data`. Use `--no-fsync` only for local experiments. To require bearer
authentication, export `NOVADB_AUTH_TOKENS` as a comma-separated list of tokens before
starting the process; tokens are read from the environment and never stored in the data
directory.

## First table and item

Create a table:

```bash
curl -s -X POST http://127.0.0.1:8080/tables \
  -H 'content-type: application/json' \
  -d '{"tableName":"orders","key":{"partitionKey":"pk","sortKey":"sk"}}'
```

The response is `202 Accepted` with `Location: /jobs/job-1` and a five-key envelope whose
`results` is `{"jobId":"job-1","state":"SUCCEEDED","kind":"CREATE_TABLE"}`. Single-node jobs
execute inside the accepting commit and record their terminal state durably, so the job
history is replayable:

```bash
curl -s http://127.0.0.1:8080/jobs/job-1
curl -s http://127.0.0.1:8080/tables/orders
```

The table descriptor is returned by `GET /tables/orders` under `results.table`.

Write an item with an idempotency key:

```bash
curl -s -X PUT 'http://127.0.0.1:8080/tables/orders/items/customer-1?sortKey=order-1' \
  -H 'content-type: application/json' \
  -H 'Idempotency-Key: put-order-1' \
  -d '{"amount":42}'
```

Repeat the same request with the same `Idempotency-Key`; the response is replayed and
`checks.idempotentDuplicate` is `true`. Reusing the key with a different body returns
`409 E_IDEMPOTENCY_CONFLICT`.

Read the item back:

```bash
curl -s 'http://127.0.0.1:8080/tables/orders/items/customer-1?sortKey=order-1'
```

Update it conditionally with the `ETag` value from the previous response:

```bash
curl -s -X PATCH 'http://127.0.0.1:8080/tables/orders/items/customer-1?sortKey=order-1' \
  -H 'content-type: application/json' \
  -H 'If-Match: "v1"' \
  -d '{"amount":43}'
```

Delete it:

```bash
curl -s -X DELETE 'http://127.0.0.1:8080/tables/orders/items/customer-1?sortKey=order-1' \
  -H 'If-Match: "v2"' -i
```

A successful delete returns `204` with the `x-nova-applied` header; the tombstone stays in
the WAL so the key's version keeps increasing if it is written again.

## Batch writes and scans

```bash
curl -s -X POST http://127.0.0.1:8080/tables/orders/items \
  -H 'content-type: application/json' \
  -d '{"items":[
        {"key":{"partitionKey":"customer-2","sortKey":"order-1"},"value":{"amount":10}},
        {"key":{"partitionKey":"customer-2","sortKey":"order-2"},"value":{"amount":20}}
      ],
      "conditions":[{"key":{"partitionKey":"customer-2","sortKey":"order-1"},"kind":"NOT_EXISTS"}]}'

curl -s 'http://127.0.0.1:8080/tables/orders/items?partitionValue=customer-2&limit=1'
```

If any condition fails, the whole batch is rejected with
`409 E_CONDITIONAL_CHECK_FAILED` and `entriesAdded` is not applied. Scan responses carry a
`nextCursor` and a `Link` header with `rel="next"`.

## Views, policies and transactions

Register an immutable view and attach it to a table policy:

```bash
curl -s -X POST http://127.0.0.1:8080/views \
  -H 'content-type: application/json' \
  -d '{"name":"orders_sql","lang":"sql","columns":{"amount":"FLOAT"}}'

curl -s -X PATCH http://127.0.0.1:8080/tables/orders \
  -H 'content-type: application/json' \
  -d '{"analyticsPolicy":{"sql":"orders_sql"},"backfill":true}'
```

The `PATCH` returns `202` with a `Location` pointing at the `ANALYTICS_BACKFILL` job; add
`"waitFor": true` to receive the terminal job in the response instead. Referenced views cannot
be deleted (`409 E_VIEW_REFERENCED`): clear the policy field with `null` first.

Commit one atomic batch across tables and take a read barrier:

```bash
curl -s -X POST http://127.0.0.1:8080/transactions \
  -H 'content-type: application/json' \
  -d '{"operations":[{"table":"orders","op":"PUT","key":{"partitionKey":"p","sortKey":"1"},"value":{"amount":7}}]}'

curl -s -X POST http://127.0.0.1:8080/barriers
```

`GET /cluster?include=all` returns the honest single-node snapshot, and `DELETE /runtime`
performs a graceful shutdown with `204`.

## Errors

Every error is `application/problem+json` with a stable `code`, `title`, `status`,
`retryable` and `engineWriteDelta` (always `0` because rejection happens before the engine is
touched). For example, an unknown route returns:

```json
{"type":"urn:novadb:error:E_NOT_FOUND","title":"Resource not found","status":404,"code":"E_NOT_FOUND","retryable":false,"engineWriteDelta":0}
```

## Shutdown

Send `SIGINT` or `SIGTERM` to the process, or call `DELETE /runtime` (equivalently
`POST /cluster` with `{"kind":"SHUTDOWN","drain":true}`). The server finishes the response,
stops accepting connections, closes the HTTP server and closes the WAL before exiting with
status 0.

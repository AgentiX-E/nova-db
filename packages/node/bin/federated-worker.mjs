#!/usr/bin/env node
import { createInterface } from 'node:readline';
import {
  SERVICE_FEDERATION_HEADER,
  SERVICE_QUOTA_WINDOW_MS,
  ServiceFederationClient,
  normalizeServiceEndpoint,
} from '../dist/src/ontology/federation/federation.js';

const WORKER = 'federated-worker';
const CAPABILITY = 'federatedService';

function errorPayload(error) {
  if (error instanceof Error && typeof error.code === 'string') {
    return {
      code: error.code,
      detail: typeof error.detail === 'string' ? error.detail : error.message,
      status: typeof error.status === 'number' ? error.status : 500,
      retryable: error.retryable === true,
      context: error.context ?? {},
    };
  }
  return {
    code: 'E_INTERNAL',
    detail: error instanceof Error ? error.message : String(error),
    status: 500,
    retryable: true,
    context: {},
  };
}

function invalid(detail) {
  const failure = new Error(detail);
  failure.code = 'E_VALIDATION_FAILED';
  failure.status = 400;
  failure.retryable = false;
  throw failure;
}

function requireRecord(value, label) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    invalid(`${label} must be a JSON object`);
  }
  return value;
}

function requireString(value, label) {
  if (typeof value !== 'string') invalid(`${label} must be a string`);
  return value;
}

function serializeSlice(slice) {
  if (!slice.ok) return { ok: false, error: slice.error };
  return {
    ok: true,
    bindings: slice.bindings.map((binding) => [...binding.entries()]),
    anchor: slice.anchor,
  };
}

async function run(request) {
  const op = requireString(request.op, 'op');
  const args = request.args === undefined ? {} : requireRecord(request.args, 'args');
  if (op === 'ping') {
    return {
      worker: WORKER,
      capability: CAPABILITY,
      header: SERVICE_FEDERATION_HEADER,
      quotaWindowMs: SERVICE_QUOTA_WINDOW_MS,
    };
  }
  if (op === 'normalize-service-endpoint') {
    return { endpoint: normalizeServiceEndpoint(requireString(args.iri, 'args.iri')) };
  }
  if (op === 'fetch-sparql') {
    const config = requireRecord(args.config, 'args.config');
    if (!Array.isArray(args.requests)) invalid('args.requests must be an array');
    const client = new ServiceFederationClient(config);
    const slices = await client.fetchAll(args.requests, args.localWatermark);
    return { slices: [...slices.entries()].map(([key, slice]) => [key, serializeSlice(slice)]) };
  }
  invalid(`unknown op ${op}`);
}

function respond(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', (line) => {
  const trimmed = line.trim();
  if (trimmed.length === 0) return;
  let request;
  try {
    request = JSON.parse(trimmed);
  } catch {
    respond({
      id: null,
      ok: false,
      error: {
        code: 'E_VALIDATION_FAILED',
        detail: 'request line is not valid JSON',
        status: 400,
        retryable: false,
        context: {},
      },
    });
    return;
  }
  const id = typeof request === 'object' && request !== null && 'id' in request ? request.id : null;
  Promise.resolve()
    .then(() => run(requireRecord(request, 'request')))
    .then(
      (result) => respond({ id, ok: true, result }),
      (error) => respond({ id, ok: false, error: errorPayload(error) }),
    );
});

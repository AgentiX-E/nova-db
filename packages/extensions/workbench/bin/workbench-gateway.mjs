#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { planWorkbenchSpawns } from '../dist/src/register.js';
import { validateViewDescriptor } from '../dist/src/descriptor.js';
import { chartContract, compileChartBoard } from '../dist/src/charts.js';
import { negotiateTransport, transportCatalog } from '../dist/src/transport.js';

const WORKER = 'workbench-gateway';
const CAPABILITY = 'workbench';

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

function requireArray(value, label) {
  if (!Array.isArray(value)) invalid(`${label} must be an array`);
  return value;
}

function run(request) {
  const op = typeof request.op === 'string' ? request.op : invalid('op must be a string');
  const args = request.args === undefined ? {} : requireRecord(request.args, 'args');
  if (op === 'ping') return { worker: WORKER, capability: CAPABILITY };
  if (op === 'spawn-plan') {
    return { spawns: planWorkbenchSpawns(requireArray(args.capabilities, 'args.capabilities')) };
  }
  if (op === 'validate-descriptor') {
    return validateViewDescriptor(args.descriptor);
  }
  if (op === 'chart-contract') {
    return chartContract(typeof args.pinnedDigest === 'string' ? args.pinnedDigest : undefined);
  }
  if (op === 'compile-chart') {
    return compileChartBoard(requireRecord(args.input, 'args.input'));
  }
  if (op === 'transport-catalog') {
    return transportCatalog(Array.isArray(args.offered) ? args.offered : undefined);
  }
  if (op === 'negotiate-transport') {
    const requirements = args.requirements === undefined ? {} : requireRecord(args.requirements, 'args.requirements');
    const deployment = args.deployment === undefined ? {} : requireRecord(args.deployment, 'args.deployment');
    return negotiateTransport(requirements, deployment);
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
  try {
    const record = requireRecord(request, 'request');
    respond({ id, ok: true, result: run(record) });
  } catch (error) {
    respond({ id, ok: false, error: errorPayload(error) });
  }
});

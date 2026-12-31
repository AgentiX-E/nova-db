#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { parseTurtle } from '../dist/src/ontology/semantics/turtle.js';
import { evaluateSparql } from '../dist/src/ontology/algebra/sparql.js';
import { evaluateAssessment } from '../dist/src/ontology/reasoning/reasoning.js';

const WORKER = 'ontology-worker';
const CAPABILITY = 'ontology';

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

function requireString(value, label) {
  if (typeof value !== 'string') invalid(`${label} must be a string`);
  return value;
}

function run(request) {
  const op = requireString(request.op, 'op');
  const args = request.args === undefined ? {} : requireRecord(request.args, 'args');
  if (op === 'ping') return { worker: WORKER, capability: CAPABILITY };
  if (op === 'parse-turtle') {
    return { triples: parseTurtle(requireString(args.content, 'args.content')) };
  }
  if (op === 'evaluate-sparql') {
    const text = requireString(args.text, 'args.text');
    const triples = requireArray(args.triples, 'args.triples');
    const maxPathSteps = typeof args.maxPathSteps === 'number' ? args.maxPathSteps : 1024;
    if (!Number.isInteger(maxPathSteps) || maxPathSteps < 1) {
      invalid('args.maxPathSteps must be a positive integer');
    }
    return evaluateSparql(text, triples, { maxPathSteps });
  }
  if (op === 'evaluate-assessment') {
    const ruleSetId = requireString(args.ruleSetId, 'args.ruleSetId');
    const profile = requireString(args.profile, 'args.profile');
    const triples = requireArray(args.triples, 'args.triples');
    const assertions = requireArray(args.assertions, 'args.assertions');
    const input = { ruleSetId, profile, triples, assertions };
    if (typeof args.shapeId === 'string') input.shapeId = args.shapeId;
    if (args.limits !== undefined) input.limits = requireRecord(args.limits, 'args.limits');
    return evaluateAssessment(input);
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

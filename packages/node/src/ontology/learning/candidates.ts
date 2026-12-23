import { createHash } from 'node:crypto';
import { canonicalJson } from '@agentix-e/db-node/audit';
import type { AgUiEvent } from '@agentix-e/novadb-specs';
import { NovaError } from '../../errors.ts';
import { parseAxioms, type LearningAxiom } from './axioms.ts';

/** Closed candidate lifecycle states used by the review state machine. */
export const CANDIDATE_STATES = ['IN_REVIEW', 'APPROVED', 'REJECTED', 'SUPERSEDED'] as const;

/** One candidate lifecycle state. */
export type CandidateState = (typeof CANDIDATE_STATES)[number];

/** Review decisions accepted by the candidate review route. */
export const REVIEW_DECISIONS = ['approve', 'reject', 'edit'] as const;

/** One review decision kind. */
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

const LEARN_REQUEST_KEYS: ReadonlySet<string> = new Set([
  'sourceId',
  'tables',
  'texts',
  'mode',
  'maxRepair',
  'maxCandidates',
  'reasoning',
]);
const REASONING_KEYS: ReadonlySet<string> = new Set(['enabled', 'effort']);
const REVIEW_REQUEST_KEYS: ReadonlySet<string> = new Set([
  'actor',
  'decision',
  'note',
  'editedAxioms',
]);
const RESUME_REQUEST_KEYS: ReadonlySet<string> = new Set([
  'interruptId',
  'actor',
  'decision',
  'note',
  'editedAxioms',
]);
const MAX_REPAIR_LIMIT = 16;
const MAX_CANDIDATES_LIMIT = 1000;
const DEFAULT_MAX_CANDIDATES = 50;

/** Statistics reported with every candidate; deterministic learning performs no model calls. */
export interface LearningStats {
  readonly llmCalls: number;
  readonly repairs: number;
  readonly judgeRejections: number;
  readonly fallbackToDirectMapping: number;
}

/** Zero statistics for deterministic schema-driven learning. */
export const ZERO_LEARNING_STATS: LearningStats = Object.freeze({
  llmCalls: 0,
  repairs: 0,
  judgeRejections: 0,
  fallbackToDirectMapping: 0,
});

/** Persisted learning candidate record. */
export interface CandidateRecord {
  readonly candidateId: string;
  readonly ordinal: number;
  readonly sourceId: string;
  readonly state: CandidateState;
  readonly provisional: boolean;
  readonly coverage: number;
  readonly digest: string;
  readonly axiomCount: number;
  readonly axioms: readonly LearningAxiom[];
  readonly stats: LearningStats;
  readonly missingTables: readonly string[];
}

/** Candidate list summary returned by `GET /ontology/candidates`. */
export interface CandidateSummary {
  readonly candidateId: string;
  readonly sourceId: string;
  readonly state: CandidateState;
  readonly coverage: number;
  readonly provisional: boolean;
  readonly digest: string;
  readonly axiomCount: number;
}

/** Candidate detail returned by `GET /ontology/candidates/{id}`. */
export interface CandidateDetail {
  readonly candidateId: string;
  readonly sourceId: string;
  readonly state: CandidateState;
  readonly coverage: number;
  readonly provisional: boolean;
  readonly digest: string;
  readonly axiomCount: number;
  readonly axioms: readonly LearningAxiom[];
  readonly stats: LearningStats;
  readonly missingTables: readonly string[];
}

/** Validated request body of `POST /ontology/learn`. */
export interface LearnRequest {
  readonly sourceId: string;
  readonly tables: readonly string[];
  readonly texts: readonly string[];
  readonly mode: 'propose-and-ground';
  readonly maxRepair: number;
  readonly maxCandidates: number;
  readonly reasoning: { readonly enabled: boolean; readonly effort: string | null };
}

/** Validated request body of `POST /ontology/candidates/{id}/review`. */
export type ReviewRequest =
  | {
      readonly actor: string;
      readonly decision: 'approve';
      readonly note: string | null;
      readonly editedAxioms: null;
    }
  | {
      readonly actor: string;
      readonly decision: 'reject';
      readonly note: string | null;
      readonly editedAxioms: null;
    }
  | {
      readonly actor: string;
      readonly decision: 'edit';
      readonly note: string | null;
      readonly editedAxioms: readonly LearningAxiom[];
    };

/** Validated body of `POST /ontology/runs/{runId}/resume`: one decision for the pending interrupt. */
export type ResumeRequest = ReviewRequest & { readonly interruptId: string };

/** Context required to decide one review transition. */
export interface ReviewContext {
  readonly tenant: string;
  readonly approvedCount: number;
  readonly nextOrdinal: number;
}

/** Outcome of a review decision: response body plus the records to persist. */
export interface ReviewOutcome {
  readonly result: {
    readonly candidateId: string;
    readonly state: CandidateState;
    readonly epoch: number;
    readonly digest: string;
  };
  readonly writes: readonly CandidateRecord[];
}

function bad(message: string): never {
  throw new NovaError('E_ONTOLOGY_BAD_QUERY', message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) bad(`${label}.${key} is not a supported field`);
  }
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    bad(`${label} must be a non-empty string`);
  }
  return value;
}

function optionalInteger(value: unknown, label: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    bad(`${label} must be an integer`);
  }
  if (value < min || value > max) bad(`${label} must be in [${min}, ${max}]`);
  return value;
}

function parseReasoning(value: unknown): { readonly enabled: boolean; readonly effort: string | null } {
  if (value === undefined) return { enabled: false, effort: null };
  if (!isRecord(value)) bad('body.reasoning must be an object');
  rejectUnknownKeys(value, REASONING_KEYS, 'body.reasoning');
  const enabled = value['enabled'] ?? false;
  if (typeof enabled !== 'boolean') bad('body.reasoning.enabled must be a boolean');
  const effortRaw = value['effort'];
  const effort = effortRaw === undefined ? null : requireText(effortRaw, 'body.reasoning.effort');
  return { enabled, effort };
}

/**
 * Validate a `POST /ontology/learn` body. Unknown keys, duplicate-empty tables
 * and out-of-range knobs are refused; `mode` is closed to the single supported
 * `propose-and-ground` pipeline.
 */
export function parseLearnRequest(body: unknown, defaults: { readonly maxRepair: number }): LearnRequest {
  if (!isRecord(body)) bad('body must be an object');
  rejectUnknownKeys(body, LEARN_REQUEST_KEYS, 'body');
  const sourceId = body['sourceId'] === undefined ? 'default' : requireText(body['sourceId'], 'body.sourceId');
  const rawTables = body['tables'];
  if (!Array.isArray(rawTables) || rawTables.length === 0) {
    bad('body.tables must be a non-empty array of strings');
  }
  const tables: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < rawTables.length; index += 1) {
    const name = requireText(rawTables[index], `body.tables[${index}]`);
    if (seen.has(name)) continue;
    seen.add(name);
    tables.push(name);
  }
  const rawTexts = body['texts'];
  let texts: readonly string[] = [];
  if (rawTexts !== undefined) {
    if (!Array.isArray(rawTexts)) bad('body.texts must be an array of strings');
    texts = rawTexts.map((entry, index) => requireText(entry, `body.texts[${index}]`));
  }
  const modeRaw = body['mode'] ?? 'propose-and-ground';
  if (modeRaw !== 'propose-and-ground') {
    bad("body.mode must be 'propose-and-ground'");
  }
  const maxRepair = optionalInteger(body['maxRepair'], 'body.maxRepair', 0, MAX_REPAIR_LIMIT) ?? defaults.maxRepair;
  const maxCandidates =
    optionalInteger(body['maxCandidates'], 'body.maxCandidates', 1, MAX_CANDIDATES_LIMIT) ??
    DEFAULT_MAX_CANDIDATES;
  return {
    sourceId,
    tables,
    texts,
    mode: 'propose-and-ground',
    maxRepair,
    maxCandidates,
    reasoning: parseReasoning(body['reasoning']),
  };
}

/**
 * Validate a candidate review body. `editedAxioms` is required for `edit` and
 * refused for `approve` and `reject`; `actor` defaults to the request principal.
 */
export function parseReviewRequest(body: unknown, fallbackActor: string): ReviewRequest {
  if (!isRecord(body)) bad('body must be an object');
  rejectUnknownKeys(body, REVIEW_REQUEST_KEYS, 'body');
  const decision = body['decision'];
  if (typeof decision !== 'string' || !(REVIEW_DECISIONS as readonly string[]).includes(decision)) {
    bad(`body.decision must be one of ${REVIEW_DECISIONS.join(', ')}`);
  }
  const actorRaw = body['actor'] === undefined ? fallbackActor : body['actor'];
  const actor = requireText(actorRaw, 'body.actor');
  const noteRaw = body['note'];
  if (noteRaw !== undefined && typeof noteRaw !== 'string') bad('body.note must be a string');
  const note = noteRaw === undefined ? null : noteRaw;
  if (decision === 'edit') {
    if (body['editedAxioms'] === undefined) bad('body.editedAxioms is required for decision edit');
    const editedAxioms = parseAxioms(body['editedAxioms'], 'body.editedAxioms');
    return { actor, decision, note, editedAxioms };
  }
  if (body['editedAxioms'] !== undefined) {
    bad('body.editedAxioms is only accepted for decision edit');
  }
  if (decision === 'approve') return { actor, decision: 'approve', note, editedAxioms: null };
  return { actor, decision: 'reject', note, editedAxioms: null };
}

/**
 * Validate a HITL resume body. `interruptId` names the pending interrupt and
 * the remaining keys follow the review contract (`editedAxioms` only for `edit`).
 */
export function parseResumeRequest(body: unknown, fallbackActor: string): ResumeRequest {
  if (!isRecord(body)) bad('body must be an object');
  rejectUnknownKeys(body, RESUME_REQUEST_KEYS, 'body');
  const interruptId = requireText(body['interruptId'], 'body.interruptId');
  const reviewBody: Record<string, unknown> = {};
  for (const key of ['actor', 'decision', 'note', 'editedAxioms']) {
    if (body[key] !== undefined) reviewBody[key] = body[key];
  }
  return { interruptId, ...parseReviewRequest(reviewBody, fallbackActor) };
}

/** Stable AG-UI run id of the learning run that produced a candidate. */
export function learningRunId(candidateId: string): string {
  return `learn-${candidateId}`;
}

/** Stable HITL interrupt id awaiting review of a candidate. */
export function candidateInterruptId(candidateId: string): string {
  return `int-${candidateId}`;
}

/** Content digest of a candidate, independent of creation order. */
export function candidateDigest(sourceId: string, axioms: readonly LearningAxiom[]): string {
  return `sha256:${createHash('sha256').update(canonicalJson({ sourceId, axioms })).digest('hex')}`;
}

/** Deterministic candidate id scoped by tenant, content digest and creation ordinal. */
export function candidateIdFor(tenant: string, digest: string, ordinal: number): string {
  const hash = createHash('sha256')
    .update(`${tenant}\u0000${digest}\u0000${ordinal}`)
    .digest('hex');
  return `cand-${hash.slice(0, 12)}`;
}

/** Assemble a new in-review candidate record from composed axioms. */
export function createCandidateRecord(input: {
  readonly tenant: string;
  readonly ordinal: number;
  readonly sourceId: string;
  readonly axioms: readonly LearningAxiom[];
  readonly coverage: number;
  readonly missingTables: readonly string[];
}): CandidateRecord {
  const digest = candidateDigest(input.sourceId, input.axioms);
  return {
    candidateId: candidateIdFor(input.tenant, digest, input.ordinal),
    ordinal: input.ordinal,
    sourceId: input.sourceId,
    state: 'IN_REVIEW',
    provisional: true,
    coverage: input.coverage,
    digest,
    axiomCount: input.axioms.length,
    axioms: input.axioms,
    stats: ZERO_LEARNING_STATS,
    missingTables: input.missingTables,
  };
}

/** Project a candidate record into its list summary shape. */
export function candidateSummary(record: CandidateRecord): CandidateSummary {
  return {
    candidateId: record.candidateId,
    sourceId: record.sourceId,
    state: record.state,
    coverage: record.coverage,
    provisional: record.provisional,
    digest: record.digest,
    axiomCount: record.axiomCount,
  };
}

/** Project a candidate record into its detail shape. */
export function candidateDetail(record: CandidateRecord): CandidateDetail {
  return {
    candidateId: record.candidateId,
    sourceId: record.sourceId,
    state: record.state,
    coverage: record.coverage,
    provisional: record.provisional,
    digest: record.digest,
    axiomCount: record.axiomCount,
    axioms: record.axioms,
    stats: record.stats,
    missingTables: record.missingTables,
  };
}

/**
 * Apply one review decision to an in-review candidate. Any other state is a
 * terminal transition refusal. `approve` advances the tenant epoch, `reject`
 * ends the candidate, and `edit` supersedes the old candidate and creates a
 * new in-review candidate from the edited axioms.
 */
export function decideReview(
  existing: CandidateRecord,
  request: ReviewRequest,
  context: ReviewContext,
): ReviewOutcome {
  if (existing.state !== 'IN_REVIEW') {
    throw new NovaError('E_HITL_ILLEGAL_TRANSITION', `candidate ${existing.candidateId} is ${existing.state}`, {
      candidateId: existing.candidateId,
      state: existing.state,
    });
  }
  if (request.decision === 'approve') {
    const updated: CandidateRecord = { ...existing, state: 'APPROVED', provisional: false };
    return {
      result: {
        candidateId: existing.candidateId,
        state: 'APPROVED',
        epoch: context.approvedCount + 1,
        digest: existing.digest,
      },
      writes: [updated],
    };
  }
  if (request.decision === 'reject') {
    const updated: CandidateRecord = { ...existing, state: 'REJECTED' };
    return {
      result: {
        candidateId: existing.candidateId,
        state: 'REJECTED',
        epoch: context.approvedCount,
        digest: existing.digest,
      },
      writes: [updated],
    };
  }
  const axioms = request.editedAxioms;
  const digest = candidateDigest(existing.sourceId, axioms);
  const created: CandidateRecord = {
    candidateId: candidateIdFor(context.tenant, digest, context.nextOrdinal),
    ordinal: context.nextOrdinal,
    sourceId: existing.sourceId,
    state: 'IN_REVIEW',
    provisional: true,
    coverage: existing.coverage,
    digest,
    axiomCount: axioms.length,
    axioms,
    stats: existing.stats,
    missingTables: existing.missingTables,
  };
  const superseded: CandidateRecord = { ...existing, state: 'SUPERSEDED' };
  return {
    result: {
      candidateId: created.candidateId,
      state: 'IN_REVIEW',
      epoch: context.approvedCount,
      digest,
    },
    writes: [created, superseded],
  };
}

/**
 * Build the deterministic AG-UI event sequence for one candidate stream:
 * run start, learning step start, one `connector.pull` tool call per learned
 * table, step finish, candidate state snapshot, and an `on_interrupt` custom
 * event handing the candidate to human review.
 */
export function candidateStreamEvents(record: CandidateRecord): readonly AgUiEvent[] {
  const threadId = record.candidateId;
  const runId = learningRunId(record.candidateId);
  const events: AgUiEvent[] = [];
  let seq = 0;
  const push = (body: Omit<AgUiEvent, 'seq' | 'threadId' | 'runId'>): void => {
    seq += 1;
    events.push({ ...body, seq, threadId, runId });
  };
  push({ type: 'RUN_STARTED' });
  push({ type: 'STEP_STARTED', stepName: 'learning' });
  const tables = [
    ...new Set(
      record.axioms
        .filter((axiom) => axiom.kind === 'class')
        .map((axiom) => axiom.provenance.table)
        .filter((table): table is string => table !== undefined),
    ),
  ].sort();
  for (const table of tables) {
    push({ type: 'TOOL_CALL_START', name: 'connector.pull', value: { table, sourceId: record.sourceId } });
    push({ type: 'TOOL_CALL_END', name: 'connector.pull', value: { table } });
  }
  push({ type: 'STEP_FINISHED', stepName: 'learning' });
  push({
    type: 'STATE_SNAPSHOT',
    snapshot: {
      candidateId: record.candidateId,
      sourceId: record.sourceId,
      state: record.state,
      coverage: record.coverage,
      digest: record.digest,
      axiomCount: record.axiomCount,
    },
  });
  push({
    type: 'CUSTOM',
    name: 'on_interrupt',
    value: {
      candidateId: record.candidateId,
      state: record.state,
      runId,
      interruptId: candidateInterruptId(record.candidateId),
      decision: 'review',
    },
  });
  return events;
}

/**
 * Build the deterministic AG-UI event sequence for one HITL resume: the run
 * starts, the interrupt is resolved, the `hitl` step applies the decision as a
 * `STATE_DELTA` and finishes, and the run finishes.
 */
export function resumeStreamEvents(
  runId: string,
  candidateId: string,
  interruptId: string,
  decision: ReviewDecision,
  result: { readonly state: string; readonly epoch: number },
): readonly AgUiEvent[] {
  const events: AgUiEvent[] = [];
  let seq = 0;
  const push = (body: Omit<AgUiEvent, 'seq' | 'threadId' | 'runId'>): void => {
    seq += 1;
    events.push({ ...body, seq, threadId: candidateId, runId });
  };
  push({ type: 'RUN_STARTED' });
  push({ type: 'CUSTOM', name: 'on_interrupt_resolved', value: { interruptId, decision } });
  push({ type: 'STEP_STARTED', stepName: 'hitl' });
  push({
    type: 'STATE_DELTA',
    delta: [
      { op: 'replace', path: '/reviewState', value: result.state },
      { op: 'replace', path: '/epoch', value: result.epoch },
    ],
  });
  push({ type: 'STEP_FINISHED', stepName: 'hitl' });
  push({ type: 'RUN_FINISHED' });
  return events;
}

/** Encode AG-UI events as SSE frames with dense numeric ids. */
export function formatAgUiStream(events: readonly AgUiEvent[]): string {
  return events
    .map((event) => `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('');
}

/** Encode candidate stream events as SSE frames with dense numeric ids. */
export function formatCandidateStream(events: readonly AgUiEvent[]): string {
  return formatAgUiStream(events);
}

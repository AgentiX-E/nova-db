import { createHash } from 'node:crypto';
import { canonicalJson } from '@agentix-e/db-node/audit';
import type { BatchMutation, JsonValue, StoredItem, WriteCondition } from '@agentix-e/novadb-specs';
import { NovaError } from '../errors.ts';
import { compileModel, GROUNDING_MODEL_TABLE } from '../ontology/grounding/model.ts';
import {
  candidateDetail,
  candidateInterruptId,
  candidateSummary,
  candidateStreamEvents,
  collectFields,
  collectStrings,
  composeCandidate,
  composeGroundingDocument,
  createCandidateRecord,
  decideReview,
  formatAgUiStream,
  parseGroundRequest,
  parseLearnRequest,
  parseResumeRequest,
  parseReviewRequest,
  resumeStreamEvents,
  type CandidateDetail,
  type CandidateRecord,
  type CandidateSummary,
  type GroundRequest,
  type GroundTableSample,
  type LearnedTableSample,
  type LearningAxiom,
  type LearnRequest,
  type ReviewRequest,
} from '../ontology/learning/index.ts';
import type { CreateTableInput, Engine } from '../store/engine.ts';

/** Tenant-scoped table storing learning candidate records. */
const CANDIDATE_TABLE = 'novadb_learning_candidates';
const CANDIDATE_TABLE_DEFINITION: CreateTableInput = {
  tableName: CANDIDATE_TABLE,
  key: { partitionKey: 'candidateId' },
  indexes: [],
  analyticsPolicy: {},
};
/** Tenant-scoped table storing control-plane jobs and idempotency claims. */
const CONTROL_TABLE = 'novadb_ontology_control';
const CONTROL_TABLE_DEFINITION: CreateTableInput = {
  tableName: CONTROL_TABLE,
  key: { partitionKey: 'key' },
  indexes: [],
  analyticsPolicy: {},
};
const GROUNDING_TABLE_DEFINITION: CreateTableInput = {
  tableName: GROUNDING_MODEL_TABLE,
  key: { partitionKey: 'name' },
  indexes: [],
  analyticsPolicy: {},
};
/** Bound on conditional job ordinal allocation attempts before reporting contention. */
const MAX_JOB_ALLOCATION_ATTEMPTS = 4;
/** Maximum accepted length of an Idempotency-Key. */
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

/** Startup options consumed by the ontology learning control plane. */
export interface OntologyLearningOptions {
  readonly enabled: boolean;
  readonly stopwords: readonly string[];
  readonly minCount: number;
  readonly maxWords: number;
  readonly minCohesion: number;
  readonly maxRepair: number;
  readonly defaultPageSize: number;
  readonly maxPageSize: number;
}

/** Kind of one ontology control-plane job. */
export type LearningJobKind = 'ONTOLOGY_LEARN' | 'ONTOLOGY_GROUND';

/** Lifecycle state of one ontology control-plane job. */
export type LearningJobState = 'RUNNING' | 'SUCCEEDED' | 'FAILED';

/** Public view of one ontology control-plane job. */
export interface LearningJobView {
  readonly jobId: string;
  readonly kind: LearningJobKind;
  readonly state: LearningJobState;
  readonly params: Readonly<Record<string, unknown>>;
  readonly result: Readonly<Record<string, unknown>>;
  readonly error?: { readonly code: string; readonly detail: string };
}

/** Route family that owns an idempotency claim. */
type IdemScope = 'learn' | 'ground';

interface JobEntry {
  readonly entry: 'job';
  readonly jobId: string;
  readonly kind: LearningJobKind;
  readonly state: LearningJobState;
  readonly params: Readonly<Record<string, unknown>>;
  readonly result: Readonly<Record<string, unknown>>;
  readonly ordinal: number;
  readonly error?: { readonly code: string; readonly detail: string };
}

interface IdemEntry {
  readonly entry: 'idem';
  readonly scope: IdemScope;
  readonly digest: string;
  readonly jobId: string;
}

/** Parsed idempotency claim prepared from one request header and body. */
interface IdemClaim {
  readonly scope: IdemScope;
  readonly fingerprint: string;
  readonly digest: string;
}

/** Outcome of accepting a control-plane operation. */
export interface AcceptedJob {
  readonly job: LearningJobView;
  readonly duplicate: boolean;
}

interface ClaimedJob {
  readonly job: JobEntry;
  readonly duplicate: boolean;
}

/** Response body of one accepted review decision. */
export interface ReviewResult {
  readonly candidateId: string;
  readonly state: string;
  readonly epoch: number;
  readonly digest: string;
}

function jobView(job: JobEntry): LearningJobView {
  return {
    jobId: job.jobId,
    kind: job.kind,
    state: job.state,
    params: job.params,
    result: job.result,
    ...(job.error === undefined ? {} : { error: job.error }),
  };
}

function jobEntryKey(jobId: string): string {
  return `job:${jobId}`;
}

function idemEntryKey(scope: IdemScope, idemKey: string): string {
  return `idem:${scope}:${createHash('sha256').update(idemKey).digest('hex')}`;
}

function jobIdFor(kind: LearningJobKind, ordinal: number): string {
  return kind === 'ONTOLOGY_LEARN' ? `job-learn-${ordinal}` : `job-ground-${ordinal}`;
}

function requestDigest(request: unknown): string {
  return createHash('sha256')
    .update(canonicalJson(request as unknown as JsonValue))
    .digest('hex');
}

/**
 * Control plane for deterministic ontology learning, candidate review,
 * grounding jobs and HITL resume. Candidates and grounding models live in
 * tenant-scoped tables; control-plane jobs and idempotency claims are stored
 * in `novadb_ontology_control` so every job and replay survives restarts.
 */
export class OntologyLearningService {
  readonly #engine: Engine;
  readonly #options: OntologyLearningOptions;

  constructor(engine: Engine, options: OntologyLearningOptions) {
    this.#engine = engine;
    this.#options = options;
  }

  #ensureEnabled(): void {
    if (!this.#options.enabled) {
      throw new NovaError('E_ONTOLOGY_LEARNING_DISABLED', 'ontology.learning.enabled is false');
    }
  }

  #tableNames(tenant: string): Set<string> {
    const names = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const page = this.#engine.listTables(this.#options.maxPageSize, cursor, tenant);
      for (const entry of page.tables) names.add(entry.tableName);
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    return names;
  }

  #scanRows(table: string, tenant: string): unknown[] {
    const rows: unknown[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = this.#engine.scan(
        table,
        { limit: this.#options.maxPageSize, ...(cursor === undefined ? {} : { cursor }) },
        tenant,
      );
      for (const row of page.rows) rows.push(row.value);
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    return rows;
  }

  #candidateTableExists(tenant: string): boolean {
    return this.#tableNames(tenant).has(CANDIDATE_TABLE);
  }

  #ensureCandidateTable(tenant: string): void {
    if (this.#tableNames(tenant).has(CANDIDATE_TABLE)) return;
    this.#engine.createTable(CANDIDATE_TABLE_DEFINITION, undefined, tenant);
  }

  #controlTableExists(tenant: string): boolean {
    return this.#tableNames(tenant).has(CONTROL_TABLE);
  }

  #ensureControlTable(tenant: string): void {
    if (this.#tableNames(tenant).has(CONTROL_TABLE)) return;
    this.#engine.createTable(CONTROL_TABLE_DEFINITION, undefined, tenant);
  }

  #groundingTableExists(tenant: string): boolean {
    return this.#tableNames(tenant).has(GROUNDING_MODEL_TABLE);
  }

  #ensureGroundingTable(tenant: string): void {
    if (this.#groundingTableExists(tenant)) return;
    this.#engine.createTable(GROUNDING_TABLE_DEFINITION, undefined, tenant);
  }

  #scanCandidates(tenant: string): CandidateRecord[] {
    if (!this.#candidateTableExists(tenant)) return [];
    return (this.#scanRows(CANDIDATE_TABLE, tenant) as CandidateRecord[])
      .slice()
      .sort((left, right) => left.ordinal - right.ordinal);
  }

  #requireCandidateItem(tenant: string, candidateId: string): StoredItem {
    if (!this.#candidateTableExists(tenant)) {
      throw new NovaError('E_CANDIDATE_NOT_FOUND', `candidate ${candidateId} does not exist`);
    }
    const item = this.#engine.getItem(CANDIDATE_TABLE, { partitionKey: candidateId }, tenant);
    if (item === null) {
      throw new NovaError('E_CANDIDATE_NOT_FOUND', `candidate ${candidateId} does not exist`);
    }
    return item;
  }

  #resolveLimit(limit: number | undefined): number {
    if (limit === undefined) return this.#options.defaultPageSize;
    if (!Number.isInteger(limit) || limit < 1 || limit > this.#options.maxPageSize) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `limit must be an integer in [1, ${this.#options.maxPageSize}]`,
      );
    }
    return limit;
  }

  #readJobEntry(tenant: string, jobId: string): JobEntry | null {
    if (!this.#controlTableExists(tenant)) return null;
    const item = this.#engine.getItem(CONTROL_TABLE, { partitionKey: jobEntryKey(jobId) }, tenant);
    return item === null ? null : (item.value as unknown as JobEntry);
  }

  #readIdemEntry(tenant: string, fingerprint: string): IdemEntry | null {
    if (!this.#controlTableExists(tenant)) return null;
    const item = this.#engine.getItem(CONTROL_TABLE, { partitionKey: fingerprint }, tenant);
    return item === null ? null : (item.value as unknown as IdemEntry);
  }

  #nextOrdinal(tenant: string, kind: LearningJobKind): number {
    let max = 0;
    for (const row of this.#scanRows(CONTROL_TABLE, tenant)) {
      const value = row as { entry?: string; kind?: LearningJobKind; ordinal?: number };
      if (value.entry === 'job' && value.kind === kind) {
        max = Math.max(max, value.ordinal as number);
      }
    }
    return max + 1;
  }

  #idemClaim(scope: IdemScope, idemKey: string | undefined, request: unknown): IdemClaim | null {
    if (idemKey === undefined) return null;
    if (idemKey.length === 0 || idemKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
      throw new NovaError('E_VALIDATION_FAILED', 'Idempotency-Key must be 1..128 characters');
    }
    return { scope, fingerprint: idemEntryKey(scope, idemKey), digest: requestDigest(request) };
  }

  #replayIdem(tenant: string, entry: IdemEntry, digest: string): JobEntry {
    if (entry.digest !== digest) {
      throw new NovaError(
        'E_IDEMPOTENCY_CONFLICT',
        'Idempotency-Key was reused with a different request',
      );
    }
    const job = this.#readJobEntry(tenant, entry.jobId);
    if (job === null) {
      throw new NovaError('E_INTERNAL', `idempotency claim references missing job ${entry.jobId}`);
    }
    return job;
  }

  #preflightIdem(tenant: string, claim: IdemClaim | null): ClaimedJob | null {
    if (claim === null) return null;
    const existing = this.#readIdemEntry(tenant, claim.fingerprint);
    if (existing === null) return null;
    return { job: this.#replayIdem(tenant, existing, claim.digest), duplicate: true };
  }

  #persistJob(tenant: string, job: JobEntry): void {
    this.#engine.putItem(
      CONTROL_TABLE,
      { partitionKey: jobEntryKey(job.jobId) },
      job as unknown as JsonValue,
      { tenant },
    );
  }

  #failJob(tenant: string, job: JobEntry, error: unknown): void {
    const failure = error instanceof NovaError ? error : new NovaError('E_INTERNAL');
    try {
      this.#persistJob(tenant, {
        ...job,
        state: 'FAILED',
        error: { code: failure.code, detail: failure.message },
      });
    } catch {
      // The last durable job state stays authoritative when the terminal write also fails.
    }
  }

  #claimJob(
    tenant: string,
    kind: LearningJobKind,
    params: Readonly<Record<string, unknown>>,
    claim: IdemClaim | null,
  ): ClaimedJob {
    this.#ensureControlTable(tenant);
    for (let attempt = 0; attempt < MAX_JOB_ALLOCATION_ATTEMPTS; attempt += 1) {
      const ordinal = this.#nextOrdinal(tenant, kind);
      const jobId = jobIdFor(kind, ordinal);
      const job: JobEntry = {
        entry: 'job',
        jobId,
        kind,
        state: 'RUNNING',
        params,
        result: {},
        ordinal,
      };
      const mutations: BatchMutation[] = [
        { op: 'PUT', key: { partitionKey: jobEntryKey(jobId) }, value: job as unknown as JsonValue },
      ];
      const conditions: WriteCondition[] = [
        { key: { partitionKey: jobEntryKey(jobId) }, kind: 'NOT_EXISTS' },
      ];
      if (claim !== null) {
        mutations.push({
          op: 'PUT',
          key: { partitionKey: claim.fingerprint },
          value: {
            entry: 'idem',
            scope: claim.scope,
            digest: claim.digest,
            jobId,
          } as unknown as JsonValue,
        });
        conditions.push({ key: { partitionKey: claim.fingerprint }, kind: 'NOT_EXISTS' });
      }
      try {
        this.#engine.batchWrite(CONTROL_TABLE, { mutations, conditions }, undefined, tenant);
        return { job, duplicate: false };
      } catch (error) {
        if (!(error instanceof NovaError && error.code === 'E_CONDITIONAL_CHECK_FAILED')) {
          throw error;
        }
        const replay = this.#preflightIdem(tenant, claim);
        if (replay !== null) return replay;
      }
    }
    throw new NovaError(
      'E_ONTOLOGY_JOB_CONTENTION',
      `could not allocate a ${kind} job after ${MAX_JOB_ALLOCATION_ATTEMPTS} attempts`,
    );
  }

  /**
   * Accept one learning request. The job is durably created as RUNNING and
   * completes in a queued microtask by composing and persisting one candidate
   * record; deterministic validation errors fail before any job exists.
   */
  learn(tenant: string, body: unknown, idemKey?: string): AcceptedJob {
    this.#ensureEnabled();
    const request = parseLearnRequest(body, { maxRepair: this.#options.maxRepair });
    const claim = this.#idemClaim('learn', idemKey, request);
    const replay = this.#preflightIdem(tenant, claim);
    if (replay !== null) return { job: jobView(replay.job), duplicate: replay.duplicate };
    const tableNames = this.#tableNames(tenant);
    const present = request.tables.filter((name) => tableNames.has(name)).sort();
    if (present.length === 0) {
      throw new NovaError('E_ONTOLOGY_BAD_QUERY', 'none of the requested tables exist');
    }
    const tables: LearnedTableSample[] = present.map((name) => {
      const values = this.#scanRows(name, tenant);
      const fields: string[] = [];
      const texts: string[] = [];
      for (const value of values) {
        fields.push(...collectFields(value));
        texts.push(...collectStrings(value));
      }
      return { name, rowCount: values.length, fields, texts };
    });
    const accepted = this.#claimJob(
      tenant,
      'ONTOLOGY_LEARN',
      {
        sourceId: request.sourceId,
        tables: request.tables,
        textCount: request.texts.length,
        mode: request.mode,
        maxRepair: request.maxRepair,
        maxCandidates: request.maxCandidates,
        reasoning: { enabled: request.reasoning.enabled, effort: request.reasoning.effort },
      },
      claim,
    );
    if (!accepted.duplicate) {
      const job = accepted.job;
      queueMicrotask(() => {
        this.#completeLearn(tenant, job, tables, request);
      });
    }
    return { job: jobView(accepted.job), duplicate: accepted.duplicate };
  }

  #completeLearn(
    tenant: string,
    job: JobEntry,
    tables: readonly LearnedTableSample[],
    request: LearnRequest,
  ): void {
    try {
      const composed = composeCandidate({
        sourceId: request.sourceId,
        requestedTables: request.tables,
        tables,
        literalTexts: request.texts,
        options: {
          stopwords: this.#options.stopwords,
          minCount: this.#options.minCount,
          maxWords: this.#options.maxWords,
          minCohesion: this.#options.minCohesion,
          limit: request.maxCandidates,
        },
      });
      this.#ensureCandidateTable(tenant);
      const existing = this.#scanCandidates(tenant);
      const ordinal = existing.reduce((max, record) => Math.max(max, record.ordinal), 0) + 1;
      const record = createCandidateRecord({
        tenant,
        ordinal,
        sourceId: request.sourceId,
        axioms: composed.axioms,
        coverage: composed.coverage,
        missingTables: composed.missingTables,
      });
      this.#engine.putItem(
        CANDIDATE_TABLE,
        { partitionKey: record.candidateId },
        record as unknown as JsonValue,
        { tenant },
      );
      this.#persistJob(tenant, {
        ...job,
        state: 'SUCCEEDED',
        result: {
          candidateId: record.candidateId,
          digest: record.digest,
          axiomCount: record.axiomCount,
          coverage: record.coverage,
        },
      });
    } catch (error) {
      this.#failJob(tenant, job, error);
    }
  }

  /**
   * Accept one grounding request for an approved candidate. The job compiles
   * the candidate axioms plus the current rows of its learned tables into one
   * semantic model persisted in `novadb_grounding_models`; compiler rejections
   * stay on the stored model rather than failing the job.
   */
  ground(tenant: string, body: unknown, idemKey?: string): AcceptedJob {
    this.#ensureEnabled();
    const request = parseGroundRequest(body);
    const claim = this.#idemClaim('ground', idemKey, request);
    const replay = this.#preflightIdem(tenant, claim);
    if (replay !== null) return { job: jobView(replay.job), duplicate: replay.duplicate };
    const item = this.#requireCandidateItem(tenant, request.ontologyRef);
    const candidate = item.value as unknown as CandidateRecord;
    if (candidate.state !== 'APPROVED') {
      throw new NovaError(
        'E_HITL_ILLEGAL_TRANSITION',
        `candidate ${candidate.candidateId} is ${candidate.state}`,
        { candidateId: candidate.candidateId, state: candidate.state },
      );
    }
    if (this.#groundingTableExists(tenant) && this.#engine.getItem(
      GROUNDING_MODEL_TABLE,
      { partitionKey: request.model },
      tenant,
    ) !== null) {
      throw new NovaError('E_GROUNDING_MODEL_EXISTS', `grounding model ${request.model} already exists`);
    }
    const accepted = this.#claimJob(
      tenant,
      'ONTOLOGY_GROUND',
      {
        ontologyRef: request.ontologyRef,
        connectorId: request.connectorId,
        model: request.model,
        compiler: request.compiler,
        metricCount: request.metrics.length,
      },
      claim,
    );
    if (!accepted.duplicate) {
      const job = accepted.job;
      queueMicrotask(() => {
        this.#completeGround(tenant, job, candidate, request);
      });
    }
    return { job: jobView(accepted.job), duplicate: accepted.duplicate };
  }

  #groundTableSamples(tenant: string, axioms: readonly LearningAxiom[]): GroundTableSample[] {
    const names = [
      ...new Set(
        axioms
          .filter((axiom) => axiom.kind === 'class')
          .map((axiom) => axiom.provenance.table)
          .filter((table): table is string => table !== undefined),
      ),
    ].sort();
    const present = this.#tableNames(tenant);
    const samples: GroundTableSample[] = [];
    for (const name of names) {
      if (!present.has(name)) continue;
      const key = this.#engine.getTable(name, tenant).key;
      samples.push({
        name,
        primaryKey: key.sortKey === undefined ? [key.partitionKey] : [key.partitionKey, key.sortKey],
        rows: this.#scanRows(name, tenant),
      });
    }
    return samples;
  }

  #completeGround(
    tenant: string,
    job: JobEntry,
    candidate: CandidateRecord,
    request: GroundRequest,
  ): void {
    try {
      const tables = this.#groundTableSamples(tenant, candidate.axioms);
      const document = composeGroundingDocument({
        sourceId: candidate.sourceId,
        axioms: candidate.axioms,
        model: request.model,
        connectorId: request.connectorId,
        tables,
        metrics: request.metrics,
      });
      const compiled = compileModel(document);
      this.#ensureGroundingTable(tenant);
      this.#engine.putItem(
        GROUNDING_MODEL_TABLE,
        { partitionKey: document.name },
        document as unknown as JsonValue,
        { tenant },
      );
      this.#persistJob(tenant, {
        ...job,
        state: 'SUCCEEDED',
        result: {
          model: document.name,
          fingerprint: compiled.fingerprint,
          datasets: compiled.datasets.length,
          fields: compiled.fields.length,
          metrics: compiled.metrics.length,
          rejected: compiled.rejected.length,
        },
      });
    } catch (error) {
      this.#failJob(tenant, job, error);
    }
  }

  getJob(tenant: string, jobId: string): LearningJobView {
    this.#ensureEnabled();
    const job = this.#readJobEntry(tenant, jobId);
    if (job === null) {
      throw new NovaError('E_NOT_FOUND', `ontology job ${jobId} does not exist`);
    }
    return jobView(job);
  }

  listCandidates(
    tenant: string,
    query: { readonly cursor?: string; readonly limit?: number } = {},
  ): { readonly candidates: readonly CandidateSummary[]; readonly nextCursor: string | null } {
    this.#ensureEnabled();
    const limit = this.#resolveLimit(query.limit);
    let after = 0;
    if (query.cursor !== undefined) {
      if (!/^\d+$/.test(query.cursor)) {
        throw new NovaError('E_VALIDATION_FAILED', 'candidates cursor is malformed');
      }
      after = Number(query.cursor);
    }
    const all = this.#scanCandidates(tenant).filter((record) => record.ordinal > after);
    const page = all.slice(0, limit);
    const last = page.at(-1);
    const nextCursor = all.length > limit && last !== undefined ? String(last.ordinal) : null;
    return { candidates: page.map(candidateSummary), nextCursor };
  }

  getCandidate(tenant: string, candidateId: string): CandidateDetail {
    this.#ensureEnabled();
    const item = this.#requireCandidateItem(tenant, candidateId);
    return candidateDetail(item.value as unknown as CandidateRecord);
  }

  review(tenant: string, principal: string, candidateId: string, body: unknown): ReviewResult {
    this.#ensureEnabled();
    const request = parseReviewRequest(body, principal);
    const item = this.#requireCandidateItem(tenant, candidateId);
    return this.#applyReview(tenant, item, request);
  }

  #applyReview(tenant: string, item: StoredItem, request: ReviewRequest): ReviewResult {
    const existing = item.value as unknown as CandidateRecord;
    const candidateId = existing.candidateId;
    const records = this.#scanCandidates(tenant);
    const approvedCount = records.filter((record) => record.state === 'APPROVED').length;
    const nextOrdinal = records.reduce((max, record) => Math.max(max, record.ordinal), 0) + 1;
    const outcome = decideReview(existing, request, { tenant, approvedCount, nextOrdinal });
    try {
      if (request.decision === 'edit') {
        const created = outcome.writes[0]!;
        this.#engine.batchWrite(
          CANDIDATE_TABLE,
          {
            mutations: outcome.writes.map((record) => ({
              op: 'PUT' as const,
              key: { partitionKey: record.candidateId },
              value: record as unknown as JsonValue,
            })),
            conditions: [
              { key: { partitionKey: existing.candidateId }, kind: 'VERSION_EQ', version: item.version },
              { key: { partitionKey: created.candidateId }, kind: 'NOT_EXISTS' },
            ],
          },
          undefined,
          tenant,
        );
      } else {
        const updated = outcome.writes[0]!;
        this.#engine.putItem(
          CANDIDATE_TABLE,
          { partitionKey: updated.candidateId },
          updated as unknown as JsonValue,
          { ifMatch: item.version, tenant },
        );
      }
    } catch (error) {
      if (
        error instanceof NovaError &&
        (error.code === 'E_CONDITIONAL_CHECK_FAILED' || error.code === 'E_PRECONDITION_FAILED')
      ) {
        throw new NovaError('E_HITL_ILLEGAL_TRANSITION', `candidate ${candidateId} changed concurrently`, {
          candidateId,
        });
      }
      throw error;
    }
    return outcome.result;
  }

  candidateStream(tenant: string, candidateId: string): string {
    this.#ensureEnabled();
    const item = this.#requireCandidateItem(tenant, candidateId);
    return formatAgUiStream(candidateStreamEvents(item.value as unknown as CandidateRecord));
  }

  /**
   * Resume one pending review interrupt of a learning run and return the dense
   * AG-UI SSE frames that resolve it. Unknown runs or interrupts fail closed
   * with `E_INTERRUPT_UNKNOWN`; the decision is applied through the same
   * review state machine as the review route.
   */
  resume(tenant: string, principal: string, runId: string, body: unknown): string {
    this.#ensureEnabled();
    const request = parseResumeRequest(body, principal);
    const candidateId = runId.startsWith('learn-') ? runId.slice('learn-'.length) : '';
    const item =
      candidateId.length === 0 || !this.#candidateTableExists(tenant)
        ? null
        : this.#engine.getItem(CANDIDATE_TABLE, { partitionKey: candidateId }, tenant);
    if (item === null || request.interruptId !== candidateInterruptId(candidateId)) {
      throw new NovaError('E_INTERRUPT_UNKNOWN', `interrupt ${request.interruptId} on run ${runId} is unknown`, {
        runId,
        interruptId: request.interruptId,
      });
    }
    const result = this.#applyReview(tenant, item, request);
    return formatAgUiStream(
      resumeStreamEvents(runId, candidateId, request.interruptId, request.decision, result),
    );
  }
}

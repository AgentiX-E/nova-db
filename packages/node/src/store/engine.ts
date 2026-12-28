import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type {
  AnalyticsPolicy,
  AuditChainPosition,
  AuditEntry,
  BatchMutation,
  BatchWriteResult,
  BindingRecord,
  BindingSelector,
  ItemKey,
  JobKind,
  JobRecord,
  JobState,
  JsonValue,
  KeySchema,
  ManifestRecord,
  OntologyRecord,
  QuotaLimits,
  QuotaScopeRecord,
  RoleRecord,
  StoredItem,
  SupportGrantRecord,
  TableArchiveConfig,
  TableDefinition,
  TableSummary,
  TenantCeiling,
  TenantRecord,
  TenantState,
  TransactionResult,
  ViewRecord,
  ViewUsage,
  WriteCondition,
} from '@agentix-e/novadb-specs';
import { createMonotonicClock } from '@agentix-e/db-node/core';
import { canonicalJson, mergePatch, isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';
import {
  isObjectStoreBackendName,
  parseObjectStoreLocation,
  validateStorageTierBackendPriority,
} from '../http/storage-registry.ts';
import { type Mutation, type WalRecord, WalWriter, readWalFile } from './wal.ts';
import { normalizeView } from './view.ts';
import { tableManifest } from './manifest.ts';
import {
  collectQueryDatasetReferences,
  collectQueryServiceSeeds,
  collectUpdateDatasetReferences,
  executeQuery,
  inspectQueryServices,
  probeQueryServices,
  type QueryDatasetReference,
  type QueryEnvironment,
  type QueryExecuteOptions,
  type QueryExecution,
  type ServiceEndpointBinding,
} from './query.ts';
import type {
  SparqlDatasetSelection,
  SparqlRemoteSlice,
  SparqlServiceRequest,
  SparqlServiceSeed,
} from '../ontology/index.ts';
import {
  applySparqlUpdate,
  collectSparqlUpdateLoads,
  evaluateOwlDirectResult,
  collectSparqlUpdateServices,
  normalizeTriples,
  ontologyDatasetDigest,
  ontologyDigest,
  parseNTriples,
  parseStoredNamedGraphs,
  parseStoredTriples,
  serializeTriple,
  serviceSliceKey,
  type ProjectionOntologyRecord,
  type RdfTriple,
  type SparqlLoadedDocument,
  type SparqlLoadResult,
  type SparqlUpdateOptions,
} from '../ontology/index.ts';
import { parseRdfXml, parseTrig, parseTurtle } from '../ontology/index.ts';
import {
  DELEGABLE_OPERATIONS,
  RESERVED_ROLES,
  canonicalBindingId,
  isPlatformPrincipal,
  makeAuditEntry,
  normalizeQuotaScope,
  parseBindingBody,
  parseGrantBody,
  parsePrincipal,
  parseQuotaLimits,
  parseRoleBody,
  parseRoleId,
  parseTenantCreate,
  parseTenantPatch,
  supportGrantId,
  transitionTenant,
  validateDelegableOperations,
} from './tenancy.ts';

const NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const FIELD_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_KEY_LENGTH = 1024;
const BILLING_MODES: readonly string[] = ['PROVISIONED', 'PAY_PER_REQUEST'];

/** Maximum number of per-table change records retained for derived cache catch-up. */
export const TABLE_CHANGE_LOG_LIMIT = 4096;

/** Rule set reserved for graphs written through the Graph Store protocol. */
export const GRAPH_STORE_RULE_SET_ID = 'graphstore';
/** Upper bound on fixed-point discovery rounds for update-time variable SERVICE endpoints. */
export const MAX_UPDATE_SERVICE_DISCOVERY_ROUNDS = 8;

/** Edit applied to one Graph Store target graph. */
export type GraphStoreGraphEdit =
  | { readonly kind: 'replace'; readonly triples: readonly RdfTriple[] }
  | { readonly kind: 'merge'; readonly triples: readonly RdfTriple[] }
  | { readonly kind: 'delete' }
  | { readonly kind: 'insert'; readonly triples: readonly RdfTriple[] }
  | { readonly kind: 'remove'; readonly triples: readonly RdfTriple[] };

/** Committed Graph Store write result exposed to protocol callers. */
export interface GraphStoreWriteResult {
  readonly ruleSetId: string;
  readonly graph: string | null;
  readonly tripleCount: number;
}

/** One target graph and edit in a multi-graph Graph Store request. */
export interface GraphStoreEdit {
  readonly graph: string | null;
  readonly edit: GraphStoreGraphEdit;
}

/** Committed triple count of one edited graph in a multi-graph request. */
export interface GraphStoreGraphWriteCount {
  readonly graph: string | null;
  readonly tripleCount: number;
}

/** Committed multi-graph Graph Store write result exposed to protocol callers. */
export interface GraphStoreMultiWriteResult {
  readonly ruleSetId: string;
  readonly graphs: readonly GraphStoreGraphWriteCount[];
}

/** Committed SPARQL Update result exposed to protocol callers. */
export interface OntologyUpdateResult {
  readonly ruleSetId: string;
  readonly operations: readonly string[];
  readonly defaultTriples: number;
  readonly namedGraphs: number;
}

/** Options accepted by {@link Engine.applyOntologyUpdate}. */
export interface OntologyUpdateOptions {
  readonly using?: SparqlUpdateOptions['using'];
  /** Resolves one LOAD document IRI into its graph or dataset payload. */
  readonly load?: (iri: string) => Promise<SparqlLoadedDocument>;
  /**
   * Pre-fetched USING / USING NAMED graphs keyed by graph IRI. Evaluation-only:
   * local named graphs take precedence and these graphs are never committed.
   */
  readonly usingGraphs?: SparqlUpdateOptions['usingGraphs'];
  /** Pre-fetched SERVICE slices keyed by slice key (constant and bound variable endpoints). */
  readonly remote?: SparqlUpdateOptions['remote'];
  /**
   * Fetches slices for dynamic `SERVICE ?var` endpoints discovered while
   * probing the update program. Each call receives concrete per-slice requests
   * whose key is `serviceSliceKey(requestKey, endpointIri)` and whose endpoint
   * is bound, and returns slices keyed by those slice keys. Discovery repeats
   * from the current dataset until no new endpoint appears or the round limit
   * (`MAX_UPDATE_SERVICE_DISCOVERY_ROUNDS`) is reached; the final evaluation
   * runs once against the committed snapshot with the combined slice map.
   */
  readonly resolveServices?: (
    requests: readonly SparqlServiceRequest[],
  ) => Promise<ReadonlyMap<string, SparqlRemoteSlice>>;
  /** Entailment regime applied to every WHERE group of the update program. */
  readonly entailment?: SparqlUpdateOptions['entailment'];
}

const TRIPLE_KEY_SEPARATOR = '\u0000';

/**
 * One per-table change between consecutive revisions. A row inserted into a
 * previously absent key reports its value so derived indexes can append it;
 * every other mutation only reports that the table must be re-read.
 */
export type TableChange =
  | {
      readonly revision: number;
      readonly kind: 'insert';
      readonly key: ItemKey;
      readonly value: JsonValue;
    }
  | { readonly revision: number; readonly kind: 'invalidate' };

interface TableChangeLog {
  base: number;
  readonly entries: TableChange[];
}
const CONSISTENCY_LEVELS: readonly string[] = ['EVENTUAL', 'STRONG', 'READ_YOUR_WRITES'];
const JOB_KINDS: readonly JobKind[] = [
  'CREATE_TABLE',
  'CREATE_INDEX',
  'DROP_INDEX',
  'ANALYTICS_BACKFILL',
  'ARCHIVE_UNIT',
  'COMPACT',
  'RESHARD',
  'PURGE',
  'ONTOLOGY_LOAD',
  'CLOSURE_REBUILD',
  'READ_BARRIER',
  'CROSS_GROUP_TX',
  'SHUTDOWN',
];
const JOB_STATES: readonly JobState[] = [
  'QUEUED',
  'RUNNING',
  'CREATING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
];
const LIFECYCLE_FIELDS: readonly string[] = [
  'tierAfterSeconds',
  'archiveRetentionSeconds',
  'hotOnly',
  'complianceDelete',
  'sidecarEnabled',
];

export interface EngineLimits {
  readonly maxItemBytes: number;
  readonly maxBatchItems: number;
  readonly defaultPageSize: number;
  readonly maxPageSize: number;
}

export interface EngineOptions {
  readonly dataDir: string;
  readonly fsync: boolean;
  readonly limits: EngineLimits;
}

/** Options of an in-memory replica state machine driven by a consensus log. */
export interface EngineReplicaOptions {
  readonly limits: EngineLimits;
  readonly epoch?: string;
}

/** Options of a leader-side staging planner that captures committed records. */
export interface EngineStagingOptions {
  readonly limits: EngineLimits;
  readonly epoch?: string;
}

/** Deterministic outcome of applying one committed record to a replica. */
export interface EngineCommittedOutcome {
  readonly duplicate: boolean;
  readonly applied: number;
  readonly result: unknown;
}

export interface EngineReplicaTableEntry {
  readonly id: string;
  readonly item: StoredItem | null;
  readonly version: number;
  readonly lsn: number;
}

export interface EngineReplicaTable {
  readonly tenant: string;
  readonly definition: TableDefinition;
  readonly entries: readonly EngineReplicaTableEntry[];
}

export interface EngineReplicaTenant {
  readonly record: TenantRecord;
  readonly admins: readonly string[];
  readonly roles: readonly RoleRecord[];
  readonly bindings: readonly BindingRecord[];
  readonly quotas: readonly QuotaScopeRecord[];
}

/**
 * Complete deterministic serialization of the engine data plane (tables,
 * items, views, jobs, tenancy, audit, manifests, ontologies, usage and the
 * idempotency ledger). Consensus group snapshots embed this document so a
 * restored replica rebuilds the same table/item/view/tenancy state from the
 * shared commit chain.
 */
export interface EngineReplicaSnapshot {
  readonly formatVersion: 1;
  readonly lsn: number;
  readonly governanceEpoch: number;
  readonly tables: readonly EngineReplicaTable[];
  readonly views: readonly { readonly tenant: string; readonly view: ViewRecord }[];
  readonly jobs: readonly JobRecord[];
  readonly tenants: readonly EngineReplicaTenant[];
  readonly grants: readonly SupportGrantRecord[];
  readonly audit: readonly { readonly writer: string; readonly entries: readonly AuditEntry[] }[];
  readonly manifests: readonly { readonly tenant: string; readonly manifest: ManifestRecord }[];
  readonly ontologies: readonly { readonly tenant: string; readonly record: OntologyRecord }[];
  readonly usage: readonly { readonly tenant: string; readonly rows: number; readonly bytes: number }[];
  readonly idempotency: readonly {
    readonly id: string;
    readonly digest: string;
    readonly result: unknown;
    readonly applied: number;
  }[];
}

/** Append-only log abstraction satisfied by the WAL writer and staged capture. */
interface EngineLog {
  append(record: WalRecord): void;
  close(): void;
}

interface StagedCapture {
  readonly records: WalRecord[];
}

const REPLICA_EPOCH = 'replicated';

function snapshotObject(value: unknown, what: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new Error(`engine replica snapshot ${what} must be an object`);
  }
  return value;
}

function snapshotArray(value: unknown, what: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`engine replica snapshot ${what} must be an array`);
  }
  return value;
}

function snapshotString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`engine replica snapshot ${what} must be a non-empty string`);
  }
  return value;
}

function snapshotInteger(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`engine replica snapshot ${what} must be a non-negative integer`);
  }
  return value;
}

function snapshotRecords(value: unknown, what: string): readonly Record<string, unknown>[] {
  return snapshotArray(value, what).map((raw, index) => snapshotObject(raw, `${what}[${index}]`));
}

/** Validate a serialized engine replica snapshot before restoring it. */
export function decodeReplicaSnapshot(value: unknown): EngineReplicaSnapshot {
  const root = snapshotObject(value, 'root');
  if (root.formatVersion !== 1) {
    throw new Error('engine replica snapshot formatVersion must be 1');
  }
  const tables = snapshotArray(root.tables, 'tables').map((rawTable, tableIndex): EngineReplicaTable => {
    const table = snapshotObject(rawTable, `tables[${tableIndex}]`);
    const entries = snapshotArray(table.entries, `tables[${tableIndex}].entries`).map(
      (rawEntry, entryIndex): EngineReplicaTableEntry => {
        const entry = snapshotObject(rawEntry, `tables[${tableIndex}].entries[${entryIndex}]`);
        const item =
          entry.item === null
            ? null
            : (snapshotObject(
                entry.item,
                `tables[${tableIndex}].entries[${entryIndex}].item`,
              ) as unknown as StoredItem);
        return {
          id: snapshotString(entry.id, `tables[${tableIndex}].entries[${entryIndex}].id`),
          item,
          version: snapshotInteger(entry.version, `tables[${tableIndex}].entries[${entryIndex}].version`),
          lsn: snapshotInteger(entry.lsn, `tables[${tableIndex}].entries[${entryIndex}].lsn`),
        };
      },
    );
    return {
      tenant: snapshotString(table.tenant, `tables[${tableIndex}].tenant`),
      definition: snapshotObject(table.definition, `tables[${tableIndex}].definition`) as unknown as TableDefinition,
      entries,
    };
  });
  const views = snapshotRecords(root.views, 'views').map((raw, index) => ({
    tenant: snapshotString(raw.tenant, `views[${index}].tenant`),
    view: snapshotObject(raw.view, `views[${index}].view`) as unknown as ViewRecord,
  }));
  const jobs = snapshotRecords(root.jobs, 'jobs') as unknown as readonly JobRecord[];
  const tenants = snapshotRecords(root.tenants, 'tenants').map((raw, index): EngineReplicaTenant => ({
    record: snapshotObject(raw.record, `tenants[${index}].record`) as unknown as TenantRecord,
    admins: snapshotArray(raw.admins, `tenants[${index}].admins`).map((admin, adminIndex) =>
      snapshotString(admin, `tenants[${index}].admins[${adminIndex}]`),
    ),
    roles: snapshotRecords(raw.roles, `tenants[${index}].roles`) as unknown as readonly RoleRecord[],
    bindings: snapshotRecords(raw.bindings, `tenants[${index}].bindings`) as unknown as readonly BindingRecord[],
    quotas: snapshotRecords(raw.quotas, `tenants[${index}].quotas`) as unknown as readonly QuotaScopeRecord[],
  }));
  const grants = snapshotRecords(root.grants, 'grants') as unknown as readonly SupportGrantRecord[];
  const audit = snapshotRecords(root.audit, 'audit').map((raw, index) => ({
    writer: snapshotString(raw.writer, `audit[${index}].writer`),
    entries: snapshotRecords(raw.entries, `audit[${index}].entries`) as unknown as readonly AuditEntry[],
  }));
  const manifests = snapshotRecords(root.manifests, 'manifests').map((raw, index) => ({
    tenant: snapshotString(raw.tenant, `manifests[${index}].tenant`),
    manifest: snapshotObject(raw.manifest, `manifests[${index}].manifest`) as unknown as ManifestRecord,
  }));
  const ontologies = snapshotRecords(root.ontologies, 'ontologies').map((raw, index) => ({
    tenant: snapshotString(raw.tenant, `ontologies[${index}].tenant`),
    record: snapshotObject(raw.record, `ontologies[${index}].record`) as unknown as OntologyRecord,
  }));
  const usage = snapshotRecords(root.usage, 'usage').map((raw, index) => ({
    tenant: snapshotString(raw.tenant, `usage[${index}].tenant`),
    rows: snapshotInteger(raw.rows, `usage[${index}].rows`),
    bytes: snapshotInteger(raw.bytes, `usage[${index}].bytes`),
  }));
  const idempotency = snapshotRecords(root.idempotency, 'idempotency').map((raw, index) => ({
    id: snapshotString(raw.id, `idempotency[${index}].id`),
    digest: snapshotString(raw.digest, `idempotency[${index}].digest`),
    result: raw.result,
    applied: snapshotInteger(raw.applied, `idempotency[${index}].applied`),
  }));
  return {
    formatVersion: 1,
    lsn: snapshotInteger(root.lsn, 'lsn'),
    governanceEpoch: snapshotInteger(root.governanceEpoch, 'governanceEpoch'),
    tables,
    views,
    jobs,
    tenants,
    grants,
    audit,
    manifests,
    ontologies,
    usage,
    idempotency,
  };
}

export interface IdempotencyContext {
  readonly scope: string;
  readonly key: string;
  readonly digest: string;
}

export interface OperationResult<T> {
  readonly result: T;
  readonly applied: number;
  readonly duplicate: boolean;
}

export interface CreateTableInput {
  readonly tableName: string;
  readonly key: KeySchema;
  readonly indexes?: readonly string[];
  readonly analyticsPolicy?: { readonly sql?: string; readonly cypher?: string };
  readonly billingMode?: string;
  readonly rcu?: number;
  readonly wcu?: number;
  readonly lifecycleRule?: Readonly<Record<string, unknown>>;
}

/** Backfill range accepted by PATCH /tables/{table} and ANALYTICS_BACKFILL jobs. */
export interface BackfillRange {
  readonly fromLsn?: number;
  readonly toLsn?: number;
}

export interface UpdateTableInput {
  readonly analyticsPolicy?: Readonly<Record<string, unknown>>;
  readonly indexes?: readonly string[];
  readonly lifecycleRule?: Readonly<Record<string, unknown>> | null;
  readonly archive?: Readonly<Record<string, unknown>> | null;
  readonly backfill?: boolean | BackfillRange;
  readonly waitFor?: boolean;
}

export interface UpdateTableOutcome {
  readonly table: TableDefinition;
  readonly job?: JobRecord;
}

export interface JobListQuery {
  readonly state?: string;
  readonly kind?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface PutOptions {
  readonly ifMatch?: number;
  readonly ifNoneMatch?: boolean;
  readonly idem?: IdempotencyContext;
  readonly tenant?: string;
}

export interface MutationOptions {
  readonly ifMatch?: number;
  readonly idem?: IdempotencyContext;
  readonly tenant?: string;
}

export interface BatchWriteInput {
  readonly mutations: readonly BatchMutation[];
  readonly conditions?: readonly WriteCondition[];
}

export interface ScanQuery {
  readonly partitionValue?: string;
  readonly sortFrom?: string;
  readonly sortTo?: string;
  readonly order?: 'asc' | 'desc';
  readonly cursor?: string;
  readonly limit?: number;
}

export interface ScanOutcome {
  readonly rows: readonly StoredItem[];
  readonly nextCursor: string | null;
  readonly applied: number;
}

export interface TableDiagnostics {
  readonly tableName: string;
  readonly lsn: number;
  readonly itemCount: number;
  readonly liveItemCount: number;
  readonly tombstoneCount: number;
  readonly walBytes: number;
  readonly epoch: string;
}

interface Entry {
  readonly item: StoredItem | null;
  readonly version: number;
  readonly lsn: number;
}

interface TableState {
  readonly tenant: string;
  readonly definition: TableDefinition;
  readonly entries: Map<string, Entry>;
}

interface StoredView {
  readonly tenant: string;
  readonly view: ViewRecord;
}

interface StoredOntology {
  readonly tenant: string;
  readonly record: OntologyRecord;
  readonly triples: readonly RdfTriple[];
  readonly namedGraphs: ReadonlyMap<string, readonly RdfTriple[]>;
}

interface StoredManifest {
  readonly tenant: string;
  readonly manifest: ManifestRecord;
}

interface TenantUsage {
  rows: number;
  bytes: number;
}

interface TenantCell {
  readonly record: TenantRecord;
  readonly admins: Set<string>;
  readonly roles: Map<string, RoleRecord>;
  readonly bindings: Map<string, BindingRecord>;
  readonly quotas: Map<string, QuotaScopeRecord>;
}

const BLOCKED_TENANT_STATES: Readonly<Record<TenantState, 'E_TENANT_TOMBSTONED' | 'E_TENANT_SUSPENDED' | null>> = {
  ACTIVE: null,
  SUSPENDED: 'E_TENANT_SUSPENDED',
  ARCHIVING: 'E_TENANT_SUSPENDED',
  DELETED: 'E_TENANT_TOMBSTONED',
};

function reservedRoles(): Map<string, RoleRecord> {
  const roles = new Map<string, RoleRecord>();
  for (const [roleId, operations] of Object.entries(RESERVED_ROLES)) {
    roles.set(roleId, { roleId, operations, attributes: {}, reserved: true, epoch: 0 });
  }
  return roles;
}

/** Result of a tenant administration mutation: governance epoch and duplicate flag. */
export interface TenantMutationResult {
  readonly results: Readonly<Record<string, unknown>>;
  readonly epoch: number;
  readonly duplicate: boolean;
}

export interface ManifestPage {
  readonly manifests: readonly ManifestRecord[];
  readonly nextCursor: string | null;
}

interface PreparedTable {
  readonly name: string;
  readonly key: KeySchema;
  readonly indexes: readonly string[];
  readonly analyticsPolicy: AnalyticsPolicy;
  readonly billingMode: string | undefined;
  readonly rcu: number | undefined;
  readonly wcu: number | undefined;
  readonly lifecycleRule: Readonly<Record<string, boolean | number>> | undefined;
  readonly archive: TableArchiveConfig | undefined;
}

interface IdempotencyEntry {
  readonly digest: string;
  readonly result: unknown;
  readonly applied: number;
}

interface MetaFile {
  readonly formatVersion: number;
  readonly epoch: string;
}

function encodeItemId(key: ItemKey): string {
  return JSON.stringify([key.partitionKey, key.sortKey ?? null]);
}

function tenantKey(tenant: string, name: string): string {
  return `${tenant}\u0000${name}`;
}

function valueBytes(value: JsonValue): number {
  return Buffer.byteLength(canonicalJson(value), 'utf8');
}

function compareKeys(a: ItemKey, b: ItemKey): number {
  if (a.partitionKey !== b.partitionKey) {
    return a.partitionKey < b.partitionKey ? -1 : 1;
  }
  const as = a.sortKey;
  const bs = b.sortKey;
  if (as === bs) return 0;
  if (as === undefined) return -1;
  if (bs === undefined) return 1;
  return as < bs ? -1 : 1;
}

function validateJsonValue(value: unknown, path: string): asserts value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new NovaError('E_VALIDATION_FAILED', `${path} must be a finite number`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => validateJsonValue(item, `${path}[${index}]`));
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (child === undefined) {
        throw new NovaError('E_VALIDATION_FAILED', `${path}.${key} must not be undefined`);
      }
      validateJsonValue(child, `${path}.${key}`);
    }
    return;
  }
  throw new NovaError('E_VALIDATION_FAILED', `${path} is not a JSON value`);
}

function encodeCursor(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string, what: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!isPlainObject(parsed) || parsed.v !== 1) {
      throw new Error('bad cursor shape');
    }
    return parsed;
  } catch {
    throw new NovaError('E_VALIDATION_FAILED', `${what} cursor is malformed`);
  }
}

/**
 * Single-node authoritative engine. Every mutation is appended to the WAL as a
 * checksummed frame before it is applied to memory, and replay is strict:
 * a corrupt frame aborts open instead of silently skipping data.
 */
export class Engine {
  readonly #dataDir: string;
  readonly #wal: EngineLog | null;
  readonly #walFile: string | null;
  readonly #staged: StagedCapture | null;
  readonly #limits: EngineLimits;
  readonly #tables = new Map<string, TableState>();
  readonly #tableRevisions = new Map<string, number>();
  readonly #tableChanges = new Map<string, TableChangeLog>();
  readonly #views = new Map<string, StoredView>();
  readonly #jobs = new Map<string, JobRecord>();
  readonly #tenants = new Map<string, TenantCell>();
  readonly #grants = new Map<string, SupportGrantRecord>();
  readonly #audit = new Map<string, AuditEntry[]>();
  readonly #manifests = new Map<string, StoredManifest>();
  readonly #ontologies = new Map<string, StoredOntology>();
  readonly #usage = new Map<string, TenantUsage>();
  readonly #inflight = new Map<string, number>();
  readonly #idempotency = new Map<string, IdempotencyEntry>();
  readonly #clock = createMonotonicClock();
  readonly #epoch: string;
  #lsn = 0;
  #governanceEpoch = 0;

  private constructor(
    options: EngineOptions,
    epoch: string,
    wal: EngineLog | null,
    walFile: string | null,
    records: readonly WalRecord[],
    staged: StagedCapture | null,
  ) {
    this.#dataDir = options.dataDir;
    this.#limits = options.limits;
    this.#epoch = epoch;
    this.#wal = wal;
    this.#walFile = walFile;
    this.#staged = staged;
    for (const record of records) {
      this.#replay(record);
    }
  }

  static open(options: EngineOptions): Engine {
    mkdirSync(options.dataDir, { recursive: true });
    const metaPath = join(options.dataDir, 'meta.json');
    let meta: MetaFile;
    if (existsSync(metaPath)) {
      const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<MetaFile>;
      if (parsed.formatVersion !== 1 || typeof parsed.epoch !== 'string' || parsed.epoch.length === 0) {
        throw new Error('meta.json is invalid');
      }
      meta = { formatVersion: 1, epoch: parsed.epoch };
    } else {
      meta = { formatVersion: 1, epoch: randomUUID() };
      writeFileSync(metaPath, `${JSON.stringify(meta)}\n`, 'utf8');
    }
    const walPath = join(options.dataDir, 'wal.log');
    const records = readWalFile(walPath);
    const wal = new WalWriter(walPath, options.fsync);
    return new Engine(options, meta.epoch, wal, walPath, records, null);
  }

  /**
   * Create an in-memory replica state machine. It never writes a local WAL:
   * state advances only through {@link applyCommitted} for records committed
   * on the shared consensus log, and its snapshot embeds the whole table,
   * item, view and tenancy data plane.
   */
  static openReplica(options: EngineReplicaOptions): Engine {
    return new Engine(
      { dataDir: '', fsync: false, limits: options.limits },
      options.epoch ?? REPLICA_EPOCH,
      null,
      null,
      [],
      null,
    );
  }

  /**
   * Create a leader-side staging planner. Commits apply to memory exactly as
   * on a single node but append their record to a capture buffer instead of a
   * WAL file, so the cluster gateway can propose that record to the consensus
   * log. Any failed proposal discards and re-restores the planner from the
   * authoritative replica state.
   */
  static openStaging(options: EngineStagingOptions): Engine {
    const staged: StagedCapture = { records: [] };
    const log: EngineLog = {
      append: (record) => {
        staged.records.push(record);
      },
      close: () => undefined,
    };
    return new Engine(
      { dataDir: '', fsync: false, limits: options.limits },
      options.epoch ?? REPLICA_EPOCH,
      log,
      null,
      [],
      staged,
    );
  }

  get lsn(): number {
    return this.#lsn;
  }

  get epoch(): string {
    return this.#epoch;
  }

  get dataDir(): string {
    return this.#dataDir;
  }

  get tableCount(): number {
    return this.#tables.size;
  }

  get viewCount(): number {
    return this.#views.size;
  }

  get jobCount(): number {
    return this.#jobs.size;
  }

  get tenantCount(): number {
    return this.#tenants.size;
  }

  get manifestCount(): number {
    return this.#manifests.size;
  }

  get governanceEpoch(): number {
    return this.#governanceEpoch;
  }

  get walBytes(): number {
    return this.#walFile === null ? 0 : statSync(this.#walFile).size;
  }

  close(): void {
    this.#wal?.close();
  }

  /**
   * Apply one record committed on the shared consensus log to this replica.
   * The record epoch and lsn contiguity are validated so every replica holds
   * the same state machine prefix. Re-applying a record whose idempotency key
   * is already recorded returns the stored outcome without mutating state.
   */
  applyCommitted(record: WalRecord): EngineCommittedOutcome {
    if (record.epoch !== this.#epoch) {
      throw new Error(`replica record epoch ${record.epoch} does not match replica epoch ${this.#epoch}`);
    }
    if (record.lsn !== this.#lsn + 1) {
      throw new Error(`replica record lsn ${record.lsn} is not contiguous after ${this.#lsn}`);
    }
    const idem = record.idempotency;
    if (idem !== undefined) {
      const id = this.#idemId(idem);
      const existing = this.#idempotency.get(id);
      if (existing !== undefined) {
        if (existing.digest !== idem.digest) {
          throw new Error(`replica record idempotency key ${idem.key} conflicts with its recorded entry`);
        }
        this.#lsn = record.lsn;
        return { duplicate: true, applied: existing.applied, result: existing.result };
      }
    }
    for (const mutation of record.mutations) {
      this.#applyMutation(mutation, record.lsn);
    }
    this.#lsn = record.lsn;
    if (idem !== undefined) {
      this.#idempotency.set(this.#idemId(idem), {
        digest: idem.digest,
        result: idem.result,
        applied: record.lsn,
      });
    }
    return { duplicate: false, applied: record.lsn, result: idem?.result ?? null };
  }

  /**
   * Take the records captured by a staging planner since the last call. A
   * write that needed no commit (for example deleting an absent item without
   * an idempotency key) returns an empty list.
   */
  takeStagedRecords(): readonly WalRecord[] {
    if (this.#staged === null) {
      throw new NovaError('E_INTERNAL', 'engine is not a staging planner');
    }
    return this.#staged.records.splice(0, this.#staged.records.length);
  }

  /** Export the complete deterministic data plane for snapshots and tests. */
  exportReplicaSnapshot(): EngineReplicaSnapshot {
    return {
      formatVersion: 1,
      lsn: this.#lsn,
      governanceEpoch: this.#governanceEpoch,
      tables: [...this.#tables.values()].map((state) => ({
        tenant: state.tenant,
        definition: state.definition,
        entries: [...state.entries.entries()].map(([id, entry]) => ({
          id,
          item: entry.item,
          version: entry.version,
          lsn: entry.lsn,
        })),
      })),
      views: [...this.#views.values()].map((stored) => ({ tenant: stored.tenant, view: stored.view })),
      jobs: [...this.#jobs.values()],
      tenants: [...this.#tenants.values()].map((cell) => ({
        record: cell.record,
        admins: [...cell.admins],
        roles: [...cell.roles.values()],
        bindings: [...cell.bindings.values()],
        quotas: [...cell.quotas.values()],
      })),
      grants: [...this.#grants.values()],
      audit: [...this.#audit.entries()].map(([writer, entries]) => ({ writer, entries })),
      manifests: [...this.#manifests.values()].map((stored) => ({
        tenant: stored.tenant,
        manifest: stored.manifest,
      })),
      ontologies: [...this.#ontologies.values()].map((stored) => ({
        tenant: stored.tenant,
        record: stored.record,
      })),
      usage: [...this.#usage.entries()].map(([tenant, usage]) => ({
        tenant,
        rows: usage.rows,
        bytes: usage.bytes,
      })),
      idempotency: [...this.#idempotency.entries()].map(([id, entry]) => ({
        id,
        digest: entry.digest,
        result: entry.result,
        applied: entry.applied,
      })),
    };
  }

  /** Replace this engine state with a validated replica snapshot. */
  restoreReplicaSnapshot(value: unknown): void {
    const snapshot = structuredClone(decodeReplicaSnapshot(value));
    this.#tables.clear();
    for (const table of snapshot.tables) {
      const entries = new Map<string, Entry>();
      for (const entry of table.entries) {
        entries.set(entry.id, { item: entry.item, version: entry.version, lsn: entry.lsn });
      }
      this.#tables.set(tenantKey(table.tenant, table.definition.name), {
        tenant: table.tenant,
        definition: table.definition,
        entries,
      });
    }
    this.#views.clear();
    for (const view of snapshot.views) {
      this.#views.set(tenantKey(view.tenant, view.view.name), { tenant: view.tenant, view: view.view });
    }
    this.#jobs.clear();
    for (const job of snapshot.jobs) this.#jobs.set(job.jobId, job);
    this.#tenants.clear();
    for (const tenant of snapshot.tenants) {
      this.#tenants.set(tenant.record.tenantId, {
        record: tenant.record,
        admins: new Set(tenant.admins),
        roles: new Map(tenant.roles.map((role) => [role.roleId, role])),
        bindings: new Map(tenant.bindings.map((binding) => [binding.bindingId, binding])),
        quotas: new Map(tenant.quotas.map((quota) => [quota.scope, quota])),
      });
    }
    this.#grants.clear();
    for (const grant of snapshot.grants) this.#grants.set(grant.grantId, grant);
    this.#audit.clear();
    for (const chain of snapshot.audit) this.#audit.set(chain.writer, [...chain.entries]);
    this.#manifests.clear();
    for (const manifest of snapshot.manifests) {
      this.#manifests.set(tenantKey(manifest.tenant, manifest.manifest.manifestId), {
        tenant: manifest.tenant,
        manifest: manifest.manifest,
      });
    }
    this.#ontologies.clear();
    for (const ontology of snapshot.ontologies) {
      this.#ontologies.set(tenantKey(ontology.tenant, ontology.record.ruleSetId), {
        tenant: ontology.tenant,
        record: ontology.record,
        triples: parseStoredTriples(ontology.record.triples),
        namedGraphs: parseStoredNamedGraphs(ontology.record.namedGraphs),
      });
    }
    this.#usage.clear();
    for (const usage of snapshot.usage) {
      this.#usage.set(usage.tenant, { rows: usage.rows, bytes: usage.bytes });
    }
    this.#idempotency.clear();
    for (const entry of snapshot.idempotency) {
      this.#idempotency.set(entry.id, {
        digest: entry.digest,
        result: entry.result,
        applied: entry.applied,
      });
    }
    this.#inflight.clear();
    this.#lsn = snapshot.lsn;
    this.#governanceEpoch = snapshot.governanceEpoch;
    if (this.#staged !== null) this.#staged.records.length = 0;
  }

  createTable(
    input: CreateTableInput,
    idem?: IdempotencyContext,
    tenant = 'default',
  ): OperationResult<{ table: TableDefinition }> {
    const prepared = this.#validateCreateTableInput(input);
    return this.#commit(idem, (lsn) => {
      if (this.#tables.has(tenantKey(tenant, prepared.name))) {
        throw new NovaError('E_TABLE_ALREADY_EXISTS', `table ${prepared.name} already exists`);
      }
      const table = this.#tableDefinition(prepared, lsn);
      const manifest = tableManifest(tenant, table, lsn, null, this.#clock.now());
      return {
        mutations: [
          { type: 'CREATE_TABLE', tenant, table },
          { type: 'PUT_MANIFEST', tenant, manifest },
        ],
        result: { table },
      };
    });
  }

  createTableJob(
    input: CreateTableInput,
    tenant: string,
    idem?: IdempotencyContext,
  ): OperationResult<{ job: JobRecord }> {
    const prepared = this.#validateCreateTableInput(input);
    return this.#commit(idem, (lsn) => {
      if (this.#tables.has(tenantKey(tenant, prepared.name))) {
        throw new NovaError('E_TABLE_ALREADY_EXISTS', `table ${prepared.name} already exists`);
      }
      const table = this.#tableDefinition(prepared, lsn);
      const job = this.#jobRecord(
        'CREATE_TABLE',
        tenant,
        lsn,
        { tableName: table.name },
        { table: table.name },
      );
      const manifest = tableManifest(tenant, table, lsn, job.jobId, this.#clock.now());
      return {
        mutations: [
          { type: 'CREATE_TABLE', tenant, table },
          { type: 'PUT_JOB', job },
          { type: 'PUT_MANIFEST', tenant, manifest },
        ],
        result: { job },
      };
    });
  }

  createJob(body: unknown, tenant: string, idem?: IdempotencyContext): OperationResult<{ job: JobRecord }> {
    if (!isPlainObject(body)) {
      throw new NovaError('E_VALIDATION_FAILED', 'request body must be an object');
    }
    const kind = body.kind;
    if (typeof kind !== 'string' || !JOB_KINDS.includes(kind as JobKind)) {
      throw new NovaError('E_VALIDATION_FAILED', `kind must be one of ${JOB_KINDS.join(', ')}`);
    }
    const rest: Record<string, unknown> = { ...body };
    delete rest.kind;
    const waitFor = rest.waitFor;
    if (waitFor !== undefined && typeof waitFor !== 'boolean') {
      throw new NovaError('E_VALIDATION_FAILED', 'waitFor must be a boolean');
    }
    delete rest.waitFor;
    const timeoutMs = rest.timeoutMs;
    if (timeoutMs !== undefined) {
      if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) {
        throw new NovaError('E_VALIDATION_FAILED', 'timeoutMs must be an integer in [1, 600000]');
      }
      delete rest.timeoutMs;
    }
    const priority = rest.priority;
    if (priority !== undefined) {
      if (typeof priority !== 'number' || !Number.isInteger(priority) || priority < 0 || priority > 9) {
        throw new NovaError('E_VALIDATION_FAILED', 'priority must be an integer in [0, 9]');
      }
      delete rest.priority;
    }
    const consistencyLevel = rest.consistencyLevel;
    if (consistencyLevel !== undefined) {
      if (typeof consistencyLevel !== 'string' || !CONSISTENCY_LEVELS.includes(consistencyLevel)) {
        throw new NovaError('E_VALIDATION_FAILED', `consistencyLevel must be one of ${CONSISTENCY_LEVELS.join(', ')}`);
      }
      delete rest.consistencyLevel;
    }
    switch (kind as JobKind) {
      case 'CREATE_TABLE':
        return this.createTableJob(rest as unknown as CreateTableInput, tenant, idem);
      case 'CREATE_INDEX':
      case 'DROP_INDEX':
        return this.#indexJob(kind as 'CREATE_INDEX' | 'DROP_INDEX', rest, tenant, idem);
      case 'ANALYTICS_BACKFILL':
        return this.#backfillJob(rest, tenant, idem);
      case 'ONTOLOGY_LOAD':
        return this.#ontologyLoadJob(rest, tenant, idem);
      default:
        throw new NovaError(
          'E_SEMANTIC_UNSUPPORTED',
          `job kind ${kind} is not available in the single-node core profile`,
          { kind },
        );
    }
  }

  updateTable(
    tableName: string,
    body: unknown,
    tenant: string,
    idem?: IdempotencyContext,
  ): OperationResult<UpdateTableOutcome> {
    if (!isPlainObject(body)) {
      throw new NovaError('E_VALIDATION_FAILED', 'request body must be an object');
    }
    for (const key of Object.keys(body)) {
      if (!['analyticsPolicy', 'indexes', 'lifecycleRule', 'archive', 'backfill', 'waitFor'].includes(key)) {
        throw new NovaError('E_VALIDATION_FAILED', `body.${key} is not a supported field`);
      }
    }
    const waitFor = body.waitFor;
    if (waitFor !== undefined && typeof waitFor !== 'boolean') {
      throw new NovaError('E_VALIDATION_FAILED', 'waitFor must be a boolean');
    }
    const state = this.#requireTable(tableName, tenant);
    const existing = state.definition;
    let analyticsPolicy = existing.analyticsPolicy;
    let indexes = existing.indexes;
    let lifecycleRule = existing.lifecycleRule;
    let archive = existing.archive;
    let changed = false;
    if (body.analyticsPolicy !== undefined) {
      const next = this.#mergeAnalyticsPolicy(existing.analyticsPolicy, body.analyticsPolicy);
      if (next.sql !== existing.analyticsPolicy.sql || next.cypher !== existing.analyticsPolicy.cypher) {
        analyticsPolicy = next;
        changed = true;
      }
    }
    if (body.indexes !== undefined) {
      const next = this.#validateIndexes(body.indexes);
      if (next.length !== existing.indexes.length || next.some((name, i) => name !== existing.indexes[i])) {
        indexes = next;
        changed = true;
      }
    }
    if (body.lifecycleRule !== undefined) {
      const next = body.lifecycleRule === null ? undefined : this.#normalizeLifecycleRule(body.lifecycleRule);
      if (canonicalJson(next) !== canonicalJson(lifecycleRule)) {
        lifecycleRule = next;
        changed = true;
      }
    }
    if (body.archive !== undefined) {
      const next = body.archive === null ? undefined : this.#normalizeTableArchive(body.archive);
      if (canonicalJson(next) !== canonicalJson(archive)) {
        archive = next;
        changed = true;
      }
    }
    const backfill = this.#parseBackfill(body.backfill, this.#lsn + 1);
    if (!changed && backfill === undefined) {
      throw new NovaError('E_VALIDATION_FAILED', 'PATCH must change a policy field or request a backfill');
    }
    const table = this.#tableDefinition(
      {
        name: existing.name,
        key: existing.key,
        indexes,
        analyticsPolicy,
        billingMode: existing.billingMode,
        rcu: existing.rcu,
        wcu: existing.wcu,
        lifecycleRule,
        archive,
      },
      existing.createdAtLsn,
    );
    return this.#commit<UpdateTableOutcome>(idem, (lsn) => {
      const mutations: Mutation[] = [];
      if (changed) {
        mutations.push({ type: 'UPDATE_TABLE', tenant, table });
      }
      if (backfill === undefined) {
        if (changed) {
          mutations.push({
            type: 'PUT_MANIFEST',
            tenant,
            manifest: tableManifest(tenant, table, lsn, null, this.#clock.now()),
          });
        }
        const result: UpdateTableOutcome = { table };
        return { mutations, result };
      }
      const counts = this.#countItemsInRange(state, backfill.fromLsn, backfill.toLsn);
      const job = this.#jobRecord(
        'ANALYTICS_BACKFILL',
        tenant,
        lsn,
        { tableName, fromLsn: backfill.fromLsn, toLsn: backfill.toLsn },
        { table: tableName, scanned: counts.scanned, matched: counts.matched, fromLsn: backfill.fromLsn, toLsn: backfill.toLsn },
      );
      mutations.push({ type: 'PUT_JOB', job });
      if (changed) {
        mutations.push({
          type: 'PUT_MANIFEST',
          tenant,
          manifest: tableManifest(tenant, table, lsn, job.jobId, this.#clock.now()),
        });
      }
      const result: UpdateTableOutcome = { table, job };
      return { mutations, result };
    });
  }

  listJobs(
    query: JobListQuery = {},
    tenant = 'default',
  ): { jobs: readonly JobRecord[]; nextCursor: string | null } {
    if (query.state !== undefined && !JOB_STATES.includes(query.state as JobState)) {
      throw new NovaError('E_VALIDATION_FAILED', `state must be one of ${JOB_STATES.join(', ')}`);
    }
    if (query.kind !== undefined && !JOB_KINDS.includes(query.kind as JobKind)) {
      throw new NovaError('E_VALIDATION_FAILED', `kind must be one of ${JOB_KINDS.join(', ')}`);
    }
    const limit = this.#resolveLimit(query.limit);
    let afterLsn: number | null = null;
    if (query.cursor !== undefined) {
      const parsed = decodeCursor(query.cursor, 'jobs');
      if (parsed.epoch !== this.#epoch) {
        throw new NovaError('E_EPOCH_FENCED', 'jobs cursor belongs to a fenced epoch');
      }
      if (typeof parsed.afterLsn !== 'number') {
        throw new NovaError('E_VALIDATION_FAILED', 'jobs cursor is malformed');
      }
      afterLsn = parsed.afterLsn;
    }
    const filtered = [...this.#jobs.values()].filter(
      (job) =>
        job.tenant === tenant &&
        (query.state === undefined || job.state === query.state) &&
        (query.kind === undefined || job.kind === query.kind) &&
        (afterLsn === null || job.createdAtLsn > afterLsn),
    );
    const page = filtered.slice(0, limit);
    return {
      jobs: page,
      nextCursor:
        filtered.length > limit
          ? encodeCursor({ v: 1, epoch: this.#epoch, afterLsn: filtered[limit - 1]!.createdAtLsn })
          : null,
    };
  }

  getJob(jobId: string, tenant = 'default'): JobRecord {
    const job = this.#jobs.get(jobId);
    if (job === undefined || job.tenant !== tenant) {
      throw new NovaError('E_JOB_NOT_FOUND', `job ${jobId} does not exist`);
    }
    return job;
  }

  cancelJob(jobId: string, tenant = 'default'): never {
    const job = this.getJob(jobId, tenant);
    throw new NovaError('E_JOB_TERMINAL', `job ${jobId} already reached terminal state ${job.state}`, {
      jobId,
      state: job.state,
    });
  }

  query(body: unknown, tenant = 'default', options?: QueryExecuteOptions): QueryExecution {
    return executeQuery(body, this.#queryEnvironment(tenant), options);
  }

  inspectServices(body: unknown, tenant = 'default'): readonly SparqlServiceRequest[] {
    return inspectQueryServices(body, this.#queryEnvironment(tenant));
  }

  /**
   * FROM / FROM NAMED references of a SPARQL query, classified as local named
   * graphs, missing graphs or http(s) resources that must be dereferenced.
   */
  queryDatasetReferences(body: unknown, tenant = 'default'): readonly QueryDatasetReference[] {
    return collectQueryDatasetReferences(body, this.#queryEnvironment(tenant));
  }

  /**
   * Collect the USING / USING NAMED references of one SPARQL Update request
   * for a tenant, classified for local availability and remote dereferencing.
   * A protocol-supplied USING dataset overrides update clauses, so no
   * reference is returned when it is present.
   */
  updateDatasetReferences(
    text: string,
    tenant = 'default',
    protocolUsing: SparqlDatasetSelection | null = null,
  ): readonly QueryDatasetReference[] {
    return collectUpdateDatasetReferences(
      text,
      protocolUsing,
      this.#queryEnvironment(tenant),
    );
  }

  /**
   * SERVICE clauses in the WHERE groups of one SPARQL Update request, in
   * source order. Constant endpoints and variable endpoints are both returned;
   * malformed programs are refused before any network I/O.
   */
  inspectUpdateServices(text: string): readonly SparqlServiceRequest[] {
    return collectSparqlUpdateServices(text);
  }

  /**
   * Left-hand pushdown seeds for constant SERVICE clauses of a federated query,
   * keyed by SERVICE request key. Empty for non-SPARQL requests and queries
   * without constant SERVICE clauses.
   */
  serviceSeeds(
    body: unknown,
    tenant = 'default',
    options?: QueryExecuteOptions,
  ): ReadonlyMap<string, SparqlServiceSeed> {
    return collectQueryServiceSeeds(body, this.#queryEnvironment(tenant), options);
  }

  /** Resolve the endpoint IRIs bound to variable SERVICE clauses in a federated query. */
  probeServices(
    body: unknown,
    tenant = 'default',
    remote?: ReadonlyMap<string, SparqlRemoteSlice>,
    options?: QueryExecuteOptions,
  ): readonly ServiceEndpointBinding[] {
    return probeQueryServices(body, this.#queryEnvironment(tenant), remote, options);
  }

  /** Committed ontology revisions for one tenant, sorted by rule set id. */
  listOntologies(tenant = 'default'): readonly ProjectionOntologyRecord[] {
    const prefix = `${tenant}\u0000`;
    return [...this.#ontologies.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .sort((left, right) => (left[0] < right[0] ? -1 : 1))
      .map(([, stored]) => ({
        ruleSetId: stored.record.ruleSetId,
        ...(stored.record.shapeId === undefined ? {} : { shapeId: stored.record.shapeId }),
        closureEpoch: stored.record.closureEpoch,
        digest: stored.record.digest,
        triples: stored.triples,
      }));
  }

  /**
   * Asserted ontology triples for a Graph Store read: null selects the merged
   * default graph of every rule set in the tenant, while a graph IRI selects
   * that named graph and fails with E_NOT_FOUND when it is absent.
   */
  readOntologyGraph(tenant: string, graphIri: string | null): readonly RdfTriple[] {
    if (graphIri === null) return this.#ontologyTriples(tenant, undefined);
    const triples = this.#ontologyNamedGraphs(tenant, undefined).get(graphIri);
    if (triples === undefined) {
      throw new NovaError('E_NOT_FOUND', `named graph ${graphIri} is not present`, { graph: graphIri });
    }
    return triples;
  }

  /**
   * Read the whole asserted ontology dataset of a tenant: the merged default
   * graph of every rule set plus each named graph keyed by graph IRI.
   */
  readOntologyDataset(tenant: string): {
    readonly defaultGraph: readonly RdfTriple[];
    readonly namedGraphs: ReadonlyMap<string, readonly RdfTriple[]>;
  } {
    return {
      defaultGraph: this.#ontologyTriples(tenant, undefined),
      namedGraphs: this.#ontologyNamedGraphs(tenant, undefined),
    };
  }

  /**
   * Asserted ontology triple counts for one tenant: the merged default graph
   * and every named graph, sorted by graph IRI. Used by the SPARQL Service
   * Description surface.
   */
  ontologyGraphCounts(tenant = 'default'): {
    readonly defaultTriples: number;
    readonly namedGraphs: readonly { readonly iri: string; readonly triples: number }[];
  } {
    const defaultTriples = this.#ontologyTriples(tenant, undefined).length;
    const named = this.#ontologyNamedGraphs(tenant, undefined);
    const iris = [...named.keys()].sort((left, right) => (left < right ? -1 : 1));
    return {
      defaultTriples,
      namedGraphs: iris.map((iri) => ({ iri, triples: named.get(iri)!.length })),
    };
  }

  /**
   * Apply a Graph Store edit to one target graph of a tenant: null targets the
   * default graph, an IRI targets that named graph. Writes go to the reserved
   * graph store rule set, which shadows other rule sets for owned graphs and
   * tombstones deleted named graphs from merged reads.
   */
  editOntologyGraph(
    tenant: string,
    graphIri: string | null,
    edit: GraphStoreGraphEdit,
    idem?: IdempotencyContext,
  ): OperationResult<GraphStoreWriteResult> {
    const state = this.#applyGraphStoreEdits(tenant, [{ graph: graphIri, edit }]);
    return this.#commitGraphStoreRecord(
      tenant,
      state.existing,
      state.ownsDefault,
      state.ownedGraphs,
      state.deletedGraphs,
      state.defaultTriples,
      state.namedGraphs,
      {
        ruleSetId: GRAPH_STORE_RULE_SET_ID,
        graph: graphIri,
        tripleCount: state.counts[0]!,
      },
      idem,
    );
  }

  /**
   * Atomically apply a sequence of Graph Store edits to a tenant (used by
   * multipart Graph Store POST requests). Every edit observes the working
   * state produced by earlier edits in the same request; one graphstore
   * revision is committed only when all edits succeed.
   */
  editOntologyGraphs(
    tenant: string,
    edits: readonly GraphStoreEdit[],
    idem?: IdempotencyContext,
  ): OperationResult<GraphStoreMultiWriteResult> {
    const state = this.#applyGraphStoreEdits(tenant, edits);
    return this.#commitGraphStoreRecord(
      tenant,
      state.existing,
      state.ownsDefault,
      state.ownedGraphs,
      state.deletedGraphs,
      state.defaultTriples,
      state.namedGraphs,
      {
        ruleSetId: GRAPH_STORE_RULE_SET_ID,
        graphs: edits.map((entry, index) => ({
          graph: entry.graph,
          tripleCount: state.counts[index]!,
        })),
      },
      idem,
    );
  }

  #applyGraphStoreEdits(
    tenant: string,
    edits: readonly GraphStoreEdit[],
  ): {
    readonly existing: { readonly record: OntologyRecord } | undefined;
    readonly ownsDefault: boolean;
    readonly ownedGraphs: ReadonlySet<string>;
    readonly deletedGraphs: ReadonlySet<string>;
    readonly defaultTriples: readonly RdfTriple[];
    readonly namedGraphs: ReadonlyMap<string, readonly RdfTriple[]>;
    readonly counts: readonly number[];
  } {
    const existing = this.#ontologies.get(tenantKey(tenant, GRAPH_STORE_RULE_SET_ID));
    const state = existing?.record.graphStore;
    let ownsDefault = state?.ownsDefaultGraph === true;
    let defaultTriples = ownsDefault ? existing!.triples : [];
    const ownedGraphs = new Set<string>(state?.ownedNamedGraphs ?? []);
    const deletedGraphs = new Set<string>(state?.deletedNamedGraphs ?? []);
    const namedGraphs = new Map<string, readonly RdfTriple[]>();
    for (const iri of ownedGraphs) namedGraphs.set(iri, existing!.namedGraphs.get(iri)!);
    const mergedDefault = (): readonly RdfTriple[] => this.#ontologyTriples(tenant, undefined);
    const mergedNamed = (): Map<string, readonly RdfTriple[]> =>
      this.#ontologyNamedGraphs(tenant, undefined);
    const currentDefault = (): readonly RdfTriple[] =>
      ownsDefault ? defaultTriples : mergedDefault();
    const currentNamed = (graph: string): readonly RdfTriple[] | undefined =>
      ownedGraphs.has(graph)
        ? namedGraphs.get(graph)!
        : deletedGraphs.has(graph)
          ? undefined
          : mergedNamed().get(graph);
    const graphExists = (graph: string): boolean =>
      ownedGraphs.has(graph) || (!deletedGraphs.has(graph) && mergedNamed().has(graph));
    const key = (triple: RdfTriple): string =>
      serializeTriple(triple).join(TRIPLE_KEY_SEPARATOR);
    const without = (
      base: readonly RdfTriple[],
      removed: ReadonlySet<string>,
    ): readonly RdfTriple[] => base.filter((triple) => !removed.has(key(triple)));
    const missingGraph = (graph: string): never => {
      throw new NovaError('E_NOT_FOUND', `named graph ${graph} is not present`, { graph });
    };
    const counts: number[] = [];
    for (const { graph: graphIri, edit } of edits) {
      switch (edit.kind) {
        case 'replace': {
          if (graphIri === null) {
            defaultTriples = normalizeTriples(edit.triples);
            ownsDefault = true;
          } else {
            namedGraphs.set(graphIri, normalizeTriples(edit.triples));
            ownedGraphs.add(graphIri);
            deletedGraphs.delete(graphIri);
          }
          break;
        }
        case 'merge': {
          if (graphIri === null) {
            defaultTriples = normalizeTriples([...currentDefault(), ...edit.triples]);
            ownsDefault = true;
          } else {
            const base = currentNamed(graphIri);
            namedGraphs.set(graphIri, normalizeTriples([...(base ?? []), ...edit.triples]));
            ownedGraphs.add(graphIri);
            deletedGraphs.delete(graphIri);
          }
          break;
        }
        case 'delete': {
          if (graphIri === null) {
            defaultTriples = [];
            ownsDefault = true;
          } else {
            if (!graphExists(graphIri)) missingGraph(graphIri);
            namedGraphs.delete(graphIri);
            ownedGraphs.delete(graphIri);
            deletedGraphs.add(graphIri);
          }
          break;
        }
        case 'insert': {
          if (graphIri === null) {
            defaultTriples = normalizeTriples([...currentDefault(), ...edit.triples]);
            ownsDefault = true;
          } else {
            if (!graphExists(graphIri)) missingGraph(graphIri);
            namedGraphs.set(
              graphIri,
              normalizeTriples([...currentNamed(graphIri)!, ...edit.triples]),
            );
            ownedGraphs.add(graphIri);
            deletedGraphs.delete(graphIri);
          }
          break;
        }
        case 'remove': {
          const removed = new Set(edit.triples.map(key));
          if (graphIri === null) {
            defaultTriples = without(currentDefault(), removed);
            ownsDefault = true;
          } else {
            if (!graphExists(graphIri)) missingGraph(graphIri);
            namedGraphs.set(graphIri, without(currentNamed(graphIri)!, removed));
            ownedGraphs.add(graphIri);
            deletedGraphs.delete(graphIri);
          }
          break;
        }
      }
      counts.push(
        graphIri === null ? defaultTriples.length : (namedGraphs.get(graphIri)?.length ?? 0),
      );
    }
    return {
      existing,
      ownsDefault,
      ownedGraphs,
      deletedGraphs,
      defaultTriples,
      namedGraphs,
      counts,
    };
  }

  /**
   * Atomically apply a SPARQL 1.1 Update request to a tenant's ontology
   * dataset. LOAD documents are fetched before the dataset snapshot is read so
   * the evaluation and the single graphstore commit observe one consistent
   * state. Any failing operation aborts without committing.
   */
  async applyOntologyUpdate(
    tenant: string,
    text: string,
    options: OntologyUpdateOptions = {},
    idem?: IdempotencyContext,
  ): Promise<OperationResult<OntologyUpdateResult>> {
    const replay = this.#idempotentReplay<OntologyUpdateResult>(idem);
    if (replay !== null) return replay;
    const sources = collectSparqlUpdateLoads(text);
    let loaded: Map<string, SparqlLoadResult> | undefined;
    if (sources.length > 0 && options.load !== undefined) {
      loaded = new Map();
      for (const iri of sources) {
        try {
          const document = await options.load(iri);
          loaded.set(iri, {
            ok: true,
            triples: document.triples,
            dataset: {
              defaultTriples: document.defaultTriples,
              namedGraphs: document.namedGraphs,
            },
          });
        } catch (error) {
          loaded.set(iri, { ok: false, error });
        }
      }
    }
    const before = this.readOntologyDataset(tenant);
    const existing = this.#ontologies.get(tenantKey(tenant, GRAPH_STORE_RULE_SET_ID));
    const baseOptions: SparqlUpdateOptions = {
      ...(options.using === undefined ? {} : { using: options.using }),
      ...(options.usingGraphs === undefined ? {} : { usingGraphs: options.usingGraphs }),
      ...(options.entailment === undefined ? {} : { entailment: options.entailment }),
      evaluateOwl: (queryText, triples, regime) =>
        evaluateOwlDirectResult(queryText, triples, { regime }),
      ...(loaded === undefined ? {} : { loaded }),
    };
    const remote = new Map<string, SparqlRemoteSlice>(options.remote ?? []);
    const variablePatterns = new Map<string, SparqlServiceRequest>();
    for (const request of collectSparqlUpdateServices(text)) {
      if (request.variable !== null) variablePatterns.set(request.key, request);
    }
    if (variablePatterns.size > 0 && options.resolveServices !== undefined) {
      const resolved = new Set<string>(remote.keys());
      for (let round = 0; round < MAX_UPDATE_SERVICE_DISCOVERY_ROUNDS; round += 1) {
        const bindings: { readonly key: string; readonly iri: string }[] = [];
        applySparqlUpdate(
          text,
          { defaultGraph: before.defaultGraph, namedGraphs: before.namedGraphs },
          {
            ...baseOptions,
            remote,
            probeServices: (key, endpointIri) => {
              bindings.push({ key, iri: endpointIri });
            },
          },
        );
        const batch: SparqlServiceRequest[] = [];
        for (const binding of bindings) {
          const sliceKey = serviceSliceKey(binding.key, binding.iri);
          if (resolved.has(sliceKey)) continue;
          resolved.add(sliceKey);
          batch.push({
            ...variablePatterns.get(binding.key)!,
            key: sliceKey,
            iri: binding.iri,
            variable: null,
          });
        }
        if (batch.length === 0) break;
        const fetched = await options.resolveServices(batch);
        for (const [key, slice] of fetched) remote.set(key, slice);
      }
    }
    const applied = applySparqlUpdate(
      text,
      { defaultGraph: before.defaultGraph, namedGraphs: before.namedGraphs },
      { ...baseOptions, remote },
    );
    const deletedGraphs = new Set<string>();
    for (const iri of before.namedGraphs.keys()) {
      if (!applied.namedGraphs.has(iri)) deletedGraphs.add(iri);
    }
    const namedGraphs = new Map<string, readonly RdfTriple[]>();
    for (const [iri, triples] of applied.namedGraphs) {
      namedGraphs.set(iri, normalizeTriples(triples));
    }
    const defaultTriples = normalizeTriples(applied.defaultGraph);
    return this.#commitGraphStoreRecord(
      tenant,
      existing,
      true,
      new Set(namedGraphs.keys()),
      deletedGraphs,
      defaultTriples,
      namedGraphs,
      {
        ruleSetId: GRAPH_STORE_RULE_SET_ID,
        operations: applied.operators,
        defaultTriples: defaultTriples.length,
        namedGraphs: namedGraphs.size,
      },
      idem,
    );
  }

  #commitGraphStoreRecord<T>(
    tenant: string,
    existing: { readonly record: OntologyRecord } | undefined,
    ownsDefault: boolean,
    ownedGraphs: ReadonlySet<string>,
    deletedGraphs: ReadonlySet<string>,
    defaultTriples: readonly RdfTriple[],
    namedGraphs: ReadonlyMap<string, readonly RdfTriple[]>,
    result: T,
    idem: IdempotencyContext | undefined,
  ): OperationResult<T> {
    const ownedSorted = [...ownedGraphs].sort((left, right) => (left < right ? -1 : 1));
    const deletedSorted = [...deletedGraphs].sort((left, right) => (left < right ? -1 : 1));
    const namedSerialized = [...namedGraphs.entries()]
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([iri, triples]) => ({
        iri,
        triples: triples.map((triple) => serializeTriple(triple)),
      }));
    const record: OntologyRecord = {
      ruleSetId: GRAPH_STORE_RULE_SET_ID,
      closureEpoch: (existing?.record.closureEpoch ?? 0) + 1,
      digest:
        namedSerialized.length === 0
          ? ontologyDigest(defaultTriples)
          : ontologyDatasetDigest(defaultTriples, namedGraphs),
      triples: defaultTriples.map((triple) => serializeTriple(triple)),
      ...(namedSerialized.length === 0 ? {} : { namedGraphs: namedSerialized }),
      graphStore: {
        ownsDefaultGraph: ownsDefault,
        ...(ownedSorted.length === 0 ? {} : { ownedNamedGraphs: ownedSorted }),
        ...(deletedSorted.length === 0 ? {} : { deletedNamedGraphs: deletedSorted }),
      },
    };
    return this.#commit(idem, () => ({
      mutations: [{ type: 'PUT_ONTOLOGY', tenant, ontology: record }],
      result,
    }));
  }

  #queryEnvironment(tenant: string): QueryEnvironment {
    return {
      lsn: this.#lsn,
      epoch: this.#epoch,
      defaultPageSize: this.#limits.defaultPageSize,
      maxPageSize: this.#limits.maxPageSize,
      rowsOf: (table) => this.#sortedItems(table, tenant),
      hasManifest: (manifestId) => this.#manifests.has(tenantKey(tenant, manifestId)),
      ontologiesOf: (ruleSetId) => this.#ontologyTriples(tenant, ruleSetId),
      namedGraphsOf: (ruleSetId) => this.#ontologyNamedGraphs(tenant, ruleSetId),
      ontologyOf: (ruleSetId) => this.#ontologies.get(tenantKey(tenant, ruleSetId)),
    };
  }

  listManifests(
    limitInput: number | undefined,
    cursor?: string,
    tenant = 'default',
  ): ManifestPage {
    const limit = this.#resolveLimit(limitInput);
    let after: { lsn: number; id: string } | null = null;
    if (cursor !== undefined) {
      const parsed = decodeCursor(cursor, 'manifests');
      if (parsed.epoch !== this.#epoch) {
        throw new NovaError('E_EPOCH_FENCED', 'manifests cursor belongs to a fenced epoch');
      }
      if (typeof parsed.afterLsn !== 'number' || typeof parsed.afterId !== 'string') {
        throw new NovaError('E_VALIDATION_FAILED', 'manifests cursor is malformed');
      }
      after = { lsn: parsed.afterLsn, id: parsed.afterId };
    }
    const all = [...this.#manifests.values()]
      .filter((stored) => stored.tenant === tenant)
      .map((stored) => stored.manifest)
      .sort((a, b) => {
        if (a.sealLsn !== b.sealLsn) return a.sealLsn - b.sealLsn;
        return a.manifestId < b.manifestId ? -1 : 1;
      });
    const filtered = all.filter(
      (manifest) =>
        after === null ||
        manifest.sealLsn > after.lsn ||
        (manifest.sealLsn === after.lsn && manifest.manifestId > after.id),
    );
    const page = filtered.slice(0, limit);
    const last = page.at(-1);
    const nextCursor =
      filtered.length > limit && last !== undefined
        ? encodeCursor({ v: 1, epoch: this.#epoch, afterLsn: last.sealLsn, afterId: last.manifestId })
        : null;
    return { manifests: page, nextCursor };
  }

  getManifest(manifestId: string, tenant = 'default'): ManifestRecord {
    const stored = this.#manifests.get(tenantKey(tenant, manifestId));
    if (stored === undefined) {
      throw new NovaError('E_MANIFEST_NOT_FOUND', `manifest ${manifestId} does not exist`);
    }
    return stored.manifest;
  }

  createTenant(body: unknown, actor: string, idem?: IdempotencyContext): TenantMutationResult {
    this.#assertSuper(actor);
    const input = parseTenantCreate(body);
    const effectiveIdem: IdempotencyContext | undefined =
      input.opId === undefined
        ? idem
        : {
            scope: 'tenancy:create',
            key: input.opId,
            digest: canonicalJson({
              tenantId: input.tenantId,
              displayName: input.displayName,
              quota: input.quota,
              ceiling: input.ceiling,
            }),
          };
    const outcome = this.#commit(effectiveIdem, (lsn) => {
      const existing = this.#tenants.get(input.tenantId);
      if (existing !== undefined) {
        if (existing.record.state === 'DELETED') {
          throw new NovaError('E_TENANT_TOMBSTONED', `tenant ${input.tenantId} is tombstoned`);
        }
        throw new NovaError('E_TENANT_ALREADY_EXISTS', `tenant ${input.tenantId} already exists`);
      }
      const epoch = this.#governanceEpoch + 1;
      const tenant: TenantRecord = {
        tenantId: input.tenantId,
        displayName: input.displayName,
        state: 'ACTIVE',
        epoch,
        ceiling: input.ceiling,
        quota: input.quota,
        createdAtLsn: lsn,
      };
      return {
        mutations: [
          { type: 'PUT_TENANT', tenant, admins: [] },
          this.#auditMutation('platform', 'tenant.create', input.tenantId, epoch),
          this.#auditMutation(`tenant/${input.tenantId}`, 'tenant.create', input.tenantId, epoch),
        ],
        result: { results: { tenant }, epoch },
      };
    });
    return this.#tenancyOutcome(outcome);
  }

  listTenants(actor: string): readonly TenantRecord[] {
    const states = [...this.#tenants.values()];
    if (isPlatformPrincipal(actor)) return states.map((state) => state.record);
    return states.filter((state) => this.#isMemberOf(state, actor)).map((state) => state.record);
  }

  getTenant(tenantId: string, actor: string): TenantRecord {
    const state = this.#requireTenant(tenantId);
    this.#assertMember(state, actor);
    return state.record;
  }

  patchTenant(
    tenantId: string,
    body: unknown,
    actor: string,
    idem?: IdempotencyContext,
  ): TenantMutationResult {
    this.#assertSuper(actor);
    const input = parseTenantPatch(body);
    const state = this.#requireTenant(tenantId);
    const outcome = this.#commit(idem, () => {
      if (state.record.state === 'DELETED') {
        throw new NovaError('E_TENANT_TOMBSTONED', `tenant ${tenantId} is tombstoned`);
      }
      const epoch = this.#governanceEpoch + 1;
      let next: TenantRecord = { ...state.record, epoch };
      let operation = 'tenant.patch';
      if (input.state !== undefined) {
        const nextState = transitionTenant(state.record.state, input.state);
        if (nextState === 'DELETED') {
          if (input.receipt === undefined) {
            throw new NovaError('E_VALIDATION_FAILED', 'receipt is required when transitioning to DELETED');
          }
          if (input.receipt.tenantId !== tenantId) {
            throw new NovaError('E_VALIDATION_FAILED', 'receipt.tenantId must match the tenant');
          }
          next = { ...next, state: nextState, erasureReceipt: input.receipt };
          operation = 'tenant.delete';
        } else {
          if (input.receipt !== undefined) {
            throw new NovaError('E_VALIDATION_FAILED', 'receipt is only accepted when transitioning to DELETED');
          }
          next = { ...next, state: nextState };
        }
      }
      if (input.quota !== undefined) {
        this.#assertLimitsWithin(input.quota, next.ceiling, 'E_CEILING_EXCEEDED', 'quota');
        next = { ...next, quota: input.quota };
      }
      return {
        mutations: [
          { type: 'PUT_TENANT', tenant: next, admins: [...state.admins] },
          this.#auditMutation('platform', operation, tenantId, epoch),
          this.#auditMutation(`tenant/${tenantId}`, operation, tenantId, epoch),
        ],
        result: { results: { tenant: next }, epoch },
      };
    });
    return this.#tenancyOutcome(outcome);
  }

  bindTenantAdmin(
    tenantId: string,
    principalRaw: unknown,
    actor: string,
    idem?: IdempotencyContext,
  ): TenantMutationResult {
    this.#assertSuper(actor);
    const principal = parsePrincipal(principalRaw);
    const state = this.#requireTenant(tenantId);
    if (state.record.state === 'DELETED') {
      throw new NovaError('E_TENANT_TOMBSTONED', `tenant ${tenantId} is tombstoned`);
    }
    if (state.admins.has(principal)) {
      const epoch = state.record.epoch;
      return {
        results: { bound: true, duplicate: true, epoch },
        epoch,
        duplicate: true,
      };
    }
    const outcome = this.#commit(idem, () => {
      const epoch = this.#governanceEpoch + 1;
      const tenant = { ...state.record, epoch };
      return {
        mutations: [
          { type: 'PUT_TENANT', tenant, admins: [...state.admins, principal] },
          this.#auditMutation('platform', 'admin.bind', tenantId, epoch),
          this.#auditMutation(`tenant/${tenantId}`, 'admin.bind', tenantId, epoch),
        ],
        result: { results: { bound: true, duplicate: false, epoch }, epoch },
      };
    });
    return this.#tenancyOutcome(outcome);
  }

  unbindTenantAdmin(
    tenantId: string,
    principalRaw: unknown,
    actor: string,
    idem?: IdempotencyContext,
  ): TenantMutationResult {
    this.#assertSuper(actor);
    const principal = parsePrincipal(principalRaw);
    const state = this.#requireTenant(tenantId);
    if (state.record.state === 'DELETED') {
      throw new NovaError('E_TENANT_TOMBSTONED', `tenant ${tenantId} is tombstoned`);
    }
    if (!state.admins.has(principal)) {
      throw new NovaError('E_ADMIN_NOT_FOUND', `principal ${principal} is not an admin of tenant ${tenantId}`);
    }
    if (state.admins.size === 1) {
      throw new NovaError('E_LAST_ADMIN', `tenant ${tenantId} must keep at least one admin`);
    }
    const outcome = this.#commit(idem, () => {
      const epoch = this.#governanceEpoch + 1;
      const tenant = { ...state.record, epoch };
      return {
        mutations: [
          {
            type: 'PUT_TENANT',
            tenant,
            admins: [...state.admins].filter((name) => name !== principal),
          },
          this.#auditMutation('platform', 'admin.revoke', tenantId, epoch),
          this.#auditMutation(`tenant/${tenantId}`, 'admin.revoke', tenantId, epoch),
        ],
        result: { results: { lastAdminRevoked: false, epoch }, epoch },
      };
    });
    return this.#tenancyOutcome(outcome);
  }

  listRoles(tenantId: string, actor: string): { roles: readonly RoleRecord[]; epoch: number } {
    const state = this.#requireTenant(tenantId);
    this.#assertMember(state, actor);
    return { roles: [...state.roles.values()], epoch: state.record.epoch };
  }

  getRole(tenantId: string, roleIdRaw: unknown, actor: string): { role: RoleRecord; epoch: number } {
    const state = this.#requireTenant(tenantId);
    this.#assertMember(state, actor);
    const roleId = parseRoleId(roleIdRaw);
    const role = state.roles.get(roleId);
    if (role === undefined) {
      throw new NovaError('E_ROLE_NOT_FOUND', `role ${roleId} does not exist`);
    }
    return { role, epoch: state.record.epoch };
  }

  putRole(
    tenantId: string,
    roleIdRaw: unknown,
    body: unknown,
    actor: string,
    idem?: IdempotencyContext,
  ): TenantMutationResult {
    const state = this.#requireTenant(tenantId);
    this.#assertTenantAdmin(state, actor);
    const roleId = parseRoleId(roleIdRaw);
    const existing = state.roles.get(roleId);
    if (existing !== undefined && existing.reserved) {
      throw new NovaError('E_ROLE_RESERVED', `role ${roleId} is reserved`);
    }
    const input = parseRoleBody(body);
    validateDelegableOperations(input.operations, state.record.ceiling);
    if (
      existing !== undefined &&
      canonicalJson(existing.operations) === canonicalJson(input.operations) &&
      canonicalJson(existing.attributes) === canonicalJson(input.attributes)
    ) {
      return {
        results: { role: existing, replaced: false, epoch: state.record.epoch },
        epoch: state.record.epoch,
        duplicate: true,
      };
    }
    const outcome = this.#commit(idem, () => {
      const epoch = this.#governanceEpoch + 1;
      const role: RoleRecord = {
        roleId,
        operations: input.operations,
        attributes: input.attributes,
        reserved: false,
        epoch,
      };
      return {
        mutations: [
          { type: 'PUT_TENANT', tenant: { ...state.record, epoch }, admins: [...state.admins] },
          { type: 'PUT_ROLE', tenantId, role },
          this.#auditMutation(`tenant/${tenantId}`, 'role.define', tenantId, epoch),
        ],
        result: {
          results: { role, replaced: existing !== undefined },
          epoch,
        },
      };
    });
    return this.#tenancyOutcome(outcome);
  }

  deleteRole(
    tenantId: string,
    roleIdRaw: unknown,
    actor: string,
    idem?: IdempotencyContext,
  ): TenantMutationResult {
    const state = this.#requireTenant(tenantId);
    this.#assertTenantAdmin(state, actor);
    const roleId = parseRoleId(roleIdRaw);
    const role = state.roles.get(roleId);
    if (role === undefined) {
      throw new NovaError('E_ROLE_NOT_FOUND', `role ${roleId} does not exist`);
    }
    if (role.reserved) {
      throw new NovaError('E_ROLE_RESERVED', `role ${roleId} is reserved`);
    }
    const outcome = this.#commit(idem, () => {
      const epoch = this.#governanceEpoch + 1;
      const removed = [...state.bindings.values()].filter((binding) => binding.roleId === roleId);
      const removedMutations: Mutation[] = removed.map((binding) => ({
        type: 'DELETE_BINDING',
        tenantId,
        bindingId: binding.bindingId,
      }));
      return {
        mutations: [
          { type: 'PUT_TENANT', tenant: { ...state.record, epoch }, admins: [...state.admins] },
          { type: 'DELETE_ROLE', tenantId, roleId },
          ...removedMutations,
          this.#auditMutation(`tenant/${tenantId}`, 'role.delete', tenantId, epoch),
        ],
        result: { results: { revokedBindings: removed.length }, epoch },
      };
    });
    return this.#tenancyOutcome(outcome);
  }

  putBinding(
    tenantId: string,
    principalRaw: unknown,
    roleIdRaw: unknown,
    body: unknown,
    actor: string,
    idem?: IdempotencyContext,
  ): TenantMutationResult {
    const state = this.#requireTenant(tenantId);
    this.#assertTenantAdmin(state, actor);
    const principal = parsePrincipal(principalRaw);
    const roleId = parseRoleId(roleIdRaw);
    if (!state.roles.has(roleId)) {
      throw new NovaError('E_ROLE_NOT_FOUND', `role ${roleId} does not exist`);
    }
    const input = parseBindingBody(body);
    const bindingId = canonicalBindingId(principal, roleId, input.effect, input.selector);
    const existing = state.bindings.get(bindingId);
    if (existing !== undefined) {
      return {
        results: { bound: true, duplicate: true, bindingId, effect: existing.effect, epoch: state.record.epoch },
        epoch: state.record.epoch,
        duplicate: true,
      };
    }
    const outcome = this.#commit(idem, () => {
      const epoch = this.#governanceEpoch + 1;
      const binding: BindingRecord = {
        bindingId,
        principal,
        roleId,
        effect: input.effect,
        ...(input.selector === undefined ? {} : { selector: input.selector }),
        epoch,
      };
      return {
        mutations: [
          { type: 'PUT_TENANT', tenant: { ...state.record, epoch }, admins: [...state.admins] },
          { type: 'PUT_BINDING', tenantId, binding },
          this.#auditMutation(`tenant/${tenantId}`, 'binding.grant', tenantId, epoch),
        ],
        result: { results: { bound: true, duplicate: false, bindingId, effect: binding.effect }, epoch },
      };
    });
    return this.#tenancyOutcome(outcome);
  }

  deleteBinding(
    tenantId: string,
    principalRaw: unknown,
    roleIdRaw: unknown,
    bindingId: string | undefined,
    actor: string,
    idem?: IdempotencyContext,
  ): TenantMutationResult {
    const state = this.#requireTenant(tenantId);
    this.#assertTenantAdmin(state, actor);
    const principal = parsePrincipal(principalRaw);
    const roleId = parseRoleId(roleIdRaw);
    const matches = [...state.bindings.values()].filter(
      (binding) =>
        binding.principal === principal &&
        binding.roleId === roleId &&
        (bindingId === undefined || binding.bindingId === bindingId),
    );
    if (matches.length === 0) {
      throw new NovaError('E_BINDING_NOT_FOUND', 'no matching binding exists');
    }
    const outcome = this.#commit(idem, () => {
      const epoch = this.#governanceEpoch + 1;
      const removedMutations: Mutation[] = matches.map((binding) => ({
        type: 'DELETE_BINDING',
        tenantId,
        bindingId: binding.bindingId,
      }));
      return {
        mutations: [
          { type: 'PUT_TENANT', tenant: { ...state.record, epoch }, admins: [...state.admins] },
          ...removedMutations,
          this.#auditMutation(`tenant/${tenantId}`, 'binding.revoke', tenantId, epoch),
        ],
        result: { results: { revoked: matches.length, lastAdminRevoked: false }, epoch },
      };
    });
    return this.#tenancyOutcome(outcome);
  }

  listQuotas(tenantId: string, actor: string): { quotas: readonly QuotaScopeRecord[]; epoch: number } {
    const state = this.#requireTenant(tenantId);
    this.#assertMember(state, actor);
    const root: QuotaScopeRecord = {
      scope: tenantId,
      limits: state.record.quota,
      epoch: state.record.epoch,
    };
    return { quotas: [root, ...state.quotas.values()], epoch: state.record.epoch };
  }

  putQuota(
    tenantId: string,
    scopeRaw: string,
    body: unknown,
    actor: string,
    idem?: IdempotencyContext,
  ): TenantMutationResult {
    const state = this.#requireTenant(tenantId);
    this.#assertTenantAdmin(state, actor);
    const scope = normalizeQuotaScope(tenantId, scopeRaw);
    if (!isPlainObject(body)) {
      throw new NovaError('E_VALIDATION_FAILED', 'request body must be an object');
    }
    for (const key of Object.keys(body)) {
      if (key !== 'limits') {
        throw new NovaError('E_VALIDATION_FAILED', `body.${key} is not a supported field`);
      }
    }
    const limits = parseQuotaLimits(body.limits, 'limits');
    this.#assertLimitsWithin(limits, state.record.quota, 'E_QUOTA_CEILING', `scope ${scope}`);
    const outcome = this.#commit(idem, () => {
      const epoch = this.#governanceEpoch + 1;
      const quota: QuotaScopeRecord = { scope, limits, epoch };
      return {
        mutations: [
          { type: 'PUT_TENANT', tenant: { ...state.record, epoch }, admins: [...state.admins] },
          { type: 'PUT_QUOTA', tenantId, quota },
          this.#auditMutation(`tenant/${tenantId}`, 'quota.declare', tenantId, epoch),
        ],
        result: { results: { scope, limits }, epoch },
      };
    });
    return this.#tenancyOutcome(outcome);
  }

  getAudit(
    tenantId: string,
    writerRaw: string | undefined,
    actor: string,
  ): { writer: string; entries: readonly AuditEntry[]; epoch: number } {
    const state = this.#requireTenant(tenantId);
    let writer: 'tenant' | 'platform' = 'tenant';
    if (writerRaw !== undefined) {
      if (writerRaw !== 'tenant' && writerRaw !== 'platform') {
        throw new NovaError('E_VALIDATION_FAILED', "writer must be 'tenant' or 'platform'");
      }
      writer = writerRaw;
    }
    if (writer === 'platform') {
      if (!isPlatformPrincipal(actor)) {
        throw new NovaError('E_AUDIT_WRITER_ESCAPE', 'platform audit chain is platform-only');
      }
    } else {
      this.#assertMember(state, actor);
    }
    const key = writer === 'platform' ? 'platform' : `tenant/${tenantId}`;
    const chain = this.#audit.get(key)!;
    return { writer: key, entries: [...chain], epoch: state.record.epoch };
  }

  createSupportGrant(
    tenantId: string,
    body: unknown,
    actor: string,
    idem?: IdempotencyContext,
  ): TenantMutationResult {
    this.#assertSuper(actor);
    const state = this.#requireTenant(tenantId);
    if (state.record.state === 'DELETED') {
      throw new NovaError('E_TENANT_TOMBSTONED', `tenant ${tenantId} is tombstoned`);
    }
    const input = parseGrantBody(body);
    validateDelegableOperations(input.operations, state.record.ceiling);
    if (!state.admins.has(input.approverId)) {
      throw new NovaError('E_APPROVER_NOT_ADMIN', `approver ${input.approverId} is not a tenant admin`);
    }
    const outcome = this.#commit(idem, () => {
      const epoch = this.#governanceEpoch + 1;
      const grant: SupportGrantRecord = {
        grantId: supportGrantId(this.#grants.size + 1),
        tenantId,
        operations: input.operations,
        ttlSeconds: input.ttlSeconds,
        reason: input.reason,
        approverId: input.approverId,
        approvedBy: actor,
        status: 'ACTIVE',
        createdAtEpoch: epoch,
        expiresAtMs: this.#clock.now() + input.ttlSeconds * 1000,
      };
      return {
        mutations: [
          { type: 'PUT_TENANT', tenant: { ...state.record, epoch }, admins: [...state.admins] },
          { type: 'PUT_GRANT', grant },
          this.#auditMutation(`tenant/${tenantId}`, 'grant.create', tenantId, epoch),
          this.#auditMutation('platform', 'grant.create', tenantId, epoch),
        ],
        result: { results: { grant }, epoch },
      };
    });
    return this.#tenancyOutcome(outcome);
  }

  revokeSupportGrant(
    tenantId: string,
    grantId: string,
    actor: string,
    idem?: IdempotencyContext,
  ): TenantMutationResult {
    this.#assertSuper(actor);
    const state = this.#requireTenant(tenantId);
    const grant = this.#grants.get(grantId);
    if (grant === undefined || grant.tenantId !== tenantId) {
      throw new NovaError('E_SUPPORT_GRANT_NOT_FOUND', `support grant ${grantId} does not exist`);
    }
    if (grant.status === 'REVOKED') {
      return {
        results: { grant },
        epoch: state.record.epoch,
        duplicate: true,
      };
    }
    const outcome = this.#commit(idem, () => {
      const epoch = this.#governanceEpoch + 1;
      const revoked: SupportGrantRecord = { ...grant, status: 'REVOKED' };
      return {
        mutations: [
          { type: 'PUT_TENANT', tenant: { ...state.record, epoch }, admins: [...state.admins] },
          { type: 'PUT_GRANT', grant: revoked },
          this.#auditMutation(`tenant/${tenantId}`, 'grant.revoke', tenantId, epoch),
          this.#auditMutation('platform', 'grant.revoke', tenantId, epoch),
        ],
        result: { results: { grant: revoked }, epoch },
      };
    });
    return this.#tenancyOutcome(outcome);
  }

  auditHead(tenantId: string): AuditChainPosition {
    const chain = this.#audit.get(`tenant/${tenantId}`)!;
    return chain.at(-1)!.chain;
  }

  /**
   * Gate a data-plane request by tenant lifecycle, membership and the
   * operation's RBAC grant. The default bootstrap namespace stays open so a
   * fresh single node serves data before any tenant is created.
   */
  authorizeDataPlane(tenantId: string, actor: string, operation: string): void {
    if (tenantId === 'default') return;
    const state = this.#tenants.get(tenantId);
    if (state === undefined) {
      if (isPlatformPrincipal(actor)) {
        throw new NovaError('E_TENANT_NOT_FOUND', `tenant ${tenantId} does not exist`);
      }
      throw new NovaError('E_TENANT_MISMATCH', `tenant ${tenantId} is not available to ${actor}`);
    }
    const blocked = BLOCKED_TENANT_STATES[state.record.state];
    if (blocked !== null) {
      throw new NovaError(blocked, `tenant ${tenantId} is ${state.record.state}`);
    }
    if (isPlatformPrincipal(actor) || state.admins.has(actor)) return;
    const bindings = [...state.bindings.values()].filter((binding) => binding.principal === actor);
    if (bindings.length === 0) {
      throw new NovaError('E_TENANT_MISMATCH', `principal ${actor} is not bound to tenant ${tenantId}`);
    }
    if (bindings.some((binding) => binding.effect === 'DENY')) {
      throw new NovaError('E_AUTHZ_FORBIDDEN', `principal ${actor} is denied in tenant ${tenantId}`);
    }
    const allowed = bindings.some(
      (binding) =>
        binding.effect === 'ALLOW' &&
        state.roles.get(binding.roleId)?.operations.includes(operation) === true,
    );
    if (!allowed) {
      throw new NovaError(
        'E_AUTHZ_FORBIDDEN',
        `principal ${actor} lacks ${operation} in tenant ${tenantId}`,
        { operation },
      );
    }
  }

  /**
   * Reserve one in-flight slot against the tenant's concurrency quota.
   * Returns a release callback that is safe to call more than once.
   */
  enterTenant(tenantId: string): () => void {
    const state = this.#tenants.get(tenantId);
    if (state === undefined) return () => {};
    const current = this.#inflight.get(tenantId) ?? 0;
    if (current >= state.record.quota.concurrency) {
      throw new NovaError('E_QUOTA_EXCEEDED', `tenant ${tenantId} concurrency quota exceeded`, {
        tenant: tenantId,
        dimension: 'concurrency',
        limit: state.record.quota.concurrency,
        used: current,
        retryAfterSeconds: 1,
      });
    }
    this.#inflight.set(tenantId, current + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.#inflight.get(tenantId) ?? 1) - 1;
      if (remaining <= 0) this.#inflight.delete(tenantId);
      else this.#inflight.set(tenantId, remaining);
    };
  }

  #sortedItems(tableName: string, tenant = 'default'): StoredItem[] {
    const state = this.#requireTable(tableName, tenant);
    const items: StoredItem[] = [];
    for (const entry of state.entries.values()) {
      if (entry.item !== null) items.push(entry.item);
    }
    items.sort((a, b) => {
      const left = encodeItemId(a.key);
      const right = encodeItemId(b.key);
      return left < right ? -1 : 1;
    });
    return items;
  }

  #requireTenant(tenantId: string): TenantCell {
    const state = this.#tenants.get(tenantId);
    if (state === undefined) {
      throw new NovaError('E_TENANT_NOT_FOUND', `tenant ${tenantId} does not exist`);
    }
    return state;
  }

  #isMemberOf(state: TenantCell, actor: string): boolean {
    if (state.admins.has(actor)) return true;
    for (const binding of state.bindings.values()) {
      if (binding.principal === actor) return true;
    }
    return false;
  }

  #assertMember(state: TenantCell, actor: string): void {
    if (isPlatformPrincipal(actor) || this.#isMemberOf(state, actor)) return;
    throw new NovaError(
      'E_AUTHZ_FORBIDDEN',
      `principal ${actor} is not a member of tenant ${state.record.tenantId}`,
    );
  }

  #assertTenantAdmin(state: TenantCell, actor: string): void {
    if (isPlatformPrincipal(actor) || state.admins.has(actor)) return;
    throw new NovaError(
      'E_TENANT_ADMIN_ONLY',
      `principal ${actor} is not a Tenant Admin of tenant ${state.record.tenantId}`,
    );
  }

  #assertSuper(actor: string): void {
    if (!isPlatformPrincipal(actor)) {
      throw new NovaError('E_SUPERADMIN_REQUIRED', 'Super Admin required');
    }
  }

  #assertLimitsWithin(
    limits: QuotaLimits,
    bounds: QuotaLimits,
    code: 'E_CEILING_EXCEEDED' | 'E_QUOTA_CEILING',
    what: string,
  ): void {
    for (const dim of ['concurrency', 'rows', 'bytes'] as const) {
      if (limits[dim] > bounds[dim]) {
        throw new NovaError(code, `${what}.${dim} ${limits[dim]} exceeds ${bounds[dim]}`);
      }
    }
  }

  #auditMutation(writer: string, operation: string, tenant: string, epoch: number): Mutation {
    const chain = this.#audit.get(writer) ?? [];
    const entry = makeAuditEntry(writer, chain, operation, tenant, epoch);
    return { type: 'APPEND_AUDIT', entry };
  }

  #tenancyOutcome(
    outcome: OperationResult<{ results: Record<string, unknown>; epoch: number }>,
  ): TenantMutationResult {
    return {
      results: outcome.result.results,
      epoch: outcome.result.epoch,
      duplicate: outcome.duplicate,
    };
  }

  #walTenant(tenantId: string): TenantCell {
    const state = this.#tenants.get(tenantId);
    if (state === undefined) {
      throw new Error(`WAL mutation references unknown tenant ${tenantId}`);
    }
    return state;
  }

  createView(
    body: unknown,
    idem?: IdempotencyContext,
    tenant = 'default',
  ): OperationResult<{ view: ViewRecord }> {
    const normalized = normalizeView(body);
    const stored = this.#views.get(tenantKey(tenant, normalized.name));
    const existing = stored?.view;
    if (existing !== undefined) {
      if (existing.digest !== normalized.digest) {
        throw new NovaError('E_VIEW_ALREADY_EXISTS', `view ${normalized.name} already exists with different content`, {
          name: normalized.name,
        });
      }
      return { result: { view: existing }, applied: this.#lsn, duplicate: true };
    }
    return this.#commit(idem, (lsn) => {
      const view: ViewRecord = {
        name: normalized.name,
        lang: normalized.lang,
        declaration: normalized.declaration,
        digest: normalized.digest,
        createdAtLsn: lsn,
      };
      return { mutations: [{ type: 'PUT_VIEW', tenant, view }], result: { view } };
    });
  }

  listViews(
    limitInput: number | undefined,
    cursor?: string,
    tenant = 'default',
  ): { views: readonly ViewRecord[]; nextCursor: string | null } {
    const limit = this.#resolveLimit(limitInput);
    let after: string | null = null;
    if (cursor !== undefined) {
      const parsed = decodeCursor(cursor, 'views');
      if (parsed.epoch !== this.#epoch) {
        throw new NovaError('E_EPOCH_FENCED', 'views cursor belongs to a fenced epoch');
      }
      if (typeof parsed.after !== 'string') {
        throw new NovaError('E_VALIDATION_FAILED', 'views cursor is malformed');
      }
      after = parsed.after;
    }
    const names = [...this.#views.values()]
      .filter((entry) => entry.tenant === tenant)
      .map((entry) => entry.view.name)
      .sort();
    const remaining = after === null ? names : names.filter((name) => name > after);
    const page = remaining.slice(0, limit);
    const hasMore = remaining.length > limit;
    return {
      views: page.map((name) => this.#views.get(tenantKey(tenant, name))!.view),
      nextCursor: hasMore
        ? encodeCursor({ v: 1, epoch: this.#epoch, after: page[page.length - 1] })
        : null,
    };
  }

  getView(name: string, tenant = 'default'): ViewRecord {
    const stored = this.#views.get(tenantKey(tenant, name));
    if (stored === undefined) {
      throw new NovaError('E_VIEW_NOT_FOUND', `view ${name} does not exist`);
    }
    return stored.view;
  }

  viewUsage(name: string, tenant = 'default'): readonly ViewUsage[] {
    const usages: ViewUsage[] = [];
    for (const state of this.#tables.values()) {
      if (state.tenant !== tenant) continue;
      const policy = state.definition.analyticsPolicy;
      if (policy.sql === name) {
        usages.push({ table: state.definition.name, field: 'analyticsPolicy.sql' });
      }
      if (policy.cypher === name) {
        usages.push({ table: state.definition.name, field: 'analyticsPolicy.cypher' });
      }
    }
    return usages;
  }

  deleteView(
    name: string,
    idem?: IdempotencyContext,
    tenant = 'default',
  ): OperationResult<{ deleted: string }> {
    if (!this.#views.has(tenantKey(tenant, name))) {
      throw new NovaError('E_VIEW_NOT_FOUND', `view ${name} does not exist`);
    }
    const usedBy = this.viewUsage(name, tenant);
    if (usedBy.length > 0) {
      throw new NovaError('E_VIEW_REFERENCED', `view ${name} is referenced by table policies`, {
        name,
        usedBy,
      });
    }
    return this.#commit(idem, () => ({
      mutations: [{ type: 'DELETE_VIEW', tenant, name }],
      result: { deleted: name },
    }));
  }

  transact(
    body: unknown,
    idem?: IdempotencyContext,
    tenant = 'default',
  ): OperationResult<TransactionResult> {
    if (!isPlainObject(body)) {
      throw new NovaError('E_VALIDATION_FAILED', 'request body must be an object');
    }
    for (const key of Object.keys(body)) {
      if (key !== 'groups' && key !== 'operations') {
        throw new NovaError('E_VALIDATION_FAILED', `body.${key} is not a supported field`);
      }
    }
    const rawGroups = body.groups === undefined ? ['1'] : body.groups;
    if (!Array.isArray(rawGroups) || rawGroups.some((group) => typeof group !== 'string')) {
      throw new NovaError('E_VALIDATION_FAILED', 'groups must be an array of strings');
    }
    if (rawGroups.length !== 1 || rawGroups[0] !== '1') {
      throw new NovaError(
        'E_CROSS_GROUP_ATOMIC_DISABLED',
        'single-node engine only hosts group 1',
        { groups: rawGroups },
      );
    }
    const rawOps = body.operations;
    if (!Array.isArray(rawOps) || rawOps.length === 0) {
      throw new NovaError('E_VALIDATION_FAILED', 'operations must be a non-empty array');
    }
    if (rawOps.length > this.#limits.maxBatchItems) {
      throw new NovaError('E_VALIDATION_FAILED', `operations exceed limits.maxBatchItems (${this.#limits.maxBatchItems})`);
    }
    const ops = rawOps.map((raw, index) => {
      if (!isPlainObject(raw)) {
        throw new NovaError('E_VALIDATION_FAILED', `operations[${index}] must be an object`);
      }
      for (const key of Object.keys(raw)) {
        if (!['table', 'op', 'key', 'value'].includes(key)) {
          throw new NovaError('E_VALIDATION_FAILED', `operations[${index}].${key} is not a supported field`);
        }
      }
      const tableName = raw.table;
      if (typeof tableName !== 'string') {
        throw new NovaError('E_VALIDATION_FAILED', `operations[${index}].table must be a string`);
      }
      const state = this.#requireTable(tableName, tenant);
      const op = raw.op;
      if (op !== 'PUT' && op !== 'DELETE') {
        throw new NovaError('E_VALIDATION_FAILED', `operations[${index}].op must be PUT or DELETE`);
      }
      const key = this.#validateKey(state.definition.key, raw.key);
      if (op === 'DELETE') {
        if (raw.value !== undefined) {
          throw new NovaError('E_VALIDATION_FAILED', `operations[${index}].value must be absent for DELETE`);
        }
        return { table: tableName, op, key } as const;
      }
      if (raw.value === undefined) {
        throw new NovaError('E_VALIDATION_FAILED', `operations[${index}].value is required for PUT`);
      }
      return { table: tableName, op, key, value: this.#validateValue(raw.value) } as const;
    });
    return this.#commit(idem, () => {
      const planned = new Map<string, { version: number; live: boolean }>();
      const mutations: Mutation[] = [];
      let entriesChanged = 0;
      for (const operation of ops) {
        const state = this.#requireTable(operation.table, tenant);
        const itemId = encodeItemId(operation.key);
        const planKey = `${operation.table}\u0000${itemId}`;
        let prev = planned.get(planKey);
        if (prev === undefined) {
          const entry = state.entries.get(itemId);
          prev = { version: entry?.version ?? 0, live: entry?.item !== undefined && entry.item !== null };
        }
        if (operation.op === 'PUT') {
          const version = prev.version + 1;
          mutations.push({
            type: 'PUT_ITEM',
            tenant,
            table: operation.table,
            key: operation.key,
            value: operation.value,
            version,
          });
          planned.set(planKey, { version, live: true });
          entriesChanged += 1;
        } else if (prev.live) {
          const version = prev.version + 1;
          mutations.push({
            type: 'DELETE_ITEM',
            tenant,
            table: operation.table,
            key: operation.key,
            version,
          });
          planned.set(planKey, { version, live: false });
          entriesChanged += 1;
        }
      }
      const result: TransactionResult = {
        state: 'COMMITTED',
        prepared: { '1': 'OK' },
        entriesChanged,
      };
      return { mutations, result };
    });
  }

  listTables(
    limitInput: number | undefined,
    cursor?: string,
    tenant = 'default',
  ): { tables: readonly TableSummary[]; nextCursor: string | null } {
    const limit = this.#resolveLimit(limitInput);
    let after: string | null = null;
    if (cursor !== undefined) {
      const parsed = decodeCursor(cursor, 'tables');
      if (parsed.epoch !== this.#epoch) {
        throw new NovaError('E_EPOCH_FENCED', 'tables cursor belongs to a fenced epoch');
      }
      if (typeof parsed.after !== 'string') {
        throw new NovaError('E_VALIDATION_FAILED', 'tables cursor is malformed');
      }
      after = parsed.after;
    }
    const names = [...this.#tables.values()]
      .filter((state) => state.tenant === tenant)
      .map((state) => state.definition.name)
      .sort();
    const remaining = after === null ? names : names.filter((n) => n > after);
    const page = remaining.slice(0, limit);
    const hasMore = remaining.length > limit;
    const tables = page.map((name) =>
      this.#summarize(this.#tables.get(tenantKey(tenant, name))!.definition),
    );
    return {
      tables,
      nextCursor: hasMore
        ? encodeCursor({ v: 1, epoch: this.#epoch, after: page[page.length - 1] })
        : null,
    };
  }

  getTable(name: string, tenant = 'default'): TableDefinition {
    return this.#requireTable(name, tenant).definition;
  }

  diagnostics(name: string, tenant = 'default'): TableDiagnostics {
    const state = this.#requireTable(name, tenant);
    let live = 0;
    for (const entry of state.entries.values()) {
      if (entry.item !== null) live += 1;
    }
    return {
      tableName: name,
      lsn: this.#lsn,
      itemCount: state.entries.size,
      liveItemCount: live,
      tombstoneCount: state.entries.size - live,
      walBytes: this.walBytes,
      epoch: this.#epoch,
    };
  }

  putItem(
    tableName: string,
    keyInput: ItemKey,
    value: JsonValue,
    options: PutOptions = {},
  ): OperationResult<{ item: StoredItem }> {
    const state = this.#requireTable(tableName, options.tenant);
    const tenant = options.tenant ?? 'default';
    const key = this.#validateKey(state.definition.key, keyInput);
    const valueJson = this.#validateValue(value);
    if (options.ifMatch !== undefined && (!Number.isInteger(options.ifMatch) || options.ifMatch < 0)) {
      throw new NovaError('E_VALIDATION_FAILED', 'If-Match version must be a non-negative integer');
    }
    const id = encodeItemId(key);
    return this.#commit(options.idem, (lsn) => {
      const existing = state.entries.get(id);
      const live = existing?.item ?? null;
      if (options.ifNoneMatch === true && live !== null) {
        throw new NovaError('E_PRECONDITION_FAILED', 'item already exists');
      }
      if (options.ifMatch !== undefined && (existing?.version ?? 0) !== options.ifMatch) {
        throw new NovaError('E_PRECONDITION_FAILED', `version ${options.ifMatch} does not match`);
      }
      const version = (existing?.version ?? 0) + 1;
      const item: StoredItem = { key, value: valueJson, version, lsn };
      const mutation: Mutation = {
        type: 'PUT_ITEM',
        tenant,
        table: tableName,
        key,
        value: valueJson,
        version,
      };
      return { mutations: [mutation], result: { item } };
    });
  }

  getItem(tableName: string, keyInput: ItemKey, tenant = 'default'): StoredItem | null {
    const state = this.#requireTable(tableName, tenant);
    const key = this.#validateKey(state.definition.key, keyInput);
    return state.entries.get(encodeItemId(key))?.item ?? null;
  }

  patchItem(
    tableName: string,
    keyInput: ItemKey,
    patch: unknown,
    options: MutationOptions = {},
  ): OperationResult<{ item: StoredItem }> {
    const state = this.#requireTable(tableName, options.tenant);
    const tenant = options.tenant ?? 'default';
    const key = this.#validateKey(state.definition.key, keyInput);
    if (!isPlainObject(patch)) {
      throw new NovaError('E_VALIDATION_FAILED', 'patch body must be a JSON object');
    }
    const id = encodeItemId(key);
    return this.#commit(options.idem, (lsn) => {
      const existing = state.entries.get(id);
      if (existing === undefined || existing.item === null) {
        throw new NovaError('E_ITEM_NOT_FOUND', 'item does not exist');
      }
      if (options.ifMatch !== undefined && existing.version !== options.ifMatch) {
        throw new NovaError('E_PRECONDITION_FAILED', `version ${options.ifMatch} does not match`);
      }
      const merged = mergePatch(existing.item.value, patch);
      validateJsonValue(merged, 'value');
      const value = merged as JsonValue;
      const version = existing.version + 1;
      const item: StoredItem = { key, value, version, lsn };
      return {
        mutations: [{ type: 'PUT_ITEM', tenant, table: tableName, key, value, version }],
        result: { item },
      };
    });
  }

  deleteItem(
    tableName: string,
    keyInput: ItemKey,
    options: MutationOptions = {},
  ): OperationResult<{ deleted: boolean }> {
    const state = this.#requireTable(tableName, options.tenant);
    const tenant = options.tenant ?? 'default';
    const key = this.#validateKey(state.definition.key, keyInput);
    const id = encodeItemId(key);
    const existing = state.entries.get(id);
    const live = existing?.item ?? null;
    if (options.ifMatch !== undefined && (existing?.version ?? 0) !== options.ifMatch) {
      throw new NovaError('E_PRECONDITION_FAILED', `version ${options.ifMatch} does not match`);
    }
    if (live === null) {
      if (options.idem === undefined) {
        return { result: { deleted: false }, applied: this.#lsn, duplicate: false };
      }
      return this.#commit(options.idem, () => ({ mutations: [], result: { deleted: false } }));
    }
    return this.#commit(options.idem, () => {
      const version = (existing?.version ?? 0) + 1;
      return {
        mutations: [{ type: 'DELETE_ITEM', tenant, table: tableName, key, version }],
        result: { deleted: true },
      };
    });
  }

  batchWrite(
    tableName: string,
    input: BatchWriteInput,
    idem?: IdempotencyContext,
    tenant = 'default',
  ): OperationResult<BatchWriteResult> {
    const state = this.#requireTable(tableName, tenant);
    if (!isPlainObject(input) || !Array.isArray(input.mutations) || input.mutations.length === 0) {
      throw new NovaError('E_VALIDATION_FAILED', 'items must be a non-empty array');
    }
    if (input.mutations.length > this.#limits.maxBatchItems) {
      throw new NovaError('E_VALIDATION_FAILED', `batch exceeds limits.maxBatchItems (${this.#limits.maxBatchItems})`);
    }
    const mutations: BatchMutation[] = input.mutations.map((raw, index) => {
      if (!isPlainObject(raw)) {
        throw new NovaError('E_VALIDATION_FAILED', `items[${index}] must be an object`);
      }
      const op = raw.op;
      if (op !== 'PUT' && op !== 'DELETE') {
        throw new NovaError('E_VALIDATION_FAILED', `items[${index}].op must be PUT or DELETE`);
      }
      const key = this.#validateKey(state.definition.key, raw.key);
      if (op === 'PUT') {
        if (raw.value === undefined) {
          throw new NovaError('E_VALIDATION_FAILED', `items[${index}].value is required for PUT`);
        }
        return { op, key, value: this.#validateValue(raw.value) };
      }
      if (raw.value !== undefined) {
        throw new NovaError('E_VALIDATION_FAILED', `items[${index}].value must be absent for DELETE`);
      }
      return { op, key };
    });
    const conditions = input.conditions ?? [];
    if (!Array.isArray(conditions)) {
      throw new NovaError('E_VALIDATION_FAILED', 'conditions must be an array');
    }
    const normalizedConditions: WriteCondition[] = conditions.map((raw, index) => {
      if (!isPlainObject(raw)) {
        throw new NovaError('E_VALIDATION_FAILED', `conditions[${index}] must be an object`);
      }
      const kind = raw.kind;
      if (kind !== 'NOT_EXISTS' && kind !== 'EXISTS' && kind !== 'VERSION_EQ') {
        throw new NovaError('E_VALIDATION_FAILED', `conditions[${index}].kind is not supported`);
      }
      const key = this.#validateKey(state.definition.key, raw.key);
      if (kind === 'VERSION_EQ') {
        if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 0) {
          throw new NovaError('E_VALIDATION_FAILED', `conditions[${index}].version must be a non-negative integer`);
        }
        return { key, kind, version: raw.version };
      }
      return { key, kind };
    });

    return this.#commit(idem, (lsn) => {
      for (let index = 0; index < normalizedConditions.length; index += 1) {
        const condition = normalizedConditions[index]!;
        const existing = state.entries.get(encodeItemId(condition.key));
        const live = existing?.item ?? null;
        const ok =
          condition.kind === 'NOT_EXISTS'
            ? live === null
            : condition.kind === 'EXISTS'
              ? live !== null
              : live !== null && live.version === condition.version;
        if (!ok) {
          throw new NovaError('E_CONDITIONAL_CHECK_FAILED', `condition ${index} failed`, {
            conditionIndex: index,
            kind: condition.kind,
          });
        }
      }
      const planned = new Map<string, { version: number; live: boolean }>();
      const walMutations: Mutation[] = [];
      let entriesAdded = 0;
      for (const mutation of mutations) {
        const id = encodeItemId(mutation.key);
        const tracked = planned.get(id);
        const prev =
          tracked ??
          (() => {
            const existing = state.entries.get(id);
            return existing === undefined
              ? { version: 0, live: false }
              : { version: existing.version, live: existing.item !== null };
          })();
        if (mutation.op === 'PUT') {
          const version = prev.version + 1;
          walMutations.push({
            type: 'PUT_ITEM',
            tenant,
            table: tableName,
            key: mutation.key,
            value: mutation.value!,
            version,
          });
          planned.set(id, { version, live: true });
          entriesAdded += 1;
        } else if (prev.live) {
          const version = prev.version + 1;
          walMutations.push({
            type: 'DELETE_ITEM',
            tenant,
            table: tableName,
            key: mutation.key,
            version,
          });
          planned.set(id, { version, live: false });
        }
      }
      const result: BatchWriteResult = {
        committed: true,
        entriesAdded,
        applied: lsn,
        idempotentDuplicate: false,
      };
      return { mutations: walMutations, result };
    });
  }

  readAll(tableName: string, tenant = 'default'): readonly StoredItem[] {
    const state = this.#requireTable(tableName, tenant);
    const rows: StoredItem[] = [];
    for (const entry of state.entries.values()) {
      if (entry.item !== null) rows.push(entry.item);
    }
    rows.sort((a, b) => compareKeys(a.key, b.key));
    return rows;
  }

  /**
   * Monotonic revision of one table. Every applied item mutation and table
   * update increments it so derived caches (for example the monitor metrics
   * index) can detect stale snapshots without rescanning rows.
   */
  tableRevision(tableName: string, tenant = 'default'): number {
    this.#requireTable(tableName, tenant);
    return this.#tableRevisions.get(tenantKey(tenant, tableName)) ?? 0;
  }

  /**
   * Replayable change list for one table after `sinceRevision`. Returns null
   * when the caller must rebuild (revision is ahead, or the bounded log no
   * longer covers the requested point); an empty list means up to date.
   */
  tableChangesSince(
    tableName: string,
    tenant = 'default',
    sinceRevision = 0,
  ): readonly TableChange[] | null {
    const current = this.tableRevision(tableName, tenant);
    if (sinceRevision === current) return [];
    if (sinceRevision < 0 || sinceRevision > current) return null;
    const log = this.#tableChanges.get(tenantKey(tenant, tableName));
    if (log === undefined || sinceRevision < log.base) return null;
    return log.entries.slice(sinceRevision - log.base);
  }

  #bumpTableRevision(tenant: string, tableName: string): number {
    const key = tenantKey(tenant, tableName);
    const revision = (this.#tableRevisions.get(key) ?? 0) + 1;
    this.#tableRevisions.set(key, revision);
    return revision;
  }

  #logTableChange(
    tenant: string,
    tableName: string,
    change:
      | { readonly kind: 'insert'; readonly key: ItemKey; readonly value: JsonValue }
      | { readonly kind: 'invalidate' },
    revision: number,
  ): void {
    const key = tenantKey(tenant, tableName);
    let log = this.#tableChanges.get(key);
    if (log === undefined) {
      log = { base: revision - 1, entries: [] };
      this.#tableChanges.set(key, log);
    }
    log.entries.push(
      change.kind === 'insert'
        ? { revision, kind: 'insert', key: change.key, value: change.value }
        : { revision, kind: 'invalidate' },
    );
    if (log.entries.length > TABLE_CHANGE_LOG_LIMIT) {
      const dropped = log.entries.shift()!;
      log.base = dropped.revision;
    }
  }

  scan(tableName: string, query: ScanQuery = {}, tenant = 'default'): ScanOutcome {
    const state = this.#requireTable(tableName, tenant);
    const limit = this.#resolveLimit(query.limit);
    const order = query.order ?? 'asc';
    if (order !== 'asc' && order !== 'desc') {
      throw new NovaError('E_VALIDATION_FAILED', "order must be 'asc' or 'desc'");
    }
    const partitionValue = query.partitionValue;
    const sortFrom = query.sortFrom;
    const sortTo = query.sortTo;
    for (const [field, value] of [
      ['partitionValue', partitionValue],
      ['sortFrom', sortFrom],
      ['sortTo', sortTo],
    ] as const) {
      if (value !== undefined && typeof value !== 'string') {
        throw new NovaError('E_VALIDATION_FAILED', `${field} must be a string`);
      }
    }
    if ((sortFrom !== undefined || sortTo !== undefined) && partitionValue === undefined) {
      throw new NovaError('E_VALIDATION_FAILED', 'sortFrom/sortTo require partitionValue');
    }
    if (state.definition.key.sortKey === undefined && (sortFrom !== undefined || sortTo !== undefined)) {
      throw new NovaError('E_VALIDATION_FAILED', 'table has no sort key');
    }
    if (sortFrom !== undefined && sortTo !== undefined && sortFrom > sortTo) {
      throw new NovaError('E_VALIDATION_FAILED', 'sortFrom must not exceed sortTo');
    }
    let cursorKey: ItemKey | null = null;
    if (query.cursor !== undefined) {
      const parsed = decodeCursor(query.cursor, 'items');
      if (parsed.epoch !== this.#epoch) {
        throw new NovaError('E_EPOCH_FENCED', 'cursor belongs to a fenced epoch');
      }
      if (parsed.t !== tableName) {
        throw new NovaError('E_VALIDATION_FAILED', 'cursor belongs to a different table');
      }
      if (typeof parsed.p !== 'string' || (parsed.s !== null && typeof parsed.s !== 'string')) {
        throw new NovaError('E_VALIDATION_FAILED', 'cursor is malformed');
      }
      cursorKey = parsed.s === null ? { partitionKey: parsed.p } : { partitionKey: parsed.p, sortKey: parsed.s };
    }
    let rows: StoredItem[] = [];
    for (const entry of state.entries.values()) {
      const item = entry.item;
      if (item === null) continue;
      if (partitionValue !== undefined && item.key.partitionKey !== partitionValue) continue;
      if (sortFrom !== undefined && (item.key.sortKey === undefined || item.key.sortKey < sortFrom)) continue;
      if (sortTo !== undefined && (item.key.sortKey === undefined || item.key.sortKey > sortTo)) continue;
      rows.push(item);
    }
    rows.sort((a, b) => (order === 'asc' ? 1 : -1) * compareKeys(a.key, b.key));
    if (cursorKey !== null) {
      const cursor = cursorKey;
      rows = rows.filter((row) => {
        const cmp = compareKeys(row.key, cursor);
        return order === 'asc' ? cmp > 0 : cmp < 0;
      });
    }
    const page = rows.slice(0, limit);
    const hasMore = rows.length > limit;
    const last = page[page.length - 1];
    const nextCursor = hasMore && last !== undefined
      ? encodeCursor({
          v: 1,
          epoch: this.#epoch,
          t: tableName,
          p: last.key.partitionKey,
          s: last.key.sortKey ?? null,
        })
      : null;
    return { rows: page, nextCursor, applied: this.#lsn };
  }

  #tableDefinition(fields: PreparedTable, createdAtLsn: number): TableDefinition {
    return {
      name: fields.name,
      key: fields.key,
      indexes: fields.indexes,
      analyticsPolicy: fields.analyticsPolicy,
      createdAtLsn,
      ...(fields.billingMode === undefined ? {} : { billingMode: fields.billingMode }),
      ...(fields.rcu === undefined ? {} : { rcu: fields.rcu }),
      ...(fields.wcu === undefined ? {} : { wcu: fields.wcu }),
      ...(fields.lifecycleRule === undefined ? {} : { lifecycleRule: fields.lifecycleRule }),
      ...(fields.archive === undefined ? {} : { archive: fields.archive }),
    };
  }

  #normalizeTableArchive(raw: unknown): TableArchiveConfig {
    if (!isPlainObject(raw)) {
      throw new NovaError('E_VALIDATION_FAILED', 'archive must be an object or null');
    }
    for (const key of Object.keys(raw)) {
      if (!['location', 'backendPriority', 'backendId'].includes(key)) {
        throw new NovaError('E_VALIDATION_FAILED', `archive.${key} is not a supported field`);
      }
    }
    parseObjectStoreLocation(raw['location'], 'archive.location');
    const location = raw['location'] as string;
    const backendPriority =
      raw['backendPriority'] === undefined
        ? undefined
        : validateStorageTierBackendPriority(raw['backendPriority'], 'archive.backendPriority');
    const backendId = raw['backendId'];
    if (backendId !== undefined && !isObjectStoreBackendName(backendId)) {
      throw new NovaError('E_VALIDATION_FAILED', 'archive.backendId must be a valid object store backend name');
    }
    return Object.freeze({
      location,
      ...(backendPriority === undefined ? {} : { backendPriority }),
      ...(backendId === undefined ? {} : { backendId }),
    });
  }

  #validateCreateTableInput(input: unknown): PreparedTable {
    if (!isPlainObject(input)) {
      throw new NovaError('E_VALIDATION_FAILED', 'request body must be an object');
    }
    for (const key of Object.keys(input)) {
      if (
        !['tableName', 'key', 'indexes', 'analyticsPolicy', 'billingMode', 'rcu', 'wcu', 'lifecycleRule'].includes(
          key,
        )
      ) {
        throw new NovaError('E_VALIDATION_FAILED', `body.${key} is not a supported field`);
      }
    }
    const name = input.tableName;
    if (typeof name !== 'string' || !NAME_PATTERN.test(name)) {
      throw new NovaError('E_VALIDATION_FAILED', 'tableName must match [A-Za-z][A-Za-z0-9_-]{0,63}');
    }
    const key = this.#validateKeySchema(input.key);
    const indexes = input.indexes === undefined ? [] : this.#validateIndexes(input.indexes);
    const analyticsPolicy = this.#parseAnalyticsPolicyInput(input.analyticsPolicy);
    const billingMode = input.billingMode;
    if (billingMode !== undefined && (typeof billingMode !== 'string' || !BILLING_MODES.includes(billingMode))) {
      throw new NovaError('E_VALIDATION_FAILED', `billingMode must be one of ${BILLING_MODES.join(', ')}`);
    }
    return {
      name,
      key,
      indexes,
      analyticsPolicy,
      billingMode: billingMode as string | undefined,
      rcu: this.#parseCapacity(input.rcu, 'rcu'),
      wcu: this.#parseCapacity(input.wcu, 'wcu'),
      lifecycleRule:
        input.lifecycleRule === undefined ? undefined : this.#normalizeLifecycleRule(input.lifecycleRule),
      archive: undefined,
    };
  }

  #parseCapacity(raw: unknown, field: string): number | undefined {
    if (raw === undefined) return undefined;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 1_000_000) {
      throw new NovaError('E_VALIDATION_FAILED', `${field} must be an integer in [0, 1000000]`);
    }
    return raw;
  }

  #parseAnalyticsPolicyInput(raw: unknown): AnalyticsPolicy {
    if (raw === undefined) return {};
    if (!isPlainObject(raw)) {
      throw new NovaError('E_VALIDATION_FAILED', 'analyticsPolicy must be an object');
    }
    const out: { sql?: string; cypher?: string } = {};
    for (const [field, value] of Object.entries(raw)) {
      if (field !== 'sql' && field !== 'cypher') {
        throw new NovaError('E_VALIDATION_FAILED', `analyticsPolicy.${field} is not a supported field`);
      }
      if (typeof value !== 'string' || !NAME_PATTERN.test(value)) {
        throw new NovaError('E_VALIDATION_FAILED', `analyticsPolicy.${field} must be a valid name`);
      }
      if (field === 'sql') {
        out.sql = value;
      } else {
        out.cypher = value;
      }
    }
    return out;
  }

  #mergeAnalyticsPolicy(existing: AnalyticsPolicy, raw: unknown): AnalyticsPolicy {
    if (!isPlainObject(raw)) {
      throw new NovaError('E_VALIDATION_FAILED', 'analyticsPolicy must be an object');
    }
    const declared = Object.keys(raw);
    if (declared.length === 0) {
      throw new NovaError('E_VALIDATION_FAILED', 'analyticsPolicy must declare sql and/or cypher');
    }
    for (const field of declared) {
      if (field !== 'sql' && field !== 'cypher') {
        throw new NovaError('E_VALIDATION_FAILED', `analyticsPolicy.${field} is not a supported field`);
      }
    }
    const out: { sql?: string; cypher?: string } = {};
    for (const field of ['sql', 'cypher'] as const) {
      const value = raw[field];
      if (value === undefined) {
        const carried = existing[field];
        if (carried !== undefined) out[field] = carried;
      } else if (value !== null) {
        if (typeof value !== 'string' || !NAME_PATTERN.test(value)) {
          throw new NovaError('E_VALIDATION_FAILED', `analyticsPolicy.${field} must be a valid view name or null`);
        }
        out[field] = value;
      }
    }
    return out;
  }

  #validateIndexes(raw: unknown): readonly string[] {
    if (!Array.isArray(raw)) {
      throw new NovaError('E_VALIDATION_FAILED', 'indexes must be an array of valid names');
    }
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== 'string' || !NAME_PATTERN.test(item)) {
        throw new NovaError('E_VALIDATION_FAILED', 'indexes must be an array of valid names');
      }
      if (out.includes(item)) {
        throw new NovaError('E_VALIDATION_FAILED', 'indexes must be unique');
      }
      out.push(item);
    }
    return out;
  }

  #normalizeLifecycleRule(raw: unknown): Readonly<Record<string, boolean | number>> {
    if (!isPlainObject(raw)) {
      throw new NovaError('E_VALIDATION_FAILED', 'lifecycleRule must be an object');
    }
    for (const key of Object.keys(raw)) {
      if (!LIFECYCLE_FIELDS.includes(key)) {
        throw new NovaError('E_VALIDATION_FAILED', `lifecycleRule.${key} is not a supported field`);
      }
    }
    const out: Record<string, boolean | number> = {};
    for (const field of LIFECYCLE_FIELDS) {
      const value = raw[field];
      if (value === undefined) continue;
      if (field === 'tierAfterSeconds' || field === 'archiveRetentionSeconds') {
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
          throw new NovaError('E_VALIDATION_FAILED', `lifecycleRule.${field} must be a non-negative integer`);
        }
        out[field] = value;
      } else {
        if (typeof value !== 'boolean') {
          throw new NovaError('E_VALIDATION_FAILED', `lifecycleRule.${field} must be a boolean`);
        }
        out[field] = value;
      }
    }
    if (Object.keys(out).length === 0) {
      throw new NovaError('E_VALIDATION_FAILED', 'lifecycleRule must declare at least one field');
    }
    return out;
  }

  #normalizeBackfillRange(raw: Record<string, unknown>, nextLsn: number): { fromLsn: number; toLsn: number } {
    const fromLsn = raw.fromLsn === undefined ? 0 : raw.fromLsn;
    const toLsn = raw.toLsn === undefined ? nextLsn : raw.toLsn;
    if (typeof fromLsn !== 'number' || !Number.isInteger(fromLsn) || fromLsn < 0) {
      throw new NovaError('E_VALIDATION_FAILED', 'backfill.fromLsn must be a non-negative integer');
    }
    if (typeof toLsn !== 'number' || !Number.isInteger(toLsn) || toLsn < 0) {
      throw new NovaError('E_VALIDATION_FAILED', 'backfill.toLsn must be a non-negative integer');
    }
    if (fromLsn > toLsn) {
      throw new NovaError('E_VALIDATION_FAILED', 'backfill.fromLsn must not exceed toLsn');
    }
    return { fromLsn, toLsn };
  }

  #parseBackfill(raw: unknown, nextLsn: number): { fromLsn: number; toLsn: number } | undefined {
    if (raw === undefined) return undefined;
    if (raw === true) return { fromLsn: 0, toLsn: nextLsn };
    if (!isPlainObject(raw)) {
      throw new NovaError('E_VALIDATION_FAILED', 'backfill must be true or {fromLsn, toLsn}');
    }
    for (const key of Object.keys(raw)) {
      if (key !== 'fromLsn' && key !== 'toLsn') {
        throw new NovaError('E_VALIDATION_FAILED', `backfill.${key} is not a supported field`);
      }
    }
    return this.#normalizeBackfillRange(raw, nextLsn);
  }

  #countItemsInRange(state: TableState, fromLsn: number, toLsn: number): { scanned: number; matched: number } {
    let scanned = 0;
    let matched = 0;
    for (const entry of state.entries.values()) {
      if (entry.item === null) continue;
      scanned += 1;
      if (entry.item.lsn >= fromLsn && entry.item.lsn <= toLsn) matched += 1;
    }
    return { scanned, matched };
  }

  #jobRecord(
    kind: JobKind,
    tenant: string,
    lsn: number,
    params: Readonly<Record<string, unknown>>,
    result: Readonly<Record<string, unknown>>,
  ): JobRecord {
    return {
      jobId: `job-${lsn}`,
      kind,
      state: 'SUCCEEDED',
      tenant,
      params,
      result,
      createdAtLsn: lsn,
      updatedAtLsn: lsn,
      progress: [{ groupId: '1', state: 'OK', appliedLsn: lsn }],
      audit: [
        { atLsn: lsn, action: 'ACCEPTED' },
        { atLsn: lsn, action: 'SUCCEEDED' },
      ],
      bodyInLog: false,
    };
  }

  #indexJob(
    kind: 'CREATE_INDEX' | 'DROP_INDEX',
    spec: Record<string, unknown>,
    tenant: string,
    idem?: IdempotencyContext,
  ): OperationResult<{ job: JobRecord }> {
    for (const key of Object.keys(spec)) {
      if (key !== 'tableName' && key !== 'indexName') {
        throw new NovaError('E_VALIDATION_FAILED', `${kind} does not accept ${key}`);
      }
    }
    const tableName = spec.tableName;
    if (typeof tableName !== 'string') {
      throw new NovaError('E_VALIDATION_FAILED', 'tableName must be a string');
    }
    const indexName = spec.indexName;
    if (typeof indexName !== 'string' || !NAME_PATTERN.test(indexName)) {
      throw new NovaError('E_VALIDATION_FAILED', 'indexName must match [A-Za-z][A-Za-z0-9_-]{0,63}');
    }
    const state = this.#requireTable(tableName, tenant);
    const has = state.definition.indexes.includes(indexName);
    if (kind === 'DROP_INDEX' && !has) {
      throw new NovaError('E_VALIDATION_FAILED', `index ${indexName} does not exist on table ${tableName}`);
    }
    return this.#commit(idem, (lsn) => {
      const nextIndexes =
        kind === 'CREATE_INDEX'
          ? has
            ? state.definition.indexes
            : [...state.definition.indexes, indexName]
          : state.definition.indexes.filter((name) => name !== indexName);
      const changed = nextIndexes !== state.definition.indexes;
      const table = changed ? this.#tableDefinition({ ...this.#fieldsOf(state.definition), indexes: nextIndexes }, state.definition.createdAtLsn) : state.definition;
      const job = this.#jobRecord(kind, tenant, lsn, { tableName, indexName }, { table: tableName, indexName, changed });
      const mutations: Mutation[] = changed
        ? [
            { type: 'UPDATE_TABLE', tenant, table },
            { type: 'PUT_JOB', job },
          ]
        : [{ type: 'PUT_JOB', job }];
      return { mutations, result: { job } };
    });
  }

  #backfillJob(
    spec: Record<string, unknown>,
    tenant: string,
    idem?: IdempotencyContext,
  ): OperationResult<{ job: JobRecord }> {
    for (const key of Object.keys(spec)) {
      if (key !== 'tableName' && key !== 'fromLsn' && key !== 'toLsn') {
        throw new NovaError('E_VALIDATION_FAILED', `ANALYTICS_BACKFILL does not accept ${key}`);
      }
    }
    const tableName = spec.tableName;
    if (typeof tableName !== 'string') {
      throw new NovaError('E_VALIDATION_FAILED', 'tableName must be a string');
    }
    const state = this.#requireTable(tableName, tenant);
    const range = this.#normalizeBackfillRange(spec, this.#lsn + 1);
    return this.#commit(idem, (lsn) => {
      const counts = this.#countItemsInRange(state, range.fromLsn, range.toLsn);
      const job = this.#jobRecord(
        'ANALYTICS_BACKFILL',
        tenant,
        lsn,
        { tableName, fromLsn: range.fromLsn, toLsn: range.toLsn },
        { table: tableName, scanned: counts.scanned, matched: counts.matched, fromLsn: range.fromLsn, toLsn: range.toLsn },
      );
      return { mutations: [{ type: 'PUT_JOB', job }], result: { job } };
    });
  }

  #ontologyLoadJob(
    spec: Record<string, unknown>,
    tenant: string,
    idem?: IdempotencyContext,
  ): OperationResult<{ job: JobRecord }> {
    for (const key of Object.keys(spec)) {
      if (!['ruleSetId', 'shapeId', 'encodingTag', 'content'].includes(key)) {
        throw new NovaError('E_VALIDATION_FAILED', `ONTOLOGY_LOAD does not accept ${key}`);
      }
    }
    const ruleSetId = spec.ruleSetId;
    if (typeof ruleSetId !== 'string' || !NAME_PATTERN.test(ruleSetId)) {
      throw new NovaError('E_VALIDATION_FAILED', 'ruleSetId must match [A-Za-z][A-Za-z0-9_-]{0,63}');
    }
    if (ruleSetId === GRAPH_STORE_RULE_SET_ID) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `ruleSetId ${GRAPH_STORE_RULE_SET_ID} is reserved for the Graph Store protocol`,
        { ruleSetId },
      );
    }
    const shapeId = spec.shapeId;
    if (shapeId !== undefined && (typeof shapeId !== 'string' || !NAME_PATTERN.test(shapeId))) {
      throw new NovaError('E_VALIDATION_FAILED', 'shapeId must match [A-Za-z][A-Za-z0-9_-]{0,63}');
    }
    const encodingTag = spec.encodingTag;
    if (typeof encodingTag !== 'string' || encodingTag.length === 0) {
      throw new NovaError('E_VALIDATION_FAILED', 'encodingTag must be a non-empty string');
    }
    if (
      encodingTag !== 'nt' &&
      encodingTag !== 'ttl' &&
      encodingTag !== 'trig' &&
      encodingTag !== 'rdfxml'
    ) {
      throw new NovaError(
        'BAD_CODEC',
        `encodingTag ${encodingTag} is not supported; accepted tags are nt, ttl, trig and rdfxml`,
        { encodingTag },
      );
    }
    const content = spec.content;
    if (typeof content !== 'string' || content.length === 0) {
      throw new NovaError('E_VALIDATION_FAILED', 'content must be a non-empty string');
    }
    const dataset =
      encodingTag === 'trig'
        ? parseTrig(content)
        : {
            defaultGraph:
              encodingTag === 'ttl'
                ? parseTurtle(content)
                : encodingTag === 'rdfxml'
                  ? parseRdfXml(content)
                  : parseNTriples(content),
            namedGraphs: new Map<string, readonly RdfTriple[]>(),
          };
    const triples = dataset.defaultGraph;
    const namedGraphs = dataset.namedGraphs;
    const namedTripleCount = [...namedGraphs.values()].reduce(
      (total, graphTriples) => total + graphTriples.length,
      0,
    );
    const digest =
      namedGraphs.size === 0
        ? ontologyDigest(triples)
        : ontologyDatasetDigest(triples, namedGraphs);
    const serialized = triples.map((triple) => serializeTriple(triple));
    const serializedNamedGraphs = [...namedGraphs.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([iri, graphTriples]) => ({
        iri,
        triples: graphTriples.map((triple) => serializeTriple(triple)),
      }));
    return this.#commit(idem, (lsn) => {
      const existing = this.#ontologies.get(tenantKey(tenant, ruleSetId));
      const closureEpoch = (existing === undefined ? 0 : existing.record.closureEpoch) + 1;
      const record: OntologyRecord = {
        ruleSetId,
        ...(shapeId === undefined ? {} : { shapeId }),
        closureEpoch,
        digest,
        triples: serialized,
        ...(serializedNamedGraphs.length === 0 ? {} : { namedGraphs: serializedNamedGraphs }),
      };
      const job = this.#jobRecord(
        'ONTOLOGY_LOAD',
        tenant,
        lsn,
        {
          ruleSetId,
          ...(shapeId === undefined ? {} : { shapeId }),
          encodingTag,
          byteLength: Buffer.byteLength(content, 'utf8'),
        },
        {
          ruleSetId,
          ...(shapeId === undefined ? {} : { shapeId }),
          closureEpoch,
          digest,
          tripleCount: triples.length + namedTripleCount,
          ...(namedGraphs.size === 0 ? {} : { namedGraphCount: namedGraphs.size }),
        },
      );
      return {
        mutations: [
          { type: 'PUT_ONTOLOGY', tenant, ontology: record },
          { type: 'PUT_JOB', job },
        ],
        result: { job },
      };
    });
  }

  #ontologyTriples(tenant: string, ruleSetId: string | undefined): readonly RdfTriple[] {
    if (ruleSetId !== undefined) {
      const stored = this.#ontologies.get(tenantKey(tenant, ruleSetId));
      if (stored === undefined) {
        throw new NovaError('E_NOT_FOUND', `rule set ${ruleSetId} does not exist`);
      }
      return stored.triples;
    }
    const prefix = `${tenant}\u0000`;
    const records = [...this.#ontologies.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map((entry) => entry[1]);
    const graphStore = records.find((stored) => stored.record.graphStore?.ownsDefaultGraph === true);
    if (graphStore !== undefined) return graphStore.triples;
    const merged: RdfTriple[] = [];
    for (const stored of records) {
      if (stored.record.graphStore === undefined) merged.push(...stored.triples);
    }
    return merged;
  }

  #ontologyNamedGraphs(
    tenant: string,
    ruleSetId: string | undefined,
  ): Map<string, readonly RdfTriple[]> {
    if (ruleSetId !== undefined) {
      const stored = this.#ontologies.get(tenantKey(tenant, ruleSetId));
      if (stored === undefined) {
        throw new NovaError('E_NOT_FOUND', `rule set ${ruleSetId} does not exist`);
      }
      return new Map(stored.namedGraphs);
    }
    const prefix = `${tenant}\u0000`;
    const records = [...this.#ontologies.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map((entry) => entry[1]);
    const merged = new Map<string, RdfTriple[]>();
    for (const stored of records) {
      if (stored.record.graphStore !== undefined) continue;
      for (const [iri, graphTriples] of stored.namedGraphs) {
        const existing = merged.get(iri);
        if (existing === undefined) merged.set(iri, [...graphTriples]);
        else existing.push(...graphTriples);
      }
    }
    const graphStore = records.find((stored) => stored.record.graphStore !== undefined);
    if (graphStore !== undefined) {
      const state = graphStore.record.graphStore!;
      for (const iri of state.ownedNamedGraphs ?? []) {
        merged.set(iri, [...graphStore.namedGraphs.get(iri)!]);
      }
      for (const iri of state.deletedNamedGraphs ?? []) merged.delete(iri);
    }
    return merged;
  }

  #fieldsOf(definition: TableDefinition): PreparedTable {
    return {
      name: definition.name,
      key: definition.key,
      indexes: definition.indexes,
      analyticsPolicy: definition.analyticsPolicy,
      billingMode: definition.billingMode,
      rcu: definition.rcu,
      wcu: definition.wcu,
      lifecycleRule: definition.lifecycleRule,
      archive: definition.archive,
    };
  }

  #summarize(definition: TableDefinition): TableSummary {
    return {
      tableName: definition.name,
      state: 'ACTIVE',
      key: definition.key,
      analyticsPolicy: definition.analyticsPolicy,
    };
  }

  #validateKeySchema(input: unknown): KeySchema {
    if (!isPlainObject(input)) {
      throw new NovaError('E_VALIDATION_FAILED', 'key must be an object');
    }
    for (const field of Object.keys(input)) {
      if (field !== 'partitionKey' && field !== 'sortKey') {
        throw new NovaError('E_VALIDATION_FAILED', `key.${field} is not supported`);
      }
    }
    const partitionKey = input.partitionKey;
    if (typeof partitionKey !== 'string' || !FIELD_PATTERN.test(partitionKey)) {
      throw new NovaError('E_VALIDATION_FAILED', 'key.partitionKey must be a valid field name');
    }
    const sortKey = input.sortKey;
    if (sortKey !== undefined) {
      if (typeof sortKey !== 'string' || !FIELD_PATTERN.test(sortKey)) {
        throw new NovaError('E_VALIDATION_FAILED', 'key.sortKey must be a valid field name');
      }
      if (sortKey === partitionKey) {
        throw new NovaError('E_VALIDATION_FAILED', 'key.sortKey must differ from key.partitionKey');
      }
      return { partitionKey, sortKey };
    }
    return { partitionKey };
  }

  #validateKey(schema: KeySchema, input: unknown): ItemKey {
    if (!isPlainObject(input)) {
      throw new NovaError('E_VALIDATION_FAILED', 'item key must be an object');
    }
    for (const field of Object.keys(input)) {
      if (field !== 'partitionKey' && field !== 'sortKey') {
        throw new NovaError('E_VALIDATION_FAILED', `key.${field} is not supported`);
      }
    }
    const partitionKey = input.partitionKey;
    if (typeof partitionKey !== 'string' || partitionKey.length === 0 || partitionKey.length > MAX_KEY_LENGTH) {
      throw new NovaError('E_VALIDATION_FAILED', 'key.partitionKey must be a non-empty string');
    }
    const sortValue = input.sortKey;
    if (schema.sortKey !== undefined) {
      if (typeof sortValue !== 'string' || sortValue.length === 0 || sortValue.length > MAX_KEY_LENGTH) {
        throw new NovaError('E_VALIDATION_FAILED', 'key.sortKey is required for this table');
      }
      return { partitionKey, sortKey: sortValue };
    }
    if (sortValue !== undefined) {
      throw new NovaError('E_VALIDATION_FAILED', 'key.sortKey is not defined for this table');
    }
    return { partitionKey };
  }

  #validateValue(value: unknown): JsonValue {
    validateJsonValue(value, 'value');
    const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
    if (bytes > this.#limits.maxItemBytes) {
      throw new NovaError('E_VALIDATION_FAILED', `item exceeds limits.maxItemBytes (${this.#limits.maxItemBytes})`);
    }
    return value;
  }

  #resolveLimit(limit: number | undefined): number {
    if (limit === undefined) return this.#limits.defaultPageSize;
    if (!Number.isInteger(limit) || limit < 1 || limit > this.#limits.maxPageSize) {
      throw new NovaError('E_VALIDATION_FAILED', `limit must be an integer in [1, ${this.#limits.maxPageSize}]`);
    }
    return limit;
  }

  #requireTable(name: string, tenant = 'default'): TableState {
    const state = this.#tables.get(tenantKey(tenant, name));
    if (state === undefined) {
      throw new NovaError('E_TABLE_NOT_FOUND', `table ${name} does not exist`);
    }
    return state;
  }

  #idemId(context: IdempotencyContext): string {
    return `${context.scope}\u0000${context.key}`;
  }

  #adjustUsage(tenant: string, rowsDelta: number, bytesDelta: number): void {
    const usage = this.#usage.get(tenant) ?? { rows: 0, bytes: 0 };
    usage.rows += rowsDelta;
    usage.bytes += bytesDelta;
    this.#usage.set(tenant, usage);
  }

  #assertQuota(mutations: readonly Mutation[]): void {
    type DataMutation = Extract<Mutation, { type: 'PUT_ITEM' | 'DELETE_ITEM' }>;
    const touched = new Map<string, DataMutation[]>();
    for (const mutation of mutations) {
      if (mutation.type !== 'PUT_ITEM' && mutation.type !== 'DELETE_ITEM') continue;
      const own = touched.get(mutation.tenant);
      if (own === undefined) touched.set(mutation.tenant, [mutation]);
      else own.push(mutation);
    }
    for (const [tenant, own] of touched) {
      const state = this.#tenants.get(tenant);
      if (state === undefined) continue;
      const usage = this.#usage.get(tenant) ?? { rows: 0, bytes: 0 };
      let rows = usage.rows;
      let bytes = usage.bytes;
      const overlay = new Map<string, { live: boolean; bytes: number }>();
      for (const mutation of own) {
        const id = `${mutation.table}\u0000${encodeItemId(mutation.key)}`;
        let previous = overlay.get(id);
        if (previous === undefined) {
          const tableState = this.#tables.get(tenantKey(tenant, mutation.table));
          const item = tableState?.entries.get(encodeItemId(mutation.key))?.item ?? null;
          previous =
            item === null
              ? { live: false, bytes: 0 }
              : { live: true, bytes: valueBytes(item.value) };
        }
        if (mutation.type === 'PUT_ITEM') {
          const nextBytes = valueBytes(mutation.value);
          if (!previous.live) rows += 1;
          bytes += nextBytes - previous.bytes;
          overlay.set(id, { live: true, bytes: nextBytes });
        } else {
          if (previous.live) {
            rows -= 1;
            bytes -= previous.bytes;
          }
          overlay.set(id, { live: false, bytes: 0 });
        }
      }
      const quota = state.record.quota;
      if (rows > quota.rows) {
        throw new NovaError('E_QUOTA_EXCEEDED', `tenant ${tenant} rows quota exceeded`, {
          tenant,
          dimension: 'rows',
          limit: quota.rows,
          used: rows,
          retryAfterSeconds: 1,
        });
      }
      if (bytes > quota.bytes) {
        throw new NovaError('E_QUOTA_EXCEEDED', `tenant ${tenant} bytes quota exceeded`, {
          tenant,
          dimension: 'bytes',
          limit: quota.bytes,
          used: bytes,
          retryAfterSeconds: 1,
        });
      }
    }
  }

  #idempotentReplay<T>(idem: IdempotencyContext | undefined): OperationResult<T> | null {
    if (idem === undefined) return null;
    const existing = this.#idempotency.get(this.#idemId(idem));
    if (existing === undefined) return null;
    if (existing.digest !== idem.digest) {
      throw new NovaError('E_IDEMPOTENCY_CONFLICT', 'Idempotency-Key was used with a different request');
    }
    return { result: existing.result as T, applied: existing.applied, duplicate: true };
  }

  #commit<T>(
    idem: IdempotencyContext | undefined,
    build: (lsn: number) => { mutations: readonly Mutation[]; result: T },
  ): OperationResult<T> {
    if (this.#wal === null) {
      throw new NovaError('E_INTERNAL', 'engine replica does not accept local commits');
    }
    const replay = this.#idempotentReplay<T>(idem);
    if (replay !== null) return replay;
    const lsn = this.#lsn + 1;
    const { mutations, result } = build(lsn);
    this.#assertQuota(mutations);
    const record: WalRecord = {
      lsn,
      epoch: this.#epoch,
      mutations,
      ...(idem === undefined
        ? {}
        : { idempotency: { scope: idem.scope, key: idem.key, digest: idem.digest, result, applied: lsn } }),
    };
    this.#wal.append(record);
    for (const mutation of mutations) {
      this.#applyMutation(mutation, lsn);
    }
    this.#lsn = lsn;
    if (idem !== undefined) {
      this.#idempotency.set(this.#idemId(idem), { digest: idem.digest, result, applied: lsn });
    }
    return { result, applied: lsn, duplicate: false };
  }

  #replay(record: WalRecord): void {
    if (record.epoch !== this.#epoch) {
      throw new Error(`WAL epoch ${record.epoch} does not match data dir epoch ${this.#epoch}`);
    }
    if (record.lsn !== this.#lsn + 1) {
      throw new Error(`WAL lsn ${record.lsn} is not contiguous after ${this.#lsn}`);
    }
    for (const mutation of record.mutations) {
      this.#applyMutation(mutation, record.lsn);
    }
    this.#lsn = record.lsn;
    if (record.idempotency !== undefined) {
      const idem = record.idempotency;
      this.#idempotency.set(`${idem.scope}\u0000${idem.key}`, {
        digest: idem.digest,
        result: idem.result,
        applied: idem.applied,
      });
    }
  }

  #applyMutation(mutation: Mutation, lsn: number): void {
    switch (mutation.type) {
      case 'CREATE_TABLE': {
        const key = tenantKey(mutation.tenant, mutation.table.name);
        if (this.#tables.has(key)) {
          throw new Error(`WAL references duplicate table ${mutation.table.name}`);
        }
        this.#tables.set(key, {
          tenant: mutation.tenant,
          definition: mutation.table,
          entries: new Map(),
        });
        this.#logTableChange(
          mutation.tenant,
          mutation.table.name,
          { kind: 'invalidate' },
          this.#bumpTableRevision(mutation.tenant, mutation.table.name),
        );
        break;
      }
      case 'PUT_ITEM': {
        const state = this.#tables.get(tenantKey(mutation.tenant, mutation.table));
        if (state === undefined) throw new Error(`WAL references unknown table ${mutation.table}`);
        const id = encodeItemId(mutation.key);
        const previous = state.entries.get(id)?.item ?? null;
        const previousBytes = previous === null ? 0 : valueBytes(previous.value);
        const nextBytes = valueBytes(mutation.value);
        state.entries.set(id, {
          item: { key: mutation.key, value: mutation.value, version: mutation.version, lsn },
          version: mutation.version,
          lsn,
        });
        this.#adjustUsage(
          mutation.tenant,
          previous === null ? 1 : 0,
          nextBytes - previousBytes,
        );
        this.#logTableChange(
          mutation.tenant,
          mutation.table,
          previous === null
            ? { kind: 'insert', key: mutation.key, value: mutation.value }
            : { kind: 'invalidate' },
          this.#bumpTableRevision(mutation.tenant, mutation.table),
        );
        break;
      }
      case 'DELETE_ITEM': {
        const state = this.#tables.get(tenantKey(mutation.tenant, mutation.table));
        if (state === undefined) throw new Error(`WAL references unknown table ${mutation.table}`);
        const id = encodeItemId(mutation.key);
        const previous = state.entries.get(id)?.item ?? null;
        if (previous !== null) {
          this.#adjustUsage(mutation.tenant, -1, -valueBytes(previous.value));
        }
        state.entries.set(id, {
          item: null,
          version: mutation.version,
          lsn,
        });
        this.#logTableChange(
          mutation.tenant,
          mutation.table,
          { kind: 'invalidate' },
          this.#bumpTableRevision(mutation.tenant, mutation.table),
        );
        break;
      }
      case 'UPDATE_TABLE': {
        const key = tenantKey(mutation.tenant, mutation.table.name);
        const state = this.#tables.get(key);
        if (state === undefined) throw new Error(`WAL update references unknown table ${mutation.table.name}`);
        this.#tables.set(key, { tenant: state.tenant, definition: mutation.table, entries: state.entries });
        this.#logTableChange(
          mutation.tenant,
          mutation.table.name,
          { kind: 'invalidate' },
          this.#bumpTableRevision(mutation.tenant, mutation.table.name),
        );
        break;
      }
      case 'PUT_VIEW': {
        this.#views.set(tenantKey(mutation.tenant, mutation.view.name), {
          tenant: mutation.tenant,
          view: mutation.view,
        });
        break;
      }
      case 'DELETE_VIEW': {
        this.#views.delete(tenantKey(mutation.tenant, mutation.name));
        break;
      }
      case 'PUT_JOB': {
        this.#jobs.set(mutation.job.jobId, mutation.job);
        break;
      }
      case 'PUT_TENANT': {
        const existing = this.#tenants.get(mutation.tenant.tenantId);
        this.#tenants.set(mutation.tenant.tenantId, {
          record: mutation.tenant,
          admins: new Set(mutation.admins),
          roles: existing === undefined ? reservedRoles() : existing.roles,
          bindings: existing === undefined ? new Map() : existing.bindings,
          quotas: existing === undefined ? new Map() : existing.quotas,
        });
        this.#governanceEpoch = Math.max(this.#governanceEpoch, mutation.tenant.epoch);
        break;
      }
      case 'PUT_ROLE': {
        this.#walTenant(mutation.tenantId).roles.set(mutation.role.roleId, mutation.role);
        break;
      }
      case 'DELETE_ROLE': {
        this.#walTenant(mutation.tenantId).roles.delete(mutation.roleId);
        break;
      }
      case 'PUT_BINDING': {
        this.#walTenant(mutation.tenantId).bindings.set(mutation.binding.bindingId, mutation.binding);
        break;
      }
      case 'DELETE_BINDING': {
        this.#walTenant(mutation.tenantId).bindings.delete(mutation.bindingId);
        break;
      }
      case 'PUT_QUOTA': {
        this.#walTenant(mutation.tenantId).quotas.set(mutation.quota.scope, mutation.quota);
        break;
      }
      case 'APPEND_AUDIT': {
        const chain = this.#audit.get(mutation.entry.chain.writer) ?? [];
        chain.push(mutation.entry);
        this.#audit.set(mutation.entry.chain.writer, chain);
        this.#governanceEpoch = Math.max(this.#governanceEpoch, mutation.entry.atEpoch);
        break;
      }
      case 'PUT_GRANT': {
        this.#grants.set(mutation.grant.grantId, mutation.grant);
        break;
      }
      case 'PUT_MANIFEST': {
        this.#manifests.set(tenantKey(mutation.tenant, mutation.manifest.manifestId), {
          tenant: mutation.tenant,
          manifest: mutation.manifest,
        });
        break;
      }
      case 'PUT_ONTOLOGY': {
        this.#ontologies.set(tenantKey(mutation.tenant, mutation.ontology.ruleSetId), {
          tenant: mutation.tenant,
          record: mutation.ontology,
          triples: parseStoredTriples(mutation.ontology.triples),
          namedGraphs: parseStoredNamedGraphs(mutation.ontology.namedGraphs),
        });
        break;
      }
    }
  }
}

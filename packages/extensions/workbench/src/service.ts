import type {
  ActionDispatchResult,
  ActionExecutionResult,
  AgUiEvent,
  CopyReport,
  DataSort,
  DataSortRequest,
  JsonValue,
  LinkChannelDeclaration,
  LinkDelivery,
  LinkRebaseResult,
  LinkSnapshot,
  RenderDecision,
  RenderRequirements,
  RendererDescriptor,
  TransportCatalog,
  TransportDecision,
  TransportRequirements,
  ViewDescriptor,
  WindowRequest,
  WindowSpec,
  WorkbenchAuditEntry,
  WorkbenchAuditVerification,
  WorkbenchContract,
  WorkbenchCopyConfig,
  WorkbenchReplayResult,
} from '@agentix-e/novadb-specs';
import { isPlainObject } from './support/primitives.ts';
import { NovaError } from './errors.ts';
import type { WorkbenchQueryEngine } from './support/engine.ts';
import {
  buildActionEvent,
  forwardRequest,
  parseActionRequest,
  type ActionTarget,
  type ParsedActionRequest,
} from './actions.ts';
import { AguiStream, formatSseFrame, formatSseStream, formatTranscriptText } from './agui.ts';
import { WorkbenchAuditLog, replayAudit, type AuditAppendInput } from './audit.ts';
import {
  DENIED_CHART_INPUT_KEYS,
  chartContract,
  compileChartBoard,
  openUiProgram,
  splitOpenUiChunks,
  type ChartContractReport,
} from './charts.ts';
import { localizeView } from './copy.ts';
import { validateViewDescriptor } from './descriptor.ts';
import { buildLayoutView, isLayoutView } from './layout.ts';
import { LinkBus, type PersistedLinkBusState } from './link.ts';
import { applyViewAcl, type RedactionReport } from './redact.ts';
import { CORE_CAPABILITIES, createRendererRegistry, type RendererRegistry } from './registry.ts';
import { resolveDataSort, sortRows } from './sort.ts';
import { negotiateTransport, resumeFrom, transportCatalog, type TransportDeployment } from './transport.ts';
import { buildUiManifest } from './ui.ts';
import { paginateView } from './window.ts';
import {
  WORKBENCH_STATE_VERSION,
  WorkbenchStateStore,
  workbenchStateCorrupt,
  workbenchStateRecord,
  type PersistedWorkbenchState,
} from './state.ts';

const DEFAULT_MAX_CACHED_RESULTS = 64;
const DEFAULT_MAX_CACHED_ROWS = 100_000;
const DEFAULT_MAX_VIEWS = 2000;
const COMPILE_KEYS = new Set(['question', 'query', 'rowsRef', 'preferredMark', 'title', 'queryRefOrder']);
const COMPILE_VIEW_KEYS = new Set(['viewId', 'adapter']);
const LINK_PUBLISH_KEYS = new Set(['channel', 'value', 'viewId', 'epoch']);
const LINK_REBASE_KEYS = new Set(['epoch']);
const JSON_ADAPTER_KINDS: readonly string[] = ['chart.board', 'mapping.table', 'workbench.layout'];
const DEFAULT_COPY_CONFIG: WorkbenchCopyConfig = Object.freeze({
  availableLocales: Object.freeze(['zh-CN']),
  defaultLocale: 'zh-CN',
  fallbackLocale: null,
  catalogs: Object.freeze({}),
});
const ADAPTERS: readonly AdapterDescriptor[] = Object.freeze([
  { name: 'json', kinds: JSON_ADAPTER_KINDS, enabled: true },
  { name: 'openui', kinds: ['chart.board'], enabled: true },
]);

export interface WorkbenchServiceOptions {
  readonly maxCachedResultsPerTenant?: number;
  readonly maxCachedRowsPerTenant?: number;
  readonly maxViewsPerTenant?: number;
  readonly pinnedChartDigest?: string;
  readonly linkMaxHops?: number;
  readonly linkChannels?: readonly LinkChannelDeclaration[];
  readonly transports?: TransportDeployment;
  readonly auditEnabled?: boolean;
  readonly supportedMajors?: readonly number[];
  readonly allowThirdPartyRenderers?: boolean;
  readonly rendererDefaultPriority?: number;
  readonly actionForwarding?: boolean;
  readonly copy?: WorkbenchCopyConfig;
  readonly statePath?: string;
  readonly persistenceEnabled?: boolean;
  readonly controlPlane?: WorkbenchControlPlane;
}

/** Candidate execution context carried from the HTTP request into a control-plane call. */
export interface ActionExecutionContext {
  readonly principal?: string;
  readonly headers?: Readonly<Record<string, string | string[] | undefined>>;
}

/** Control-plane target executed for a whitelisted view action. */
export interface WorkbenchActionExecutionRequest {
  readonly tenant: string;
  readonly principal: string;
  readonly roles: readonly string[];
  readonly target: ActionTarget;
  readonly payload: JsonValue;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
}

/** Port that executes a view action's forwarded control-plane target. */
export interface WorkbenchControlPlane {
  execute(request: WorkbenchActionExecutionRequest): ActionExecutionResult | Promise<ActionExecutionResult>;
}

/** Per-request exit options for reading one view. */
export interface ViewReadOptions {
  readonly window?: WindowRequest;
  readonly locale?: string;
}

export interface StreamOptions {
  readonly requirements?: TransportRequirements;
  readonly lastEventId?: string;
}

/** Transport sink for a long-lived incremental subscription stream. */
export interface StreamSink {
  write(chunk: string): void;
  end(): void;
  onClose(listener: () => void): void;
}

export interface FollowStreamOptions {
  readonly requirements?: TransportRequirements;
  readonly lastEventId?: string;
  readonly maxEvents: number;
  readonly timeoutMs: number;
}

export interface FollowStreamHandle {
  readonly close: () => void;
}

type PendingLinkOp =
  | { readonly kind: 'publish'; readonly channel: string; readonly value: JsonValue }
  | { readonly kind: 'rebase'; readonly epoch: number };

interface FollowSubscriber {
  readonly tenant: string;
  readonly viewId: string;
  readonly stream: AguiStream;
  readonly sink: StreamSink;
  readonly maxEvents: number;
  emitted: number;
  closed: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export interface WorkbenchAuditView {
  readonly sessionId: string;
  readonly length: number;
  readonly head: string;
  readonly verification: WorkbenchAuditVerification;
  readonly entries: readonly WorkbenchAuditEntry[];
}

interface CachedRows {
  readonly columns: readonly string[];
  readonly rows: readonly Readonly<Record<string, unknown>>[];
}

export interface ViewCompileResult {
  readonly view: ViewDescriptor;
  readonly numericProps: number;
}

export interface StreamCompileResult {
  readonly adapter: string;
  readonly program: string;
  readonly chunks: readonly string[];
  readonly events: readonly AgUiEvent[];
}

export interface ViewReadResult {
  readonly view: ViewDescriptor;
  readonly renderer: string;
  readonly considered: number;
  readonly redactions: RedactionReport;
  readonly window?: WindowSpec;
  readonly copy?: CopyReport;
  readonly degraded?: { readonly unsatisfied: readonly string[]; readonly considered: number };
}

export interface AdapterDescriptor {
  readonly name: string;
  readonly kinds: readonly string[];
  readonly enabled: boolean;
}

/** Compile a validated descriptor through a named presentation adapter. */
export function adaptView(view: ViewDescriptor, adapter: string): JsonValue {
  if (adapter === 'openui') return openUiProgram(view);
  if (adapter === 'json') {
    if (!JSON_ADAPTER_KINDS.includes(view.kind)) {
      throw new NovaError('E_ADAPTER_UNSUPPORTED', `json adapter does not support kind ${view.kind}`, {
        kind: view.kind,
      });
    }
    return view as unknown as JsonValue;
  }
  throw new NovaError('E_ADAPTER_UNSUPPORTED', `adapter ${adapter} is not registered`, { adapter });
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new NovaError('E_VIEW_BAD_INPUT', `${field} must be a non-empty string`);
  }
  return value;
}

function requireLinkString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new NovaError('E_LINK_BAD_INPUT', `${field} must be a non-empty string`);
  }
  return value;
}

interface RestoredResultSet {
  readonly queryRef: string;
  readonly columns: readonly string[];
  readonly rows: readonly Readonly<Record<string, unknown>>[];
}

function collectQueryRefs(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectQueryRefs(item, out);
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (key === 'queryRef') {
      if (typeof child === 'string') out.add(child);
    } else {
      collectQueryRefs(child, out);
    }
  }
}

function restoreViews(raw: unknown, maxViews: number): readonly ViewDescriptor[] {
  if (!Array.isArray(raw)) throw workbenchStateCorrupt('views must be an array');
  if (raw.length > maxViews) {
    throw workbenchStateCorrupt(`views must contain at most ${maxViews} entries`);
  }
  const views: ViewDescriptor[] = [];
  const seen = new Set<string>();
  raw.forEach((entry, index) => {
    let view: ViewDescriptor;
    try {
      view = validateViewDescriptor(entry).view;
    } catch (error) {
      const message = String(error).replace(/^NovaError:\s+/, '');
      throw workbenchStateCorrupt(`views[${index}]: ${message}`);
    }
    if (seen.has(view.viewId)) {
      throw workbenchStateCorrupt(`views[${index}]: duplicate viewId ${view.viewId}`);
    }
    seen.add(view.viewId);
    views.push(view);
  });
  return views;
}

function validateStoredJson(value: unknown, path: string): void {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw workbenchStateCorrupt(`${path} must be a finite number`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      validateStoredJson(item, `${path}[${index}]`);
    });
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      validateStoredJson(child, `${path}.${key}`);
    }
  }
}

function restoreResults(
  raw: unknown,
  maxResults: number,
  maxRows: number,
): readonly RestoredResultSet[] {
  if (!Array.isArray(raw)) throw workbenchStateCorrupt('data must be an array');
  if (raw.length > maxResults) {
    throw workbenchStateCorrupt(`data must contain at most ${maxResults} entries`);
  }
  const results: RestoredResultSet[] = [];
  const seen = new Set<string>();
  let total = 0;
  raw.forEach((entry, index) => {
    const record = workbenchStateRecord(entry, `data[${index}]`);
    for (const key of Object.keys(record)) {
      if (key !== 'queryRef' && key !== 'columns' && key !== 'rows') {
        throw workbenchStateCorrupt(`unknown data[${index}] key ${key}`);
      }
    }
    const queryRef = record.queryRef;
    if (typeof queryRef !== 'string' || queryRef.length === 0) {
      throw workbenchStateCorrupt(`data[${index}].queryRef must be a non-empty string`);
    }
    if (seen.has(queryRef)) {
      throw workbenchStateCorrupt(`data[${index}]: duplicate queryRef ${queryRef}`);
    }
    seen.add(queryRef);
    const columns = record.columns;
    if (!Array.isArray(columns)) throw workbenchStateCorrupt(`data[${index}].columns must be an array`);
    const seenColumns = new Set<string>();
    for (const [columnIndex, column] of columns.entries()) {
      if (typeof column !== 'string' || column.length === 0) {
        throw workbenchStateCorrupt(`data[${index}].columns[${columnIndex}] must be a non-empty string`);
      }
      if (seenColumns.has(column)) {
        throw workbenchStateCorrupt(`data[${index}]: duplicate column ${column}`);
      }
      seenColumns.add(column);
    }
    const rows = record.rows;
    if (!Array.isArray(rows)) throw workbenchStateCorrupt(`data[${index}].rows must be an array`);
    total += rows.length;
    if (total > maxRows) {
      throw workbenchStateCorrupt(`data must contain at most ${maxRows} rows`);
    }
    rows.forEach((row, rowIndex) => {
      if (!isPlainObject(row)) {
        throw workbenchStateCorrupt(`data[${index}].rows[${rowIndex}] must be an object`);
      }
      validateStoredJson(row, `data[${index}].rows[${rowIndex}]`);
    });
    results.push({
      queryRef,
      columns: columns as string[],
      rows: rows as Readonly<Record<string, unknown>>[],
    });
  });
  return results;
}

/**
 * Workbench capability service: owns the renderer registry, a bounded per-tenant
 * view store and a bounded result-set cache keyed by `queryRef`. Views carry
 * references only; rows are served separately by reference.
 */
export class WorkbenchService {
  readonly #engine: WorkbenchQueryEngine;
  readonly #registry: RendererRegistry;
  readonly #views = new Map<string, Map<string, ViewDescriptor>>();
  readonly #data = new Map<string, Map<string, CachedRows>>();
  readonly #maxCachedResults: number;
  readonly #maxCachedRows: number;
  readonly #maxViews: number;
  readonly #pinnedChartDigest: string | undefined;
  readonly #linkMaxHops: number | undefined;
  readonly #linkChannels: readonly LinkChannelDeclaration[];
  readonly #transports: TransportDeployment;
  readonly #auditEnabled: boolean;
  readonly #allowThirdParty: boolean;
  readonly #rendererDefaultPriority: number;
  readonly #actionForwarding: boolean;
  readonly #controlPlane: WorkbenchControlPlane | undefined;
  readonly #copy: WorkbenchCopyConfig;
  readonly #links = new Map<string, LinkBus>();
  readonly #audits = new Map<string, WorkbenchAuditLog>();
  readonly #followers = new Set<FollowSubscriber>();
  readonly #stateStore: WorkbenchStateStore | null;
  readonly #pendingLinks = new Map<string, PendingLinkOp[]>();
  readonly #pendingViews = new Map<string, Map<string, ViewDescriptor | null>>();
  readonly #pendingData = new Map<string, Map<string, RestoredResultSet | null>>();
  readonly #pendingAudit = new Map<string, AuditAppendInput[]>();

  constructor(engine: WorkbenchQueryEngine, options: WorkbenchServiceOptions = {}) {
    this.#engine = engine;
    this.#registry = createRendererRegistry({
      ...(options.supportedMajors === undefined ? {} : { supportedMajors: options.supportedMajors }),
    });
    this.#maxCachedResults = options.maxCachedResultsPerTenant ?? DEFAULT_MAX_CACHED_RESULTS;
    this.#maxCachedRows = options.maxCachedRowsPerTenant ?? DEFAULT_MAX_CACHED_ROWS;
    this.#maxViews = options.maxViewsPerTenant ?? DEFAULT_MAX_VIEWS;
    this.#pinnedChartDigest = options.pinnedChartDigest;
    this.#linkMaxHops = options.linkMaxHops;
    this.#linkChannels = options.linkChannels ?? [];
    this.#transports = options.transports ?? {};
    this.#auditEnabled = options.auditEnabled === true;
    this.#allowThirdParty = options.allowThirdPartyRenderers === true;
    this.#rendererDefaultPriority = options.rendererDefaultPriority ?? 100;
    this.#actionForwarding = options.actionForwarding !== false;
    this.#controlPlane = options.controlPlane;
    this.#copy = options.copy ?? DEFAULT_COPY_CONFIG;
    this.#stateStore =
      options.statePath === undefined
        ? null
        : new WorkbenchStateStore({
            enabled: options.persistenceEnabled !== false,
            path: options.statePath,
          });
    this.#restoreState();
  }

  renderers(): readonly RendererDescriptor[] {
    return this.#registry.list();
  }

  registerRenderer(body: unknown): RendererDescriptor {
    if (!this.#allowThirdParty) {
      throw new NovaError(
        'E_THIRD_PARTY_RENDERER_DISABLED',
        'third-party renderer registration is disabled in this deployment',
      );
    }
    return this.#registry.register(body, false, this.#rendererDefaultPriority);
  }

  removeRenderer(name: string, force = false): {
    readonly removed: string;
    readonly kinds: readonly string[];
    readonly acceptsMajors: readonly number[];
    readonly builtin: boolean;
  } {
    const { removed } = this.#registry.remove(name, force);
    return {
      removed: removed.name,
      kinds: [...removed.kinds],
      acceptsMajors: [...removed.acceptsMajors],
      builtin: removed.builtin === true,
    };
  }

  capabilities(): {
    readonly contract: WorkbenchContract;
    readonly supportedMajors: readonly number[];
    readonly coreCapabilities: readonly string[];
    readonly offered: readonly string[];
    readonly renderers: readonly RendererDescriptor[];
  } {
    const renderers = this.#registry.list();
    const offered = [...new Set(renderers.flatMap((renderer) => renderer.capabilities))].sort();
    return {
      contract: { name: 'novadb.workbench.view', major: 1, minor: 0 },
      supportedMajors: this.#registry.supportedMajors,
      coreCapabilities: [...CORE_CAPABILITIES],
      offered,
      renderers,
    };
  }

  chartContract(): ChartContractReport {
    return chartContract(this.#pinnedChartDigest);
  }

  adapters(): readonly AdapterDescriptor[] {
    return ADAPTERS;
  }

  manifest(): ReturnType<typeof buildUiManifest> {
    return buildUiManifest(this.#registry.list());
  }

  compileChart(tenant: string, body: unknown): ViewCompileResult {
    this.#syncState();
    if (!isPlainObject(body)) throw new NovaError('E_VIEW_BAD_INPUT', 'chart compile body must be an object');
    for (const key of Object.keys(body)) {
      if (DENIED_CHART_INPUT_KEYS.includes(key)) {
        throw new NovaError('E_VIEW_GUARD_REJECTED', `argument ${key} is not accepted by chart compilation`, {
          cause: 'NL2C_E_GUARD_REJECTED',
          argument: key,
        });
      }
      if (!COMPILE_KEYS.has(key)) {
        throw new NovaError('E_VIEW_BAD_INPUT', `chart compile field ${key} is not supported`, { field: key });
      }
    }
    const question = requireString(body.question, 'question');
    const hasQuery = body.query !== undefined;
    const hasRowsRef = body.rowsRef !== undefined;
    if (hasQuery === hasRowsRef) {
      throw new NovaError('E_VIEW_BAD_INPUT', 'chart compile accepts exactly one of query or rowsRef');
    }
    let rows: readonly Readonly<Record<string, unknown>>[];
    let columns: readonly string[];
    if (hasRowsRef) {
      const rowsRef = requireString(body.rowsRef, 'rowsRef');
      const cached = this.#data.get(tenant)?.get(rowsRef);
      if (cached === undefined) {
        throw new NovaError('E_VIEW_BAD_INPUT', `rowsRef ${rowsRef} does not name a cached result set`);
      }
      rows = cached.rows;
      columns = cached.columns;
    } else {
      if (!isPlainObject(body.query)) throw new NovaError('E_VIEW_BAD_INPUT', 'query must be an object');
      const outcome = this.#engine.query(body.query, tenant);
      const mapped: Readonly<Record<string, unknown>>[] = [];
      for (const row of outcome.results.rows) {
        if (!isPlainObject(row)) {
          throw new NovaError('E_VIEW_BAD_INPUT', 'chart source rows must be JSON objects');
        }
        mapped.push(row);
      }
      rows = mapped;
      columns = rows.length === 0 ? [] : Object.keys(rows[0]!);
    }
    const compiled = compileChartBoard({
      question,
      rows,
      columns,
      ...(body.preferredMark === undefined ? {} : { preferredMark: requireString(body.preferredMark, 'preferredMark') }),
      ...(body.title === undefined ? {} : { title: requireString(body.title, 'title') }),
      ...(body.queryRefOrder === undefined
        ? {}
        : { queryRefOrder: body.queryRefOrder as 'as-given' | 'sorted' }),
    });
    const queryRef = requireString(compiled.view.payload.queryRef, 'queryRef');
    this.#cacheRows(tenant, queryRef, columns, rows);
    this.#storeView(tenant, compiled.view);
    this.#persist();
    return compiled;
  }

  #cacheRows(
    tenant: string,
    queryRef: string,
    columns: readonly string[],
    rows: readonly Readonly<Record<string, unknown>>[],
  ): void {
    if (rows.length > this.#maxCachedRows) return;
    let table = this.#data.get(tenant);
    if (table === undefined) {
      table = new Map();
      this.#data.set(tenant, table);
    }
    if (table.has(queryRef)) table.delete(queryRef);
    let total = 0;
    for (const cached of table.values()) total += cached.rows.length;
    while (table.size > 0 && total + rows.length > this.#maxCachedRows) {
      const oldestKey = table.keys().next().value as string;
      const evicted = table.get(oldestKey)!;
      table.delete(oldestKey);
      total -= evicted.rows.length;
      this.#recordData(tenant, oldestKey, null);
    }
    table.set(queryRef, { columns: [...columns], rows });
    this.#recordData(tenant, queryRef, { queryRef, columns: [...columns], rows });
    for (;;) {
      if (table.size <= this.#maxCachedResults) break;
      const oldestKey = table.keys().next().value as string;
      table.delete(oldestKey);
      this.#recordData(tenant, oldestKey, null);
    }
  }

  #storeView(tenant: string, view: ViewDescriptor): void {
    let table = this.#views.get(tenant);
    if (table === undefined) {
      table = new Map();
      this.#views.set(tenant, table);
    }
    if (table.has(view.viewId)) table.delete(view.viewId);
    while (table.size >= this.#maxViews) {
      const oldestKey = table.keys().next().value as string;
      table.delete(oldestKey);
    }
    table.set(view.viewId, view);
    this.#recordView(tenant, view.viewId, view);
  }

  #tracksPersistedChanges(): boolean {
    const store = this.#stateStore;
    return store !== null && store.enabled;
  }

  #recordView(tenant: string, viewId: string, view: ViewDescriptor | null): void {
    if (!this.#tracksPersistedChanges()) return;
    let table = this.#pendingViews.get(tenant);
    if (table === undefined) {
      table = new Map();
      this.#pendingViews.set(tenant, table);
    }
    table.delete(viewId);
    table.set(viewId, view);
  }

  #recordData(tenant: string, queryRef: string, entry: RestoredResultSet | null): void {
    if (!this.#tracksPersistedChanges()) return;
    let table = this.#pendingData.get(tenant);
    if (table === undefined) {
      table = new Map();
      this.#pendingData.set(tenant, table);
    }
    table.delete(queryRef);
    table.set(queryRef, entry);
  }

  #recordLink(tenant: string, op: PendingLinkOp): void {
    if (!this.#tracksPersistedChanges()) return;
    let ops = this.#pendingLinks.get(tenant);
    if (ops === undefined) {
      ops = [];
      this.#pendingLinks.set(tenant, ops);
    }
    ops.push(op);
  }

  #recordAudit(tenant: string, input: AuditAppendInput): void {
    if (!this.#tracksPersistedChanges()) return;
    let entries = this.#pendingAudit.get(tenant);
    if (entries === undefined) {
      entries = [];
      this.#pendingAudit.set(tenant, entries);
    }
    entries.push(input);
  }

  getData(
    tenant: string,
    queryRef: string,
    request?: DataSortRequest,
  ): {
    readonly queryRef: string;
    readonly columns: readonly string[];
    readonly rows: readonly Readonly<Record<string, unknown>>[];
    readonly rowCount: number;
    readonly sort?: DataSort;
  } {
    this.#syncState();
    const cached = this.#data.get(tenant)?.get(queryRef);
    if (cached === undefined) {
      throw new NovaError('E_NOT_FOUND', `result set ${queryRef} is not cached for this tenant`);
    }
    if (request === undefined) {
      return { queryRef, columns: cached.columns, rows: cached.rows, rowCount: cached.rows.length };
    }
    const sort = resolveDataSort(cached.columns, request);
    return {
      queryRef,
      columns: cached.columns,
      rows: sortRows(cached.rows, sort),
      rowCount: cached.rows.length,
      sort,
    };
  }

  evictData(tenant: string, queryRef: string): { readonly evicted: string; readonly rows: number } {
    this.#syncState();
    const table = this.#data.get(tenant);
    const cached = table?.get(queryRef);
    if (table === undefined || cached === undefined) {
      throw new NovaError('E_NOT_FOUND', `result set ${queryRef} is not cached for this tenant`);
    }
    table.delete(queryRef);
    if (table.size === 0) this.#data.delete(tenant);
    this.#recordData(tenant, queryRef, null);
    this.#persist();
    return { evicted: queryRef, rows: cached.rows.length };
  }

  deleteView(
    tenant: string,
    viewId: string,
  ): { readonly removed: string; readonly evictedQueryRefs: readonly string[] } {
    this.#syncState();
    const table = this.#views.get(tenant);
    const view = table?.get(viewId);
    if (table === undefined || view === undefined) {
      throw new NovaError('E_VIEW_NOT_FOUND', `view ${viewId} does not exist`);
    }
    for (const subscriber of [...this.#followers]) {
      if (subscriber.tenant === tenant && subscriber.viewId === viewId) {
        this.#closeFollow(subscriber, true);
      }
    }
    table.delete(viewId);
    if (table.size === 0) this.#views.delete(tenant);
    this.#recordView(tenant, viewId, null);
    const ownRefs = new Set<string>();
    collectQueryRefs(view, ownRefs);
    const survivingRefs = new Set<string>();
    for (const remaining of this.#views.get(tenant)?.values() ?? []) {
      collectQueryRefs(remaining, survivingRefs);
    }
    const data = this.#data.get(tenant);
    const evictedQueryRefs: string[] = [];
    if (data !== undefined) {
      for (const queryRef of [...ownRefs].sort()) {
        if (survivingRefs.has(queryRef) || !data.has(queryRef)) continue;
        data.delete(queryRef);
        this.#recordData(tenant, queryRef, null);
        evictedQueryRefs.push(queryRef);
      }
      if (data.size === 0) this.#data.delete(tenant);
    }
    this.#persist();
    return { removed: viewId, evictedQueryRefs };
  }

  listViews(tenant: string): readonly { readonly viewId: string; readonly kind: string; readonly title?: string }[] {
    this.#syncState();
    const table = this.#views.get(tenant);
    if (table === undefined) return [];
    return [...table.values()].map((view) => ({
      viewId: view.viewId,
      kind: view.kind,
      ...(view.title === undefined ? {} : { title: view.title }),
    }));
  }

  getView(
    tenant: string,
    viewId: string,
    requirements: RenderRequirements,
    roles: readonly string[],
    options: ViewReadOptions = {},
  ): ViewReadResult {
    this.#syncState();
    const stored = this.#views.get(tenant)?.get(viewId);
    if (stored === undefined) throw new NovaError('E_VIEW_NOT_FOUND', `view ${viewId} does not exist`);
    const redacted = applyViewAcl(stored, roles);
    let view = redacted.view;
    let windowSpec: WindowSpec | undefined;
    if (options.window !== undefined) {
      const page = paginateView(view, options.window);
      view = page.view;
      windowSpec = page.window;
    }
    let copy: CopyReport | undefined;
    if (options.locale !== undefined) {
      const localized = localizeView(view, options.locale, this.#copy);
      view = localized.view;
      copy = localized.copy;
    }
    const decision: RenderDecision = this.#registry.negotiate(view, requirements);
    return {
      view,
      renderer: decision.renderer,
      considered: decision.considered,
      redactions: redacted.redactions,
      ...(windowSpec === undefined ? {} : { window: windowSpec }),
      ...(copy === undefined ? {} : { copy }),
      ...(decision.degraded === undefined ? {} : { degraded: decision.degraded }),
    };
  }

  storeDescriptor(tenant: string, body: unknown): ViewDescriptor {
    this.#syncState();
    const { view } = validateViewDescriptor(body);
    this.#storeView(tenant, view);
    this.#persist();
    return view;
  }

  createLayout(tenant: string, body: unknown): ViewDescriptor {
    this.#syncState();
    const descriptor = buildLayoutView(body, (viewId) => this.#views.get(tenant)?.get(viewId));
    this.#storeView(tenant, descriptor);
    this.#persist();
    return descriptor;
  }

  getLayout(
    tenant: string,
    layoutId: string,
    roles: readonly string[] = [],
  ): { readonly view: ViewDescriptor; readonly redactions: RedactionReport } {
    this.#syncState();
    const stored = this.#views.get(tenant)?.get(layoutId);
    if (stored === undefined) throw new NovaError('E_VIEW_NOT_FOUND', `view ${layoutId} does not exist`);
    if (!isLayoutView(stored)) {
      throw new NovaError('E_NOT_A_LAYOUT', `view ${layoutId} is not a workbench.layout`, { layoutId });
    }
    const redacted = applyViewAcl(stored, roles);
    return { view: redacted.view, redactions: redacted.redactions };
  }

  dispatchAction(tenant: string, body: unknown, roles: readonly string[] = []): ActionDispatchResult {
    this.#syncState();
    if (!this.#actionForwarding) {
      throw new NovaError('E_ACTION_FORWARDING_DISABLED', 'view action forwarding is disabled');
    }
    const { request, event, forwarded } = this.#planAction(tenant, body);
    return this.#recordDispatch(tenant, request, event, forwarded, roles, undefined);
  }

  /**
   * Dispatch a view action and, when a control plane is wired and the action
   * has a whitelisted forwarding target, execute that target before recording
   * the audit entry. A target whose control-plane route is not registered
   * fails closed with `E_ACTION_TARGET_UNAVAILABLE` and writes no accepted
   * audit entry.
   */
  async executeAction(
    tenant: string,
    body: unknown,
    roles: readonly string[] = [],
    context: ActionExecutionContext = {},
  ): Promise<ActionDispatchResult> {
    if (!this.#actionForwarding) {
      throw new NovaError('E_ACTION_FORWARDING_DISABLED', 'view action forwarding is disabled');
    }
    const { request, event, forwarded, forwardBody } = this.#planAction(tenant, body);
    const controlPlane = this.#controlPlane;
    if (forwarded === undefined || controlPlane === undefined) {
      return this.#recordDispatch(tenant, request, event, forwarded, roles, undefined);
    }
    const execution = await controlPlane.execute({
      tenant,
      principal: context.principal ?? '',
      roles,
      target: forwarded,
      payload: forwardBody,
      headers: context.headers ?? {},
    });
    return this.#recordDispatch(tenant, request, event, forwarded, roles, execution);
  }

  #planAction(
    tenant: string,
    body: unknown,
  ): {
    readonly request: ParsedActionRequest;
    readonly event: ReturnType<typeof buildActionEvent>;
    readonly forwarded: ActionTarget | undefined;
    readonly forwardBody: JsonValue;
  } {
    const request = parseActionRequest(body);
    const view = this.#views.get(tenant)?.get(request.viewId);
    const action = view?.actions?.find((entry) => entry.id === request.actionId);
    if (view === undefined || action === undefined) {
      throw new NovaError(
        'E_UI_UNKNOWN_ACTION',
        `view ${request.viewId} has no action ${request.actionId}`,
        { viewId: request.viewId, actionId: request.actionId },
      );
    }
    const forward = forwardRequest(request.actionId, request.payload);
    return {
      request,
      event: buildActionEvent(request.viewId, request.actionId, request.payload),
      forwarded: forward?.target,
      forwardBody: forward?.body ?? {},
    };
  }

  #recordDispatch(
    tenant: string,
    request: ParsedActionRequest,
    event: ReturnType<typeof buildActionEvent>,
    forwarded: ActionTarget | undefined,
    roles: readonly string[],
    execution: ActionExecutionResult | undefined,
  ): ActionDispatchResult {
    const entry = this.#appendAudit(tenant, {
      op: 'action.dispatch',
      target: request.viewId,
      subject: request.actionId,
      roles,
      result: { accepted: true, actionId: request.actionId },
    });
    return {
      accepted: true,
      event,
      ...(forwarded === undefined ? {} : { forwarded }),
      ...(execution === undefined
        ? {}
        : {
            execution: {
              status: execution.status,
              ...(execution.results === undefined ? {} : { results: execution.results }),
            },
          }),
      ...(entry === undefined ? {} : { audit: { seq: entry.seq, head: entry.hash } }),
    };
  }

  compileView(tenant: string, body: unknown): { readonly adapter: string; readonly program: JsonValue } {
    this.#syncState();
    if (!isPlainObject(body)) throw new NovaError('E_VIEW_BAD_INPUT', 'compile body must be an object');
    for (const key of Object.keys(body)) {
      if (!COMPILE_VIEW_KEYS.has(key)) {
        throw new NovaError('E_VIEW_BAD_INPUT', `compile field ${key} is not supported`, { field: key });
      }
    }
    const viewId = requireString(body.viewId, 'viewId');
    const adapter = requireString(body.adapter, 'adapter');
    const view = this.#views.get(tenant)?.get(viewId);
    if (view === undefined) throw new NovaError('E_VIEW_NOT_FOUND', `view ${viewId} does not exist`);
    return { adapter, program: adaptView(view, adapter) };
  }

  /**
   * Compile a stored view through a text presentation adapter into a bounded
   * AG-UI event stream: run/step bounds with one multi-delta text message whose
   * deltas reassemble the exact program in order.
   */
  compileStream(tenant: string, viewId: string, adapter: string): StreamCompileResult {
    this.#syncState();
    const view = this.#views.get(tenant)?.get(viewId);
    if (view === undefined) throw new NovaError('E_VIEW_NOT_FOUND', `view ${viewId} does not exist`);
    const program = adaptView(view, adapter);
    if (typeof program !== 'string') {
      throw new NovaError('E_ADAPTER_UNSUPPORTED', `adapter ${adapter} does not produce streamable text`, {
        adapter,
      });
    }
    const chunks = splitOpenUiChunks(program);
    const stream = new AguiStream(`thread-${viewId}`, `run-compile-${viewId}`);
    stream.start();
    stream.step('compile');
    stream.textParts(chunks);
    stream.stepFinished('compile');
    stream.finish();
    return { adapter, program, chunks, events: stream.events };
  }

  transportCatalog(): TransportCatalog {
    return transportCatalog(this.#transports.offered);
  }

  negotiateTransport(requirements: TransportRequirements = {}): TransportDecision {
    return negotiateTransport(requirements, this.#transports);
  }

  #linkBus(tenant: string): LinkBus {
    let bus = this.#links.get(tenant);
    if (bus === undefined) {
      bus = new LinkBus({
        ...(this.#linkMaxHops === undefined ? {} : { maxHops: this.#linkMaxHops }),
        channels: this.#linkChannels,
      });
      this.#links.set(tenant, bus);
    }
    return bus;
  }

  linkSnapshot(tenant: string): LinkSnapshot {
    this.#syncState();
    return this.#linkBus(tenant).snapshot();
  }

  linkPublish(tenant: string, body: unknown): LinkDelivery {
    this.#syncState();
    if (!isPlainObject(body)) throw new NovaError('E_LINK_BAD_INPUT', 'link publish body must be an object');
    for (const key of Object.keys(body)) {
      if (!LINK_PUBLISH_KEYS.has(key)) {
        throw new NovaError('E_LINK_BAD_INPUT', `link publish field ${key} is not supported`, { field: key });
      }
    }
    const channel = requireLinkString(body.channel, 'channel');
    if (!('value' in body)) throw new NovaError('E_LINK_BAD_INPUT', 'link publish requires a value');
    const viewId = requireLinkString(body.viewId, 'viewId');
    if (body.epoch !== undefined && (typeof body.epoch !== 'number' || !Number.isInteger(body.epoch))) {
      throw new NovaError('E_LINK_BAD_INPUT', 'epoch must be an integer');
    }
    const delivery = this.#linkBus(tenant).publish({
      channel,
      value: body.value as JsonValue,
      viewId,
      ...(body.epoch === undefined ? {} : { epoch: body.epoch as number }),
    });
    this.#recordLink(tenant, { kind: 'publish', channel: delivery.channel, value: delivery.value });
    this.#persist();
    this.#notifyFollowers(tenant, {
      kind: 'publish',
      channel: delivery.channel,
      value: delivery.value,
      linkSeq: delivery.seq,
      delivered: [...delivery.delivered],
      skipped: [...delivery.skipped],
      errors: delivery.errors as unknown as JsonValue,
    });
    return delivery;
  }

  linkRebase(tenant: string, body: unknown): LinkRebaseResult {
    this.#syncState();
    if (!isPlainObject(body)) throw new NovaError('E_LINK_BAD_INPUT', 'link rebase body must be an object');
    for (const key of Object.keys(body)) {
      if (!LINK_REBASE_KEYS.has(key)) {
        throw new NovaError('E_LINK_BAD_INPUT', `link rebase field ${key} is not supported`, { field: key });
      }
    }
    const epoch = body.epoch;
    if (typeof epoch !== 'number' || !Number.isInteger(epoch)) {
      throw new NovaError('E_LINK_BAD_INPUT', 'epoch must be an integer');
    }
    const result = this.#linkBus(tenant).rebase(epoch);
    this.#recordLink(tenant, { kind: 'rebase', epoch });
    this.#persist();
    this.#notifyFollowers(tenant, {
      kind: 'rebase',
      from: result.from,
      epoch: result.epoch,
      cleared: [...result.cleared],
      linkSeq: result.seq,
    });
    return result;
  }

  #auditLog(tenant: string): WorkbenchAuditLog {
    if (!this.#auditEnabled) {
      throw new NovaError('E_NOT_FOUND', 'workbench session audit is disabled');
    }
    let log = this.#audits.get(tenant);
    if (log === undefined) {
      log = new WorkbenchAuditLog();
      this.#audits.set(tenant, log);
    }
    return log;
  }

  #appendAudit(tenant: string, input: Omit<AuditAppendInput, 'tick'>): WorkbenchAuditEntry | undefined {
    if (!this.#auditEnabled) return undefined;
    const log = this.#auditLog(tenant);
    const full: AuditAppendInput = { tick: log.length, ...input };
    log.append(full);
    this.#recordAudit(tenant, full);
    this.#persist();
    return this.#audits.get(tenant)?.entries().at(-1);
  }

  /**
   * Re-read the persisted state when another process replaced the state file
   * since this service last read or wrote it, merging any local pending
   * changes so reads reflect the latest shared views, links and audit chain.
   */
  #syncState(): void {
    const store = this.#stateStore;
    if (store === null) return;
    const loaded = store.snapshot();
    if (loaded === null) return;
    this.#applyPersistedState(this.#mergeState(loaded));
  }

  #restoreState(): void {
    const store = this.#stateStore;
    if (store === null) return;
    const loaded = store.load();
    if (loaded === null) return;
    this.#applyPersistedState(loaded);
  }

  #applyPersistedState(loaded: PersistedWorkbenchState): void {
    const links = new Map<string, LinkBus>();
    const audits = new Map<string, WorkbenchAuditLog>();
    const views = new Map<string, Map<string, ViewDescriptor>>();
    const data = new Map<string, Map<string, CachedRows>>();
    for (const tenant of Object.keys(loaded.tenants).sort()) {
      try {
        if (tenant.length === 0) {
          throw workbenchStateCorrupt('tenant id must be a non-empty string');
        }
        const raw = workbenchStateRecord(loaded.tenants[tenant], 'tenant');
        for (const key of Object.keys(raw)) {
          if (key !== 'links' && key !== 'audit' && key !== 'views' && key !== 'data') {
            throw workbenchStateCorrupt(`unknown tenant key ${key}`);
          }
        }
        if (!('links' in raw)) throw workbenchStateCorrupt('links is required');
        if (!Array.isArray(raw.audit)) throw workbenchStateCorrupt('audit must be an array');
        const bus = new LinkBus({
          ...(this.#linkMaxHops === undefined ? {} : { maxHops: this.#linkMaxHops }),
          channels: this.#linkChannels,
        });
        bus.restoreState(raw.links);
        links.set(tenant, bus);
        if (this.#auditEnabled) {
          const log = new WorkbenchAuditLog();
          log.restoreState(raw.audit);
          audits.set(tenant, log);
        }
        if ('views' in raw) {
          const restored = restoreViews(raw.views, this.#maxViews);
          if (restored.length > 0) {
            const table = new Map<string, ViewDescriptor>();
            for (const view of restored) table.set(view.viewId, view);
            views.set(tenant, table);
          }
        }
        if ('data' in raw) {
          const results = restoreResults(raw.data, this.#maxCachedResults, this.#maxCachedRows);
          if (results.length > 0) {
            const table = new Map<string, CachedRows>();
            for (const result of results) {
              table.set(result.queryRef, { columns: result.columns, rows: result.rows });
            }
            data.set(tenant, table);
          }
        }
      } catch (error) {
        const message = String(error).replace(/^NovaError:\s+/, '');
        throw workbenchStateCorrupt(`tenants.${tenant}: ${message}`);
      }
    }
    this.#links.clear();
    for (const [tenant, bus] of links) this.#links.set(tenant, bus);
    this.#audits.clear();
    for (const [tenant, log] of audits) this.#audits.set(tenant, log);
    this.#views.clear();
    for (const [tenant, table] of views) this.#views.set(tenant, table);
    this.#data.clear();
    for (const [tenant, table] of data) this.#data.set(tenant, table);
  }

  /**
   * Merge this process's pending changes onto the state another process may
   * have persisted while this one was holding an older snapshot. Only local
   * mutations recorded since the last successful persist are replayed, so
   * stale snapshots never resurrect deleted views or clobber other tenants.
   */
  #mergeState(current: PersistedWorkbenchState): PersistedWorkbenchState {
    const tenantIds = new Set<string>([
      ...Object.keys(current.tenants),
      ...this.#pendingLinks.keys(),
      ...this.#pendingViews.keys(),
      ...this.#pendingData.keys(),
      ...this.#pendingAudit.keys(),
    ]);
    const tenants: Record<string, unknown> = {};
    for (const tenant of [...tenantIds].sort()) {
      const base =
        current.tenants[tenant] ??
        ({ links: { epoch: 0, seq: 0, channels: [] }, audit: [], views: [], data: [] } as const);
      const touched =
        this.#pendingLinks.has(tenant) ||
        this.#pendingViews.has(tenant) ||
        this.#pendingData.has(tenant) ||
        this.#pendingAudit.has(tenant);
      if (!touched) {
        tenants[tenant] = base;
        continue;
      }
      try {
        tenants[tenant] = this.#mergeTenantRecord(
          tenant,
          workbenchStateRecord(base, 'tenant'),
        );
      } catch (error) {
        const message = String(error).replace(/^NovaError:\s+/, '');
        throw workbenchStateCorrupt(`tenants.${tenant}: ${message}`);
      }
    }
    return { version: WORKBENCH_STATE_VERSION, tenants };
  }

  #mergeTenantRecord(tenant: string, raw: Record<string, unknown>): Record<string, unknown> {
    for (const key of Object.keys(raw)) {
      if (key !== 'links' && key !== 'audit' && key !== 'views' && key !== 'data') {
        throw workbenchStateCorrupt(`unknown tenant key ${key}`);
      }
    }
    if (!('links' in raw)) throw workbenchStateCorrupt('links is required');
    if (!Array.isArray(raw.audit)) throw workbenchStateCorrupt('audit must be an array');
    let links = raw.links;
    const linkOps = this.#pendingLinks.get(tenant);
    if (linkOps !== undefined && linkOps.length > 0) {
      const bus = new LinkBus({
        ...(this.#linkMaxHops === undefined ? {} : { maxHops: this.#linkMaxHops }),
        channels: this.#linkChannels,
      });
      bus.restoreState(links);
      for (const op of linkOps) {
        if (op.kind === 'publish') {
          bus.publish({
            channel: op.channel,
            value: op.value,
            viewId: 'novadb-workbench-merge',
          });
        } else if (op.epoch > bus.epoch) {
          bus.rebase(op.epoch);
        }
      }
      links = bus.exportState();
    }
    let audit: unknown = raw.audit;
    const auditAppends = this.#pendingAudit.get(tenant);
    if (auditAppends !== undefined && auditAppends.length > 0) {
      const log = new WorkbenchAuditLog();
      log.restoreState(audit);
      for (const append of auditAppends) log.append(append);
      audit = log.exportState();
    }
    let views: readonly ViewDescriptor[] | undefined;
    if ('views' in raw) views = restoreViews(raw.views, this.#maxViews);
    const pendingViewEntries = this.#pendingViews.get(tenant);
    if (pendingViewEntries !== undefined && pendingViewEntries.size > 0) {
      const table = new Map<string, ViewDescriptor>();
      for (const view of views ?? []) table.set(view.viewId, view);
      for (const [viewId, view] of pendingViewEntries) {
        table.delete(viewId);
        if (view !== null) table.set(viewId, view);
      }
      while (table.size > this.#maxViews) {
        const oldest = table.keys().next().value as string;
        table.delete(oldest);
      }
      views = [...table.values()];
    }
    let data: readonly RestoredResultSet[] | undefined;
    if ('data' in raw) data = restoreResults(raw.data, this.#maxCachedResults, this.#maxCachedRows);
    const pendingDataEntries = this.#pendingData.get(tenant);
    if (pendingDataEntries !== undefined && pendingDataEntries.size > 0) {
      const table = new Map<string, CachedRows>();
      for (const entry of data ?? []) {
        table.set(entry.queryRef, { columns: entry.columns, rows: entry.rows });
      }
      for (const [queryRef, entry] of pendingDataEntries) {
        table.delete(queryRef);
        if (entry !== null) table.set(queryRef, { columns: entry.columns, rows: entry.rows });
      }
      let totalRows = 0;
      for (const cached of table.values()) totalRows += cached.rows.length;
      while (table.size > 0 && totalRows > this.#maxCachedRows) {
        const oldest = table.keys().next().value as string;
        const evicted = table.get(oldest)!;
        table.delete(oldest);
        totalRows -= evicted.rows.length;
      }
      while (table.size > this.#maxCachedResults) {
        const oldest = table.keys().next().value as string;
        table.delete(oldest);
      }
      data = [...table.entries()].map(([queryRef, cached]) => ({
        queryRef,
        columns: cached.columns,
        rows: cached.rows,
      }));
    }
    const out: Record<string, unknown> = { links, audit };
    if (views !== undefined) out.views = views;
    if (data !== undefined) out.data = data;
    return out;
  }

  #persist(): void {
    const store = this.#stateStore;
    if (store === null || !store.enabled) return;
    const tenants: Record<
      string,
      {
        readonly links: PersistedLinkBusState;
        readonly audit: readonly WorkbenchAuditEntry[];
        readonly views: readonly ViewDescriptor[];
        readonly data: readonly RestoredResultSet[];
      }
    > = {};
    const ids = new Set<string>([
      ...this.#links.keys(),
      ...this.#audits.keys(),
      ...this.#views.keys(),
      ...this.#data.keys(),
    ]);
    for (const tenant of [...ids].sort()) {
      const bus = this.#links.get(tenant);
      const log = this.#audits.get(tenant);
      const views = [...(this.#views.get(tenant)?.values() ?? [])];
      const data = [...(this.#data.get(tenant)?.entries() ?? [])].map(([queryRef, cached]) => ({
        queryRef,
        columns: cached.columns,
        rows: cached.rows,
      }));
      tenants[tenant] = {
        links: bus === undefined ? { epoch: 0, seq: 0, channels: [] } : bus.exportState(),
        audit: log === undefined ? [] : log.exportState(),
        views,
        data,
      };
    }
    const incoming: PersistedWorkbenchState = { version: WORKBENCH_STATE_VERSION, tenants };
    const merged = store.save(incoming, (current) => this.#mergeState(current));
    this.#applyPersistedState(merged);
    this.#pendingLinks.clear();
    this.#pendingViews.clear();
    this.#pendingData.clear();
    this.#pendingAudit.clear();
  }

  audit(tenant: string): WorkbenchAuditView {
    this.#syncState();
    const log = this.#auditLog(tenant);
    return {
      sessionId: `session-${tenant}`,
      length: log.length,
      head: log.head,
      verification: log.verify(),
      entries: log.entries(),
    };
  }

  replay(tenant: string): WorkbenchReplayResult {
    this.#syncState();
    const appends = this.#auditLog(tenant).entries();
    return replayAudit(appends, (entry) => this.#replayEntry(tenant, entry));
  }

  #replayEntry(tenant: string, entry: WorkbenchAuditEntry): JsonValue {
    if (entry.op === 'view.stream' || entry.op === 'view.transcript' || entry.op === 'view.subscribe') {
      const view = this.#views.get(tenant)?.get(entry.target);
      if (view === undefined) throw new NovaError('E_VIEW_NOT_FOUND', `view ${entry.target} does not exist`);
      if (entry.op === 'view.transcript') {
        return formatTranscriptText(entry.target, this.#streamEvents(view, entry.roles));
      }
      if (entry.op === 'view.subscribe') return this.#streamOpenText(view, entry.roles);
      return this.#streamText(view, entry.roles);
    }
    if (entry.op === 'action.dispatch') {
      const view = this.#views.get(tenant)?.get(entry.target);
      const action = view?.actions?.find((candidate) => candidate.id === entry.subject);
      if (view === undefined || action === undefined) {
        throw new NovaError('E_VIEW_NOT_FOUND', `view ${entry.target} no longer offers action ${String(entry.subject)}`);
      }
      return { accepted: true, actionId: action.id };
    }
    throw new NovaError('E_AUDIT_UNKNOWN_OP', `no replay handler for audit op ${entry.op}`, { op: entry.op });
  }

  #streamText(view: ViewDescriptor, roles: readonly string[]): string {
    return formatSseStream(this.#streamEvents(view, roles));
  }

  #streamOpenText(view: ViewDescriptor, roles: readonly string[]): string {
    return formatSseStream(this.#openStream(view, roles).events);
  }

  #openStream(view: ViewDescriptor, roles: readonly string[]): AguiStream {
    const decision = this.#registry.negotiate(view, {});
    const redacted = applyViewAcl(view, roles).view;
    const stream = new AguiStream(`thread-${view.viewId}`, `run-${view.viewId}`);
    stream.start();
    stream.step('render');
    stream.snapshot({ view: redacted as unknown as JsonValue });
    stream.text(`Rendered ${view.kind} with ${decision.renderer}`);
    stream.stepFinished('render');
    return stream;
  }

  #streamEvents(view: ViewDescriptor, roles: readonly string[]): readonly AgUiEvent[] {
    const stream = this.#openStream(view, roles);
    stream.finish();
    return stream.events;
  }

  #requireSse(requirements: TransportRequirements | undefined): void {
    const decision = this.negotiateTransport(requirements ?? {});
    if (decision.transport.name !== 'sse') {
      throw new NovaError(
        'E_TRANSPORT_NOT_ACCEPTABLE',
        `stream endpoint speaks sse; negotiated transport is ${decision.transport.name}`,
        { negotiated: decision.transport.name },
      );
    }
  }

  stream(tenant: string, viewId: string, roles: readonly string[] = [], options: StreamOptions = {}): string {
    this.#syncState();
    const view = this.#views.get(tenant)?.get(viewId);
    if (view === undefined) throw new NovaError('E_VIEW_NOT_FOUND', `view ${viewId} does not exist`);
    this.#requireSse(options.requirements);
    const events = this.#streamEvents(view, roles);
    const full = formatSseStream(events);
    this.#appendAudit(tenant, { op: 'view.stream', target: viewId, roles, result: full });
    if (options.lastEventId === undefined) return full;
    return formatSseStream(resumeFrom(events, options.lastEventId));
  }

  /**
   * Open a long-lived incremental subscription: emit the initial snapshot
   * (optionally after a `Last-Event-ID` marker) and then stream one
   * `CUSTOM workbench.link` event per tenant link publish or rebase until the
   * caller closes, the view is deleted, `maxEvents` live events were sent or
   * `timeoutMs` elapses. Closing with a run finish event appends `RUN_FINISHED`.
   */
  follow(
    tenant: string,
    viewId: string,
    roles: readonly string[],
    options: FollowStreamOptions,
    sink: StreamSink,
  ): FollowStreamHandle {
    this.#syncState();
    const view = this.#views.get(tenant)?.get(viewId);
    if (view === undefined) throw new NovaError('E_VIEW_NOT_FOUND', `view ${viewId} does not exist`);
    this.#requireSse(options.requirements);
    const stream = this.#openStream(view, roles);
    const initial = stream.events;
    const pending = options.lastEventId === undefined ? initial : resumeFrom(initial, options.lastEventId);
    this.#appendAudit(tenant, {
      op: 'view.subscribe',
      target: viewId,
      roles,
      result: formatSseStream(initial),
    });
    for (const event of pending) sink.write(formatSseFrame(event));
    const subscriber: FollowSubscriber = {
      tenant,
      viewId,
      stream,
      sink,
      maxEvents: options.maxEvents,
      emitted: 0,
      closed: false,
      timer: undefined,
    };
    sink.onClose(() => {
      this.#closeFollow(subscriber, false);
    });
    subscriber.timer = setTimeout(() => {
      this.#closeFollow(subscriber, true);
    }, options.timeoutMs);
    this.#followers.add(subscriber);
    return { close: () => this.#closeFollow(subscriber, true) };
  }

  #notifyFollowers(tenant: string, value: JsonValue): void {
    for (const subscriber of [...this.#followers]) {
      if (subscriber.tenant !== tenant) continue;
      const event = subscriber.stream.custom('workbench.link', value);
      subscriber.sink.write(formatSseFrame(event));
      subscriber.emitted += 1;
      if (subscriber.emitted >= subscriber.maxEvents) this.#closeFollow(subscriber, true);
    }
  }

  #closeFollow(subscriber: FollowSubscriber, emitFinish: boolean): void {
    if (subscriber.closed) return;
    subscriber.closed = true;
    this.#followers.delete(subscriber);
    clearTimeout(subscriber.timer);
    if (emitFinish) {
      const event = subscriber.stream.finish();
      subscriber.sink.write(formatSseFrame(event));
    }
    subscriber.sink.end();
  }

  /**
   * Deterministic Markdown transcript of a view's AG-UI stream. Appended to the
   * audit log so replay recomputes the same text and detects drift.
   */
  transcript(tenant: string, viewId: string, roles: readonly string[] = []): string {
    this.#syncState();
    const view = this.#views.get(tenant)?.get(viewId);
    if (view === undefined) throw new NovaError('E_VIEW_NOT_FOUND', `view ${viewId} does not exist`);
    const text = formatTranscriptText(viewId, this.#streamEvents(view, roles));
    this.#appendAudit(tenant, { op: 'view.transcript', target: viewId, roles, result: text });
    return text;
  }
}

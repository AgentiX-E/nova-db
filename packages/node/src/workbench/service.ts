import type {
  AgUiEvent,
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
  WorkbenchAuditEntry,
  WorkbenchAuditVerification,
  WorkbenchContract,
  WorkbenchReplayResult,
} from '@agentix-e/novadb-specs';
import { isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';
import type { Engine } from '../store/engine.ts';
import { AguiStream, formatSseStream } from './agui.ts';
import { WorkbenchAuditLog, replayAudit, type AuditAppendInput } from './audit.ts';
import { DENIED_CHART_INPUT_KEYS, chartContract, compileChartBoard, openUiProgram, type ChartContractReport } from './charts.ts';
import { LinkBus } from './link.ts';
import { applyViewAcl, type RedactionReport } from './redact.ts';
import { CORE_CAPABILITIES, createRendererRegistry, type RendererRegistry } from './registry.ts';
import { negotiateTransport, resumeFrom, transportCatalog, type TransportDeployment } from './transport.ts';
import { buildUiManifest } from './ui.ts';

const DEFAULT_MAX_CACHED_RESULTS = 64;
const DEFAULT_MAX_CACHED_ROWS = 100_000;
const DEFAULT_MAX_VIEWS = 2000;
const COMPILE_KEYS = new Set(['question', 'query', 'rowsRef', 'preferredMark', 'title', 'queryRefOrder']);
const COMPILE_VIEW_KEYS = new Set(['viewId', 'adapter']);
const LINK_PUBLISH_KEYS = new Set(['channel', 'value', 'viewId', 'epoch']);
const LINK_REBASE_KEYS = new Set(['epoch']);
const JSON_ADAPTER_KINDS: readonly string[] = ['chart.board', 'mapping.table', 'workbench.layout'];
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
}

export interface StreamOptions {
  readonly requirements?: TransportRequirements;
  readonly lastEventId?: string;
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

export interface ViewReadResult {
  readonly view: ViewDescriptor;
  readonly renderer: string;
  readonly considered: number;
  readonly redactions: RedactionReport;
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

/**
 * Workbench capability service: owns the renderer registry, a bounded per-tenant
 * view store and a bounded result-set cache keyed by `queryRef`. Views carry
 * references only; rows are served separately by reference.
 */
export class WorkbenchService {
  readonly #engine: Engine;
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
  readonly #links = new Map<string, LinkBus>();
  readonly #audits = new Map<string, WorkbenchAuditLog>();

  constructor(engine: Engine, options: WorkbenchServiceOptions = {}) {
    this.#engine = engine;
    this.#registry = createRendererRegistry();
    this.#maxCachedResults = options.maxCachedResultsPerTenant ?? DEFAULT_MAX_CACHED_RESULTS;
    this.#maxCachedRows = options.maxCachedRowsPerTenant ?? DEFAULT_MAX_CACHED_ROWS;
    this.#maxViews = options.maxViewsPerTenant ?? DEFAULT_MAX_VIEWS;
    this.#pinnedChartDigest = options.pinnedChartDigest;
    this.#linkMaxHops = options.linkMaxHops;
    this.#linkChannels = options.linkChannels ?? [];
    this.#transports = options.transports ?? {};
    this.#auditEnabled = options.auditEnabled === true;
  }

  renderers(): readonly RendererDescriptor[] {
    return this.#registry.list();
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
    return compiled;
  }

  #cacheRows(
    tenant: string,
    queryRef: string,
    columns: readonly string[],
    rows: readonly Readonly<Record<string, unknown>>[],
  ): void {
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
    }
    if (rows.length > this.#maxCachedRows) return;
    table.set(queryRef, { columns: [...columns], rows });
    while (table.size > this.#maxCachedResults) {
      const oldestKey = table.keys().next().value as string;
      table.delete(oldestKey);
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
  }

  getData(tenant: string, queryRef: string): {
    readonly queryRef: string;
    readonly columns: readonly string[];
    readonly rows: readonly Readonly<Record<string, unknown>>[];
    readonly rowCount: number;
  } {
    const cached = this.#data.get(tenant)?.get(queryRef);
    if (cached === undefined) {
      throw new NovaError('E_NOT_FOUND', `result set ${queryRef} is not cached for this tenant`);
    }
    return { queryRef, columns: cached.columns, rows: cached.rows, rowCount: cached.rows.length };
  }

  listViews(tenant: string): readonly { readonly viewId: string; readonly kind: string; readonly title?: string }[] {
    const table = this.#views.get(tenant);
    if (table === undefined) return [];
    return [...table.values()].map((view) => ({
      viewId: view.viewId,
      kind: view.kind,
      ...(view.title === undefined ? {} : { title: view.title }),
    }));
  }

  getView(tenant: string, viewId: string, requirements: RenderRequirements, roles: readonly string[]): ViewReadResult {
    const view = this.#views.get(tenant)?.get(viewId);
    if (view === undefined) throw new NovaError('E_VIEW_NOT_FOUND', `view ${viewId} does not exist`);
    const decision: RenderDecision = this.#registry.negotiate(view, requirements);
    const redacted = applyViewAcl(view, roles);
    return {
      view: redacted.view,
      renderer: decision.renderer,
      considered: decision.considered,
      redactions: redacted.redactions,
      ...(decision.degraded === undefined ? {} : { degraded: decision.degraded }),
    };
  }

  compileView(tenant: string, body: unknown): { readonly adapter: string; readonly program: JsonValue } {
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
    return this.#linkBus(tenant).snapshot();
  }

  linkPublish(tenant: string, body: unknown): LinkDelivery {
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
    return this.#linkBus(tenant).publish({
      channel,
      value: body.value as JsonValue,
      viewId,
      ...(body.epoch === undefined ? {} : { epoch: body.epoch as number }),
    });
  }

  linkRebase(tenant: string, body: unknown): LinkRebaseResult {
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
    return this.#linkBus(tenant).rebase(epoch);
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

  #recordAudit(tenant: string, input: Omit<AuditAppendInput, 'tick'>): void {
    if (!this.#auditEnabled) return;
    const log = this.#auditLog(tenant);
    log.append({ tick: log.length, ...input });
  }

  audit(tenant: string): WorkbenchAuditView {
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
    const appends = this.#auditLog(tenant).entries();
    return replayAudit(appends, (entry) => this.#replayEntry(tenant, entry));
  }

  #replayEntry(tenant: string, entry: WorkbenchAuditEntry): JsonValue {
    const view = this.#views.get(tenant)?.get(entry.target);
    if (view === undefined) throw new NovaError('E_VIEW_NOT_FOUND', `view ${entry.target} does not exist`);
    return this.#streamText(view, entry.roles);
  }

  #streamText(view: ViewDescriptor, roles: readonly string[]): string {
    return formatSseStream(this.#streamEvents(view, roles));
  }

  #streamEvents(view: ViewDescriptor, roles: readonly string[]): readonly AgUiEvent[] {
    const decision = this.#registry.negotiate(view, {});
    const redacted = applyViewAcl(view, roles).view;
    const stream = new AguiStream(`thread-${view.viewId}`, `run-${view.viewId}`);
    stream.start();
    stream.step('render');
    stream.snapshot({ view: redacted as unknown as JsonValue });
    stream.text(`Rendered ${view.kind} with ${decision.renderer}`);
    stream.stepFinished('render');
    stream.finish();
    return stream.events;
  }

  stream(tenant: string, viewId: string, roles: readonly string[] = [], options: StreamOptions = {}): string {
    const view = this.#views.get(tenant)?.get(viewId);
    if (view === undefined) throw new NovaError('E_VIEW_NOT_FOUND', `view ${viewId} does not exist`);
    const decision = this.negotiateTransport(options.requirements ?? {});
    if (decision.transport.name !== 'sse') {
      throw new NovaError(
        'E_TRANSPORT_NOT_ACCEPTABLE',
        `stream endpoint speaks sse; negotiated transport is ${decision.transport.name}`,
        { negotiated: decision.transport.name },
      );
    }
    const events = this.#streamEvents(view, roles);
    const full = formatSseStream(events);
    this.#recordAudit(tenant, { op: 'view.stream', target: viewId, roles, result: full });
    if (options.lastEventId === undefined) return full;
    return formatSseStream(resumeFrom(events, options.lastEventId));
  }
}

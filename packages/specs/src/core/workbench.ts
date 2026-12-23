import type { JsonValue } from './table.ts';

/** Versioned contract shared by view descriptors and renderer manifests. */
export interface WorkbenchContract {
  readonly name: string;
  readonly major: number;
  readonly minor: number;
}

/** One action a rendered view may emit back through `POST /workbench/actions`. */
export interface ViewAction {
  readonly id: string;
  readonly label: string;
  readonly emits: string;
  readonly payloadSchema?: Readonly<Record<string, string>>;
  readonly description?: string;
}

/** Exit-time access policy advertised by a projector and enforced by the gateway. */
export interface ViewAcl {
  readonly fieldRoles?: Readonly<Record<string, readonly string[]>>;
  readonly rowScope?: {
    readonly column: string;
    readonly groups: Readonly<Record<string, readonly string[]>>;
  };
}

/** Display contract for one view; carries references, never rows or backend state. */
export interface ViewDescriptor {
  readonly viewId: string;
  readonly kind: string;
  readonly title?: string;
  readonly payload: Readonly<Record<string, JsonValue>>;
  readonly actions?: readonly ViewAction[];
  readonly contract?: WorkbenchContract;
  readonly acl?: ViewAcl;
}

/** A registered renderer plus its browser delivery metadata, when it has one. */
export interface RendererDescriptor {
  readonly name: string;
  readonly kinds: readonly string[];
  readonly priority: number;
  readonly requiredPayload: readonly string[];
  readonly capabilities: readonly string[];
  readonly acceptsMajors: readonly number[];
  readonly module?: string;
  readonly export?: string;
  readonly requires?: readonly string[];
  readonly builtin?: boolean;
}

/** Client-side capability request evaluated by the renderer arbitration. */
export interface RenderRequirements {
  readonly require?: readonly string[];
  readonly prefer?: readonly string[];
  readonly mode?: 'strict' | 'degrade';
}

/** Arbitration outcome: the chosen renderer, candidate count and optional degradation. */
export interface RenderDecision {
  readonly renderer: string;
  readonly considered: number;
  readonly degraded?: {
    readonly unsatisfied: readonly string[];
    readonly considered: number;
  };
}

/** One shared dependency exposed to browser renderers through the manifest. */
export interface SharedDependency {
  readonly name: string;
  readonly version: string;
  readonly apiMajor: number;
  readonly singleton: boolean;
  readonly consumers: readonly string[];
}

/** One browser renderer entry derived from the registry, never from a kind switch. */
export interface UiManifestRenderer {
  readonly name: string;
  readonly kinds: readonly string[];
  readonly priority: number;
  readonly requiredPayload: readonly string[];
  readonly capabilities: readonly string[];
  readonly acceptsMajors: readonly number[];
  readonly module: string;
  readonly export: string;
  readonly requires: readonly string[];
}

/** Launch manifest consumed by the Workbench browser entry. */
export interface UiManifest {
  readonly contract: WorkbenchContract;
  readonly entry: string;
  readonly renderers: readonly UiManifestRenderer[];
  readonly omitted: readonly string[];
  readonly shared: readonly SharedDependency[];
  readonly importMap: {
    readonly imports: Readonly<Record<string, string>>;
    readonly nonShareable: readonly string[];
  };
}

/** One AG-UI token usage entry carried by `RUN_FINISHED.usage` (protocol 1.0). */
export interface AgUiTokenUsage {
  readonly provider?: string;
  readonly model?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly reasoningTokens?: number;
  readonly cachedInputTokens?: number;
  readonly cacheWriteInputTokens?: number;
}

/** One AG-UI event on the SSE binding; `seq` is dense from 1 and never wall-clock based. */
export interface AgUiEvent {
  readonly type: string;
  readonly seq: number;
  readonly threadId: string;
  readonly runId: string;
  readonly snapshot?: Readonly<Record<string, JsonValue>>;
  /** `STATE_DELTA` JSON Patch operations, or the `TEXT_MESSAGE_CONTENT` text fragment. */
  readonly delta?: readonly Readonly<Record<string, JsonValue>>[] | string;
  readonly stepName?: string;
  readonly name?: string;
  readonly value?: JsonValue;
  readonly messageId?: string;
  readonly message?: string;
  readonly usage?: readonly AgUiTokenUsage[];
}

/** Session link channel value kinds; values are validated and normalised, never coerced. */
export type LinkChannelType = 'id' | 'ids' | 'filter' | 'scalar';

/** Deployment-time declaration of one cross-view link channel. */
export interface LinkChannelDeclaration {
  readonly channel: string;
  readonly type: LinkChannelType;
}

/** One channel in a link snapshot; `value` is null until first published. */
export interface LinkChannelView {
  readonly channel: string;
  readonly type: LinkChannelType;
  readonly value: JsonValue | null;
}

/** Deterministic cross-view link snapshot, ordered by channel name. */
export interface LinkSnapshot {
  readonly epoch: number;
  readonly seq: number;
  readonly channels: readonly LinkChannelView[];
}

/** One isolated subscriber failure recorded during publish; HTTP status is unaffected. */
export interface LinkError {
  readonly view: string;
  readonly code: string;
  readonly message: string;
  readonly path?: readonly string[];
}

/** Outcome of one link publish including every cascaded reply. */
export interface LinkDelivery {
  readonly seq: number;
  readonly channel: string;
  readonly value: JsonValue;
  readonly delivered: readonly string[];
  readonly skipped: readonly string[];
  readonly errors: readonly LinkError[];
}

/** Result of an epoch rebase: channels cleared and the new fence. */
export interface LinkRebaseResult {
  readonly from: number;
  readonly epoch: number;
  readonly cleared: readonly string[];
  readonly seq: number;
}

/** Request body of `POST /workbench/link`. */
export interface LinkPublishRequest {
  readonly channel: string;
  readonly value: JsonValue;
  readonly viewId: string;
  readonly epoch?: number;
}

/** Wire framing a transport speaks. */
export type TransportFraming = 'sse' | 'json' | 'websocket';

/** Whether a transport carries server-to-client events only or both directions. */
export type TransportDirection = 'server-to-client' | 'bidirectional';

/** Transport descriptor advertised in the session catalog. */
export interface TransportDescriptor {
  readonly name: string;
  readonly framing: TransportFraming;
  readonly direction: TransportDirection;
  readonly resume: 'seq' | 'cursor' | 'none';
  readonly capabilities: readonly string[];
}

/** Client transport requirements evaluated by capability negotiation. */
export interface TransportRequirements {
  readonly accept?: readonly string[];
  readonly require?: readonly string[];
  readonly prefer?: readonly string[];
  readonly mode?: 'strict' | 'degrade';
}

/** Transport arbitration outcome with optional degradation report. */
export interface TransportDecision {
  readonly transport: TransportDescriptor;
  readonly considered: number;
  readonly degraded?: {
    readonly unsatisfied: readonly string[];
    readonly considered: number;
  };
}

/** Four-way event classification: core set, `Namespace.VERB`, unknown core shape, malformed. */
export type EventClassification = 'core' | 'extension' | 'unknown' | 'malformed';

/** Published transport catalog: offered capabilities, transports and accepted event families. */
export interface TransportCatalog {
  readonly offered: readonly string[];
  readonly transports: readonly TransportDescriptor[];
  readonly eventFamilies: readonly string[];
}

/** Filtered event stream with discard counts for unaccepted extension namespaces. */
export interface FilteredStream {
  readonly events: readonly AgUiEvent[];
  readonly discarded: readonly { readonly type: string; readonly count: number }[];
}

/** One hash-chained audit entry; records result digests, never payload copies. */
export interface WorkbenchAuditEntry {
  readonly seq: number;
  readonly tick: number;
  readonly op: string;
  readonly target: string;
  readonly subject?: string;
  readonly roles: readonly string[];
  readonly digest: string;
  readonly prev: string;
  readonly hash: string;
}

/** Verification outcome of an audit chain, naming the first broken position. */
export interface WorkbenchAuditVerification {
  readonly ok: boolean;
  readonly brokenAt?: number;
}

/** One replayed step in the replay trail. */
export interface ReplayTrailEntry {
  readonly seq: number;
  readonly tick: number;
  readonly op: string;
  readonly target: string;
  readonly digest: string;
}

/** Deterministic replay outcome recomputed against the live environment. */
export interface WorkbenchReplayResult {
  readonly ok: boolean;
  readonly applied: number;
  readonly trail: readonly ReplayTrailEntry[];
  readonly head: string;
}

/** Server-side window metadata returned when a payload array field is paged. */
export interface WindowSpec {
  readonly cursor: number;
  readonly limit: number;
  readonly total: number;
  readonly nextCursor: number | null;
}

/** Request-context window parameters: never part of the descriptor itself. */
export interface WindowRequest {
  readonly field: string;
  readonly cursor?: number;
  readonly limit?: number;
}

/** Request-context sort parameters for a cached result-set read. */
export interface DataSortRequest {
  readonly column: string;
  readonly order?: 'asc' | 'desc';
}

/** Resolved server-side ordering echoed on a sorted data response. */
export interface DataSort {
  readonly column: string;
  readonly order: 'asc' | 'desc';
}

/** Copy resolution report: chosen locale, direction, fallbacks and slot outcomes. */
export interface CopyReport {
  readonly locale: string;
  readonly dir: 'ltr' | 'rtl';
  readonly matched: 'exact' | 'language' | 'fallback';
  readonly applied: readonly string[];
  readonly untranslated: readonly string[];
}

/** Localized descriptor paired with the copy report explaining each decision. */
export interface LocalizedViewResult {
  readonly view: ViewDescriptor;
  readonly copy: CopyReport;
}

/** One panel of a composed `workbench.layout` view; panels never nest layouts. */
export interface WorkbenchLayoutPanel {
  readonly region: string;
  readonly weight: number;
  readonly view: ViewDescriptor;
}

/** The single CUSTOM event a dispatched view action produces. */
export interface ActionDispatchEvent {
  readonly type: 'CUSTOM';
  readonly name: 'workbench.action';
  readonly value: JsonValue;
}

/** Result of executing a forwarded control-plane target for a view action. */
export interface ActionExecutionResult {
  readonly status: number;
  readonly results?: unknown;
}

/** Outcome of `POST /workbench/actions`: one event, optional control-plane target, execution and audit head. */
export interface ActionDispatchResult {
  readonly accepted: true;
  readonly event: ActionDispatchEvent;
  readonly forwarded?: { readonly endpoint: string; readonly method: 'POST' };
  readonly execution?: ActionExecutionResult;
  readonly audit?: { readonly seq: number; readonly head: string };
}

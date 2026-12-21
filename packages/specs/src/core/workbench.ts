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
  readonly capabilities: readonly string[];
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

/** One AG-UI event on the SSE binding; `seq` is dense from 1. */
export interface AgUiEvent {
  readonly type: string;
  readonly seq: number;
  readonly threadId: string;
  readonly runId: string;
  readonly snapshot?: Readonly<Record<string, JsonValue>>;
  readonly delta?: readonly Readonly<Record<string, JsonValue>>[];
  readonly stepName?: string;
  readonly name?: string;
  readonly value?: JsonValue;
  readonly messageId?: string;
  readonly content?: string;
  readonly message?: string;
  readonly usage?: Readonly<Record<string, number>>;
}

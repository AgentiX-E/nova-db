import type {
  RenderDecision,
  RenderRequirements,
  RendererDescriptor,
  ViewDescriptor,
} from '@agentix-e/novadb-specs';
import { isPlainObject } from './support/primitives.ts';
import { NovaError } from './errors.ts';
import { isWorkbenchKind } from './descriptor.ts';

export const CORE_CAPABILITIES: readonly string[] = Object.freeze([
  'render.actions',
  'render.window',
  'render.layout',
  'render.a11y',
]);

const CAPABILITY_PATTERN = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9-]*)+$/;
const RENDERER_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9-]*\/)?[a-z0-9][a-z0-9._-]{0,63}$/;
const EXPORT_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** Validate a capability name list; unknown or non-namespaced values fail closed. */
export function validateCapabilityNames(raw: unknown, what: string): readonly string[] {
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string' || !CAPABILITY_PATTERN.test(item))) {
    throw new NovaError('E_RENDER_CAPABILITY_MALFORMED', `${what} must be an array of namespaced capability names`);
  }
  return [...(raw as string[])];
}

function validateMajors(raw: unknown, what: string): readonly number[] {
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.some((item) => typeof item !== 'number' || !Number.isInteger(item) || item < 1) ||
    new Set(raw).size !== raw.length
  ) {
    throw new NovaError('E_CONTRACT_MAJOR_MALFORMED', `${what} must be a non-empty set of unique positive integers`);
  }
  return [...(raw as number[])];
}

function validateStringList(raw: unknown, what: string): readonly string[] {
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string' || item.length === 0)) {
    throw new NovaError('E_BAD_DESCRIPTOR', `${what} must be an array of non-empty strings`);
  }
  return [...(raw as string[])];
}

function validateRenderer(input: unknown, builtin: boolean, defaultPriority: number): RendererDescriptor {
  if (!isPlainObject(input)) {
    throw new NovaError('E_BAD_DESCRIPTOR', 'renderer descriptor must be an object');
  }
  const name = input.name;
  if (typeof name !== 'string' || !RENDERER_NAME_PATTERN.test(name)) {
    throw new NovaError('E_BAD_DESCRIPTOR', 'renderer name is malformed');
  }
  const kinds = validateStringList(input.kinds, 'renderer.kinds');
  if (!kinds.every((kind) => isWorkbenchKind(kind))) {
    throw new NovaError('E_BAD_KIND', 'renderer kinds must be dotted namespace.name identifiers');
  }
  const priority = input.priority ?? defaultPriority;
  if (typeof priority !== 'number' || !Number.isInteger(priority)) {
    throw new NovaError('E_BAD_DESCRIPTOR', 'renderer.priority must be an integer');
  }
  const requiredPayload = validateStringList(input.requiredPayload ?? [], 'renderer.requiredPayload');
  const capabilities =
    input.capabilities === undefined ? [] : validateCapabilityNames(input.capabilities, 'renderer.capabilities');
  const acceptsMajors =
    input.acceptsMajors === undefined ? [1] : validateMajors(input.acceptsMajors, 'renderer.acceptsMajors');
  let modulePath: string | undefined;
  if (input.module !== undefined) {
    if (typeof input.module !== 'string') throw new NovaError('E_UI_BAD_MODULE', 'renderer.module must be a string');
    modulePath = input.module;
  }
  let exportName: string | undefined;
  if (input.export !== undefined) {
    if (typeof input.export !== 'string' || !EXPORT_PATTERN.test(input.export)) {
      throw new NovaError('E_UI_BAD_EXPORT', 'renderer.export must be an identifier');
    }
    exportName = input.export;
  }
  const requires = input.requires === undefined ? [] : validateStringList(input.requires, 'renderer.requires');
  return {
    name,
    kinds,
    priority,
    requiredPayload,
    capabilities,
    acceptsMajors,
    ...(modulePath === undefined ? {} : { module: modulePath }),
    ...(exportName === undefined ? {} : { export: exportName }),
    ...(requires.length === 0 ? {} : { requires }),
    builtin,
  };
}

/** Deterministically ordered renderer registry with capability arbitration. */
export class RendererRegistry {
  readonly #supportedMajors: readonly number[];
  readonly #renderers = new Map<string, RendererDescriptor>();

  constructor(supportedMajors: readonly number[] = [1]) {
    this.#supportedMajors = [...validateMajors(supportedMajors, 'supportedMajors')].sort((a, b) => a - b);
  }

  get supportedMajors(): readonly number[] {
    return [...this.#supportedMajors];
  }

  register(input: unknown, builtin = false, defaultPriority = 100): RendererDescriptor {
    const descriptor = validateRenderer(input, builtin, defaultPriority);
    if (this.#renderers.has(descriptor.name)) {
      throw new NovaError('E_RENDERER_DUPLICATE', `renderer ${descriptor.name} is already registered`, {
        name: descriptor.name,
      });
    }
    this.#renderers.set(descriptor.name, descriptor);
    return descriptor;
  }

  remove(name: string, force = false): { readonly removed: RendererDescriptor } {
    const existing = this.#renderers.get(name);
    if (existing === undefined) {
      throw new NovaError('E_NO_RENDERER', `renderer ${name} is not registered`, { name });
    }
    if (existing.builtin === true && !force) {
      throw new NovaError('E_BUILTIN_RENDERER_IMMUTABLE', `renderer ${name} is built in; pass force to remove`, {
        name,
      });
    }
    this.#renderers.delete(name);
    return { removed: existing };
  }

  get(name: string): RendererDescriptor | undefined {
    return this.#renderers.get(name);
  }

  list(): readonly RendererDescriptor[] {
    return [...this.#renderers.values()].sort((left, right) => {
      if (left.priority !== right.priority) return right.priority - left.priority;
      return Number(left.name > right.name) - Number(left.name < right.name);
    });
  }

  negotiate(view: ViewDescriptor, requirements: RenderRequirements = {}): RenderDecision {
    const major = view.contract?.major ?? 1;
    if (!this.#supportedMajors.includes(major)) {
      throw new NovaError(
        'E_CONTRACT_MISMATCH',
        `contract major ${major} is not served by supported majors [${this.#supportedMajors.join(', ')}]`,
        { major, supportedMajors: this.#supportedMajors },
      );
    }
    const mode = requirements.mode ?? 'strict';
    if (mode !== 'strict' && mode !== 'degrade') {
      throw new NovaError('E_RENDER_CAPABILITY_MALFORMED', "render mode must be 'strict' or 'degrade'");
    }
    const required =
      requirements.require === undefined
        ? []
        : validateCapabilityNames(requirements.require, 'require');
    const preferred =
      requirements.prefer === undefined
        ? []
        : validateCapabilityNames(requirements.prefer, 'prefer');
    const candidates = this.list().filter((renderer) => renderer.kinds.includes(view.kind));
    if (candidates.length === 0) {
      throw new NovaError('E_NO_RENDERER', `no renderer covers view kind ${view.kind}`, { kind: view.kind });
    }
    const covered = candidates.filter((renderer) => renderer.acceptsMajors.includes(major));
    if (covered.length === 0) {
      throw new NovaError('E_CONTRACT_MAJOR_UNHOSTED', `no renderer accepts contract major ${major} for ${view.kind}`, {
        kind: view.kind,
        major,
      });
    }
    const payloadKeys = new Set(Object.keys(view.payload));
    const serviceable = covered.filter((renderer) => renderer.requiredPayload.every((key) => payloadKeys.has(key)));
    if (serviceable.length === 0) {
      throw new NovaError('E_DESCRIPTOR_SCHEMA_MISMATCH', `no renderer for ${view.kind} accepts this payload shape`, {
        kind: view.kind,
        payloadKeys: [...payloadKeys].sort(),
      });
    }
    return this.#arbitrate(serviceable, required, preferred, mode, candidates.length);
  }

  #arbitrate(
    serviceable: readonly RendererDescriptor[],
    required: readonly string[],
    preferred: readonly string[],
    mode: 'strict' | 'degrade',
    considered: number,
  ): RenderDecision {
    const satisfying = serviceable.filter((renderer) =>
      required.every((capability) => renderer.capabilities.includes(capability)),
    );
    const pickFrom = satisfying.length > 0 ? satisfying : serviceable;
    if (satisfying.length === 0 && required.length > 0 && mode === 'strict') {
      const offered = [...new Set(serviceable.flatMap((renderer) => renderer.capabilities))].sort();
      throw new NovaError(
        'E_RENDER_CAPABILITY_UNSATISFIED',
        `no renderer declares required capabilities [${required.join(', ')}] among ${serviceable.length} candidate(s)`,
        { required, offered, considered: serviceable.length },
      );
    }
    const sorted = [...pickFrom].sort((left, right) => {
      const leftPreference = preferred.filter((capability) => left.capabilities.includes(capability)).length;
      const rightPreference = preferred.filter((capability) => right.capabilities.includes(capability)).length;
      if (leftPreference !== rightPreference) return rightPreference - leftPreference;
      if (left.priority !== right.priority) return right.priority - left.priority;
      return Number(left.name > right.name) - Number(left.name < right.name);
    });
    const chosen = sorted[0]!;
    const unsatisfied = required.filter((capability) => !chosen.capabilities.includes(capability));
    return {
      renderer: chosen.name,
      considered,
      ...(unsatisfied.length === 0
        ? {}
        : { degraded: { unsatisfied, considered: serviceable.length } }),
    };
  }
}

/** Build the default registry with the built-in chart, table and layout renderers. */
export function createRendererRegistry(options: { readonly supportedMajors?: readonly number[] } = {}): RendererRegistry {
  const registry = new RendererRegistry(options.supportedMajors ?? [1]);
  registry.register(
    {
      name: 'chart-board',
      kinds: ['chart.board'],
      priority: 10,
      requiredPayload: ['queryRef', 'alt', 'mark', 'decidedBy'],
      capabilities: ['render.a11y', 'render.window'],
      acceptsMajors: [1],
      module: '/workbench/ui/renderers.mjs',
      export: 'renderChartBoard',
    },
    true,
  );
  registry.register(
    {
      name: 'chart-server',
      kinds: ['chart.board'],
      priority: 5,
      requiredPayload: ['queryRef'],
      capabilities: [],
      acceptsMajors: [1],
    },
    true,
  );
  registry.register(
    {
      name: 'table-board',
      kinds: ['workbench.table'],
      priority: 10,
      requiredPayload: ['queryRef'],
      capabilities: ['render.a11y', 'render.window'],
      acceptsMajors: [1],
      module: '/workbench/ui/renderers.mjs',
      export: 'renderTableBoard',
    },
    true,
  );
  registry.register(
    {
      name: 'layout-board',
      kinds: ['workbench.layout'],
      priority: 10,
      requiredPayload: ['panels'],
      capabilities: ['render.layout', 'render.a11y'],
      acceptsMajors: [1],
      module: '/workbench/ui/renderers.mjs',
      export: 'renderLayoutBoard',
    },
    true,
  );
  return registry;
}

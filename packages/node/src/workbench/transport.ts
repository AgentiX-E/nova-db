import type {
  AgUiEvent,
  EventClassification,
  FilteredStream,
  TransportCatalog,
  TransportDecision,
  TransportDescriptor,
  TransportRequirements,
} from '@agentix-e/novadb-specs';
import { NovaError } from '../errors.ts';
import { isCoreAgUiEvent } from './descriptor.ts';

export const TRANSPORT_CAPABILITIES: readonly string[] = Object.freeze([
  'transport.backpressure',
  'transport.bidirectional',
  'transport.binary',
  'transport.proxy',
  'transport.resume',
  'transport.text',
]);

const CAPABILITY_PATTERN = /^[a-z][a-z0-9]*(?:\.[a-z][a-z0-9-]*)+$/;
const EXTENSION_EVENT_PATTERN = /^[A-Z][A-Za-z0-9]*\.[A-Z][A-Z0-9_]*$/;
const CORE_SHAPED_EVENT_PATTERN = /^[A-Z][A-Z0-9_]*$/;
const NAMESPACE_PATTERN = /^[A-Z][A-Za-z0-9]*$/;
const RESUME_ID_PATTERN = /^[1-9][0-9]*$/;

/** Reference transports with honest resume markers. */
export const TRANSPORTS: readonly TransportDescriptor[] = Object.freeze([
  Object.freeze({
    name: 'sse',
    framing: 'sse',
    direction: 'server-to-client',
    resume: 'seq',
    capabilities: Object.freeze(['transport.resume', 'transport.text']),
  }),
  Object.freeze({
    name: 'long-poll',
    framing: 'json',
    direction: 'server-to-client',
    resume: 'cursor',
    capabilities: Object.freeze(['transport.proxy', 'transport.resume', 'transport.text']),
  }),
  Object.freeze({
    name: 'websocket',
    framing: 'websocket',
    direction: 'bidirectional',
    resume: 'none',
    capabilities: Object.freeze(['transport.backpressure', 'transport.bidirectional', 'transport.binary']),
  }),
]);

/** Deployment-side transport defaults merged with client requirements. */
export interface TransportDeployment {
  readonly offered?: readonly string[];
  readonly accept?: readonly string[];
  readonly require?: readonly string[];
  readonly mode?: 'strict' | 'degrade';
}

function cloneTransport(transport: TransportDescriptor): TransportDescriptor {
  return { ...transport, capabilities: [...transport.capabilities] };
}

function validateNameList(raw: unknown, what: string): readonly string[] {
  if (!Array.isArray(raw) || raw.some((entry) => typeof entry !== 'string' || !CAPABILITY_PATTERN.test(entry))) {
    throw new NovaError('E_TRANSPORT_MALFORMED', `${what} must be an array of namespaced capability names`);
  }
  return [...(raw as string[])];
}

function resolveOffered(offered: readonly string[] | undefined): readonly TransportDescriptor[] {
  const names = offered ?? TRANSPORTS.map((transport) => transport.name);
  if (names.length === 0) {
    throw new NovaError('E_TRANSPORT_MALFORMED', 'offered transports must not be empty');
  }
  const seen = new Set<string>();
  const catalog: TransportDescriptor[] = [];
  for (const name of names) {
    const transport = TRANSPORTS.find((candidate) => candidate.name === name);
    if (transport === undefined) {
      throw new NovaError('E_TRANSPORT_UNKNOWN', `transport ${String(name)} is not in the catalog`, { name });
    }
    if (seen.has(name)) continue;
    seen.add(name);
    catalog.push(cloneTransport(transport));
  }
  return catalog;
}

/** Public transport catalog: offered capabilities, transports and accepted event families. */
export function transportCatalog(offered?: readonly string[]): TransportCatalog {
  const transports = resolveOffered(offered);
  const capabilities = new Set<string>();
  for (const transport of transports) {
    for (const capability of transport.capabilities) capabilities.add(capability);
  }
  return {
    offered: [...capabilities].sort(),
    transports,
    eventFamilies: ['core', 'extension'],
  };
}

/**
 * Arbitrate a transport for a session. Client and deployment requirements merge:
 * deployment `require` is a capability floor, client `require` adds to it, and
 * `prefer` only reorders equally valid candidates.
 */
export function negotiateTransport(
  requirements: TransportRequirements = {},
  deployment: TransportDeployment = {},
): TransportDecision {
  const mode = requirements.mode ?? deployment.mode ?? 'strict';
  if (mode !== 'strict' && mode !== 'degrade') {
    throw new NovaError('E_TRANSPORT_MALFORMED', "transport mode must be 'strict' or 'degrade'");
  }
  const catalog = resolveOffered(deployment.offered);
  const accepted = requirements.accept ?? deployment.accept ?? [];
  if (!Array.isArray(accepted) || accepted.some((name) => typeof name !== 'string')) {
    throw new NovaError('E_TRANSPORT_MALFORMED', 'accept must be an array of transport names');
  }
  const candidates: TransportDescriptor[] = [];
  if (accepted.length === 0) {
    candidates.push(...catalog);
  } else {
    for (const name of accepted) {
      const transport = catalog.find((candidate) => candidate.name === name);
      if (transport === undefined) {
        throw new NovaError('E_TRANSPORT_UNKNOWN', `accepted transport ${name} is not offered`, { name });
      }
      if (!candidates.includes(transport)) candidates.push(transport);
    }
  }
  const required = [
    ...new Set([
      ...validateNameList(deployment.require ?? [], 'deployment require'),
      ...validateNameList(requirements.require ?? [], 'require'),
    ]),
  ];
  const preferred = validateNameList(requirements.prefer ?? [], 'prefer');
  const satisfying = candidates.filter((transport) =>
    required.every((capability) => transport.capabilities.includes(capability)),
  );
  if (satisfying.length === 0 && mode === 'strict' && required.length > 0) {
    const offeredCapabilities = [...new Set(candidates.flatMap((transport) => transport.capabilities))].sort();
    throw new NovaError(
      'E_TRANSPORT_CAPABILITY_UNSATISFIED',
      `no transport declares required capabilities [${required.join(', ')}]`,
      { required, offered: offeredCapabilities, considered: candidates.length },
    );
  }
  const pickFrom = satisfying.length > 0 ? satisfying : candidates;
  const ranked = [...pickFrom].sort((left, right) => {
    const leftScore = preferred.filter((capability) => left.capabilities.includes(capability)).length;
    const rightScore = preferred.filter((capability) => right.capabilities.includes(capability)).length;
    if (leftScore !== rightScore) return rightScore - leftScore;
    return candidates.indexOf(left) - candidates.indexOf(right);
  });
  const chosen = ranked[0]!;
  const unsatisfied = required.filter((capability) => !chosen.capabilities.includes(capability));
  return {
    transport: chosen,
    considered: candidates.length,
    ...(satisfying.length === 0 && unsatisfied.length > 0
      ? { degraded: { unsatisfied, considered: candidates.length } }
      : {}),
  };
}

/** Classify one event type into the four-way scheme: core, extension, unknown or malformed. */
export function classifyEvent(type: string): EventClassification {
  if (isCoreAgUiEvent(type)) return 'core';
  if (EXTENSION_EVENT_PATTERN.test(type)) return 'extension';
  if (CORE_SHAPED_EVENT_PATTERN.test(type)) return 'unknown';
  return 'malformed';
}

/**
 * Filter a merged stream for a client that accepts a set of extension namespaces.
 * Core events pass, accepted extensions pass, unaccepted extensions are dropped
 * and counted, unknown core shapes and malformed names fail closed.
 */
export function filterEvents(events: readonly AgUiEvent[], acceptedNamespaces: readonly string[] = []): FilteredStream {
  for (const namespace of acceptedNamespaces) {
    if (!NAMESPACE_PATTERN.test(namespace)) {
      throw new NovaError('E_EVENT_TYPE_MALFORMED', `namespace ${String(namespace)} is malformed`);
    }
  }
  const accepted = new Set(acceptedNamespaces);
  const kept: AgUiEvent[] = [];
  const discarded = new Map<string, number>();
  for (const event of events) {
    const family = classifyEvent(event.type);
    if (family === 'unknown') {
      throw new NovaError('E_EVENT_TYPE_UNKNOWN', `event type ${event.type} at seq ${event.seq} is not known`, {
        type: event.type,
        seq: event.seq,
      });
    }
    if (family === 'malformed') {
      throw new NovaError('E_EVENT_TYPE_MALFORMED', `event type ${event.type} at seq ${event.seq} is malformed`, {
        type: event.type,
        seq: event.seq,
      });
    }
    if (family === 'extension' && !accepted.has(event.type.slice(0, event.type.indexOf('.')))) {
      discarded.set(event.type, (discarded.get(event.type) ?? 0) + 1);
      continue;
    }
    kept.push(event);
  }
  return {
    events: kept,
    discarded: [...discarded.entries()]
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([type, count]) => ({ type, count })),
  };
}

/**
 * Resume a stream after the marker recorded by the client. Only a marker that
 * names an event of this stream yields the suffix; anything else asks the
 * client to resend a snapshot instead of silently replaying from the start.
 */
export function resumeFrom(events: readonly AgUiEvent[], lastEventId: string): readonly AgUiEvent[] {
  if (!RESUME_ID_PATTERN.test(lastEventId)) {
    throw new NovaError('E_RESUME_UNAVAILABLE', `resume marker ${JSON.stringify(lastEventId)} is not valid`, {
      lastEventId,
      hint: 'resend-snapshot',
    });
  }
  const marker = Number(lastEventId);
  const index = events.findIndex((event) => event.seq === marker);
  if (index === -1) {
    throw new NovaError('E_RESUME_UNAVAILABLE', `resume marker ${marker} is not present in this stream`, {
      lastEventId,
      hint: 'resend-snapshot',
    });
  }
  return events.slice(index + 1);
}

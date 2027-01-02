import { NovaError } from './errors.ts';

export const VIRTUALIZATION_CAPABILITIES = [
  'virtualization.connectors',
  'virtualization.trino',
  'virtualization.spi',
  'virtualization.duckdb',
  'virtualization.federation',
] as const;

export const BUILTIN_CONNECTOR_KINDS = ['novadb', 'postgres', 'mysql', 'duckdb', 'trino', 'aws-s3', 'gcp-gcs'] as const;
export type BuiltinConnectorKind = (typeof BUILTIN_CONNECTOR_KINDS)[number];

const THIRD_PARTY_KIND = /^x-[a-z0-9][a-z0-9-]{0,63}$/;
const CONNECTOR_FIELDS = ['id', 'kind', 'location', 'credentialsRef', 'priority'] as const;
const NOVADB_LOCATION = /^novadb:\/\/([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?::([0-9]{1,5}))?$/;

export interface ConnectorRegistration {
  readonly id: string;
  readonly kind: string;
  readonly location: string;
  readonly credentialsRef: string | null;
  readonly priority: number;
}

export interface ConnectorListEntry extends ConnectorRegistration {
  readonly capabilities: readonly string[];
}

export interface ConnectorResolution {
  readonly selected: string;
  readonly reason: string;
  readonly candidates: readonly string[];
}

export interface ConnectorRegistry {
  register(body: unknown): ConnectorRegistration;
  update(id: string, body: unknown): ConnectorRegistration;
  remove(id: string): ConnectorRegistration;
  get(id: string): ConnectorRegistration | undefined;
  list(kind: string | undefined): readonly ConnectorListEntry[];
  resolve(kind: string): ConnectorResolution;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireNonEmpty(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', `${label} must be a non-empty string`);
  }
  return value;
}

function isValidKind(kind: string): boolean {
  return (BUILTIN_CONNECTOR_KINDS as readonly string[]).includes(kind) || THIRD_PARTY_KIND.test(kind);
}

export function connectorCapabilities(kind: string): readonly string[] {
  if (kind === 'novadb') return Object.freeze(['read']);
  return Object.freeze(['read', 'write']);
}

/**
 * Parse a `novadb://host[:port]` connector location into the HTTP base URL of
 * the peer node. Paths, query strings, userinfo and explicit schemes are not
 * accepted so a connector cannot smuggle credentials or traversal segments
 * into the location field.
 */
export function parseNovadbEndpoint(location: string): string {
  const match = NOVADB_LOCATION.exec(location);
  if (match === null) {
    throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', `location ${location} is not a novadb://host[:port] URI`, {
      location,
    });
  }
  const host = match[1]!.toLowerCase();
  const portText = match[2];
  if (portText !== undefined) {
    const port = Number(portText);
    if (port < 1 || port > 65535) {
      throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', `location ${location} has an out-of-range port`, {
        location,
      });
    }
    return `http://${host}:${port}`;
  }
  return `http://${host}`;
}

export function parseConnectorRegistration(body: unknown): ConnectorRegistration {
  if (!isRecord(body)) {
    throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', 'connector registration must be an object');
  }
  for (const field of Object.keys(body)) {
    if (!(CONNECTOR_FIELDS as readonly string[]).includes(field)) {
      throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', `connector field ${field} is not declared`, { field });
    }
  }
  const id = requireNonEmpty(body['id'], 'id');
  const kind = requireNonEmpty(body['kind'], 'kind');
  if (!isValidKind(kind)) {
    throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', `kind ${kind} is neither builtin nor an x-* extension kind`);
  }
  const location = requireNonEmpty(body['location'], 'location');
  if (kind === 'novadb') parseNovadbEndpoint(location);
  const credentialsRefRaw = body['credentialsRef'];
  let credentialsRef: string | null = null;
  if (credentialsRefRaw !== undefined) {
    credentialsRef = requireNonEmpty(credentialsRefRaw, 'credentialsRef');
  }
  const priorityRaw = body['priority'] === undefined ? 100 : body['priority'];
  if (typeof priorityRaw !== 'number' || !Number.isInteger(priorityRaw) || priorityRaw < 0 || priorityRaw > 1000) {
    throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', 'priority must be an integer between 0 and 1000');
  }
  return Object.freeze({ id, kind, location, credentialsRef, priority: priorityRaw });
}

export function createConnectorRegistry(): ConnectorRegistry {
  const registry = new Map<string, ConnectorRegistration>();
  let frozen = false;

  const ensureMutable = (): void => {
    if (frozen) {
      throw new NovaError('E_REGISTRY_FROZEN', 'connector registry is frozen after first resolve');
    }
  };

  const sorted = (entries: readonly ConnectorRegistration[]): ConnectorRegistration[] => {
    return [...entries].sort((left, right) => {
      if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1;
      if (left.priority !== right.priority) return right.priority - left.priority;
      return left.id < right.id ? -1 : 1;
    });
  };

  return {
    register(body) {
      ensureMutable();
      const registration = parseConnectorRegistration(body);
      if (registry.has(registration.id)) {
        throw new NovaError('E_CONNECTOR_CONFLICT', `connector ${registration.id} is already registered`, {
          id: registration.id,
        });
      }
      registry.set(registration.id, registration);
      return registration;
    },
    update(id, body) {
      ensureMutable();
      if (!registry.has(id)) {
        throw new NovaError('E_CONNECTOR_UNKNOWN', `connector ${id} is not registered`, { id });
      }
      if (!isRecord(body)) {
        throw new NovaError('E_VIRTUALIZATION_BAD_REQUEST', 'connector registration must be an object');
      }
      if (body['id'] !== undefined && body['id'] !== id) {
        throw new NovaError(
          'E_VIRTUALIZATION_BAD_REQUEST',
          'connector id in the body must match the path id',
          { id },
        );
      }
      const registration = parseConnectorRegistration({ ...body, id });
      registry.set(id, registration);
      return registration;
    },
    remove(id) {
      ensureMutable();
      const entry = registry.get(id);
      if (entry === undefined) {
        throw new NovaError('E_CONNECTOR_UNKNOWN', `connector ${id} is not registered`, { id });
      }
      registry.delete(id);
      return entry;
    },
    get(id) {
      return registry.get(id);
    },
    list(kind) {
      const entries = [...registry.values()].filter((entry) => kind === undefined || entry.kind === kind);
      return Object.freeze(
        sorted(entries).map((entry) => Object.freeze({ ...entry, capabilities: connectorCapabilities(entry.kind) })),
      );
    },
    resolve(kind) {
      const requested = requireNonEmpty(kind, 'kind');
      const candidates = sorted([...registry.values()].filter((entry) => entry.kind === requested));
      const selected = candidates[0];
      if (selected === undefined) {
        throw new NovaError('E_CONNECTOR_KIND_UNKNOWN', `no connector is registered for kind ${requested}`, {
          kind: requested,
        });
      }
      const tied = candidates.filter((entry) => entry.priority === selected.priority);
      if (tied.length > 1) {
        throw new NovaError(
          'E_TIE_BROKEN',
          `connectors ${tied.map((entry) => entry.id).join(', ')} share priority ${selected.priority} for kind ${requested}`,
          { kind: requested, priority: selected.priority },
        );
      }
      frozen = true;
      return Object.freeze({
        selected: selected.id,
        reason: `priority=${selected.priority}`,
        candidates: Object.freeze(candidates.map((entry) => entry.id)),
      });
    },
  };
}

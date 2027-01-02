import { createHash } from 'node:crypto';
import { NovaError } from './errors.ts';
import { connectorCapabilities } from './registry.ts';
import type { ConnectorRegistration, ConnectorRegistry } from './registry.ts';
import { DEFAULT_DVS_REQUEST_TIMEOUT_MS, isValidDvsTableName } from './drivers.ts';
import type {
  DvsConnectorDriver,
  DvsConnectorDrivers,
  DvsConnectorHealth,
  DvsDriverContext,
  DvsSnapshot,
  DvsTokenSource,
} from './drivers.ts';

export const MAX_DVS_DECISIONS = 500;
export const MAX_DVS_USAGE_CONNECTORS = 256;
export const DVS_DATA_PLANE_SNAPSHOT_SCHEMA = 1;
export const DVS_DECISION_ID_PATTERN = /^dec-[0-9a-f]{16}$/;

export interface DvsDecision {
  readonly decisionId: string;
  readonly operation: 'pull';
  readonly connectorId: string;
  readonly kind: string;
  readonly table: string;
  readonly priority: number;
}

export interface DvsConnectorUsage {
  readonly connectorId: string;
  readonly pull: number;
  readonly refusals: number;
  readonly lastDecisionId: string | null;
}

export interface DvsHealthResult {
  readonly id: string;
  readonly kind: string;
  readonly health: DvsConnectorHealth;
}

/** Durable data-plane state: bounded usage counters and retained pull decisions. */
export interface DvsDataPlaneSnapshot {
  readonly schema: typeof DVS_DATA_PLANE_SNAPSHOT_SCHEMA;
  readonly usage: readonly DvsConnectorUsage[];
  readonly decisions: readonly DvsDecision[];
}

/** Durable data-plane state port supplied by the host; omitted keeps state in memory. */
export interface DvsDataPlanePersistence {
  /** Stored snapshot, or null when nothing was persisted yet. */
  load(): unknown;
  /** Persist the full snapshot after every accepted state change. */
  save(snapshot: DvsDataPlaneSnapshot): void;
}

export interface DvsDataPlaneOptions {
  readonly registry: ConnectorRegistry;
  readonly drivers: DvsConnectorDrivers;
  readonly tokenSource?: DvsTokenSource | null;
  readonly requestTimeoutMs?: number;
  /** Persisted snapshot restored before the first operation. */
  readonly snapshot?: unknown;
  /** Called with the full snapshot after every accepted state change. */
  readonly onChange?: (snapshot: DvsDataPlaneSnapshot) => void;
}

export interface DvsDataPlane {
  /** Validate that a connector exists and supports pull without touching its driver. */
  assertPull(connectorId: string): ConnectorRegistration;
  pull(connectorId: string, table: string): Promise<{ readonly snapshot: DvsSnapshot; readonly decision: DvsDecision }>;
  push(connectorId: string, items: readonly unknown[]): Promise<{ readonly applied: number }>;
  health(connectorId: string): Promise<DvsHealthResult>;
  usage(): readonly DvsConnectorUsage[];
  decisions(): readonly DvsDecision[];
  decision(decisionId: string): DvsDecision;
  /** Full durable state: usage sorted by connector id and decisions newest first. */
  snapshot(): DvsDataPlaneSnapshot;
}

interface MutableUsage {
  connectorId: string;
  pull: number;
  refusals: number;
  lastDecisionId: string | null;
}

function decisionIdFor(connector: ConnectorRegistration, table: string): string {
  const payload = JSON.stringify({
    operation: 'pull',
    connectorId: connector.id,
    kind: connector.kind,
    table,
    priority: connector.priority,
  });
  return `dec-${createHash('sha256').update(payload).digest('hex').slice(0, 16)}`;
}

function normalizeDriverFailure(error: unknown, connectorId: string): NovaError {
  if (error instanceof NovaError) return error;
  return new NovaError('E_CONNECTOR_UNREACHABLE', `connector driver failed: ${String(error)}`, {
    connectorId,
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseUsageEntry(value: unknown): DvsConnectorUsage | null {
  if (!isRecord(value)) return null;
  const connectorId = value['connectorId'];
  const pull = value['pull'];
  const refusals = value['refusals'];
  const lastDecisionId = value['lastDecisionId'];
  if (typeof connectorId !== 'string' || connectorId.length === 0) return null;
  if (!isNonNegativeInteger(pull) || !isNonNegativeInteger(refusals)) return null;
  if (
    lastDecisionId !== null &&
    (typeof lastDecisionId !== 'string' || !DVS_DECISION_ID_PATTERN.test(lastDecisionId))
  ) {
    return null;
  }
  return Object.freeze({
    connectorId,
    pull,
    refusals,
    lastDecisionId: lastDecisionId === null ? null : (lastDecisionId as string),
  });
}

function parseDecision(value: unknown): DvsDecision | null {
  if (!isRecord(value)) return null;
  const decisionId = value['decisionId'];
  const operation = value['operation'];
  const connectorId = value['connectorId'];
  const kind = value['kind'];
  const table = value['table'];
  const priority = value['priority'];
  if (typeof decisionId !== 'string' || !DVS_DECISION_ID_PATTERN.test(decisionId)) return null;
  if (operation !== 'pull') return null;
  if (typeof connectorId !== 'string' || connectorId.length === 0) return null;
  if (typeof kind !== 'string' || kind.length === 0) return null;
  if (typeof table !== 'string' || !isValidDvsTableName(table)) return null;
  if (typeof priority !== 'number' || !Number.isInteger(priority) || priority < 0 || priority > 1000) {
    return null;
  }
  return Object.freeze({
    decisionId,
    operation: 'pull' as const,
    connectorId,
    kind,
    table,
    priority,
  });
}

/**
 * Restore one persisted data-plane snapshot. Malformed containers read as
 * empty state and malformed entries are skipped individually; usage stays
 * sorted by connector id (bounded at `MAX_DVS_USAGE_CONNECTORS`) and decisions
 * keep their newest-first order (bounded at `MAX_DVS_DECISIONS`).
 */
export function parseDvsDataPlaneSnapshot(snapshot: unknown): {
  readonly usage: readonly DvsConnectorUsage[];
  readonly decisions: readonly DvsDecision[];
} {
  if (!isRecord(snapshot) || snapshot['schema'] !== DVS_DATA_PLANE_SNAPSHOT_SCHEMA) {
    return { usage: Object.freeze([]), decisions: Object.freeze([]) };
  }
  const usage: DvsConnectorUsage[] = [];
  const rawUsage = Array.isArray(snapshot['usage']) ? snapshot['usage'] : [];
  for (const raw of rawUsage) {
    if (usage.length >= MAX_DVS_USAGE_CONNECTORS) break;
    const entry = parseUsageEntry(raw);
    if (entry === null || usage.some((existing) => existing.connectorId === entry.connectorId)) continue;
    usage.push(entry);
  }
  usage.sort((left, right) => left.connectorId.localeCompare(right.connectorId));
  const decisions: DvsDecision[] = [];
  const rawDecisions = Array.isArray(snapshot['decisions']) ? snapshot['decisions'] : [];
  const seen = new Set<string>();
  for (const raw of rawDecisions) {
    if (decisions.length >= MAX_DVS_DECISIONS) break;
    const entry = parseDecision(raw);
    if (entry === null || seen.has(entry.decisionId)) continue;
    seen.add(entry.decisionId);
    decisions.push(entry);
  }
  return { usage: Object.freeze(usage), decisions: Object.freeze(decisions) };
}

/**
 * Connector data plane: resolves a registered connector into its driver,
 * enforces declared capabilities, records deterministic pull decisions and
 * per-connector usage counters. All cross-query state lives here, never in a
 * snapshot returned by a driver.
 */
export function createConnectorDataPlane(options: DvsDataPlaneOptions): DvsDataPlane {
  const { registry, drivers } = options;
  const context: DvsDriverContext = {
    requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_DVS_REQUEST_TIMEOUT_MS,
    tokenSource: options.tokenSource ?? null,
  };
  const restored = parseDvsDataPlaneSnapshot(options.snapshot);
  const usage = new Map<string, MutableUsage>();
  for (const entry of restored.usage) {
    usage.set(entry.connectorId, {
      connectorId: entry.connectorId,
      pull: entry.pull,
      refusals: entry.refusals,
      lastDecisionId: entry.lastDecisionId,
    });
  }
  const decisionList: DvsDecision[] = [...restored.decisions];
  const decisionById = new Map<string, DvsDecision>();
  for (const entry of decisionList) {
    decisionById.set(entry.decisionId, entry);
  }

  const requireConnector = (connectorId: string): ConnectorRegistration => {
    const connector = registry.get(connectorId);
    if (connector === undefined) {
      throw new NovaError('E_CONNECTOR_UNKNOWN', `connector ${connectorId} is not registered`, {
        id: connectorId,
      });
    }
    return connector;
  };

  const countersFor = (connectorId: string): MutableUsage => {
    let entry = usage.get(connectorId);
    if (entry === undefined) {
      entry = { connectorId, pull: 0, refusals: 0, lastDecisionId: null };
      usage.set(connectorId, entry);
    }
    return entry;
  };

  const usageEntries = (): readonly DvsConnectorUsage[] =>
    Object.freeze(
      [...usage.values()]
        .sort((left, right) => left.connectorId.localeCompare(right.connectorId))
        .map((entry) => Object.freeze({ ...entry })),
    );

  const snapshot = (): DvsDataPlaneSnapshot =>
    Object.freeze({
      schema: DVS_DATA_PLANE_SNAPSHOT_SCHEMA,
      usage: usageEntries(),
      decisions: Object.freeze([...decisionList]),
    });

  const notify = (): void => {
    if (options.onChange !== undefined) options.onChange(snapshot());
  };

  const refuse = (connector: ConnectorRegistration, operation: 'pull' | 'push', detail: string): NovaError => {
    countersFor(connector.id).refusals += 1;
    notify();
    return new NovaError('E_CAPABILITY_UNSUPPORTED', detail, {
      id: connector.id,
      kind: connector.kind,
      operation,
    });
  };

  const recordDecision = (decision: DvsDecision): void => {
    if (decisionById.has(decision.decisionId)) return;
    decisionById.set(decision.decisionId, decision);
    decisionList.unshift(decision);
    if (decisionList.length > MAX_DVS_DECISIONS) {
      decisionById.delete(decisionList.pop()!.decisionId);
    }
  };

  const resolvePull = (
    connectorId: string,
  ): { readonly connector: ConnectorRegistration; readonly pull: NonNullable<DvsConnectorDriver['pull']> } => {
    const connector = requireConnector(connectorId);
    const driver = drivers.get(connector.kind);
    if (driver?.pull === undefined) {
      throw refuse(connector, 'pull', `connector ${connector.id} (${connector.kind}) does not implement pull`);
    }
    return { connector, pull: driver.pull };
  };

  const assertPull = (connectorId: string): ConnectorRegistration => resolvePull(connectorId).connector;

  return {
    assertPull,

    async pull(connectorId, table) {
      const { connector, pull } = resolvePull(connectorId);
      const decision: DvsDecision = Object.freeze({
        decisionId: decisionIdFor(connector, table),
        operation: 'pull',
        connectorId: connector.id,
        kind: connector.kind,
        table,
        priority: connector.priority,
      });
      recordDecision(decision);
      const counters = countersFor(connector.id);
      counters.pull += 1;
      counters.lastDecisionId = decision.decisionId;
      notify();
      let result: DvsSnapshot;
      try {
        result = await pull(connector, table, context);
      } catch (error) {
        throw normalizeDriverFailure(error, connector.id);
      }
      return { snapshot: result, decision };
    },

    async push(connectorId, items) {
      const connector = requireConnector(connectorId);
      const capabilities = connectorCapabilities(connector.kind);
      const driver = drivers.get(connector.kind);
      if (!capabilities.includes('write') || driver?.push === undefined) {
        throw refuse(connector, 'push', `connector ${connector.id} (${connector.kind}) does not implement push`);
      }
      try {
        return await driver.push(connector, items, context);
      } catch (error) {
        throw normalizeDriverFailure(error, connector.id);
      }
    },

    async health(connectorId) {
      const connector = requireConnector(connectorId);
      const driver = drivers.get(connector.kind);
      if (driver === undefined) {
        return {
          id: connector.id,
          kind: connector.kind,
          health: {
            state: 'down',
            ok: false,
            reason: `no driver is registered for kind ${connector.kind}`,
          },
        };
      }
      try {
        return { id: connector.id, kind: connector.kind, health: await driver.health(connector, context) };
      } catch (error) {
        return {
          id: connector.id,
          kind: connector.kind,
          health: { state: 'down', ok: false, reason: String(error) },
        };
      }
    },

    usage() {
      return usageEntries();
    },

    decisions() {
      return Object.freeze([...decisionList]);
    },

    decision(decisionId) {
      const decision = decisionById.get(decisionId);
      if (decision === undefined) {
        throw new NovaError('E_DECISION_UNKNOWN', `decision ${decisionId} is not recorded`, {
          decisionId,
        });
      }
      return decision;
    },

    snapshot,
  };
}

import { createHash } from 'node:crypto';
import { NovaError } from './errors.ts';
import { connectorCapabilities } from './registry.ts';
import type { ConnectorRegistration, ConnectorRegistry } from './registry.ts';
import { DEFAULT_DVS_REQUEST_TIMEOUT_MS } from './drivers.ts';
import type {
  DvsConnectorDriver,
  DvsConnectorDrivers,
  DvsConnectorHealth,
  DvsDriverContext,
  DvsSnapshot,
  DvsTokenSource,
} from './drivers.ts';

export const MAX_DVS_DECISIONS = 500;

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

export interface DvsDataPlaneOptions {
  readonly registry: ConnectorRegistry;
  readonly drivers: DvsConnectorDrivers;
  readonly tokenSource?: DvsTokenSource | null;
  readonly requestTimeoutMs?: number;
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
  const usage = new Map<string, MutableUsage>();
  const decisionList: DvsDecision[] = [];
  const decisionById = new Map<string, DvsDecision>();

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

  const refuse = (connector: ConnectorRegistration, operation: 'pull' | 'push', detail: string): NovaError => {
    countersFor(connector.id).refusals += 1;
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
      let snapshot: DvsSnapshot;
      try {
        snapshot = await pull(connector, table, context);
      } catch (error) {
        throw normalizeDriverFailure(error, connector.id);
      }
      return { snapshot, decision };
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
      return Object.freeze(
        [...usage.values()]
          .sort((left, right) => left.connectorId.localeCompare(right.connectorId))
          .map((entry) => Object.freeze({ ...entry })),
      );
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
  };
}

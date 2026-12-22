import { NovaError } from './errors.ts';

export const MQS_CAPABILITIES = [
  'mqs.topics',
  'mqs.subscriptions',
  'mqs.seek',
  'mqs.snapshots',
  'mqs.policies',
  'mqs.bindings',
] as const;

export interface MqsTopic {
  readonly name: string;
}

export interface MqsSubscription {
  readonly id: string;
  readonly topic: string;
  readonly filter: string | null;
  readonly ackDeadlineSeconds: number;
  readonly messageRetentionSeconds: number;
  readonly watermark: number;
  readonly ackedCount: number;
}

export interface MqsSnapshot {
  readonly name: string;
  readonly snapshotId: string;
  readonly subscription: string;
  readonly watermark: number;
  readonly acked: readonly string[];
}

export interface MqsPolicy {
  readonly maxQueues: number;
  readonly maxSubscriptions: number;
}

export interface MqsPlane {
  createTopic(tenant: string, project: string, topic: string): { readonly topic: string; readonly created: boolean };
  createSubscription(tenant: string, project: string, id: string | undefined, body: unknown): MqsSubscription;
  listSubscriptions(tenant: string, project: string): readonly MqsSubscription[];
  getSubscription(tenant: string, project: string, id: string): MqsSubscription;
  updateSubscription(tenant: string, project: string, id: string, body: unknown): MqsSubscription;
  deleteSubscription(tenant: string, project: string, id: string): { readonly removed: boolean };
  createSnapshot(tenant: string, project: string, name: string, body: unknown): MqsSnapshot;
  getPolicy(tenant: string): MqsPolicy;
  setPolicy(tenant: string, body: unknown): MqsPolicy;
  listPrincipals(tenant: string): readonly string[];
  addPrincipal(tenant: string, body: unknown): readonly string[];
}

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PRINCIPAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DEFAULT_POLICY: MqsPolicy = Object.freeze({ maxQueues: 100, maxSubscriptions: 1000 });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireName(value: unknown, label: string): string {
  if (typeof value !== 'string' || !NAME_PATTERN.test(value)) {
    throw new NovaError('E_MQS_BAD_REQUEST', `${label} must match ${String(NAME_PATTERN)}`);
  }
  return value;
}

function requirePrincipal(value: unknown): string {
  if (typeof value !== 'string' || !PRINCIPAL_PATTERN.test(value)) {
    throw new NovaError('E_MQS_BAD_REQUEST', 'principal must match ' + String(PRINCIPAL_PATTERN));
  }
  return value;
}

function scopedKey(tenant: string, project: string): string {
  return `${tenant}/${project}`;
}

function integerInRange(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new NovaError('E_MQS_BAD_REQUEST', `${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseFilter(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.length === 0) {
    throw new NovaError('E_MQS_BAD_REQUEST', 'filter must be a non-empty string when provided');
  }
  return value;
}

function requireSubscription(
  subscriptions: Map<string, MqsSubscription>,
  id: string,
): MqsSubscription {
  const found = subscriptions.get(id);
  if (found === undefined) {
    throw new NovaError('E_RESOURCE_NOT_FOUND', `subscription ${id} does not exist`, { subscription: id });
  }
  return found;
}

function buildSubscription(
  id: string,
  topic: string,
  filter: string | null,
  ackDeadlineSeconds: number,
  messageRetentionSeconds: number,
): MqsSubscription {
  return Object.freeze({ id, topic, filter, ackDeadlineSeconds, messageRetentionSeconds, watermark: 0, ackedCount: 0 });
}

export function createMqsPlane(): MqsPlane {
  const topics = new Map<string, Set<string>>();
  const subscriptions = new Map<string, Map<string, MqsSubscription>>();
  const snapshots = new Map<string, Map<string, MqsSnapshot>>();
  const policies = new Map<string, MqsPolicy>();
  const principals = new Map<string, string[]>();

  const keyFor = (tenant: string, project: string): string => {
    return scopedKey(requireName(tenant, 'tenant'), requireName(project, 'project'));
  };

  const requireProjectTopics = (tenant: string, project: string): Set<string> => {
    const key = keyFor(tenant, project);
    let set = topics.get(key);
    if (set === undefined) {
      set = new Set<string>();
      topics.set(key, set);
    }
    return set;
  };

  const requireSubscriptions = (tenant: string, project: string): Map<string, MqsSubscription> => {
    const key = keyFor(tenant, project);
    let map = subscriptions.get(key);
    if (map === undefined) {
      map = new Map<string, MqsSubscription>();
      subscriptions.set(key, map);
    }
    return map;
  };

  return {
    createTopic(tenant, project, topic) {
      const name = requireName(topic, 'topic');
      const set = requireProjectTopics(tenant, project);
      const created = !set.has(name);
      if (created) {
        const policy = policies.get(tenant) ?? DEFAULT_POLICY;
        if (set.size >= policy.maxQueues) {
          throw new NovaError('E_MQS_BAD_REQUEST', 'topic quota exceeded for this tenant', { maxQueues: policy.maxQueues });
        }
        set.add(name);
      }
      return { topic: name, created };
    },
    createSubscription(tenant, project, id, body) {
      if (!isRecord(body)) {
        throw new NovaError('E_MQS_BAD_REQUEST', 'subscription body must be an object');
      }
      const chosenId = requireName(id === undefined ? body['id'] : id, 'subscription id');
      const subs = requireSubscriptions(tenant, project);
      if (subs.has(chosenId)) {
        throw new NovaError('E_RESOURCE_CONFLICT', `subscription ${chosenId} already exists`, { subscription: chosenId });
      }
      const topic = requireName(body['topic'], 'topic');
      if (!requireProjectTopics(tenant, project).has(topic)) {
        throw new NovaError('E_RESOURCE_NOT_FOUND', `topic ${topic} does not exist`, { topic });
      }
      const filter = parseFilter(body['filter']);
      const ackDeadlineSeconds =
        body['ackDeadlineSeconds'] === undefined ? 30 : integerInRange(body['ackDeadlineSeconds'], 'ackDeadlineSeconds', 1, 600);
      const messageRetentionSeconds =
        body['messageRetentionSeconds'] === undefined
          ? 604800
          : integerInRange(body['messageRetentionSeconds'], 'messageRetentionSeconds', 60, 2678400);
      const policy = policies.get(tenant) ?? DEFAULT_POLICY;
      if (subs.size >= policy.maxSubscriptions) {
        throw new NovaError('E_MQS_BAD_REQUEST', 'subscription quota exceeded for this tenant', {
          maxSubscriptions: policy.maxSubscriptions,
        });
      }
      const subscription = buildSubscription(chosenId, topic, filter, ackDeadlineSeconds, messageRetentionSeconds);
      subs.set(chosenId, subscription);
      return subscription;
    },
    listSubscriptions(tenant, project) {
      return Object.freeze([...requireSubscriptions(tenant, project).values()]);
    },
    getSubscription(tenant, project, id) {
      return requireSubscription(requireSubscriptions(tenant, project), requireName(id, 'subscription id'));
    },
    updateSubscription(tenant, project, id, body) {
      if (!isRecord(body)) {
        throw new NovaError('E_MQS_BAD_REQUEST', 'subscription patch must be an object');
      }
      const subs = requireSubscriptions(tenant, project);
      const current = requireSubscription(subs, requireName(id, 'subscription id'));
      for (const key of Object.keys(body)) {
        if (key !== 'filter' && key !== 'ackDeadlineSeconds' && key !== 'messageRetentionSeconds') {
          throw new NovaError('E_MQS_BAD_REQUEST', `subscription field ${key} is not patchable`);
        }
      }
      if (Object.keys(body).length === 0) {
        throw new NovaError('E_MQS_BAD_REQUEST', 'subscription patch must change at least one field');
      }
      const filter = body['filter'] === undefined ? current.filter : parseFilter(body['filter']);
      const ackDeadlineSeconds =
        body['ackDeadlineSeconds'] === undefined
          ? current.ackDeadlineSeconds
          : integerInRange(body['ackDeadlineSeconds'], 'ackDeadlineSeconds', 1, 600);
      const messageRetentionSeconds =
        body['messageRetentionSeconds'] === undefined
          ? current.messageRetentionSeconds
          : integerInRange(body['messageRetentionSeconds'], 'messageRetentionSeconds', 60, 2678400);
      const next: MqsSubscription = Object.freeze({
        ...current,
        filter,
        ackDeadlineSeconds,
        messageRetentionSeconds,
      });
      subs.set(current.id, next);
      return next;
    },
    deleteSubscription(tenant, project, id) {
      const subs = requireSubscriptions(tenant, project);
      const name = requireName(id, 'subscription id');
      const removed = subs.delete(name);
      return { removed };
    },
    createSnapshot(tenant, project, name, body) {
      if (!isRecord(body)) {
        throw new NovaError('E_MQS_BAD_REQUEST', 'snapshot body must be an object');
      }
      const snapshotName = requireName(name, 'snapshot name');
      const subscriptionId = requireName(body['subscription'], 'subscription');
      const subscriptionsForProject = requireSubscriptions(tenant, project);
      const subscription = requireSubscription(subscriptionsForProject, subscriptionId);
      const key = keyFor(tenant, project);
      let projectSnapshots = snapshots.get(key);
      if (projectSnapshots === undefined) {
        projectSnapshots = new Map<string, MqsSnapshot>();
        snapshots.set(key, projectSnapshots);
      }
      if (projectSnapshots.has(snapshotName)) {
        throw new NovaError('E_RESOURCE_CONFLICT', `snapshot ${snapshotName} already exists`, { snapshot: snapshotName });
      }
      const snapshot: MqsSnapshot = Object.freeze({
        name: snapshotName,
        snapshotId: `snapshot-${project}-${snapshotName}`,
        subscription: subscriptionId,
        watermark: subscription.watermark,
        acked: Object.freeze([]),
      });
      projectSnapshots.set(snapshotName, snapshot);
      return snapshot;
    },
    getPolicy(tenant) {
      return policies.get(requireName(tenant, 'tenant')) ?? DEFAULT_POLICY;
    },
    setPolicy(tenant, body) {
      const who = requireName(tenant, 'tenant');
      if (!isRecord(body)) {
        throw new NovaError('E_INVALID_POLICY', 'policy body must be an object');
      }
      for (const key of Object.keys(body)) {
        if (key !== 'maxQueues' && key !== 'maxSubscriptions') {
          throw new NovaError('E_INVALID_POLICY', `policy field ${key} is unknown`);
        }
      }
      const maxQueues = body['maxQueues'] === undefined ? DEFAULT_POLICY.maxQueues : body['maxQueues'];
      const maxSubscriptions =
        body['maxSubscriptions'] === undefined ? DEFAULT_POLICY.maxSubscriptions : body['maxSubscriptions'];
      if (
        typeof maxQueues !== 'number' ||
        !Number.isInteger(maxQueues) ||
        maxQueues < 1 ||
        maxQueues > 100000 ||
        typeof maxSubscriptions !== 'number' ||
        !Number.isInteger(maxSubscriptions) ||
        maxSubscriptions < 1 ||
        maxSubscriptions > 100000
      ) {
        throw new NovaError('E_INVALID_POLICY', 'policy limits must be integers between 1 and 100000');
      }
      const policy: MqsPolicy = Object.freeze({ maxQueues, maxSubscriptions });
      policies.set(who, policy);
      return policy;
    },
    listPrincipals(tenant) {
      return Object.freeze([...(principals.get(requireName(tenant, 'tenant')) ?? [])]);
    },
    addPrincipal(tenant, body) {
      const who = requireName(tenant, 'tenant');
      if (!isRecord(body)) {
        throw new NovaError('E_MQS_BAD_REQUEST', 'principal body must be an object');
      }
      const principal = requirePrincipal(body['principal']);
      const current = principals.get(who) ?? [];
      if (!current.includes(principal)) current.push(principal);
      current.sort();
      principals.set(who, current);
      return Object.freeze([...current]);
    },
  };
}

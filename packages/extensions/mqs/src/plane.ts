/**
 * Management plane for the MQS extension.
 *
 * Topics map to queues in the shared store and subscriptions are named cursors
 * over the same message log that SQS consumers read through the default
 * subscription. Snapshots capture a subscription watermark and its out-of-order
 * acknowledgements so `Seek` can replay or restore consumer state.
 */

import { NovaError } from './errors.ts';
import { compileFilter } from './filter.ts';
import {
  MQS_QUEUE_TYPE,
  MQS_SUBSCRIPTION_TYPE,
  queueResourceId,
  subscriptionResourceId,
  type MqsGovernance,
} from './governance.ts';
import type {
  MqsQueueState,
  MqsSeekTarget,
  MqsSnapshotState,
  MqsStore,
  MqsSubscriptionState,
} from './store.ts';
import { DEFAULT_QUEUE_ATTRIBUTES, DEFAULT_SUBSCRIPTION_ID, createMqsStore } from './store.ts';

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
  readonly acked: readonly number[];
}

export interface MqsPolicy {
  readonly maxQueues: number;
  readonly maxSubscriptions: number;
}

export interface MqsSeekResult {
  readonly seekedTo: number;
  readonly replayableAcked: number;
}

export interface MqsPulledMessage {
  readonly ackId: string;
  readonly messageId: string;
  readonly body: string;
  readonly md5OfBody: string;
  readonly receiveCount: number;
  readonly sentTimestamp: number;
  readonly messageAttributes?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly messageSystemAttributes?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly messageGroupId?: string;
  readonly messageDeduplicationId?: string;
  readonly sequenceNumber?: string;
}

export interface MqsPlane {
  createTopic(tenant: string, project: string, topic: string): { readonly topic: string; readonly created: boolean };
  createSubscription(tenant: string, project: string, id: string | undefined, body: unknown): MqsSubscription;
  listSubscriptions(tenant: string, project: string): readonly MqsSubscription[];
  getSubscription(tenant: string, project: string, id: string): MqsSubscription;
  updateSubscription(tenant: string, project: string, id: string, body: unknown): MqsSubscription;
  deleteSubscription(tenant: string, project: string, id: string): { readonly removed: boolean };
  locateSubscription(tenant: string, project: string, id: string): { readonly queue: string } | null;
  seekSubscription(tenant: string, project: string, id: string, body: unknown): MqsSeekResult;
  pullSubscription(
    tenant: string,
    project: string,
    id: string,
    body: unknown,
  ): { readonly messages: readonly MqsPulledMessage[] };
  acknowledgeSubscription(tenant: string, project: string, id: string, body: unknown): { readonly acknowledged: number };
  modifyAckDeadline(tenant: string, project: string, id: string, body: unknown): { readonly modified: number };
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

function integerInRange(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new NovaError('E_MQS_BAD_REQUEST', `${label} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parseFilterText(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new NovaError('E_MQS_BAD_REQUEST', 'filter must be a non-empty string when provided');
  }
  return value;
}

function requireAckIds(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
    throw new NovaError('E_MQS_BAD_REQUEST', 'ackIds must be a non-empty list of strings');
  }
  return value as readonly string[];
}

function subscriptionView(queue: MqsQueueState, sub: MqsSubscriptionState): MqsSubscription {
  return Object.freeze({
    id: sub.id,
    topic: queue.name,
    filter: sub.filterText,
    ackDeadlineSeconds: sub.ackDeadlineSeconds,
    messageRetentionSeconds: sub.retentionSeconds,
    watermark: sub.watermark,
    ackedCount: sub.acked.size,
  });
}

export function createMqsPlane(sharedStore?: MqsStore, governance?: MqsGovernance): MqsPlane {
  const store = sharedStore ?? createMqsStore();
  const policies = new Map<string, MqsPolicy>();
  const principals = new Map<string, string[]>();

  const scopeNames = (tenant: unknown, project: unknown): { tenant: string; project: string } => ({
    tenant: requireName(tenant, 'tenant'),
    project: requireName(project, 'project'),
  });

  const namedSubscriptionCount = (tenant: string, project: string): number => {
    let count = 0;
    for (const queue of store.peekQueues(tenant, project)) count += queue.subscriptions.size - 1;
    return count;
  };

  const findNamed = (
    tenant: string,
    project: string,
    id: string,
  ): { readonly queue: MqsQueueState; readonly sub: MqsSubscriptionState } => {
    const name = requireName(id, 'subscription id');
    for (const queue of store.peekQueues(tenant, project)) {
      const sub = queue.subscriptions.get(name);
      if (sub !== undefined && sub.id !== DEFAULT_SUBSCRIPTION_ID) return { queue, sub };
    }
    throw new NovaError('E_RESOURCE_NOT_FOUND', `subscription ${name} does not exist`, { subscription: name });
  };

  const findSubscription = (tenant: string, project: string, id: string): MqsSubscriptionState => {
    const name = requireName(id, 'subscription');
    for (const queue of store.peekQueues(tenant, project)) {
      const sub = queue.subscriptions.get(name);
      if (sub !== undefined) return sub;
    }
    throw new NovaError('E_RESOURCE_NOT_FOUND', `subscription ${name} does not exist`, { subscription: name });
  };

  return {
    createTopic(tenant, project, topic) {
      const names = scopeNames(tenant, project);
      const name = requireName(topic, 'topic');
      const queues = store.queues(names.tenant, names.project);
      const created = !queues.has(name);
      if (created) {
        const policy = policies.get(names.tenant) ?? DEFAULT_POLICY;
        if (queues.size >= policy.maxQueues) {
          throw new NovaError('E_MQS_BAD_REQUEST', 'topic quota exceeded for this tenant', { maxQueues: policy.maxQueues });
        }
        const attributes = new Map<string, string>(Object.entries(DEFAULT_QUEUE_ATTRIBUTES));
        const fifo = name.endsWith('.fifo');
        attributes.set('FifoQueue', String(fifo));
        store.addQueue(names.tenant, names.project, name, fifo, attributes, new Map(), store.now());
        store.save();
        governance?.ensureResource(
          names.tenant,
          MQS_QUEUE_TYPE,
          queueResourceId(names.project, name),
          { queue: name },
        );
        governance?.ensureResource(
          names.tenant,
          MQS_SUBSCRIPTION_TYPE,
          subscriptionResourceId(names.project, name, DEFAULT_SUBSCRIPTION_ID),
          { topic: name },
        );
      }
      return { topic: name, created };
    },
    createSubscription(tenant, project, id, body) {
      const names = scopeNames(tenant, project);
      if (!isRecord(body)) {
        throw new NovaError('E_MQS_BAD_REQUEST', 'subscription body must be an object');
      }
      const chosenId = requireName(id === undefined ? body['id'] : id, 'subscription id');
      const topicName = requireName(body['topic'], 'topic');
      const queue = store.queue(names.tenant, names.project, topicName);
      if (queue === undefined) {
        throw new NovaError('E_RESOURCE_NOT_FOUND', `topic ${topicName} does not exist`, { topic: topicName });
      }
      if (queue.subscriptions.has(chosenId)) {
        throw new NovaError('E_RESOURCE_CONFLICT', `subscription ${chosenId} already exists`, { subscription: chosenId });
      }
      const filterText = body['filter'] === undefined ? null : parseFilterText(body['filter']);
      const ackDeadlineSeconds =
        body['ackDeadlineSeconds'] === undefined ? 30 : integerInRange(body['ackDeadlineSeconds'], 'ackDeadlineSeconds', 1, 600);
      const messageRetentionSeconds =
        body['messageRetentionSeconds'] === undefined
          ? 604800
          : integerInRange(body['messageRetentionSeconds'], 'messageRetentionSeconds', 60, 2678400);
      const policy = policies.get(names.tenant) ?? DEFAULT_POLICY;
      if (namedSubscriptionCount(names.tenant, names.project) >= policy.maxSubscriptions) {
        throw new NovaError('E_MQS_BAD_REQUEST', 'subscription quota exceeded for this tenant', {
          maxSubscriptions: policy.maxSubscriptions,
        });
      }
      const sub = store.addSubscription(
        queue,
        {
          id: chosenId,
          filterText,
          matches: filterText === null ? null : compileFilter(filterText),
          ackDeadlineSeconds,
          retentionSeconds: messageRetentionSeconds,
        },
        store.now(),
      );
      store.save();
      governance?.ensureResource(
        names.tenant,
        MQS_SUBSCRIPTION_TYPE,
        subscriptionResourceId(names.project, topicName, chosenId),
        { topic: topicName },
      );
      return subscriptionView(queue, sub);
    },
    listSubscriptions(tenant, project) {
      const names = scopeNames(tenant, project);
      const out: MqsSubscription[] = [];
      for (const queue of store.peekQueues(names.tenant, names.project)) {
        for (const sub of queue.subscriptions.values()) {
          if (sub.id !== DEFAULT_SUBSCRIPTION_ID) out.push(subscriptionView(queue, sub));
        }
      }
      return Object.freeze(out);
    },
    getSubscription(tenant, project, id) {
      const names = scopeNames(tenant, project);
      const found = findNamed(names.tenant, names.project, id);
      return subscriptionView(found.queue, found.sub);
    },
    updateSubscription(tenant, project, id, body) {
      const names = scopeNames(tenant, project);
      if (!isRecord(body)) {
        throw new NovaError('E_MQS_BAD_REQUEST', 'subscription patch must be an object');
      }
      const found = findNamed(names.tenant, names.project, id);
      for (const key of Object.keys(body)) {
        if (key !== 'filter' && key !== 'ackDeadlineSeconds' && key !== 'messageRetentionSeconds') {
          throw new NovaError('E_MQS_BAD_REQUEST', `subscription field ${key} is not patchable`);
        }
      }
      if (Object.keys(body).length === 0) {
        throw new NovaError('E_MQS_BAD_REQUEST', 'subscription patch must change at least one field');
      }
      if (body['filter'] !== undefined) {
        const filterText = parseFilterText(body['filter']);
        found.sub.filterText = filterText;
        found.sub.matches = compileFilter(filterText);
      }
      if (body['ackDeadlineSeconds'] !== undefined) {
        found.sub.ackDeadlineSeconds = integerInRange(body['ackDeadlineSeconds'], 'ackDeadlineSeconds', 1, 600);
      }
      if (body['messageRetentionSeconds'] !== undefined) {
        found.sub.retentionSeconds = integerInRange(
          body['messageRetentionSeconds'],
          'messageRetentionSeconds',
          60,
          2678400,
        );
      }
      store.save();
      return subscriptionView(found.queue, found.sub);
    },
    deleteSubscription(tenant, project, id) {
      const names = scopeNames(tenant, project);
      const name = requireName(id, 'subscription id');
      if (name !== DEFAULT_SUBSCRIPTION_ID) {
        for (const queue of store.peekQueues(names.tenant, names.project)) {
          if (queue.subscriptions.delete(name)) {
            governance?.unregisterResource(
              names.tenant,
              subscriptionResourceId(names.project, queue.name, name),
            );
            store.save();
            return { removed: true };
          }
        }
      }
      return { removed: false };
    },
    locateSubscription(tenant, project, id) {
      const names = scopeNames(tenant, project);
      if (!NAME_PATTERN.test(id) || id === DEFAULT_SUBSCRIPTION_ID) return null;
      for (const queue of store.peekQueues(names.tenant, names.project)) {
        if (queue.subscriptions.has(id)) return { queue: queue.name };
      }
      return null;
    },
    seekSubscription(tenant, project, id, body) {
      const names = scopeNames(tenant, project);
      if (!isRecord(body)) {
        throw new NovaError('E_MQS_BAD_REQUEST', 'seek body must be an object');
      }
      const found = findNamed(names.tenant, names.project, id);
      const hasOffset = body['offset'] !== undefined;
      const hasTime = body['time'] !== undefined;
      const hasSnapshot = body['snapshot'] !== undefined;
      const provided = Number(hasOffset) + Number(hasTime) + Number(hasSnapshot);
      if (provided !== 1) {
        throw new NovaError('E_MQS_BAD_REQUEST', 'seek requires exactly one of offset, time or snapshot');
      }
      let target: MqsSeekTarget;
      if (hasOffset) {
        target = { kind: 'offset', offset: integerInRange(body['offset'], 'offset', 0, Number.MAX_SAFE_INTEGER) };
      } else if (hasTime) {
        target = {
          kind: 'time',
          timeMs: integerInRange(body['time'], 'time', 0, Number.MAX_SAFE_INTEGER) * 1000,
        };
      } else {
        const snapshotName = requireName(body['snapshot'], 'snapshot');
        const snapshot = store
          .peekSnapshots(names.tenant, names.project)
          .find((entry) => entry.name === snapshotName);
        if (snapshot === undefined || snapshot.subscription !== found.sub.id) {
          throw new NovaError(
            'E_MQS_SNAPSHOT_NOT_FOUND',
            `snapshot ${snapshotName} does not exist for subscription ${found.sub.id}`,
          );
        }
        target = { kind: 'snapshot', snapshot };
      }
      const outcome = store.seek(found.queue, found.sub, target, store.now());
      if (outcome === null) {
        throw new NovaError('E_MQS_SEEK_BEYOND_RETENTION', 'seek target is outside the subscription retention window');
      }
      store.save();
      return { seekedTo: outcome.seekedTo, replayableAcked: outcome.replayableAcked };
    },
    pullSubscription(tenant, project, id, body) {
      const names = scopeNames(tenant, project);
      const input = body === undefined ? {} : body;
      if (!isRecord(input)) {
        throw new NovaError('E_MQS_BAD_REQUEST', 'pull body must be an object');
      }
      const maxMessages =
        input['maxMessages'] === undefined ? 1 : integerInRange(input['maxMessages'], 'maxMessages', 1, 100);
      const found = findNamed(names.tenant, names.project, id);
      const now = store.now();
      const selected = store.visibleFor(found.queue, found.sub, now).slice(0, maxMessages);
      const messages = selected.map((message) => {
        const delivery = store.deliver(found.queue, found.sub, message, found.sub.ackDeadlineSeconds, now);
        return Object.freeze({
          ackId: delivery.handle,
          messageId: message.messageId,
          body: message.body,
          md5OfBody: message.md5Body,
          receiveCount: delivery.attempt,
          sentTimestamp: message.sentAtMs,
          ...(message.messageAttributes === undefined ? {} : { messageAttributes: message.messageAttributes }),
          ...(message.systemAttributes === undefined ? {} : { messageSystemAttributes: message.systemAttributes }),
          ...(message.groupId === undefined ? {} : { messageGroupId: message.groupId }),
          ...(message.dedupId === undefined ? {} : { messageDeduplicationId: message.dedupId }),
          ...(message.sequenceNumber === undefined ? {} : { sequenceNumber: message.sequenceNumber }),
        });
      });
      store.save();
      return { messages: Object.freeze(messages) };
    },
    acknowledgeSubscription(tenant, project, id, body) {
      const names = scopeNames(tenant, project);
      if (!isRecord(body)) {
        throw new NovaError('E_MQS_BAD_REQUEST', 'acknowledge body must be an object');
      }
      const ackIds = requireAckIds(body['ackIds']);
      const found = findNamed(names.tenant, names.project, id);
      const hits = ackIds.map((ackId) => {
        const hit = store.findLease(found.queue, found.sub, ackId);
        if (hit === undefined) {
          throw new NovaError('E_MQS_BAD_REQUEST', `ackId ${ackId} is not an active lease`);
        }
        return hit;
      });
      for (const hit of hits) store.ack(found.sub, hit.message.seq);
      store.save();
      return { acknowledged: hits.length };
    },
    modifyAckDeadline(tenant, project, id, body) {
      const names = scopeNames(tenant, project);
      if (!isRecord(body)) {
        throw new NovaError('E_MQS_BAD_REQUEST', 'modifyAckDeadline body must be an object');
      }
      const ackIds = requireAckIds(body['ackIds']);
      const deadline = integerInRange(body['ackDeadlineSeconds'], 'ackDeadlineSeconds', 0, 600);
      const found = findNamed(names.tenant, names.project, id);
      const now = store.now();
      const hits = ackIds.map((ackId) => {
        const hit = store.findLease(found.queue, found.sub, ackId);
        if (hit === undefined) {
          throw new NovaError('E_MQS_BAD_REQUEST', `ackId ${ackId} is not an active lease`);
        }
        return hit;
      });
      for (const hit of hits) store.setLeaseDeadline(found.sub, hit, deadline, now);
      store.save();
      return { modified: hits.length };
    },
    createSnapshot(tenant, project, name, body) {
      const names = scopeNames(tenant, project);
      if (!isRecord(body)) {
        throw new NovaError('E_MQS_BAD_REQUEST', 'snapshot body must be an object');
      }
      const snapshotName = requireName(name, 'snapshot name');
      const subscriptionId = requireName(body['subscription'], 'subscription');
      const snapshots = store.snapshots(names.tenant, names.project);
      if (snapshots.has(snapshotName)) {
        throw new NovaError('E_RESOURCE_CONFLICT', `snapshot ${snapshotName} already exists`, { snapshot: snapshotName });
      }
      const sub = findSubscription(names.tenant, names.project, subscriptionId);
      const snapshot: MqsSnapshot = Object.freeze({
        name: snapshotName,
        snapshotId: `snapshot-${names.project}-${snapshotName}`,
        subscription: subscriptionId,
        watermark: sub.watermark,
        acked: Object.freeze([...sub.acked].sort((left, right) => left - right)),
      });
      snapshots.set(snapshotName, snapshot);
      store.save();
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

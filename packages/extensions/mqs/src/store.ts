/**
 * Shared in-memory queue store for the MQS extension.
 *
 * A queue owns one committed message log plus subscriptions. The default
 * subscription backs SQS competing consumers while named subscriptions fan out
 * over the same log with independent watermarks, leases, attempts and filters.
 * Every mutation can be persisted atomically to a JSON state file so a
 * restarted node recovers queues, subscriptions, messages and snapshots.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { compileFilter, type MqsFilter } from './filter.ts';
import { parseQueuePolicy, type MqsQueuePolicyDocument } from './policy.ts';
import type { MqsGovernanceState } from './governance.ts';

export type MqsMessageAttributes = Readonly<Record<string, Readonly<Record<string, string>>>>;

export const DEFAULT_SUBSCRIPTION_ID = 'default';
export const MQS_DEFAULT_PROJECT = 'default';
export const MQS_STATE_FILENAME = 'mqs-state.json';

export const DEFAULT_QUEUE_ATTRIBUTES: Readonly<Record<string, string>> = Object.freeze({
  VisibilityTimeout: '30',
  DelaySeconds: '0',
  MaximumMessageSize: '262144',
  MessageRetentionPeriod: '604800',
  ReceiveMessageWaitTimeSeconds: '0',
  ContentBasedDeduplication: 'false',
});

export interface MqsMessageState {
  readonly seq: number;
  /** Kafka partition the message belongs to; single-partition queues use 0. */
  readonly partition: number;
  /** Per-partition offset assigned at append time, starting at 0 and never reused. */
  readonly offset: number;
  readonly messageId: string;
  readonly body: string;
  readonly md5Body: string;
  readonly messageAttributes: MqsMessageAttributes | undefined;
  readonly md5MessageAttributes: string | undefined;
  readonly systemAttributes: MqsMessageAttributes | undefined;
  readonly sentAtMs: number;
  readonly visibleAtMs: number;
  readonly groupId: string | undefined;
  readonly dedupId: string | undefined;
  readonly sequenceNumber: string | undefined;
}

export interface MqsLeaseState {
  readonly attempt: number;
  readonly deadlineMs: number;
  readonly handle: string;
}

export interface MqsLeaseHit {
  readonly message: MqsMessageState;
  readonly lease: MqsLeaseState;
}

export interface MqsSubscriptionState {
  readonly id: string;
  filterText: string | null;
  matches: MqsFilter | null;
  ackDeadlineSeconds: number;
  retentionSeconds: number;
  readonly createdAtMs: number;
  watermark: number;
  readonly acked: Set<number>;
  readonly leases: Map<number, MqsLeaseState>;
  readonly attempts: Map<number, number>;
  readonly firstReceivedAt: Map<number, number>;
}

export interface MqsAclEntry {
  readonly label: string;
  readonly accountIds: readonly string[];
  readonly actions: readonly string[];
}

export interface MqsQueueState {
  readonly tenant: string;
  readonly project: string;
  readonly name: string;
  readonly fifo: boolean;
  /** Number of Kafka partitions; queues created through SQS or Pub/Sub keep the default of 1. */
  partitions: number;
  /** Next offset to assign per partition; survives purge and restart so offsets stay monotonic. */
  partitionNext: number[];
  readonly createdAtMs: number;
  modifiedAtMs: number;
  readonly attributes: Map<string, string>;
  readonly tags: Map<string, string>;
  readonly acl: Map<string, MqsAclEntry>;
  policy: MqsQueuePolicyDocument | null;
  readonly messages: Map<number, MqsMessageState>;
  readonly dedup: Map<string, { readonly seq: number; readonly atMs: number }>;
  readonly subscriptions: Map<string, MqsSubscriptionState>;
  nextSeq: number;
  lastPurgeAtMs: number | null;
}

export interface MqsSnapshotState {
  readonly name: string;
  readonly snapshotId: string;
  readonly subscription: string;
  readonly watermark: number;
  readonly acked: readonly number[];
}

export interface MqsCommittedOffset {
  readonly topic: string;
  readonly partition: number;
  readonly offset: number;
  readonly metadata: string;
  readonly committedAtMs: number;
}

export interface MqsAppendInput {
  readonly body: string;
  readonly sentAtMs: number;
  /** Target partition; defaults to 0 for single-partition queues. */
  readonly partition?: number | undefined;
  readonly visibleAtMs?: number | undefined;
  readonly messageAttributes?: MqsMessageAttributes | undefined;
  readonly md5MessageAttributes?: string | undefined;
  readonly systemAttributes?: MqsMessageAttributes | undefined;
  readonly groupId?: string | undefined;
  readonly dedupId?: string | undefined;
}

export interface MqsNewSubscription {
  readonly id: string;
  readonly filterText: string | null;
  readonly matches: MqsFilter | null;
  readonly ackDeadlineSeconds: number;
  readonly retentionSeconds: number;
}

export type MqsSeekTarget =
  | { readonly kind: 'offset'; readonly offset: number }
  | { readonly kind: 'time'; readonly timeMs: number }
  | { readonly kind: 'snapshot'; readonly snapshot: MqsSnapshotState };

export interface MqsSeekOutcome {
  readonly seekedTo: number;
  readonly replayableAcked: number;
}

export interface MqsStoreOptions {
  readonly now?: () => number;
  readonly statePath?: string;
}

export interface MqsStore {
  now(): number;
  queues(tenant: string, project: string): Map<string, MqsQueueState>;
  peekQueues(tenant: string, project: string): readonly MqsQueueState[];
  queue(tenant: string, project: string, name: string): MqsQueueState | undefined;
  addQueue(
    tenant: string,
    project: string,
    name: string,
    fifo: boolean,
    attributes: ReadonlyMap<string, string>,
    tags: ReadonlyMap<string, string>,
    timestamp: number,
    partitions?: number,
  ): MqsQueueState;
  removeQueue(queue: MqsQueueState): void;
  defaultSubscription(queue: MqsQueueState): MqsSubscriptionState;
  append(queue: MqsQueueState, input: MqsAppendInput): MqsMessageState;
  addSubscription(queue: MqsQueueState, input: MqsNewSubscription, timestamp: number): MqsSubscriptionState;
  snapshots(tenant: string, project: string): Map<string, MqsSnapshotState>;
  peekSnapshots(tenant: string, project: string): readonly MqsSnapshotState[];
  visibleFor(queue: MqsQueueState, sub: MqsSubscriptionState, timestamp: number): readonly MqsMessageState[];
  deliver(
    queue: MqsQueueState,
    sub: MqsSubscriptionState,
    message: MqsMessageState,
    visibilitySeconds: number,
    timestamp: number,
  ): { readonly handle: string; readonly attempt: number };
  renewLease(
    queue: MqsQueueState,
    sub: MqsSubscriptionState,
    hit: MqsLeaseHit,
    timeoutSeconds: number,
    timestamp: number,
  ): void;
  setLeaseDeadline(
    sub: MqsSubscriptionState,
    hit: MqsLeaseHit,
    deadlineSeconds: number,
    timestamp: number,
  ): void;
  findLease(queue: MqsQueueState, sub: MqsSubscriptionState, handle: string): MqsLeaseHit | undefined;
  ack(sub: MqsSubscriptionState, seq: number): void;
  seek(queue: MqsQueueState, sub: MqsSubscriptionState, target: MqsSeekTarget, timestamp: number): MqsSeekOutcome | null;
  purge(queue: MqsQueueState, timestamp: number): void;
  commitOffset(
    tenant: string,
    group: string,
    topic: string,
    partition: number,
    offset: number,
    metadata: string,
    committedAtMs: number,
  ): MqsCommittedOffset;
  groupOffsets(tenant: string, group: string): readonly MqsCommittedOffset[];
  governanceStates(): Readonly<Record<string, MqsGovernanceState>>;
  setGovernanceStates(states: Readonly<Record<string, MqsGovernanceState>>): void;
  save(): void;
}

interface MqsScope {
  readonly tenant: string;
  readonly project: string;
  readonly queues: Map<string, MqsQueueState>;
  readonly snapshots: Map<string, MqsSnapshotState>;
}

interface PersistedSubscription {
  readonly id: string;
  readonly filterText: string | null;
  readonly ackDeadlineSeconds: number;
  readonly retentionSeconds: number;
  readonly createdAtMs: number;
  readonly watermark: number;
  readonly acked: readonly number[];
  readonly leases: readonly (readonly [number, MqsLeaseState])[];
  readonly attempts: readonly (readonly [number, number])[];
  readonly firstReceivedAt: readonly (readonly [number, number])[];
}

interface PersistedQueue {
  readonly tenant: string;
  readonly project: string;
  readonly name: string;
  readonly fifo: boolean;
  readonly partitions?: number;
  readonly partitionNext?: readonly number[];
  readonly createdAtMs: number;
  readonly modifiedAtMs: number;
  readonly attributes: readonly (readonly [string, string])[];
  readonly tags: readonly (readonly [string, string])[];
  readonly acl?: readonly MqsAclEntry[];
  readonly policy?: string;
  readonly messages: readonly MqsMessageState[];
  readonly dedup: readonly (readonly [string, { readonly seq: number; readonly atMs: number }])[];
  readonly subscriptions: readonly PersistedSubscription[];
  readonly nextSeq: number;
  readonly lastPurgeAtMs: number | null;
}

interface PersistedSnapshot extends MqsSnapshotState {
  readonly tenant: string;
  readonly project: string;
}

interface PersistedOffset extends MqsCommittedOffset {
  readonly tenant: string;
  readonly group: string;
}

interface PersistedState {
  readonly version: number;
  readonly queues: readonly PersistedQueue[];
  readonly snapshots: readonly PersistedSnapshot[];
  readonly offsets?: readonly PersistedOffset[];
  readonly governance?: Readonly<Record<string, MqsGovernanceState>>;
}

function scopeKey(tenant: string, project: string): string {
  return `${tenant}\u0000${project}`;
}

function handleFor(
  queue: MqsQueueState,
  sub: MqsSubscriptionState,
  seq: number,
  attempt: number,
  deadlineMs: number,
): string {
  const seed = `${queue.tenant}|${queue.project}|${queue.name}|${sub.id}|${seq}|${attempt}|${deadlineMs}`;
  const signature = createHash('sha256').update(seed).digest('hex').slice(0, 24);
  return `${queue.name}:${seq}:${attempt}:${signature}`;
}

export function createMqsStore(options: MqsStoreOptions = {}): MqsStore {
  const now = options.now ?? ((): number => Date.now());
  const statePath = options.statePath;
  const scopes = new Map<string, MqsScope>();
  const offsetGroups = new Map<string, Map<string, Map<string, MqsCommittedOffset>>>();
  let governanceStates: Readonly<Record<string, MqsGovernanceState>> = {};

  const offsetMap = (tenant: string, group: string): Map<string, MqsCommittedOffset> => {
    let groups = offsetGroups.get(tenant);
    if (groups === undefined) {
      groups = new Map<string, Map<string, MqsCommittedOffset>>();
      offsetGroups.set(tenant, groups);
    }
    let offsets = groups.get(group);
    if (offsets === undefined) {
      offsets = new Map<string, MqsCommittedOffset>();
      groups.set(group, offsets);
    }
    return offsets;
  };

  const scopeOf = (tenant: string, project: string): MqsScope => {
    const key = scopeKey(tenant, project);
    let scope = scopes.get(key);
    if (scope === undefined) {
      scope = { tenant, project, queues: new Map(), snapshots: new Map() };
      scopes.set(key, scope);
    }
    return scope;
  };

  const advanceWatermark = (sub: MqsSubscriptionState): void => {
    while (sub.acked.has(sub.watermark + 1)) {
      sub.acked.delete(sub.watermark + 1);
      sub.watermark += 1;
    }
  };

  const ack = (sub: MqsSubscriptionState, seq: number): void => {
    sub.acked.add(seq);
    sub.leases.delete(seq);
    advanceWatermark(sub);
  };

  const serialize = (): PersistedState => {
    const queues: PersistedQueue[] = [];
    const snapshots: PersistedSnapshot[] = [];
    for (const scope of scopes.values()) {
      for (const queue of scope.queues.values()) {
        queues.push({
          tenant: scope.tenant,
          project: scope.project,
          name: queue.name,
          fifo: queue.fifo,
          partitions: queue.partitions,
          partitionNext: [...queue.partitionNext],
          createdAtMs: queue.createdAtMs,
          modifiedAtMs: queue.modifiedAtMs,
          attributes: [...queue.attributes],
          tags: [...queue.tags],
          acl: [...queue.acl.values()].sort((left, right) => left.label.localeCompare(right.label)),
          ...(queue.policy === null ? {} : { policy: queue.policy.raw }),
          messages: [...queue.messages.values()],
          dedup: [...queue.dedup],
          subscriptions: [...queue.subscriptions.values()].map((sub) => ({
            id: sub.id,
            filterText: sub.filterText,
            ackDeadlineSeconds: sub.ackDeadlineSeconds,
            retentionSeconds: sub.retentionSeconds,
            createdAtMs: sub.createdAtMs,
            watermark: sub.watermark,
            acked: [...sub.acked].sort((left, right) => left - right),
            leases: [...sub.leases],
            attempts: [...sub.attempts],
            firstReceivedAt: [...sub.firstReceivedAt],
          })),
          nextSeq: queue.nextSeq,
          lastPurgeAtMs: queue.lastPurgeAtMs,
        });
      }
      for (const snapshot of scope.snapshots.values()) {
        snapshots.push({ tenant: scope.tenant, project: scope.project, ...snapshot });
      }
    }
    const offsets: PersistedOffset[] = [];
    for (const [tenant, groups] of offsetGroups) {
      for (const [group, entries] of groups) {
        for (const offset of entries.values()) {
          offsets.push({ tenant, group, ...offset });
        }
      }
    }
    return {
      version: 1,
      queues,
      snapshots,
      ...(offsets.length === 0 ? {} : { offsets }),
      ...(Object.keys(governanceStates).length === 0 ? {} : { governance: governanceStates }),
    };
  };

  const save = (): void => {
    if (statePath === undefined) return;
    mkdirSync(dirname(statePath), { recursive: true });
    const temporary = `${statePath}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(serialize())}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, statePath);
  };

  const loadPolicy = (raw: string | undefined): MqsQueuePolicyDocument | null => {
    if (raw === undefined) return null;
    const parsed = parseQueuePolicy(raw);
    return parsed.ok ? parsed.document : null;
  };

  if (statePath !== undefined && existsSync(statePath)) {
    const persisted = JSON.parse(readFileSync(statePath, 'utf8')) as PersistedState;
    for (const entry of persisted.queues) {
      const scope = scopeOf(entry.tenant, entry.project);
      const subscriptions = new Map<string, MqsSubscriptionState>();
      for (const sub of entry.subscriptions) {
        subscriptions.set(sub.id, {
          id: sub.id,
          filterText: sub.filterText,
          matches: sub.filterText === null ? null : compileFilter(sub.filterText),
          ackDeadlineSeconds: sub.ackDeadlineSeconds,
          retentionSeconds: sub.retentionSeconds,
          createdAtMs: sub.createdAtMs,
          watermark: sub.watermark,
          acked: new Set(sub.acked),
          leases: new Map(sub.leases),
          attempts: new Map(sub.attempts),
          firstReceivedAt: new Map(sub.firstReceivedAt),
        });
      }
      scope.queues.set(entry.name, {
        tenant: entry.tenant,
        project: entry.project,
        name: entry.name,
        fifo: entry.fifo,
        partitions: entry.partitions ?? 1,
        partitionNext:
          entry.partitionNext !== undefined
            ? [...entry.partitionNext]
            : [entry.nextSeq - 1, ...Array.from({ length: (entry.partitions ?? 1) - 1 }, () => 0)],
        createdAtMs: entry.createdAtMs,
        modifiedAtMs: entry.modifiedAtMs,
        attributes: new Map(entry.attributes),
        tags: new Map(entry.tags),
        acl: new Map((entry.acl ?? []).map((grant) => [grant.label, grant])),
        policy: loadPolicy(entry.policy),
        messages: new Map(
          entry.messages.map((message) => {
            const partition = message.partition ?? 0;
            const normalized: MqsMessageState = {
              ...message,
              partition,
              offset: message.offset ?? message.seq - 1,
            };
            return [normalized.seq, normalized];
          }),
        ),
        dedup: new Map(entry.dedup),
        subscriptions,
        nextSeq: entry.nextSeq,
        lastPurgeAtMs: entry.lastPurgeAtMs,
      });
    }
    for (const snapshot of persisted.snapshots) {
      const { tenant, project, ...state } = snapshot;
      scopeOf(tenant, project).snapshots.set(state.name, state);
    }
    for (const offset of persisted.offsets ?? []) {
      const { tenant, group, ...entry } = offset;
      offsetMap(tenant, group).set(`${entry.topic}\u0000${entry.partition}`, entry);
    }
    governanceStates = persisted.governance ?? {};
  }

  const defaultSubscription = (queue: MqsQueueState): MqsSubscriptionState =>
    queue.subscriptions.get(DEFAULT_SUBSCRIPTION_ID)!;

  const append = (queue: MqsQueueState, input: MqsAppendInput): MqsMessageState => {
    const partition = input.partition ?? 0;
    if (!Number.isInteger(partition) || partition < 0 || partition >= queue.partitions) {
      throw new RangeError(
        `message partition ${partition} is out of range for queue ${queue.name} (${queue.partitions} partitions)`,
      );
    }
    const offset = queue.partitionNext[partition] as number;
    queue.partitionNext[partition] = offset + 1;
    const seq = queue.nextSeq;
    queue.nextSeq += 1;
    const message: MqsMessageState = {
      seq,
      partition,
      offset,
      messageId: `msg-${queue.tenant}-${queue.name}-${seq}`,
      body: input.body,
      md5Body: createHash('md5').update(input.body, 'utf8').digest('hex'),
      messageAttributes: input.messageAttributes,
      md5MessageAttributes: input.md5MessageAttributes,
      systemAttributes: input.systemAttributes,
      sentAtMs: input.sentAtMs,
      visibleAtMs: input.visibleAtMs ?? input.sentAtMs,
      groupId: input.groupId,
      dedupId: input.dedupId,
      sequenceNumber: queue.fifo ? String(seq).padStart(20, '0') : undefined,
    };
    queue.messages.set(seq, message);
    queue.modifiedAtMs = input.sentAtMs;
    return message;
  };

  const visibleFor = (
    queue: MqsQueueState,
    sub: MqsSubscriptionState,
    timestamp: number,
  ): readonly MqsMessageState[] => {
    const retentionLimit = timestamp - sub.retentionSeconds * 1000;
    const out: MqsMessageState[] = [];
    const ordered = [...queue.messages.values()].sort((left, right) => left.seq - right.seq);
    for (const message of ordered) {
      if (message.seq <= sub.watermark) continue;
      if (sub.acked.has(message.seq)) continue;
      if (message.visibleAtMs > timestamp) continue;
      if (message.sentAtMs < retentionLimit) continue;
      const lease = sub.leases.get(message.seq);
      if (lease !== undefined && lease.deadlineMs > timestamp) continue;
      if (sub.matches !== null && !sub.matches(message)) {
        ack(sub, message.seq);
        continue;
      }
      out.push(message);
    }
    return out;
  };

  const deliver = (
    queue: MqsQueueState,
    sub: MqsSubscriptionState,
    message: MqsMessageState,
    visibilitySeconds: number,
    timestamp: number,
  ): { readonly handle: string; readonly attempt: number } => {
    const attempt = (sub.attempts.get(message.seq) ?? 0) + 1;
    sub.attempts.set(message.seq, attempt);
    if (!sub.firstReceivedAt.has(message.seq)) sub.firstReceivedAt.set(message.seq, timestamp);
    const deadlineMs = timestamp + visibilitySeconds * 1000;
    const handle = handleFor(queue, sub, message.seq, attempt, deadlineMs);
    sub.leases.set(message.seq, { attempt, deadlineMs, handle });
    return { handle, attempt };
  };

  const renewLease = (
    queue: MqsQueueState,
    sub: MqsSubscriptionState,
    hit: MqsLeaseHit,
    timeoutSeconds: number,
    timestamp: number,
  ): void => {
    const deadlineMs = timeoutSeconds === 0 ? 0 : timestamp + timeoutSeconds * 1000;
    const handle =
      timeoutSeconds === 0
        ? hit.lease.handle
        : handleFor(queue, sub, hit.message.seq, hit.lease.attempt, deadlineMs);
    sub.leases.set(hit.message.seq, { attempt: hit.lease.attempt, deadlineMs, handle });
  };

  const setLeaseDeadline = (
    sub: MqsSubscriptionState,
    hit: MqsLeaseHit,
    deadlineSeconds: number,
    timestamp: number,
  ): void => {
    const deadlineMs = deadlineSeconds === 0 ? 0 : timestamp + deadlineSeconds * 1000;
    sub.leases.set(hit.message.seq, {
      attempt: hit.lease.attempt,
      deadlineMs,
      handle: hit.lease.handle,
    });
  };

  const findLease = (
    queue: MqsQueueState,
    sub: MqsSubscriptionState,
    handle: string,
  ): MqsLeaseHit | undefined => {
    for (const [seq, lease] of sub.leases) {
      if (lease.handle === handle) {
        const message = queue.messages.get(seq);
        if (message !== undefined) return { message, lease };
      }
    }
    return undefined;
  };

  const seek = (
    queue: MqsQueueState,
    sub: MqsSubscriptionState,
    target: MqsSeekTarget,
    timestamp: number,
  ): MqsSeekOutcome | null => {
    const ordered = [...queue.messages.values()].sort((left, right) => left.seq - right.seq);
    const maxSeq = queue.nextSeq - 1;
    const oldest = ordered.length === 0 ? queue.nextSeq : ordered[0]!.seq;
    let to: number;
    let nextAcked: number[];
    let removed: number;
    if (target.kind === 'offset') {
      to = target.offset;
      nextAcked = [...sub.acked].filter((seq) => seq <= to);
      removed = [...sub.acked].filter((seq) => seq > to).length;
    } else if (target.kind === 'time') {
      if (timestamp - target.timeMs > sub.retentionSeconds * 1000) return null;
      to = 0;
      for (const message of ordered) {
        if (message.sentAtMs <= target.timeMs) to = message.seq;
      }
      nextAcked = [...sub.acked].filter((seq) => seq <= to);
      removed = [...sub.acked].filter((seq) => seq > to).length;
    } else {
      const allowed = new Set(target.snapshot.acked);
      to = target.snapshot.watermark;
      nextAcked = [...allowed];
      removed = [...sub.acked].filter((seq) => !allowed.has(seq)).length;
    }
    if (to < oldest - 1 || to > maxSeq) return null;
    sub.acked.clear();
    for (const seq of nextAcked) sub.acked.add(seq);
    sub.watermark = to;
    sub.leases.clear();
    sub.attempts.clear();
    sub.firstReceivedAt.clear();
    return { seekedTo: to, replayableAcked: removed };
  };

  const purge = (queue: MqsQueueState, timestamp: number): void => {
    queue.messages.clear();
    queue.dedup.clear();
    for (const sub of queue.subscriptions.values()) {
      sub.acked.clear();
      sub.leases.clear();
      sub.attempts.clear();
      sub.firstReceivedAt.clear();
      sub.watermark = queue.nextSeq - 1;
    }
    queue.lastPurgeAtMs = timestamp;
    queue.modifiedAtMs = timestamp;
  };

  return {
    now,
    queues(tenant, project) {
      return scopeOf(tenant, project).queues;
    },
    peekQueues(tenant, project) {
      const scope = scopes.get(scopeKey(tenant, project));
      return scope === undefined ? [] : [...scope.queues.values()];
    },
    queue(tenant, project, name) {
      return scopes.get(scopeKey(tenant, project))?.queues.get(name);
    },
    addQueue(tenant, project, name, fifo, attributes, tags, timestamp, partitions = 1) {
      if (!Number.isInteger(partitions) || partitions < 1) {
        throw new RangeError(`queue ${name} requires at least one partition`);
      }
      const queue: MqsQueueState = {
        tenant,
        project,
        name,
        fifo,
        partitions,
        partitionNext: Array.from({ length: partitions }, () => 0),
        createdAtMs: timestamp,
        modifiedAtMs: timestamp,
        attributes: new Map(attributes),
        tags: new Map(tags),
        acl: new Map(),
        policy: null,
        messages: new Map(),
        dedup: new Map(),
        subscriptions: new Map(),
        nextSeq: 1,
        lastPurgeAtMs: null,
      };
      queue.subscriptions.set(DEFAULT_SUBSCRIPTION_ID, {
        id: DEFAULT_SUBSCRIPTION_ID,
        filterText: null,
        matches: null,
        ackDeadlineSeconds: Number(queue.attributes.get('VisibilityTimeout')),
        retentionSeconds: Number(queue.attributes.get('MessageRetentionPeriod')),
        createdAtMs: timestamp,
        watermark: 0,
        acked: new Set(),
        leases: new Map(),
        attempts: new Map(),
        firstReceivedAt: new Map(),
      });
      scopeOf(tenant, project).queues.set(name, queue);
      return queue;
    },
    removeQueue(queue) {
      scopeOf(queue.tenant, queue.project).queues.delete(queue.name);
    },
    defaultSubscription,
    append,
    addSubscription(queue, input, timestamp) {
      const sub: MqsSubscriptionState = {
        id: input.id,
        filterText: input.filterText,
        matches: input.matches,
        ackDeadlineSeconds: input.ackDeadlineSeconds,
        retentionSeconds: input.retentionSeconds,
        createdAtMs: timestamp,
        watermark: queue.nextSeq - 1,
        acked: new Set(),
        leases: new Map(),
        attempts: new Map(),
        firstReceivedAt: new Map(),
      };
      queue.subscriptions.set(sub.id, sub);
      return sub;
    },
    snapshots(tenant, project) {
      return scopeOf(tenant, project).snapshots;
    },
    peekSnapshots(tenant, project) {
      const scope = scopes.get(scopeKey(tenant, project));
      return scope === undefined ? [] : [...scope.snapshots.values()];
    },
    visibleFor,
    deliver,
    renewLease,
    setLeaseDeadline,
    findLease,
    ack,
    seek,
    purge,
    commitOffset(
      tenant: string,
      group: string,
      topic: string,
      partition: number,
      offset: number,
      metadata: string,
      committedAtMs: number,
    ): MqsCommittedOffset {
      const record: MqsCommittedOffset = { topic, partition, offset, metadata, committedAtMs };
      offsetMap(tenant, group).set(`${topic}\u0000${partition}`, record);
      return record;
    },
    groupOffsets(tenant: string, group: string): readonly MqsCommittedOffset[] {
      const entries = offsetGroups.get(tenant)?.get(group);
      if (entries === undefined) return [];
      return [...entries.values()].sort(
        (left, right) => left.topic.localeCompare(right.topic) || left.partition - right.partition,
      );
    },
    governanceStates() {
      return governanceStates;
    },
    setGovernanceStates(states) {
      governanceStates = states;
    },
    save,
  };
}

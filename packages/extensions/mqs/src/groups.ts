/**
 * Classic consumer-group coordinator for the MQS Kafka wire listener.
 *
 * Groups follow the classic (non group-instance) consumer protocol: members
 * join with a protocol type and candidate assignor protocols, the coordinator
 * picks a protocol every member supports, elects the first joined member as
 * leader, relays the leader's assignments through SyncGroup, validates
 * generation ids on heartbeats and offset commits and sweeps members whose
 * session timed out. Membership is in-memory per listener; committed offsets
 * live in the shared MQS store so they survive restarts.
 */

import { randomBytes } from 'node:crypto';

export const KAFKA_NONE = 0;
export const KAFKA_ILLEGAL_GENERATION = 22;
export const KAFKA_INCONSISTENT_GROUP_PROTOCOL = 23;
export const KAFKA_UNKNOWN_MEMBER_ID = 25;
export const KAFKA_REBALANCE_IN_PROGRESS = 27;

export const EMPTY_ASSIGNMENT: Buffer = Buffer.alloc(0);

export interface KafkaGroupProtocol {
  readonly name: string;
  readonly metadata: Buffer;
}

export interface KafkaJoinRequest {
  readonly groupId: string;
  readonly clientId: string;
  readonly clientHost: string;
  readonly sessionTimeoutMs: number;
  readonly rebalanceTimeoutMs: number;
  readonly memberId: string;
  readonly protocolType: string;
  readonly protocols: readonly KafkaGroupProtocol[];
}

export interface KafkaJoinMember {
  readonly memberId: string;
  readonly metadata: Buffer;
}

export interface KafkaJoinResult {
  readonly errorCode: number;
  readonly generationId: number;
  readonly protocolName: string;
  readonly leaderId: string;
  readonly memberId: string;
  readonly members: readonly KafkaJoinMember[];
}

export interface KafkaSyncAssignment {
  readonly memberId: string;
  readonly assignment: Buffer;
}

export interface KafkaSyncRequest {
  readonly groupId: string;
  readonly generationId: number;
  readonly memberId: string;
  readonly assignments: readonly KafkaSyncAssignment[];
}

export interface KafkaSyncResult {
  readonly errorCode: number;
  readonly assignment: Buffer;
}

export interface KafkaMemberCheck {
  readonly groupId: string;
  readonly generationId: number;
  readonly memberId: string;
}

export interface KafkaLeaveRequest {
  readonly groupId: string;
  readonly memberId: string;
}

export interface KafkaGroupMemberDescription {
  readonly memberId: string;
  readonly clientId: string;
  readonly clientHost: string;
  readonly metadata: Buffer;
  readonly assignment: Buffer;
}

export interface KafkaGroupDescription {
  readonly errorCode: number;
  readonly groupId: string;
  readonly state: string;
  readonly protocolType: string;
  readonly protocol: string;
  readonly members: readonly KafkaGroupMemberDescription[];
}

export interface KafkaGroupSummary {
  readonly groupId: string;
  readonly protocolType: string;
}

export interface KafkaGroupCoordinatorOptions {
  readonly now?: () => number;
  /** Upper bound in milliseconds for waiting on known members to rejoin. */
  readonly rebalanceGraceMs?: number | undefined;
}

export interface KafkaGroupCoordinator {
  join(tenant: string, request: KafkaJoinRequest): Promise<KafkaJoinResult>;
  sync(tenant: string, request: KafkaSyncRequest): Promise<KafkaSyncResult>;
  heartbeat(tenant: string, request: KafkaMemberCheck): number;
  leave(tenant: string, request: KafkaLeaveRequest): number;
  validateCommit(tenant: string, groupId: string, memberId: string, generationId: number): number;
  describe(tenant: string, groupId: string): KafkaGroupDescription;
  list(tenant: string): readonly KafkaGroupSummary[];
  close(): void;
}

type GroupState = 'Empty' | 'PreparingRebalance' | 'CompletingRebalance' | 'Stable';

interface PendingSync {
  readonly resolve: (result: KafkaSyncResult) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface Member {
  readonly memberId: string;
  readonly clientId: string;
  readonly clientHost: string;
  sessionTimeoutMs: number;
  rebalanceTimeoutMs: number;
  protocols: readonly KafkaGroupProtocol[];
  lastHeartbeatMs: number;
  /** Round in which this member sent JoinGroup, or null while waiting. */
  joinedRound: number | null;
  assignment: Buffer;
  pendingSync: PendingSync | null;
}

interface JoinWaiter {
  readonly memberId: string;
  readonly resolve: (result: KafkaJoinResult) => void;
}

interface Group {
  readonly groupId: string;
  state: GroupState;
  generationId: number;
  protocolType: string;
  protocolName: string;
  leaderId: string;
  round: number;
  readonly members: Map<string, Member>;
  readonly joinWaiters: Map<string, JoinWaiter>;
  rebalanceTimer: ReturnType<typeof setTimeout> | null;
  rebalanceDeadlineMs: number;
}

function joinFailure(errorCode: number, memberId: string): KafkaJoinResult {
  return {
    errorCode,
    generationId: -1,
    protocolName: '',
    leaderId: '',
    memberId,
    members: [],
  };
}

function pickProtocol(
  members: readonly Member[],
): { readonly name: string; readonly metadata: Map<string, Buffer> } | null {
  const first = members[0] as Member;
  for (const candidate of first.protocols) {
    const supported = members.every((member) =>
      member.protocols.some((protocol) => protocol.name === candidate.name),
    );
    if (!supported) continue;
    const metadata = new Map<string, Buffer>();
    for (const member of members) {
      const chosen = member.protocols.find((protocol) => protocol.name === candidate.name) as KafkaGroupProtocol;
      metadata.set(member.memberId, chosen.metadata);
    }
    return { name: candidate.name, metadata };
  }
  return null;
}

export function createKafkaGroupCoordinator(
  options: KafkaGroupCoordinatorOptions = {},
): KafkaGroupCoordinator {
  const now = options.now ?? ((): number => Date.now());
  const graceMs = options.rebalanceGraceMs ?? 5000;
  const tenants = new Map<string, Map<string, Group>>();

  const tenantGroups = (tenant: string): Map<string, Group> => {
    let groups = tenants.get(tenant);
    if (groups === undefined) {
      groups = new Map<string, Group>();
      tenants.set(tenant, groups);
    }
    return groups;
  };

  const find = (tenant: string, groupId: string): Group | undefined =>
    tenants.get(tenant)?.get(groupId);

  const resetEmpty = (group: Group): void => {
    if (group.rebalanceTimer !== null) {
      clearTimeout(group.rebalanceTimer);
      group.rebalanceTimer = null;
    }
    group.state = 'Empty';
    group.protocolType = '';
    group.protocolName = '';
    group.leaderId = '';
  };

  const removeMember = (group: Group, memberId: string, errorCode: number): boolean => {
    const member = group.members.get(memberId);
    if (member === undefined) return false;
    group.members.delete(memberId);
    const pending = member.pendingSync;
    if (pending !== null) {
      clearTimeout(pending.timer);
      member.pendingSync = null;
      pending.resolve({ errorCode, assignment: EMPTY_ASSIGNMENT });
    }
    const waiter = group.joinWaiters.get(memberId);
    if (waiter !== undefined) {
      group.joinWaiters.delete(memberId);
      waiter.resolve(joinFailure(errorCode, memberId));
    }
    return true;
  };

  const completeJoin = (group: Group): void => {
    const waiters = [...group.joinWaiters.values()];
    group.joinWaiters.clear();
    if (group.rebalanceTimer !== null) {
      clearTimeout(group.rebalanceTimer);
      group.rebalanceTimer = null;
    }
    const joined = waiters.map((waiter) => group.members.get(waiter.memberId) as Member);
    const protocol = pickProtocol(joined);
    if (protocol === null) {
      for (const waiter of waiters) {
        waiter.resolve(joinFailure(KAFKA_INCONSISTENT_GROUP_PROTOCOL, waiter.memberId));
      }
      group.members.clear();
      resetEmpty(group);
      return;
    }
    group.generationId += 1;
    group.protocolName = protocol.name;
    group.state = 'CompletingRebalance';
    const leader = joined[0] as Member;
    group.leaderId = leader.memberId;
    for (const member of joined) member.assignment = EMPTY_ASSIGNMENT;
    for (const waiter of waiters) {
      const members: KafkaJoinMember[] =
        waiter.memberId === leader.memberId
          ? joined.map((member) => ({
              memberId: member.memberId,
              metadata: protocol.metadata.get(member.memberId) as Buffer,
            }))
          : [];
      waiter.resolve({
        errorCode: KAFKA_NONE,
        generationId: group.generationId,
        protocolName: protocol.name,
        leaderId: leader.memberId,
        memberId: waiter.memberId,
        members,
      });
    }
  };

  const maybeCompleteJoin = (group: Group, force: boolean): void => {
    if (group.state !== 'PreparingRebalance') return;
    if (force) {
      const stragglers: string[] = [];
      for (const member of group.members.values()) {
        if (member.joinedRound !== group.round) stragglers.push(member.memberId);
      }
      for (const memberId of stragglers) {
        removeMember(group, memberId, KAFKA_UNKNOWN_MEMBER_ID);
      }
    } else {
      for (const member of group.members.values()) {
        if (member.joinedRound !== group.round) return;
      }
    }
    if (group.joinWaiters.size === 0) {
      resetEmpty(group);
      return;
    }
    completeJoin(group);
  };

  const beginRebalance = (group: Group, currentMs: number): void => {
    group.state = 'PreparingRebalance';
    group.round += 1;
    group.rebalanceDeadlineMs = currentMs + graceMs;
    const timer = setTimeout(() => {
      group.rebalanceTimer = null;
      maybeCompleteJoin(group, true);
    }, graceMs);
    group.rebalanceTimer = timer;
    for (const member of group.members.values()) {
      member.joinedRound = null;
      member.assignment = EMPTY_ASSIGNMENT;
      const pending = member.pendingSync;
      if (pending !== null) {
        clearTimeout(pending.timer);
        member.pendingSync = null;
        pending.resolve({ errorCode: KAFKA_REBALANCE_IN_PROGRESS, assignment: EMPTY_ASSIGNMENT });
      }
    }
  };

  const sweep = (group: Group, currentMs: number): void => {
    const expired: string[] = [];
    for (const member of group.members.values()) {
      if (currentMs - member.lastHeartbeatMs > member.sessionTimeoutMs) expired.push(member.memberId);
    }
    if (expired.length > 0) {
      for (const memberId of expired) removeMember(group, memberId, KAFKA_UNKNOWN_MEMBER_ID);
      if (group.members.size === 0) {
        resetEmpty(group);
        return;
      }
      if (group.state !== 'PreparingRebalance') beginRebalance(group, currentMs);
    }
    maybeCompleteJoin(group, currentMs >= group.rebalanceDeadlineMs);
  };

  return {
    join(tenant: string, request: KafkaJoinRequest): Promise<KafkaJoinResult> {
      const currentMs = now();
      const groups = tenantGroups(tenant);
      let group = groups.get(request.groupId);
      if (group === undefined) {
        group = {
          groupId: request.groupId,
          state: 'Empty',
          generationId: 0,
          protocolType: '',
          protocolName: '',
          leaderId: '',
          round: 0,
          members: new Map<string, Member>(),
          joinWaiters: new Map<string, JoinWaiter>(),
          rebalanceTimer: null,
          rebalanceDeadlineMs: 0,
        };
        groups.set(request.groupId, group);
      }
      sweep(group, currentMs);
      if (request.protocols.length === 0) {
        return Promise.resolve(joinFailure(KAFKA_INCONSISTENT_GROUP_PROTOCOL, request.memberId));
      }
      if (group.protocolType !== '' && group.protocolType !== request.protocolType) {
        return Promise.resolve(joinFailure(KAFKA_INCONSISTENT_GROUP_PROTOCOL, request.memberId));
      }
      let memberId = request.memberId;
      if (memberId === '') {
        const clientId = request.clientId === '' ? 'member' : request.clientId;
        memberId = `${clientId}-${randomBytes(8).toString('hex')}`;
      }
      const existing = group.members.get(memberId);
      if (request.memberId !== '' && existing === undefined) {
        return Promise.resolve(joinFailure(KAFKA_UNKNOWN_MEMBER_ID, request.memberId));
      }
      if (existing === undefined) {
        group.members.set(memberId, {
          memberId,
          clientId: request.clientId,
          clientHost: request.clientHost,
          sessionTimeoutMs: request.sessionTimeoutMs,
          rebalanceTimeoutMs: request.rebalanceTimeoutMs,
          protocols: request.protocols,
          lastHeartbeatMs: currentMs,
          joinedRound: null,
          assignment: EMPTY_ASSIGNMENT,
          pendingSync: null,
        });
      } else {
        existing.sessionTimeoutMs = request.sessionTimeoutMs;
        existing.rebalanceTimeoutMs = request.rebalanceTimeoutMs;
        existing.protocols = request.protocols;
        existing.lastHeartbeatMs = currentMs;
      }
      const priorWaiter = group.joinWaiters.get(memberId);
      if (priorWaiter !== undefined) {
        group.joinWaiters.delete(memberId);
        priorWaiter.resolve(joinFailure(KAFKA_UNKNOWN_MEMBER_ID, memberId));
      }
      if (group.state !== 'PreparingRebalance') {
        group.protocolType = request.protocolType;
        beginRebalance(group, currentMs);
      }
      const member = group.members.get(memberId) as Member;
      member.joinedRound = group.round;
      return new Promise<KafkaJoinResult>((resolve) => {
        group.joinWaiters.set(memberId, { memberId, resolve });
        maybeCompleteJoin(group, false);
      });
    },

    async sync(tenant: string, request: KafkaSyncRequest): Promise<KafkaSyncResult> {
      const currentMs = now();
      const group = find(tenant, request.groupId);
      if (group === undefined) return { errorCode: KAFKA_UNKNOWN_MEMBER_ID, assignment: EMPTY_ASSIGNMENT };
      sweep(group, currentMs);
      const member = group.members.get(request.memberId);
      if (member === undefined) return { errorCode: KAFKA_UNKNOWN_MEMBER_ID, assignment: EMPTY_ASSIGNMENT };
      if (request.generationId !== group.generationId) {
        return { errorCode: KAFKA_ILLEGAL_GENERATION, assignment: EMPTY_ASSIGNMENT };
      }
      if (group.state === 'Stable') {
        return { errorCode: KAFKA_NONE, assignment: member.assignment };
      }
      if (group.state !== 'CompletingRebalance') {
        return { errorCode: KAFKA_REBALANCE_IN_PROGRESS, assignment: EMPTY_ASSIGNMENT };
      }
      if (request.memberId === group.leaderId) {
        for (const current of group.members.values()) current.assignment = EMPTY_ASSIGNMENT;
        for (const assignment of request.assignments) {
          const target = group.members.get(assignment.memberId);
          if (target !== undefined) target.assignment = assignment.assignment;
        }
        group.state = 'Stable';
        for (const current of group.members.values()) {
          current.lastHeartbeatMs = currentMs;
          const pending = current.pendingSync;
          if (pending !== null) {
            clearTimeout(pending.timer);
            current.pendingSync = null;
            pending.resolve({ errorCode: KAFKA_NONE, assignment: current.assignment });
          }
        }
        return { errorCode: KAFKA_NONE, assignment: member.assignment };
      }
      const previous = member.pendingSync;
      if (previous !== null) {
        clearTimeout(previous.timer);
        member.pendingSync = null;
        previous.resolve({ errorCode: KAFKA_REBALANCE_IN_PROGRESS, assignment: EMPTY_ASSIGNMENT });
      }
      return new Promise<KafkaSyncResult>((resolve) => {
        const timer = setTimeout(() => {
          member.pendingSync = null;
          resolve({ errorCode: KAFKA_REBALANCE_IN_PROGRESS, assignment: EMPTY_ASSIGNMENT });
        }, member.rebalanceTimeoutMs);
        member.pendingSync = { resolve, timer };
      });
    },

    heartbeat(tenant: string, request: KafkaMemberCheck): number {
      const group = find(tenant, request.groupId);
      if (group === undefined) return KAFKA_UNKNOWN_MEMBER_ID;
      const currentMs = now();
      sweep(group, currentMs);
      const member = group.members.get(request.memberId);
      if (member === undefined) return KAFKA_UNKNOWN_MEMBER_ID;
      if (request.generationId !== group.generationId) return KAFKA_ILLEGAL_GENERATION;
      if (group.state === 'PreparingRebalance') return KAFKA_REBALANCE_IN_PROGRESS;
      member.lastHeartbeatMs = currentMs;
      return KAFKA_NONE;
    },

    leave(tenant: string, request: KafkaLeaveRequest): number {
      const group = find(tenant, request.groupId);
      if (group === undefined) return KAFKA_NONE;
      const currentMs = now();
      sweep(group, currentMs);
      if (!removeMember(group, request.memberId, KAFKA_UNKNOWN_MEMBER_ID)) {
        return KAFKA_UNKNOWN_MEMBER_ID;
      }
      if (group.members.size === 0) {
        resetEmpty(group);
        return KAFKA_NONE;
      }
      if (group.state !== 'PreparingRebalance') {
        beginRebalance(group, currentMs);
        return KAFKA_NONE;
      }
      maybeCompleteJoin(group, false);
      return KAFKA_NONE;
    },

    validateCommit(
      tenant: string,
      groupId: string,
      memberId: string,
      generationId: number,
    ): number {
      if (generationId < 0) {
        return memberId === '' ? KAFKA_NONE : KAFKA_ILLEGAL_GENERATION;
      }
      const group = find(tenant, groupId);
      if (group === undefined) return KAFKA_ILLEGAL_GENERATION;
      sweep(group, now());
      const member = group.members.get(memberId);
      if (member === undefined) return KAFKA_UNKNOWN_MEMBER_ID;
      if (generationId !== group.generationId) return KAFKA_ILLEGAL_GENERATION;
      if (group.state === 'PreparingRebalance') return KAFKA_REBALANCE_IN_PROGRESS;
      return KAFKA_NONE;
    },

    describe(tenant: string, groupId: string): KafkaGroupDescription {
      const group = find(tenant, groupId);
      if (group === undefined) {
        return {
          errorCode: KAFKA_NONE,
          groupId,
          state: 'Dead',
          protocolType: '',
          protocol: '',
          members: [],
        };
      }
      sweep(group, now());
      const members: KafkaGroupMemberDescription[] = [];
      for (const member of group.members.values()) {
        const chosen = member.protocols.find((protocol) => protocol.name === group.protocolName);
        members.push({
          memberId: member.memberId,
          clientId: member.clientId,
          clientHost: member.clientHost,
          metadata: chosen === undefined ? EMPTY_ASSIGNMENT : chosen.metadata,
          assignment: member.assignment,
        });
      }
      return {
        errorCode: KAFKA_NONE,
        groupId,
        state: group.state,
        protocolType: group.protocolType,
        protocol: group.protocolName,
        members,
      };
    },

    list(tenant: string): readonly KafkaGroupSummary[] {
      const groups = tenants.get(tenant);
      if (groups === undefined) return [];
      const summaries: KafkaGroupSummary[] = [];
      for (const group of groups.values()) {
        summaries.push({ groupId: group.groupId, protocolType: group.protocolType });
      }
      return summaries;
    },

    close(): void {
      for (const groups of tenants.values()) {
        for (const group of groups.values()) {
          if (group.rebalanceTimer !== null) {
            clearTimeout(group.rebalanceTimer);
            group.rebalanceTimer = null;
          }
          for (const waiter of group.joinWaiters.values()) {
            waiter.resolve(joinFailure(KAFKA_UNKNOWN_MEMBER_ID, waiter.memberId));
          }
          group.joinWaiters.clear();
          for (const member of group.members.values()) {
            const pending = member.pendingSync;
            if (pending !== null) {
              clearTimeout(pending.timer);
              member.pendingSync = null;
              pending.resolve({ errorCode: KAFKA_UNKNOWN_MEMBER_ID, assignment: EMPTY_ASSIGNMENT });
            }
          }
        }
      }
    },
  };
}

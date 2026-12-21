import type { ClusterRaftWire, RaftFrameMessage } from './protocol.ts';

export type RaftFrameHandler = (shardId: number, message: ClusterRaftWire) => void;

export interface RaftNodeIdentity {
  readonly numericByNodeId: ReadonlyMap<string, number>;
  readonly nodeIdByNumeric: ReadonlyMap<number, string>;
}

/** Canonical numeric wire identities for a cluster member set (sorted by node id). */
export function assignNodeNumbers(members: readonly string[]): RaftNodeIdentity {
  const ordered = [...new Set(members)].sort();
  if (ordered.length === 0) throw new Error('cluster members must not be empty');
  const numericByNodeId = new Map<string, number>();
  const nodeIdByNumeric = new Map<number, string>();
  ordered.forEach((member, index) => {
    const numericId = index + 1;
    numericByNodeId.set(member, numericId);
    nodeIdByNumeric.set(numericId, member);
  });
  return { numericByNodeId, nodeIdByNumeric };
}

export interface ClusterRaftTransportOptions {
  readonly identity: RaftNodeIdentity;
  readonly nodeId: string;
  readonly sendFrame: (peerNodeId: string, frame: RaftFrameMessage) => Promise<void> | void;
  readonly isPartitioned?: (groupId: string, peerNodeId: string) => boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const BUFFER_TAG = '__clusterRaftBuffer';

function encodeBuffers(value: unknown): unknown {
  if (Buffer.isBuffer(value)) {
    return { [BUFFER_TAG]: value.toString('base64') };
  }
  if (Array.isArray(value)) {
    return value.map((item) => encodeBuffers(item));
  }
  if (isRecord(value)) {
    const encoded: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      encoded[key] = encodeBuffers(item);
    }
    return encoded;
  }
  return value;
}

function decodeBuffers(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => decodeBuffers(item));
  }
  if (!isRecord(value)) return value;
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0] === BUFFER_TAG && typeof value[BUFFER_TAG] === 'string') {
    return Buffer.from(value[BUFFER_TAG] as string, 'base64');
  }
  const decoded: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    decoded[key] = decodeBuffers(item);
  }
  return decoded;
}

function wirePeerNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) return Number(value);
  return null;
}

/**
 * Shared-transport adapter passed to the base db-cluster Raft runtime. Raft
 * wire messages travel inside the frozen SCDB frames of the NovaDB cluster
 * transport; this class only maps numeric core identities, routes per shard
 * and applies the node's per-group partition filter.
 */
export class ClusterRaftTransport {
  readonly #identity: RaftNodeIdentity;
  readonly #numericId: number;
  readonly #sendFrame: ClusterRaftTransportOptions['sendFrame'];
  readonly #isPartitioned: ClusterRaftTransportOptions['isPartitioned'];
  readonly #handlers = new Set<RaftFrameHandler>();

  constructor(options: ClusterRaftTransportOptions) {
    const numericId = options.identity.numericByNodeId.get(options.nodeId);
    if (numericId === undefined) {
      throw new Error(`cluster node ${options.nodeId} is not part of the member set`);
    }
    this.#identity = options.identity;
    this.#numericId = numericId;
    this.#sendFrame = options.sendFrame;
    this.#isPartitioned = options.isPartitioned;
  }

  get numericId(): number {
    return this.#numericId;
  }

  onMessage(handler: RaftFrameHandler): void {
    this.#handlers.add(handler);
  }

  offMessage(handler: RaftFrameHandler): void {
    this.#handlers.delete(handler);
  }

  async send(_fromId: string | number, messages: readonly unknown[]): Promise<void> {
    for (const item of messages) {
      if (!isRecord(item)) throw new Error('raft wire message must be an object');
      const peerNumber = wirePeerNumber(item['to']);
      const shardId = item['_shardId'];
      if (peerNumber === null || typeof shardId !== 'number' || !Number.isInteger(shardId)) {
        throw new Error('raft wire message requires a numeric target and shard id');
      }
      const peerNodeId = this.#identity.nodeIdByNumeric.get(peerNumber);
      if (peerNodeId === undefined) throw new Error(`unknown raft peer ${peerNumber}`);
      if (this.#isPartitioned?.(String(shardId), peerNodeId) === true) {
        throw new Error(`raft link to ${peerNodeId} is partitioned for group ${shardId}`);
      }
      const wire = encodeBuffers({ ...item, from: String(this.#numericId) }) as ClusterRaftWire;
      await this.#sendFrame(peerNodeId, { type: 'raftFrame', shardId, frame: wire });
    }
  }

  /** Dispatch one inbound SCDB raft frame to every registered shard handler. */
  deliver(fromNodeId: string, message: RaftFrameMessage): void {
    const fromNumeric = this.#identity.numericByNodeId.get(fromNodeId);
    if (fromNumeric === undefined) return;
    if (this.#isPartitioned?.(String(message.shardId), fromNodeId) === true) return;
    if (!isRecord(message.frame)) return;
    const wire = decodeBuffers({ ...message.frame, from: String(fromNumeric) }) as ClusterRaftWire;
    for (const handler of [...this.#handlers]) handler(message.shardId, wire);
  }
}

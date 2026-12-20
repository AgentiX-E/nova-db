import type {
  ClusterCommand,
  ClusterCommandResult,
  ClusterConsistency,
  ClusterReadResult,
} from '@agentix-e/novadb-specs';
import { crc32 } from '../store/wal.ts';

export const CLUSTER_PROTOCOL_VERSION = 1;
export const MAX_CLUSTER_FRAME_BYTES = 16 * 1024 * 1024;

/** Raised when a cluster wire frame fails framing, checksum or envelope validation. */
export class ClusterFrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClusterFrameError';
  }
}

export interface RaftLogEntry {
  readonly index: number;
  readonly term: number;
  readonly command: ClusterCommand;
  readonly requestId?: string;
}

export interface RequestVoteMessage {
  readonly type: 'requestVote';
  readonly groupId: string;
  readonly term: number;
  readonly candidateId: string;
  readonly lastLogIndex: number;
  readonly lastLogTerm: number;
}

export interface RequestVoteReply {
  readonly type: 'requestVoteReply';
  readonly term: number;
  readonly granted: boolean;
}

export interface AppendEntriesMessage {
  readonly type: 'appendEntries';
  readonly groupId: string;
  readonly term: number;
  readonly leaderId: string;
  readonly prevLogIndex: number;
  readonly prevLogTerm: number;
  readonly entries: readonly RaftLogEntry[];
  readonly leaderCommit: number;
  readonly roundId?: number;
}

export interface AppendEntriesReply {
  readonly type: 'appendEntriesReply';
  readonly term: number;
  readonly success: boolean;
  readonly matchIndex: number;
  readonly conflictIndex?: number;
  readonly roundId?: number;
}

export interface InstallSnapshotMessage {
  readonly type: 'installSnapshot';
  readonly groupId: string;
  readonly term: number;
  readonly leaderId: string;
  readonly snapshotIndex: number;
  readonly snapshotTerm: number;
  readonly offset: number;
  readonly total: number;
  readonly digest: string;
  readonly data: string;
  readonly done: boolean;
}

export interface InstallSnapshotReply {
  readonly type: 'installSnapshotReply';
  readonly term: number;
  readonly ok: boolean;
  readonly nextOffset: number;
}

export interface ForwardCommandMessage {
  readonly type: 'forwardCommand';
  readonly groupId: string;
  readonly command: ClusterCommand;
  readonly requestId?: string;
  readonly fencingToken?: string;
}

export type ForwardCommandReply =
  | { readonly type: 'forwardCommandReply'; readonly ok: true; readonly result: ClusterCommandResult }
  | {
      readonly type: 'forwardCommandReply';
      readonly ok: false;
      readonly code: string;
      readonly detail: string;
    };

export interface ForwardReadMessage {
  readonly type: 'forwardRead';
  readonly groupId: string;
  readonly key: string;
  readonly consistency: ClusterConsistency;
}

export type ForwardReadReply =
  | { readonly type: 'forwardReadReply'; readonly ok: true; readonly result: ClusterReadResult }
  | {
      readonly type: 'forwardReadReply';
      readonly ok: false;
      readonly code: string;
      readonly detail: string;
    };

export interface RpcErrorMessage {
  readonly type: 'rpcError';
  readonly code: string;
  readonly detail: string;
}

export type ClusterMessage =
  | RequestVoteMessage
  | RequestVoteReply
  | AppendEntriesMessage
  | AppendEntriesReply
  | InstallSnapshotMessage
  | InstallSnapshotReply
  | ForwardCommandMessage
  | ForwardCommandReply
  | ForwardReadMessage
  | ForwardReadReply
  | RpcErrorMessage;

export interface ClusterEnvelope {
  readonly version: number;
  readonly from: string;
  readonly rpcId: number;
  readonly message: ClusterMessage;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isClusterEnvelope(value: unknown): value is ClusterEnvelope {
  if (!isRecord(value)) return false;
  if (value.version !== CLUSTER_PROTOCOL_VERSION) return false;
  if (typeof value.from !== 'string' || value.from.length === 0) return false;
  if (typeof value.rpcId !== 'number' || !Number.isInteger(value.rpcId) || value.rpcId < 0) {
    return false;
  }
  if (!isRecord(value.message) || typeof value.message.type !== 'string') return false;
  return true;
}

/** Encode one cluster envelope as a length-prefixed CRC32 frame. */
export function encodeClusterFrame(envelope: ClusterEnvelope): Buffer {
  const payload = Buffer.from(JSON.stringify(envelope), 'utf8');
  if (payload.length > MAX_CLUSTER_FRAME_BYTES) {
    throw new ClusterFrameError(`cluster frame exceeds ${MAX_CLUSTER_FRAME_BYTES} bytes`);
  }
  const frame = Buffer.allocUnsafe(8 + payload.length);
  frame.writeUInt32BE(payload.length, 0);
  frame.writeUInt32BE(crc32(payload), 4);
  payload.copy(frame, 8);
  return frame;
}

/** Incremental decoder for length-prefixed CRC32 cluster frames. */
export class ClusterFrameDecoder {
  #pending: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): ClusterEnvelope[] {
    const combined = this.#pending.length === 0 ? chunk : Buffer.concat([this.#pending, chunk]);
    const envelopes: ClusterEnvelope[] = [];
    let offset = 0;
    while (combined.length - offset >= 8) {
      const length = combined.readUInt32BE(offset);
      if (length > MAX_CLUSTER_FRAME_BYTES) {
        throw new ClusterFrameError(`cluster frame length ${length} exceeds maximum`);
      }
      if (combined.length - offset - 8 < length) break;
      const payload = combined.subarray(offset + 8, offset + 8 + length);
      if (crc32(payload) !== combined.readUInt32BE(offset + 4)) {
        throw new ClusterFrameError('cluster frame crc32 mismatch');
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload.toString('utf8'));
      } catch {
        throw new ClusterFrameError('cluster frame payload is not valid JSON');
      }
      if (!isClusterEnvelope(parsed)) {
        throw new ClusterFrameError('cluster frame envelope is malformed');
      }
      envelopes.push(parsed);
      offset += 8 + length;
    }
    if (offset === 0) {
      this.#pending = combined;
    } else if (offset === combined.length) {
      this.#pending = Buffer.alloc(0);
    } else {
      this.#pending = combined.subarray(offset);
    }
    return envelopes;
  }
}

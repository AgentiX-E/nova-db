import type {
  ClusterCommand,
  ClusterCommandResult,
  ClusterConsistency,
  ClusterReadResult,
} from '@agentix-e/novadb-specs';
import { crc32 } from '@agentix-e/db-cluster';

export const CLUSTER_PROTOCOL_VERSION = 1;
export const CLUSTER_FRAME_MAGIC = Buffer.from('SCDB', 'ascii');
export const CLUSTER_FRAME_MAGIC_BYTES = 4;
export const CLUSTER_FRAME_LAYOUT_V1 = 1;
export const CLUSTER_FRAME_HEADER_BYTES = 30;
export const CLUSTER_FRAME_PREFIX_BYTES = 4;
export const CLUSTER_FRAME_OVERHEAD_BYTES = 34;
export const MAX_CLUSTER_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_CLUSTER_FRAME_WIRE_BYTES = CLUSTER_FRAME_OVERHEAD_BYTES + MAX_CLUSTER_FRAME_BYTES;

/** Raised when a cluster wire frame fails framing, checksum or envelope validation. */
export class ClusterFrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClusterFrameError';
  }
}

export interface ClusterFrameHeader {
  readonly layout: number;
  readonly shardId: number;
  readonly index: bigint;
  readonly term: bigint;
}

export interface ClusterFrameMetadata {
  readonly layout?: number;
  readonly shardId?: number;
  readonly index?: number | bigint;
  readonly term?: number | bigint;
}

/** One base-package Raft wire message carried inside the frozen SCDB frame. */
export type ClusterRaftWire = {
  readonly requestId?: string;
  readonly to?: string;
  readonly from?: string;
  readonly _shardId?: number;
  readonly msg?: unknown;
  readonly [key: string]: unknown;
};

export interface RaftFrameMessage {
  readonly type: 'raftFrame';
  readonly shardId: number;
  readonly frame: ClusterRaftWire;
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

/**
 * Declarative request for the engine data plane. The gateway resolves the
 * route before forwarding, so the leader executes the same handler against its
 * own shared commit chain without receiving executable closures.
 */
export interface EngineForwardRequest {
  readonly method: string;
  /** Path relative to `/engine/<groupId>`, starting with `/`. */
  readonly path: string;
  /** Raw query string, either empty or starting with `?`. */
  readonly search: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

export interface EngineForwardReply {
  readonly status: number;
  readonly results?: unknown;
  readonly applied: number;
  readonly duplicate?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
  readonly readBarrier?: string;
  readonly via?: string;
  readonly extraChecks?: Readonly<Record<string, unknown>>;
}

export interface ForwardEngineMessage {
  readonly type: 'forwardEngine';
  readonly groupId: string;
  readonly request: EngineForwardRequest;
}

export type ForwardEngineReply =
  | { readonly type: 'forwardEngineReply'; readonly ok: true; readonly reply: EngineForwardReply }
  | {
      readonly type: 'forwardEngineReply';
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
  | RaftFrameMessage
  | ForwardCommandMessage
  | ForwardCommandReply
  | ForwardReadMessage
  | ForwardReadReply
  | ForwardEngineMessage
  | ForwardEngineReply
  | RpcErrorMessage;

export interface ClusterEnvelope {
  readonly version: number;
  readonly from: string;
  readonly rpcId: number;
  readonly message: ClusterMessage;
}

export interface DecodedClusterFrame {
  readonly header: ClusterFrameHeader;
  readonly envelope: ClusterEnvelope;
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

type FrameMessage = Record<string, unknown>;

function frameRecord(envelope: ClusterEnvelope): FrameMessage {
  return isRecord(envelope.message) ? envelope.message : {};
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function frameShardId(message: FrameMessage): number {
  const shardId = nonNegativeInteger(message.shardId);
  if (shardId !== undefined && shardId <= 0xffffffff) return shardId;
  const groupId = message.groupId;
  if (typeof groupId !== 'string' || !/^[0-9]+$/.test(groupId)) return 0;
  const parsed = Number(groupId);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 0xffffffff ? parsed : 0;
}

function frameIndex(message: FrameMessage): number {
  const direct = nonNegativeInteger(message.matchIndex) ?? nonNegativeInteger(message.snapshotIndex) ??
    nonNegativeInteger(message.lastLogIndex);
  if (direct !== undefined) return direct;
  if (Array.isArray(message.entries) && message.entries.length > 0) {
    const last = message.entries[message.entries.length - 1];
    if (isRecord(last)) {
      const entryIndex = nonNegativeInteger(last.index);
      if (entryIndex !== undefined) return entryIndex;
    }
  }
  const prev = nonNegativeInteger(message.prevLogIndex);
  if (prev !== undefined && Array.isArray(message.entries)) return prev + message.entries.length;
  return 0;
}

function frameTerm(message: FrameMessage): number {
  return nonNegativeInteger(message.term) ?? 0;
}

function uint64(value: number | bigint | undefined, fallback: number, path: string): bigint {
  const resolved = value ?? fallback;
  if (typeof resolved === 'bigint') {
    if (resolved < 0n || resolved > 0xffffffffffffffffn) {
      throw new ClusterFrameError(`${path} must be an unsigned 64-bit integer`);
    }
    return resolved;
  }
  if (!Number.isSafeInteger(resolved) || resolved < 0) {
    throw new ClusterFrameError(`${path} must be a non-negative safe integer or bigint`);
  }
  return BigInt(resolved);
}

function uint32(value: number | undefined, fallback: number, path: string): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 0 || resolved > 0xffffffff) {
    throw new ClusterFrameError(`${path} must be an unsigned 32-bit integer`);
  }
  return resolved;
}

function resolveLayout(metadata: ClusterFrameMetadata): number {
  const layout = metadata.layout ?? CLUSTER_FRAME_LAYOUT_V1;
  if (layout !== CLUSTER_FRAME_LAYOUT_V1) {
    throw new ClusterFrameError(`unsupported cluster frame layout ${layout}`);
  }
  return layout;
}

function parseHeader(frame: Buffer, offset: number): ClusterFrameHeader {
  if (!frame.subarray(offset + 4, offset + 8).equals(CLUSTER_FRAME_MAGIC)) {
    throw new ClusterFrameError('cluster frame magic mismatch');
  }
  const layout = frame.readUInt16BE(offset + 8);
  if (layout !== CLUSTER_FRAME_LAYOUT_V1) {
    throw new ClusterFrameError(`unsupported cluster frame layout ${layout}`);
  }
  return {
    layout,
    shardId: frame.readUInt32BE(offset + 10),
    index: frame.readBigUInt64BE(offset + 14),
    term: frame.readBigUInt64BE(offset + 22),
  };
}

/** Encode one cluster envelope in the frozen 30-byte SCDB header frame with a 4-byte length prefix. */
export function encodeClusterFrame(envelope: ClusterEnvelope, metadata: ClusterFrameMetadata = {}): Buffer {
  const payload = Buffer.from(JSON.stringify(envelope), 'utf8');
  if (payload.length > MAX_CLUSTER_FRAME_BYTES) {
    throw new ClusterFrameError(`cluster frame exceeds ${MAX_CLUSTER_FRAME_BYTES} payload bytes`);
  }
  const message = frameRecord(envelope);
  const layout = resolveLayout(metadata);
  const shardId = uint32(metadata.shardId, frameShardId(message), 'shardId');
  const index = uint64(metadata.index, frameIndex(message), 'index');
  const term = uint64(metadata.term, frameTerm(message), 'term');
  const length = CLUSTER_FRAME_HEADER_BYTES + payload.length;
  const frame = Buffer.allocUnsafe(CLUSTER_FRAME_PREFIX_BYTES + length);
  frame.writeUInt32BE(length, 0);
  CLUSTER_FRAME_MAGIC.copy(frame, 4);
  frame.writeUInt16BE(layout, 8);
  frame.writeUInt32BE(shardId, 10);
  frame.writeBigUInt64BE(index, 14);
  frame.writeBigUInt64BE(term, 22);
  frame.writeUInt32BE(crc32.unsigned(payload), 30);
  payload.copy(frame, CLUSTER_FRAME_OVERHEAD_BYTES);
  return frame;
}

/** Incremental decoder for 30-byte SCDB header frames with a 4-byte length prefix. */
export class ClusterFrameDecoder {
  #pending: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): ClusterEnvelope[] {
    return this.pushFrames(chunk).map((frame) => frame.envelope);
  }

  pushFrames(chunk: Buffer): DecodedClusterFrame[] {
    const combined = this.#pending.length === 0 ? chunk : Buffer.concat([this.#pending, chunk]);
    const frames: DecodedClusterFrame[] = [];
    let offset = 0;
    while (combined.length - offset >= CLUSTER_FRAME_PREFIX_BYTES) {
      const length = combined.readUInt32BE(offset);
      if (length < CLUSTER_FRAME_HEADER_BYTES) {
        throw new ClusterFrameError(`cluster frame length ${length} is shorter than the header`);
      }
      if (length > MAX_CLUSTER_FRAME_WIRE_BYTES - CLUSTER_FRAME_PREFIX_BYTES) {
        throw new ClusterFrameError(`cluster frame length ${length} exceeds maximum`);
      }
      const frameEnd = offset + CLUSTER_FRAME_PREFIX_BYTES + length;
      if (frameEnd > combined.length) break;
      const header = parseHeader(combined, offset);
      const payloadStart = offset + CLUSTER_FRAME_OVERHEAD_BYTES;
      const payload = combined.subarray(payloadStart, frameEnd);
      if (crc32.unsigned(payload) !== combined.readUInt32BE(offset + 30)) {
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
      const message = frameRecord(parsed);
      if (message.groupId !== undefined && frameShardId(message) !== header.shardId) {
        throw new ClusterFrameError('cluster frame shardId does not match envelope groupId');
      }
      frames.push({ header, envelope: parsed });
      offset = frameEnd;
    }
    if (offset === 0) {
      this.#pending = combined;
    } else if (offset === combined.length) {
      this.#pending = Buffer.alloc(0);
    } else {
      this.#pending = combined.subarray(offset);
    }
    return frames;
  }
}

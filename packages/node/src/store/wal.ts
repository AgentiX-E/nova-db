import { nodeDurableFileSystem } from '@agentix-e/db-node/audit';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import type {
  AuditEntry,
  BindingRecord,
  ItemKey,
  JobRecord,
  JsonValue,
  ManifestRecord,
  OntologyRecord,
  QuotaScopeRecord,
  RoleRecord,
  SupportGrantRecord,
  TableDefinition,
  TenantRecord,
  ViewRecord,
} from '@agentix-e/novadb-specs';

const FRAME_HEADER_BYTES = 8;
const MAX_FRAME_BYTES = 64 * 1024 * 1024;

/** A single deterministic state mutation persisted in the committed log. */
export type Mutation =
  | { readonly type: 'CREATE_TABLE'; readonly tenant: string; readonly table: TableDefinition }
  | {
      readonly type: 'PUT_ITEM';
      readonly tenant: string;
      readonly table: string;
      readonly key: ItemKey;
      readonly value: JsonValue;
      readonly version: number;
    }
  | {
      readonly type: 'DELETE_ITEM';
      readonly tenant: string;
      readonly table: string;
      readonly key: ItemKey;
      readonly version: number;
    }
  | { readonly type: 'UPDATE_TABLE'; readonly tenant: string; readonly table: TableDefinition }
  | { readonly type: 'PUT_VIEW'; readonly tenant: string; readonly view: ViewRecord }
  | { readonly type: 'DELETE_VIEW'; readonly tenant: string; readonly name: string }
  | { readonly type: 'PUT_JOB'; readonly job: JobRecord }
  | {
      readonly type: 'PUT_TENANT';
      readonly tenant: TenantRecord;
      readonly admins: readonly string[];
    }
  | { readonly type: 'PUT_ROLE'; readonly tenantId: string; readonly role: RoleRecord }
  | { readonly type: 'DELETE_ROLE'; readonly tenantId: string; readonly roleId: string }
  | { readonly type: 'PUT_BINDING'; readonly tenantId: string; readonly binding: BindingRecord }
  | { readonly type: 'DELETE_BINDING'; readonly tenantId: string; readonly bindingId: string }
  | { readonly type: 'PUT_QUOTA'; readonly tenantId: string; readonly quota: QuotaScopeRecord }
  | { readonly type: 'APPEND_AUDIT'; readonly entry: AuditEntry }
  | { readonly type: 'PUT_GRANT'; readonly grant: SupportGrantRecord }
  | { readonly type: 'PUT_MANIFEST'; readonly tenant: string; readonly manifest: ManifestRecord }
  | { readonly type: 'PUT_ONTOLOGY'; readonly tenant: string; readonly ontology: OntologyRecord };

export interface IdempotencyRecord {
  readonly scope: string;
  readonly key: string;
  readonly digest: string;
  readonly result: unknown;
  readonly applied: number;
}

export interface WalRecord {
  readonly lsn: number;
  readonly epoch: string;
  readonly mutations: readonly Mutation[];
  readonly idempotency?: IdempotencyRecord;
}

/** Raised when a WAL frame is truncated or fails its CRC32 check. */
export class WalCorruptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WalCorruptionError';
  }
}

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/** Standard IEEE CRC32 over a byte buffer. */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Frame layout: 4-byte big-endian length, 4-byte CRC32, UTF-8 JSON payload. */
export function encodeFrame(record: unknown): Buffer {
  const payload = Buffer.from(JSON.stringify(record), 'utf8');
  if (payload.length > MAX_FRAME_BYTES) {
    throw new WalCorruptionError(`frame exceeds ${MAX_FRAME_BYTES} bytes`);
  }
  const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payload.length);
  frame.writeUInt32BE(payload.length, 0);
  frame.writeUInt32BE(crc32(payload), 4);
  payload.copy(frame, FRAME_HEADER_BYTES);
  return frame;
}

/** Decode all frames from a WAL buffer, rejecting truncation and CRC mismatch. */
export function decodeFrames(buffer: Buffer): WalRecord[] {
  const records: WalRecord[] = [];
  let offset = 0;
  while (offset < buffer.length) {
    if (buffer.length - offset < FRAME_HEADER_BYTES) {
      throw new WalCorruptionError(`truncated frame header at offset ${offset}`);
    }
    const length = buffer.readUInt32BE(offset);
    const expectedCrc = buffer.readUInt32BE(offset + 4);
    if (length > MAX_FRAME_BYTES) {
      throw new WalCorruptionError(`frame length ${length} exceeds maximum`);
    }
    const bodyStart = offset + FRAME_HEADER_BYTES;
    const bodyEnd = bodyStart + length;
    if (bodyEnd > buffer.length) {
      throw new WalCorruptionError(`truncated frame payload at offset ${offset}`);
    }
    const payload = buffer.subarray(bodyStart, bodyEnd);
    if (crc32(payload) !== expectedCrc) {
      throw new WalCorruptionError(`crc32 mismatch at offset ${offset}`);
    }
    records.push(JSON.parse(payload.toString('utf8')) as WalRecord);
    offset = bodyEnd;
  }
  return records;
}

/** Read and validate a WAL file; a missing file is an empty log. */
export function readWalFile(filePath: string): WalRecord[] {
  if (!existsSync(filePath)) {
    return [];
  }
  return decodeFrames(readFileSync(filePath));
}

/** Append-only WAL writer with one durable frame per committed record. */
export class WalWriter {
  readonly #filePath: string;
  readonly #fsync: boolean;
  #fd: number | null;
  #dirSynced = false;

  constructor(filePath: string, fsync: boolean) {
    this.#filePath = filePath;
    this.#fsync = fsync;
    mkdirSync(dirname(filePath), { recursive: true });
    this.#fd = openSync(filePath, 'a');
  }

  get filePath(): string {
    return this.#filePath;
  }

  append(record: WalRecord): void {
    if (this.#fd === null) {
      throw new Error('WAL writer is closed');
    }
    const frame = encodeFrame(record);
    writeSync(this.#fd, frame);
    if (this.#fsync) {
      nodeDurableFileSystem.syncFile(this.#filePath);
      if (!this.#dirSynced) {
        nodeDurableFileSystem.syncDirectory(dirname(this.#filePath));
        this.#dirSynced = true;
      }
    }
  }

  close(): void {
    if (this.#fd !== null) {
      closeSync(this.#fd);
      this.#fd = null;
    }
  }
}

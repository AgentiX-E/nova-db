import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  WalCorruptionError,
  WalWriter,
  crc32,
  decodeFrames,
  encodeFrame,
  readWalFile,
} from '../src/store/wal.ts';
import type { WalRecord } from '../src/store/wal.ts';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'novadb-wal-'));
}

const sample: WalRecord = { lsn: 1, epoch: 'e1', mutations: [] };

test('crc32 matches the canonical check value', () => {
  assert.equal(crc32(Buffer.from('123456789', 'utf8')), 0xcbf43926);
  assert.equal(crc32(Buffer.alloc(0)), 0);
});

test('frames round-trip through encode and decode', () => {
  const buffer = Buffer.concat([encodeFrame(sample), encodeFrame({ ...sample, lsn: 2 })]);
  const decoded = decodeFrames(buffer);
  assert.equal(decoded.length, 2);
  assert.deepEqual(decoded[0], sample);
  assert.equal(decoded[1]!.lsn, 2);
  assert.deepEqual(decodeFrames(Buffer.alloc(0)), []);
});

test('decode rejects truncated headers and payloads', () => {
  const frame = encodeFrame(sample);
  assert.throws(() => decodeFrames(frame.subarray(0, 4)), {
    name: 'WalCorruptionError',
    message: 'truncated frame header at offset 0',
  });
  assert.throws(() => decodeFrames(frame.subarray(0, frame.length - 1)), {
    name: 'WalCorruptionError',
    message: 'truncated frame payload at offset 0',
  });
});

test('decode rejects oversized frames and crc mismatch', () => {
  const oversized = Buffer.alloc(8);
  oversized.writeUInt32BE(64 * 1024 * 1024 + 1, 0);
  assert.throws(() => decodeFrames(oversized), { name: 'WalCorruptionError' });
  const badCrc = Buffer.from(encodeFrame(sample));
  badCrc[badCrc.length - 1] = badCrc[badCrc.length - 1]! ^ 0xff;
  assert.throws(() => decodeFrames(badCrc), {
    name: 'WalCorruptionError',
    message: 'crc32 mismatch at offset 0',
  });
});

test('WalWriter appends durable frames and readWalFile replays them', () => {
  const dir = tempDir();
  try {
    const path = join(dir, 'nested', 'wal.log');
    assert.deepEqual(readWalFile(path), []);
    const writer = new WalWriter(path, true);
    writer.append(sample);
    writer.append({ ...sample, lsn: 2, epoch: 'e1' });
    writer.close();
    writer.close();
    assert.equal(writer.filePath.endsWith('wal.log'), true);
    const records = readWalFile(path);
    assert.equal(records.length, 2);
    assert.equal(records[1]!.lsn, 2);
    assert.throws(() => writer.append(sample), { message: 'WAL writer is closed' });

    const noFsync = new WalWriter(join(dir, 'wal2.log'), false);
    noFsync.append({ ...sample, lsn: 1 });
    noFsync.close();
    assert.equal(readWalFile(join(dir, 'wal2.log')).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WalWriter writes a frame that survives byte-level reread', () => {
  const dir = tempDir();
  try {
    const path = join(dir, 'wal.log');
    const writer = new WalWriter(path, false);
    writer.append(sample);
    writer.close();
    const bytes = readFileSync(path);
    const headerLength = bytes.readUInt32BE(0);
    assert.equal(headerLength, Buffer.byteLength(JSON.stringify(sample), 'utf8'));
    assert.equal(bytes.readUInt32BE(4), crc32(bytes.subarray(8)));
    writeFileSync(path, bytes);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('encodeFrame refuses a payload beyond the maximum frame size', () => {
  const huge = 'x'.repeat(64 * 1024 * 1024);
  assert.throws(() => encodeFrame({ payload: huge }), {
    name: 'WalCorruptionError',
    message: 'frame exceeds 67108864 bytes',
  });
});

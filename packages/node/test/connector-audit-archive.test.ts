import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONNECTOR_AUDIT_ANCHOR_SCHEMA,
  ConnectorAuditArchive,
  type ConnectorAuditArchiveEntry,
} from '../src/http/connector-audit-archive.ts';

function entry(seq: number, char: string): ConnectorAuditArchiveEntry {
  return { seq, hash: char.repeat(64) };
}

function readJsonl(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test('connector audit archive appends only newer entries and anchors the head', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-audit-archive-'));
  try {
    const filePath = join(dir, 'nested', 'audit.jsonl');
    const anchorPath = join(dir, 'nested', 'audit.anchor.json');
    const archive = new ConnectorAuditArchive({ filePath, anchorPath });
    assert.equal(archive.lastSeq, 0);
    assert.equal(archive.sync([entry(1, 'a'), entry(2, 'b')], entry(2, 'b')), 2);
    assert.equal(archive.lastSeq, 2);
    assert.deepEqual(
      readJsonl(filePath).map((line) => line['seq']),
      [1, 2],
    );
    assert.deepEqual(JSON.parse(readFileSync(anchorPath, 'utf8')), {
      schema: CONNECTOR_AUDIT_ANCHOR_SCHEMA,
      seq: 2,
      hash: 'b'.repeat(64),
    });
    assert.equal(archive.sync([entry(1, 'a'), entry(2, 'b')], entry(2, 'b')), 0);
    assert.equal(archive.sync([entry(1, 'a'), entry(3, 'c'), entry(2, 'b')], entry(3, 'c')), 1);
    assert.deepEqual(
      readJsonl(filePath).map((line) => line['seq']),
      [1, 2, 3],
    );
    assert.equal(archive.lastSeq, 3);

    const reopened = new ConnectorAuditArchive({ filePath, anchorPath });
    assert.equal(reopened.lastSeq, 3);
    assert.equal(reopened.sync([entry(4, 'd')], entry(4, 'd')), 1);
    assert.equal(reopened.lastSeq, 4);

    const anchorOnly = new ConnectorAuditArchive({
      filePath: join(dir, 'anchor-only.jsonl'),
      anchorPath: join(dir, 'anchor-only.anchor.json'),
    });
    assert.equal(anchorOnly.sync([], entry(5, 'e')), 0);
    assert.equal(anchorOnly.lastSeq, 5);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'anchor-only.anchor.json'), 'utf8')), {
      schema: CONNECTOR_AUDIT_ANCHOR_SCHEMA,
      seq: 5,
      hash: 'e'.repeat(64),
    });
    assert.equal(anchorOnly.sync([entry(5, 'e'), entry(6, 'f')], itemAnchor(6, 'f')), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function itemAnchor(seq: number, char: string): { seq: number; hash: string } {
  return { seq, hash: char.repeat(64) };
}

test('connector audit archive recovers its watermark from the archive tail', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-audit-fallback-'));
  try {
    const filePath = join(dir, 'audit.jsonl');
    const anchorPath = join(dir, 'audit.anchor.json');
    writeFileSync(
      filePath,
      [
        JSON.stringify({ seq: 1, hash: 'a'.repeat(64) }),
        'not json',
        JSON.stringify({ seq: 'bad' }),
        JSON.stringify({ seq: 3, hash: 'c'.repeat(64) }),
        '',
      ].join('\n'),
      'utf8',
    );
    const archive = new ConnectorAuditArchive({ filePath, anchorPath });
    assert.equal(archive.lastSeq, 3);
    assert.equal(archive.sync([entry(4, 'd')], entry(4, 'd')), 1);

    writeFileSync(anchorPath, '{broken', 'utf8');
    assert.equal(new ConnectorAuditArchive({ filePath, anchorPath }).lastSeq, 4);
    writeFileSync(anchorPath, JSON.stringify({ schema: 2, seq: 9, hash: 'f'.repeat(64) }), 'utf8');
    assert.equal(new ConnectorAuditArchive({ filePath, anchorPath }).lastSeq, 4);
    writeFileSync(anchorPath, JSON.stringify({ schema: 1, seq: 0, hash: 'f'.repeat(64) }), 'utf8');
    assert.equal(new ConnectorAuditArchive({ filePath, anchorPath }).lastSeq, 4);

    writeFileSync(anchorPath, JSON.stringify({ schema: 1, seq: 4, hash: 'd'.repeat(64) }), 'utf8');
    unlinkSync(filePath);
    const missing = new ConnectorAuditArchive({ filePath, anchorPath });
    assert.equal(missing.lastSeq, 4);
    unlinkSync(anchorPath);
    assert.equal(new ConnectorAuditArchive({ filePath, anchorPath }).lastSeq, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('connector audit archive ignores malformed entries and survives write failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-audit-failure-'));
  try {
    const filePath = join(dir, 'audit.jsonl');
    const anchorPath = join(dir, 'audit.anchor.json');
    const archive = new ConnectorAuditArchive({ filePath, anchorPath });
    const malformed = [
      { seq: 0, hash: 'a'.repeat(64) },
      { seq: 1.5, hash: 'a'.repeat(64) },
      { seq: 2, hash: 7 },
    ] as unknown as readonly ConnectorAuditArchiveEntry[];
    assert.equal(archive.sync(malformed, null), 0);
    assert.equal(archive.lastSeq, 0);
    assert.equal(existsSync(filePath), false);

    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'file', 'utf8');
    const blocked = new ConnectorAuditArchive({
      filePath: join(blocker, 'audit.jsonl'),
      anchorPath: join(dir, 'blocked.anchor.json'),
    });
    assert.equal(blocked.sync([entry(1, 'a')], entry(1, 'a')), 0);
    assert.equal(blocked.lastSeq, 0);

    const directoryAnchor = join(dir, 'anchor-dir');
    mkdirSync(directoryAnchor, { recursive: true });
    const anchorFailing = new ConnectorAuditArchive({
      filePath: join(dir, 'ok.jsonl'),
      anchorPath: directoryAnchor,
    });
    assert.equal(anchorFailing.sync([entry(1, 'a')], entry(1, 'a')), 1);
    assert.equal(anchorFailing.lastSeq, 1);
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.includes('.tmp')),
      [],
    );
    assert.deepEqual(readJsonl(join(dir, 'ok.jsonl')).length, 1);

    const fileParent = join(dir, 'file-parent');
    writeFileSync(fileParent, 'file', 'utf8');
    const unwritableParent = new ConnectorAuditArchive({
      filePath: join(dir, 'unwritable.jsonl'),
      anchorPath: join(fileParent, 'anchor.json'),
    });
    assert.equal(unwritableParent.sync([entry(2, 'b')], entry(2, 'b')), 1);
    assert.equal(unwritableParent.lastSeq, 2);
    assert.deepEqual(readJsonl(join(dir, 'unwritable.jsonl')).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

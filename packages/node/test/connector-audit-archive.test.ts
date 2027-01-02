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
  parseConnectorAuditArchiveAnchor,
  type ConnectorAuditArchiveEntry,
  type ConnectorAuditArchiveOptions,
} from '../src/http/connector-audit-archive.ts';

function archiveAt(
  options: Omit<ConnectorAuditArchiveOptions<ConnectorAuditArchiveEntry>, 'digestOf'>,
): ConnectorAuditArchive<ConnectorAuditArchiveEntry> {
  return new ConnectorAuditArchive({ ...options, digestOf: (item) => item.hash });
}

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
    const archive = archiveAt({ filePath, anchorPath });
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

    const reopened = archiveAt({ filePath, anchorPath });
    assert.equal(reopened.lastSeq, 3);
    assert.equal(reopened.sync([entry(4, 'd')], entry(4, 'd')), 1);
    assert.equal(reopened.lastSeq, 4);

    const anchorOnly = archiveAt({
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
    const archive = archiveAt({ filePath, anchorPath });
    assert.equal(archive.lastSeq, 3);
    assert.equal(archive.sync([entry(4, 'd')], entry(4, 'd')), 1);

    writeFileSync(anchorPath, '{broken', 'utf8');
    assert.equal(archiveAt({ filePath, anchorPath }).lastSeq, 4);
    writeFileSync(anchorPath, JSON.stringify({ schema: 2, seq: 9, hash: 'f'.repeat(64) }), 'utf8');
    assert.equal(archiveAt({ filePath, anchorPath }).lastSeq, 4);
    writeFileSync(anchorPath, JSON.stringify({ schema: 1, seq: 0, hash: 'f'.repeat(64) }), 'utf8');
    assert.equal(archiveAt({ filePath, anchorPath }).lastSeq, 4);

    writeFileSync(anchorPath, JSON.stringify({ schema: 1, seq: 4, hash: 'd'.repeat(64) }), 'utf8');
    unlinkSync(filePath);
    const missing = archiveAt({ filePath, anchorPath });
    assert.equal(missing.lastSeq, 4);
    unlinkSync(anchorPath);
    assert.equal(archiveAt({ filePath, anchorPath }).lastSeq, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('connector audit archive ignores malformed entries and survives write failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-audit-failure-'));
  try {
    const filePath = join(dir, 'audit.jsonl');
    const anchorPath = join(dir, 'audit.anchor.json');
    const archive = archiveAt({ filePath, anchorPath });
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
    const blocked = archiveAt({
      filePath: join(blocker, 'audit.jsonl'),
      anchorPath: join(dir, 'blocked.anchor.json'),
    });
    assert.equal(blocked.sync([entry(1, 'a')], entry(1, 'a')), 0);
    assert.equal(blocked.lastSeq, 0);

    const directoryAnchor = join(dir, 'anchor-dir');
    mkdirSync(directoryAnchor, { recursive: true });
    const anchorFailing = archiveAt({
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
    const unwritableParent = archiveAt({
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

test('connector audit archive parses anchors strictly and records a custom digest field', () => {
  assert.equal(parseConnectorAuditArchiveAnchor(null), null);
  assert.equal(parseConnectorAuditArchiveAnchor([]), null);
  assert.equal(parseConnectorAuditArchiveAnchor({ schema: 2, seq: 1, hash: 'a'.repeat(64) }), null);
  assert.equal(parseConnectorAuditArchiveAnchor({ schema: 1, seq: 0, hash: 'a'.repeat(64) }), null);
  assert.equal(parseConnectorAuditArchiveAnchor({ schema: 1, seq: 1.5, hash: 'a'.repeat(64) }), null);
  assert.equal(parseConnectorAuditArchiveAnchor({ schema: 1, seq: '1', hash: 'a'.repeat(64) }), null);
  assert.equal(parseConnectorAuditArchiveAnchor({ schema: 1, seq: 1, hash: 'a'.repeat(63) }), null);
  assert.equal(parseConnectorAuditArchiveAnchor({ schema: 1, seq: 1, hash: 'z'.repeat(64) }), null);
  assert.deepEqual(parseConnectorAuditArchiveAnchor({ schema: 1, seq: 2, hash: 'b'.repeat(64) }), {
    seq: 2,
    hash: 'b'.repeat(64),
  });

  const dir = mkdtempSync(join(tmpdir(), 'novadb-audit-digest-field-'));
  try {
    interface DigestEntry {
      readonly seq: number;
      readonly digest: string;
    }
    const filePath = join(dir, 'digest.jsonl');
    const anchorPath = join(dir, 'digest.anchor.json');
    const archive = new ConnectorAuditArchive<DigestEntry>({
      filePath,
      anchorPath,
      digestOf: (item) => item.digest,
    });
    const first: DigestEntry = { seq: 1, digest: 'c'.repeat(64) };
    const second: DigestEntry = { seq: 2, digest: 'd'.repeat(64) };
    assert.equal(archive.sync([first, second], { seq: 2, hash: 'd'.repeat(64) }), 2);
    assert.deepEqual(JSON.parse(readFileSync(anchorPath, 'utf8')), {
      schema: CONNECTOR_AUDIT_ANCHOR_SCHEMA,
      seq: 2,
      hash: 'd'.repeat(64),
    });
    assert.deepEqual(readJsonl(filePath), [first, second]);
    const reopened = new ConnectorAuditArchive<DigestEntry>({
      filePath,
      anchorPath,
      digestOf: (item) => item.digest,
    });
    assert.equal(reopened.lastSeq, 2);
    assert.equal(reopened.sync([second, { seq: 3, digest: 'e'.repeat(64) }], { seq: 3, hash: 'e'.repeat(64) }), 1);
    assert.equal(reopened.lastSeq, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

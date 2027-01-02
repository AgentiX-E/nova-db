import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAwsConnectorAuditLog } from '@agentix-e/novadb-extension-aws';
import { createDvsConnectorAuditLog } from '@agentix-e/novadb-extension-dvs';
import { createGcpConnectorAuditLog } from '@agentix-e/novadb-extension-gcp';
import {
  AUDIT_ARCHIVE_CHAINS,
  verifyAuditArchive,
  verifyAuditArchives,
} from '../src/http/audit-archive-verify.ts';
import {
  AWS_CONNECTOR_APPROVAL_FILE,
  AWS_PUSH_APPROVAL_AUDIT_ANCHOR_FILE,
  AWS_PUSH_APPROVAL_AUDIT_ARCHIVE_FILE,
  AwsConnectorPushApprovalStore,
} from '../src/http/aws-connector-approvals.ts';
import {
  AWS_CONNECTOR_AUDIT_ANCHOR_FILE,
  AWS_CONNECTOR_AUDIT_ARCHIVE_FILE,
} from '../src/http/aws-connector-registry.ts';
import { ConnectorAuditArchive } from '../src/http/connector-audit-archive.ts';
import {
  DVS_CONNECTOR_AUDIT_ANCHOR_FILE,
  DVS_CONNECTOR_AUDIT_ARCHIVE_FILE,
} from '../src/http/dvs-connector-registry.ts';
import {
  DVS_PULL_APPROVAL_AUDIT_ARCHIVE_FILE,
  DVS_PULL_APPROVAL_FILE,
  DvsPullApprovalStore,
} from '../src/http/dvs-pull-approvals.ts';
import {
  GCP_CONNECTOR_AUDIT_ANCHOR_FILE,
  GCP_CONNECTOR_AUDIT_ARCHIVE_FILE,
} from '../src/http/gcp-connector-registry.ts';

interface HashEntry {
  readonly seq: number;
  readonly hash: string;
}

function materialize(
  dir: string,
  archiveFile: string,
  anchorFile: string,
  entries: readonly HashEntry[],
): void {
  const archive = new ConnectorAuditArchive<HashEntry>({
    filePath: join(dir, archiveFile),
    anchorPath: join(dir, anchorFile),
    digestOf: (entry) => entry.hash,
  });
  archive.sync(entries, entries[entries.length - 1] ?? null);
}

const AWS_SUBJECT = {
  id: 'bucket',
  kind: 's3',
  location: 's3://bucket',
  credentialsRef: 'aws://default',
  priority: 100,
  approval: 'none',
  approvalQuorum: null,
  approvalApprovers: null,
  approvalTtlMs: null,
};

const GCP_SUBJECT = {
  id: 'lake',
  kind: 'gcs',
  location: 'gs://acme-lake',
  credentialsRef: 'gcp://default',
  priority: 100,
};

const DVS_SUBJECT = {
  id: 'pg',
  kind: 'postgres',
  location: 'novadb://pg/orders',
  credentialsRef: null,
  priority: 10,
};

/** Write every known archive through the real extension chain factories and stores. */
function seedDataDir(dir: string): void {
  const awsConnectors = createAwsConnectorAuditLog({ now: () => 1_000 });
  awsConnectors.append('register', AWS_SUBJECT);
  awsConnectors.append('remove', AWS_SUBJECT);
  materialize(
    dir,
    AWS_CONNECTOR_AUDIT_ARCHIVE_FILE,
    AWS_CONNECTOR_AUDIT_ANCHOR_FILE,
    awsConnectors.snapshot().entries,
  );

  const gcpConnectors = createGcpConnectorAuditLog({ now: () => 1_000 });
  gcpConnectors.append('register', GCP_SUBJECT);
  materialize(
    dir,
    GCP_CONNECTOR_AUDIT_ARCHIVE_FILE,
    GCP_CONNECTOR_AUDIT_ANCHOR_FILE,
    gcpConnectors.snapshot().entries,
  );

  const dvsConnectors = createDvsConnectorAuditLog({ now: () => 1_000 });
  dvsConnectors.append('register', DVS_SUBJECT);
  dvsConnectors.append('update', { ...DVS_SUBJECT, priority: 20 });
  materialize(
    dir,
    DVS_CONNECTOR_AUDIT_ARCHIVE_FILE,
    DVS_CONNECTOR_AUDIT_ANCHOR_FILE,
    dvsConnectors.snapshot().entries,
  );

  const dvsApprovals = new DvsPullApprovalStore({
    filePath: join(dir, DVS_PULL_APPROVAL_FILE),
    now: () => 1_000,
  });
  dvsApprovals.request({
    connectorId: 'pg',
    connectorKind: 'postgres',
    table: 'orders',
    requestedBy: 'alice',
    reason: 'export',
  });
  dvsApprovals.approve('dvspull-1', 'bob', 'ok');

  const awsApprovals = new AwsConnectorPushApprovalStore({
    filePath: join(dir, AWS_CONNECTOR_APPROVAL_FILE),
    now: () => 1_000,
  });
  awsApprovals.request({
    connectorId: 'bucket',
    connectorKind: 's3',
    requestedBy: 'alice',
    reason: 'sync',
    items: [{ key: 'k1', body: 'v1' }],
  });
  awsApprovals.claim('awspush-1', 'bob', 'ok');
}

function withSeededDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-audit-verify-'));
  try {
    seedDataDir(dir);
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function archiveLines(dir: string, archiveFile: string): string[] {
  return readFileSync(join(dir, archiveFile), 'utf8').trimEnd().split('\n');
}

function writeArchiveLines(dir: string, archiveFile: string, lines: readonly string[]): void {
  writeFileSync(join(dir, archiveFile), `${lines.join('\n')}\n`, 'utf8');
}

function editLine(
  dir: string,
  archiveFile: string,
  index: number,
  patch: (entry: Record<string, unknown>) => Record<string, unknown>,
): void {
  const lines = archiveLines(dir, archiveFile);
  const target = JSON.parse(lines[index]!) as Record<string, unknown>;
  lines[index] = JSON.stringify(patch(target));
  writeArchiveLines(dir, archiveFile, lines);
}

function runCli(args: readonly string[], env: NodeJS.ProcessEnv = process.env) {
  const result = spawnSync(process.execPath, ['packages/node/bin/novadb.ts', ...args], {
    cwd: new URL('../../..', import.meta.url).pathname,
    encoding: 'utf8',
    env,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('verifyAuditArchives validates every archive written by the real stores', () => {
  withSeededDir((dir) => {
    const report = verifyAuditArchives(dir);
    assert.equal(report.ok, true);
    assert.equal(report.dataDir, dir);
    assert.equal(report.verified, AUDIT_ARCHIVE_CHAINS.length);
    assert.equal(report.invalid, 0);
    assert.deepEqual(
      report.archives.map((item) => item.chain),
      [...AUDIT_ARCHIVE_CHAINS],
    );
    assert.deepEqual(
      report.archives.map((item) => [item.chain, item.checked]),
      [
        ['aws-connector-audit', 2],
        ['gcp-connector-audit', 1],
        ['dvs-connector-audit', 2],
        ['dvs-pull-approval-audit', 2],
        ['aws-push-approval-audit', 2],
      ],
    );
    for (const item of report.archives) {
      assert.equal(item.present, true);
      assert.equal(item.valid, true, `${item.chain}: ${String(item.reason)}`);
      assert.equal(item.reason, null);
      assert.equal(item.brokenAt, null);
      assert.ok(item.head !== null);
      assert.ok(item.anchor !== null);
      assert.deepEqual(item.anchor, item.head);
      assert.equal(item.archiveFile.length > 0, true);
      assert.equal(item.anchorFile.length > 0, true);
    }
    const push = report.archives.find((item) => item.chain === 'aws-push-approval-audit');
    assert.equal(push?.head?.seq, 2);
    assert.equal(push?.head?.hash, push?.anchor?.hash);
    const single = verifyAuditArchive('aws-push-approval-audit', dir);
    assert.deepEqual(single, push);
  });
});

test('verifyAuditArchives treats a data directory without archives as valid', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-audit-verify-empty-'));
  try {
    const report = verifyAuditArchives(dir);
    assert.equal(report.ok, true);
    assert.equal(report.verified, 0);
    assert.equal(report.invalid, 0);
    for (const item of report.archives) {
      assert.deepEqual(
        [item.present, item.valid, item.checked, item.head, item.anchor, item.brokenAt, item.reason],
        [false, true, 0, null, null, null, null],
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyAuditArchive detects tampered, reordered and gapped entries', () => {
  const cases: Array<{
    readonly chain: 'aws-push-approval-audit' | 'dvs-connector-audit';
    readonly mutate: (dir: string) => void;
    readonly reason: string;
    readonly brokenAt: number | null;
    readonly checked: number;
    readonly headSeq: number | null;
  }> = [
    {
      chain: 'aws-push-approval-audit',
      mutate: (dir) => {
        editLine(dir, AWS_PUSH_APPROVAL_AUDIT_ARCHIVE_FILE, 0, (entry) => ({
          ...entry,
          reason: 'tampered',
        }));
      },
      reason: 'digest mismatch',
      brokenAt: 1,
      checked: 0,
      headSeq: null,
    },
    {
      chain: 'aws-push-approval-audit',
      mutate: (dir) => {
        const lines = archiveLines(dir, AWS_PUSH_APPROVAL_AUDIT_ARCHIVE_FILE);
        writeArchiveLines(dir, AWS_PUSH_APPROVAL_AUDIT_ARCHIVE_FILE, lines.slice(1));
      },
      reason: 'archive sequence gap',
      brokenAt: 2,
      checked: 0,
      headSeq: null,
    },
    {
      chain: 'aws-push-approval-audit',
      mutate: (dir) => {
        editLine(dir, AWS_PUSH_APPROVAL_AUDIT_ARCHIVE_FILE, 1, (entry) => ({
          ...entry,
          prev: 'f'.repeat(64),
        }));
      },
      reason: 'previous digest mismatch',
      brokenAt: 2,
      checked: 1,
      headSeq: 1,
    },
    {
      chain: 'dvs-connector-audit',
      mutate: (dir) => {
        editLine(dir, DVS_CONNECTOR_AUDIT_ARCHIVE_FILE, 0, (entry) => ({
          ...entry,
          priority: 999,
        }));
      },
      reason: 'digest mismatch',
      brokenAt: 1,
      checked: 0,
      headSeq: null,
    },
  ];
  for (const item of cases) {
    withSeededDir((dir) => {
      item.mutate(dir);
      const result = verifyAuditArchive(item.chain, dir);
      assert.equal(result.present, true);
      assert.equal(result.valid, false);
      assert.equal(result.reason, item.reason);
      assert.equal(result.brokenAt, item.brokenAt);
      assert.equal(result.checked, item.checked);
      assert.equal(result.head?.seq ?? null, item.headSeq);
      assert.ok(result.anchor !== null);
    });
  }
});

test('verifyAuditArchive rejects malformed archive lines', () => {
  const malformed = [
    'not json',
    '[]',
    '"text"',
    '{"seq":"1"}',
    '{"seq":0}',
    '{"seq":1.5}',
  ];
  for (const line of malformed) {
    withSeededDir((dir) => {
      const lines = archiveLines(dir, AWS_PUSH_APPROVAL_AUDIT_ARCHIVE_FILE);
      lines.push(line);
      writeArchiveLines(dir, AWS_PUSH_APPROVAL_AUDIT_ARCHIVE_FILE, lines);
      const result = verifyAuditArchive('aws-push-approval-audit', dir);
      assert.equal(result.valid, false);
      assert.equal(result.reason, 'malformed archive entry at line 3');
      assert.equal(result.brokenAt, null);
      assert.equal(result.checked, 2);
      assert.equal(result.head?.seq, 2);
    });
  }
});

test('verifyAuditArchive compares the archive head with the stored anchor', () => {
  const anchorCases: Array<{
    readonly anchor: string;
    readonly reason: string;
    readonly checked: number;
  }> = [
    { anchor: '{', reason: 'anchor file is malformed', checked: 2 },
    { anchor: '[]', reason: 'anchor file is malformed', checked: 2 },
    {
      anchor: JSON.stringify({ schema: 2, seq: 2, hash: 'f'.repeat(64) }),
      reason: 'anchor file is malformed',
      checked: 2,
    },
    {
      anchor: JSON.stringify({ schema: 1, seq: 0, hash: 'f'.repeat(64) }),
      reason: 'anchor file is malformed',
      checked: 2,
    },
    {
      anchor: JSON.stringify({ schema: 1, seq: 2, hash: 'xyz' }),
      reason: 'anchor file is malformed',
      checked: 2,
    },
    {
      anchor: JSON.stringify({ schema: 1, seq: 3, hash: 'f'.repeat(64) }),
      reason: 'anchor sequence mismatch',
      checked: 2,
    },
    {
      anchor: JSON.stringify({ schema: 1, seq: 2, hash: 'f'.repeat(64) }),
      reason: 'anchor digest mismatch',
      checked: 2,
    },
  ];
  for (const item of anchorCases) {
    withSeededDir((dir) => {
      writeFileSync(join(dir, AWS_PUSH_APPROVAL_AUDIT_ANCHOR_FILE), item.anchor, 'utf8');
      const result = verifyAuditArchive('aws-push-approval-audit', dir);
      assert.equal(result.valid, false);
      assert.equal(result.reason, item.reason);
      assert.equal(result.checked, item.checked);
      assert.equal(result.head?.seq, 2);
      assert.equal(result.brokenAt, null);
    });
  }
  withSeededDir((dir) => {
    unlinkSync(join(dir, AWS_PUSH_APPROVAL_AUDIT_ANCHOR_FILE));
    const result = verifyAuditArchive('aws-push-approval-audit', dir);
    assert.equal(result.valid, false);
    assert.equal(result.reason, 'anchor is missing');
    assert.equal(result.checked, 2);
    assert.equal(result.anchor, null);
    assert.equal(result.head?.seq, 2);
  });
});

test('verifyAuditArchive handles empty, missing and unreadable archives', () => {
  withSeededDir((dir) => {
    writeFileSync(join(dir, AWS_PUSH_APPROVAL_AUDIT_ARCHIVE_FILE), '', 'utf8');
    unlinkSync(join(dir, AWS_PUSH_APPROVAL_AUDIT_ANCHOR_FILE));
    const empty = verifyAuditArchive('aws-push-approval-audit', dir);
    assert.deepEqual(
      [empty.present, empty.valid, empty.checked, empty.head, empty.anchor, empty.reason],
      [true, true, 0, null, null, null],
    );

    writeFileSync(
      join(dir, AWS_PUSH_APPROVAL_AUDIT_ANCHOR_FILE),
      JSON.stringify({ schema: 1, seq: 1, hash: 'a'.repeat(64) }),
      'utf8',
    );
    const orphan = verifyAuditArchive('aws-push-approval-audit', dir);
    assert.equal(orphan.present, true);
    assert.equal(orphan.valid, false);
    assert.equal(orphan.reason, 'anchor present without archive entry');
    assert.equal(orphan.checked, 0);
    assert.equal(orphan.anchor?.seq, 1);

    unlinkSync(join(dir, AWS_PUSH_APPROVAL_AUDIT_ARCHIVE_FILE));
    unlinkSync(join(dir, AWS_PUSH_APPROVAL_AUDIT_ANCHOR_FILE));
    const missing = verifyAuditArchive('aws-push-approval-audit', dir);
    assert.deepEqual(
      [missing.present, missing.valid, missing.checked, missing.head, missing.anchor, missing.reason],
      [false, true, 0, null, null, null],
    );

    writeFileSync(
      join(dir, AWS_PUSH_APPROVAL_AUDIT_ANCHOR_FILE),
      JSON.stringify({ schema: 1, seq: 1, hash: 'a'.repeat(64) }),
      'utf8',
    );
    const orphanMissing = verifyAuditArchive('aws-push-approval-audit', dir);
    assert.equal(orphanMissing.present, false);
    assert.equal(orphanMissing.valid, false);
    assert.equal(orphanMissing.reason, 'anchor present without archive entry');
    assert.equal(orphanMissing.anchor?.hash, 'a'.repeat(64));

    writeFileSync(join(dir, AWS_PUSH_APPROVAL_AUDIT_ANCHOR_FILE), '{', 'utf8');
    const malformedOrphan = verifyAuditArchive('aws-push-approval-audit', dir);
    assert.equal(malformedOrphan.valid, false);
    assert.equal(malformedOrphan.reason, 'anchor file is malformed');

    mkdirSync(join(dir, AWS_PUSH_APPROVAL_AUDIT_ARCHIVE_FILE));
    const unreadable = verifyAuditArchive('aws-push-approval-audit', dir);
    assert.equal(unreadable.present, true);
    assert.equal(unreadable.valid, false);
    assert.equal(unreadable.reason, 'archive is unreadable');
    assert.equal(unreadable.anchor, null);
  });
});

test('verifyAuditArchives aggregates failures and the CLI verifies archives cross-process', () => {
  withSeededDir((dir) => {
    const clean = runCli(['verify-audit', '--data-dir', dir]);
    assert.equal(clean.status, 0, clean.stderr);
    const cleanReport = JSON.parse(clean.stdout) as {
      dataDir: string;
      ok: boolean;
      verified: number;
      invalid: number;
      archives: Array<{ chain: string; valid: boolean; checked: number }>;
    };
    assert.equal(cleanReport.dataDir, dir);
    assert.equal(cleanReport.ok, true);
    assert.equal(cleanReport.verified, 5);
    assert.equal(cleanReport.invalid, 0);
    assert.equal(cleanReport.archives.length, 5);

    const fromEnv = runCli(['verify-audit'], { ...process.env, NOVADB_DATA_DIR: dir });
    assert.equal(fromEnv.status, 0, fromEnv.stderr);
    assert.equal((JSON.parse(fromEnv.stdout) as { ok: boolean }).ok, true);

    editLine(dir, DVS_CONNECTOR_AUDIT_ARCHIVE_FILE, 1, (entry) => ({
      ...entry,
      priority: 999,
    }));
    const report = verifyAuditArchives(dir);
    assert.equal(report.ok, false);
    assert.equal(report.verified, 5);
    assert.equal(report.invalid, 1);
    const dvs = report.archives.find((item) => item.chain === 'dvs-connector-audit');
    assert.equal(dvs?.valid, false);
    assert.equal(dvs?.reason, 'digest mismatch');
    assert.equal(dvs?.brokenAt, 2);
    assert.equal(dvs?.checked, 1);
    const tampered = runCli(['verify-audit', '--data-dir', dir]);
    assert.equal(tampered.status, 1);
    const tamperedReport = JSON.parse(tampered.stdout) as {
      ok: boolean;
      invalid: number;
      archives: Array<{ chain: string; valid: boolean; reason: string | null }>;
    };
    assert.equal(tamperedReport.ok, false);
    assert.equal(tamperedReport.invalid, 1);
    assert.equal(
      tamperedReport.archives.find((item) => item.chain === 'dvs-connector-audit')?.reason,
      'digest mismatch',
    );
  });
});

test('verify-audit CLI refuses missing data directories and unknown arguments', () => {
  const env = { ...process.env };
  delete env['NOVADB_DATA_DIR'];

  const missing = runCli(['verify-audit'], env);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /usage: novadb verify-audit --data-dir <path>/);

  const empty = runCli(['verify-audit', '--data-dir', ''], env);
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /usage: novadb verify-audit/);

  const dangling = runCli(['verify-audit', '--data-dir'], env);
  assert.equal(dangling.status, 2);
  assert.match(dangling.stderr, /usage: novadb verify-audit/);

  const unknown = runCli(['verify-audit', '--strict'], env);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /verify-audit: unknown argument --strict/);

  const envDir = mkdtempSync(join(tmpdir(), 'novadb-audit-verify-cli-'));
  try {
    const emptyEnv = runCli(['verify-audit'], { ...env, NOVADB_DATA_DIR: '' });
    assert.equal(emptyEnv.status, 2);
    assert.match(emptyEnv.stderr, /usage: novadb verify-audit/);

    const ok = runCli(['verify-audit', '--data-dir', envDir], env);
    assert.equal(ok.status, 0);
    assert.equal((JSON.parse(ok.stdout) as { ok: boolean }).ok, true);
  } finally {
    rmSync(envDir, { recursive: true, force: true });
  }
});

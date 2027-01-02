import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAwsConnectorAuditLog } from '@agentix-e/novadb-extension-aws';
import { createDvsConnectorAuditLog } from '@agentix-e/novadb-extension-dvs';
import { createGcpConnectorAuditLog } from '@agentix-e/novadb-extension-gcp';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';
import { ConnectorAuditArchive } from '../src/http/connector-audit-archive.ts';
import { observeWorkbenchAuditArchives } from '../src/http/workbench-audit-archives.ts';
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
import {
  DVS_CONNECTOR_AUDIT_ANCHOR_FILE,
  DVS_CONNECTOR_AUDIT_ARCHIVE_FILE,
} from '../src/http/dvs-connector-registry.ts';
import {
  DVS_PULL_APPROVAL_AUDIT_ANCHOR_FILE,
  DVS_PULL_APPROVAL_AUDIT_ARCHIVE_FILE,
  DVS_PULL_APPROVAL_FILE,
  DvsPullApprovalStore,
} from '../src/http/dvs-pull-approvals.ts';
import {
  GCP_CONNECTOR_AUDIT_ANCHOR_FILE,
  GCP_CONNECTOR_AUDIT_ARCHIVE_FILE,
} from '../src/http/gcp-connector-registry.ts';

interface RunningServer {
  readonly base: string;
  readonly server: NovaServer;
  close(): Promise<void>;
}

async function startServer(dataDir: string): Promise<RunningServer> {
  const config = parseUserConfig({
    dataDir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    async close(): Promise<void> {
      await server.close();
    },
  };
}

async function call(
  base: string,
  path: string,
): Promise<{ status: number; body: Record<string, unknown>; text: string }> {
  const response = await fetch(`${base}${path}`, {
    headers: { accept: 'application/json' },
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text.length === 0 ? {} : (JSON.parse(text) as Record<string, unknown>),
    text,
  };
}

function resultsOf(result: { body: Record<string, unknown>; text: string }): Record<string, unknown> {
  const results = result.body['results'];
  assert.ok(typeof results === 'object' && results !== null && !Array.isArray(results), result.text);
  return results as Record<string, unknown>;
}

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
function seedArchives(dir: string): void {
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

function archiveNames(): {
  chain: string;
  archiveFile: string;
  anchorFile: string;
}[] {
  return [
    {
      chain: 'aws-connector-audit',
      archiveFile: AWS_CONNECTOR_AUDIT_ARCHIVE_FILE,
      anchorFile: AWS_CONNECTOR_AUDIT_ANCHOR_FILE,
    },
    {
      chain: 'gcp-connector-audit',
      archiveFile: GCP_CONNECTOR_AUDIT_ARCHIVE_FILE,
      anchorFile: GCP_CONNECTOR_AUDIT_ANCHOR_FILE,
    },
    {
      chain: 'dvs-connector-audit',
      archiveFile: DVS_CONNECTOR_AUDIT_ARCHIVE_FILE,
      anchorFile: DVS_CONNECTOR_AUDIT_ANCHOR_FILE,
    },
    {
      chain: 'dvs-pull-approval-audit',
      archiveFile: DVS_PULL_APPROVAL_AUDIT_ARCHIVE_FILE,
      anchorFile: DVS_PULL_APPROVAL_AUDIT_ANCHOR_FILE,
    },
    {
      chain: 'aws-push-approval-audit',
      archiveFile: AWS_PUSH_APPROVAL_AUDIT_ARCHIVE_FILE,
      anchorFile: AWS_PUSH_APPROVAL_AUDIT_ANCHOR_FILE,
    },
  ];
}

test('observeWorkbenchAuditArchives projects absent and verified archives', () => {
  const emptyDir = mkdtempSync(join(tmpdir(), 'novadb-wb-archives-empty-'));
  try {
    const observed = observeWorkbenchAuditArchives(emptyDir);
    assert.equal(observed.ok, true);
    assert.equal(observed.verified, 0);
    assert.equal(observed.invalid, 0);
    assert.deepEqual(observed.archives, archiveNames().map((item) => ({
      chain: item.chain,
      archiveFile: item.archiveFile,
      anchorFile: item.anchorFile,
      present: false,
      valid: true,
      checked: 0,
      head: null,
      anchor: null,
      brokenAt: null,
      reason: null,
    })));
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }

  const seededDir = mkdtempSync(join(tmpdir(), 'novadb-wb-archives-seeded-'));
  try {
    seedArchives(seededDir);
    const observed = observeWorkbenchAuditArchives(seededDir);
    assert.equal(observed.ok, true);
    assert.equal(observed.verified, 5);
    assert.equal(observed.invalid, 0);
    assert.deepEqual(
      observed.archives.map((archive) => [archive.chain, archive.checked]),
      [
        ['aws-connector-audit', 2],
        ['gcp-connector-audit', 1],
        ['dvs-connector-audit', 2],
        ['dvs-pull-approval-audit', 2],
        ['aws-push-approval-audit', 2],
      ],
    );
    for (const archive of observed.archives) {
      assert.equal(archive.present, true);
      assert.equal(archive.valid, true, `${archive.chain}: ${String(archive.reason)}`);
      assert.equal(archive.brokenAt, null);
      assert.equal(archive.reason, null);
      assert.ok(archive.head !== null);
      assert.ok(archive.anchor !== null);
      assert.deepEqual(archive.anchor, archive.head);
    }
  } finally {
    rmSync(seededDir, { recursive: true, force: true });
  }
});

test('observeWorkbenchAuditArchives reports an anchor without an archive entry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-archives-stray-'));
  try {
    const anchor = { schema: 1, seq: 1, hash: 'a'.repeat(64) };
    writeFileSync(
      join(dir, AWS_CONNECTOR_AUDIT_ANCHOR_FILE),
      `${JSON.stringify(anchor)}\n`,
      'utf8',
    );
    const observed = observeWorkbenchAuditArchives(dir);
    assert.equal(observed.ok, false);
    assert.equal(observed.verified, 0);
    assert.equal(observed.invalid, 1);
    const aws = observed.archives[0]!;
    assert.deepEqual(
      [aws.chain, aws.present, aws.valid, aws.checked, aws.head, aws.anchor, aws.brokenAt, aws.reason],
      [
        'aws-connector-audit',
        false,
        false,
        0,
        null,
        { seq: 1, hash: 'a'.repeat(64) },
        null,
        'anchor present without archive entry',
      ],
    );
    assert.deepEqual(
      observed.archives.slice(1).map((archive) => archive.valid),
      [true, true, true, true],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workbench audit archive route verifies real files across restarts and reports tampering', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-archives-http-'));
  try {
    seedArchives(dir);
    let running = await startServer(dir);
    try {
      const initial = await call(running.base, '/workbench/audit-archives');
      assert.equal(initial.status, 200, initial.text);
      assert.equal(initial.text.includes(dir), false);
      const results = resultsOf(initial);
      assert.equal(results['available'], true);
      assert.equal(results['ok'], true);
      assert.equal(results['verified'], 5);
      assert.equal(results['invalid'], 0);
      assert.equal('dataDir' in results, false);
      assert.deepEqual(
        (results['archives'] as Record<string, unknown>[]).map((archive) => [
          archive['chain'],
          archive['present'],
          archive['valid'],
          archive['checked'],
          archive['brokenAt'],
          archive['reason'],
        ]),
        [
          ['aws-connector-audit', true, true, 2, null, null],
          ['gcp-connector-audit', true, true, 1, null, null],
          ['dvs-connector-audit', true, true, 2, null, null],
          ['dvs-pull-approval-audit', true, true, 2, null, null],
          ['aws-push-approval-audit', true, true, 2, null, null],
        ],
      );

      const badQuery = await call(running.base, '/workbench/audit-archives?chain=gcp-connector-audit');
      assert.equal(badQuery.status, 400, badQuery.text);
      assert.equal(badQuery.body['code'], 'E_VALIDATION_FAILED');

      const gcpArchivePath = join(dir, GCP_CONNECTOR_AUDIT_ARCHIVE_FILE);
      const tamperedText = tamperFirstHash(gcpArchivePath);
      const tampered = await call(running.base, '/workbench/audit-archives');
      assert.equal(tampered.status, 200, tampered.text);
      assert.equal(readFileSync(gcpArchivePath, 'utf8'), tamperedText);
      const tamperedResults = resultsOf(tampered);
      assert.equal(tamperedResults['ok'], false);
      assert.equal(tamperedResults['verified'], 5);
      assert.equal(tamperedResults['invalid'], 1);
      const gcp = (tamperedResults['archives'] as Record<string, unknown>[]).find(
        (archive) => archive['chain'] === 'gcp-connector-audit',
      );
      assert.ok(gcp !== undefined);
      assert.deepEqual(
        [gcp['present'], gcp['valid'], gcp['checked'], gcp['head'], gcp['brokenAt'], gcp['reason']],
        [true, false, 0, null, 1, 'digest mismatch'],
      );
      const storedAnchor = JSON.parse(
        readFileSync(join(dir, GCP_CONNECTOR_AUDIT_ANCHOR_FILE), 'utf8'),
      ) as Record<string, unknown>;
      assert.deepEqual(gcp['anchor'], { seq: 1, hash: storedAnchor['hash'] });

      unlinkSync(join(dir, DVS_CONNECTOR_AUDIT_ANCHOR_FILE));
      const missingAnchor = await call(running.base, '/workbench/audit-archives');
      const missingResults = resultsOf(missingAnchor);
      assert.equal(missingResults['ok'], false);
      assert.equal(missingResults['verified'], 5);
      assert.equal(missingResults['invalid'], 2);
      const dvs = (missingResults['archives'] as Record<string, unknown>[]).find(
        (archive) => archive['chain'] === 'dvs-connector-audit',
      );
      assert.ok(dvs !== undefined);
      assert.deepEqual(
        [dvs['present'], dvs['valid'], dvs['checked'], dvs['anchor'], dvs['brokenAt'], dvs['reason']],
        [true, false, 2, null, null, 'anchor is missing'],
      );
      assert.equal((dvs['head'] as Record<string, unknown>)['seq'], 2);

      await running.close();
      running = await startServer(dir);
      const restarted = await call(running.base, '/workbench/audit-archives');
      assert.equal(restarted.status, 200, restarted.text);
      const restartedResults = resultsOf(restarted);
      assert.equal(restartedResults['ok'], false);
      assert.equal(restartedResults['verified'], 5);
      assert.equal(restartedResults['invalid'], 2);
      assert.deepEqual(
        (restartedResults['archives'] as Record<string, unknown>[]).map((archive) => [
          archive['chain'],
          archive['valid'],
          archive['reason'],
        ]),
        [
          ['aws-connector-audit', true, null],
          ['gcp-connector-audit', false, 'digest mismatch'],
          ['dvs-connector-audit', false, 'anchor is missing'],
          ['dvs-pull-approval-audit', true, null],
          ['aws-push-approval-audit', true, null],
        ],
      );
    } finally {
      await running.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Flip one character of the first archive entry digest without touching its anchor. */
function tamperFirstHash(path: string): string {
  const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
  const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
  const hash = entry['hash'];
  assert.ok(typeof hash === 'string' && hash.length === 64);
  entry['hash'] = `${hash.slice(0, 63)}${hash.endsWith('0') ? '1' : '0'}`;
  lines[0] = JSON.stringify(entry);
  const text = `${lines.join('\n')}\n`;
  writeFileSync(path, text, 'utf8');
  return text;
}

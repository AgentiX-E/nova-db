import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { crc32 as upstreamCrc32 } from '@agentix-e/db-cluster';
import {
  CLUSTER_PROTOCOL_VERSION,
  encodeClusterFrame,
  type ClusterEnvelope,
  type ClusterMessage,
} from '../src/index.ts';

const ROOT = new URL('../../..', import.meta.url).pathname;

interface PackageManifest {
  readonly name: string;
  readonly dependencies?: Record<string, string>;
}

function manifest(path: string): PackageManifest {
  return JSON.parse(readFileSync(join(ROOT, path, 'package.json'), 'utf8')) as PackageManifest;
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (full.endsWith('.ts')) out.push(full);
  }
  return out;
}

function importsIn(dir: string): string[] {
  const specifiers: string[] = [];
  for (const file of sourceFiles(dir)) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/from\s+'([^']+)'/g)) {
      const specifier = match[1];
      if (specifier !== undefined) specifiers.push(specifier);
    }
  }
  return specifiers.sort();
}

test('delivery packages declare the one-way node <- cluster <- federation dependency chain', () => {
  const node = manifest('packages/node');
  const cluster = manifest('packages/cluster');
  const federation = manifest('packages/federation');
  assert.equal(node.name, '@agentix-e/novadb-node');
  assert.equal(cluster.name, '@agentix-e/novadb-cluster');
  assert.equal(federation.name, '@agentix-e/novadb-federation');

  assert.equal('@agentix-e/novadb-cluster' in (node.dependencies ?? {}), false);
  assert.equal('@agentix-e/novadb-federation' in (node.dependencies ?? {}), false);
  assert.equal(node.dependencies?.['@agentix-e/db-node'], '3.3.0');

  assert.equal(cluster.dependencies?.['@agentix-e/db-cluster'], '3.3.0');
  assert.equal(cluster.dependencies?.['@agentix-e/novadb-node'], 'workspace:*');
  assert.equal(cluster.dependencies?.['@agentix-e/novadb-specs'], 'workspace:*');
  assert.equal('@agentix-e/novadb-federation' in (cluster.dependencies ?? {}), false);

  assert.equal(federation.dependencies?.['@agentix-e/db-federation'], '3.3.0');
  assert.equal(federation.dependencies?.['@agentix-e/novadb-cluster'], 'workspace:*');
  assert.equal(federation.dependencies?.['@agentix-e/novadb-node'], 'workspace:*');
  assert.equal(federation.dependencies?.['@agentix-e/novadb-specs'], 'workspace:*');
});

test('source import graph is acyclic and each package reaches its mapped base package', () => {
  const nodeImports = importsIn(join(ROOT, 'packages/node/src'));
  const clusterImports = importsIn(join(ROOT, 'packages/cluster/src'));
  const federationImports = importsIn(join(ROOT, 'packages/federation/src'));

  assert.equal(nodeImports.some((name) => name.startsWith('@agentix-e/novadb-cluster')), false);
  assert.equal(nodeImports.some((name) => name.startsWith('@agentix-e/novadb-federation')), false);
  assert.equal(clusterImports.some((name) => name.startsWith('@agentix-e/novadb-federation')), false);
  assert.equal(clusterImports.includes('@agentix-e/db-cluster'), true);
  assert.equal(clusterImports.some((name) => name.startsWith('@agentix-e/novadb-node')), true);
  assert.equal(federationImports.includes('@agentix-e/db-federation'), true);
  assert.equal(
    federationImports.some((name) => name.startsWith('@agentix-e/novadb-cluster')),
    true,
  );
  assert.equal(
    federationImports.some((name) => name.startsWith('@agentix-e/novadb-node')),
    true,
  );

  const nodeEntry = readFileSync(join(ROOT, 'packages/node/src/index.ts'), 'utf8');
  assert.equal(nodeEntry.includes('ClusterNode'), false);
  assert.equal(nodeEntry.includes('FederationRuntime'), false);
});

test('cluster framing computes CRC32 through the db-cluster base helper', () => {
  const message: ClusterMessage = {
    type: 'forwardRead',
    groupId: '1',
    key: 'k',
    consistency: 'readindex',
  };
  const envelope: ClusterEnvelope = { version: CLUSTER_PROTOCOL_VERSION, from: 'n1', rpcId: 9, message };
  const payload = Buffer.from(JSON.stringify(envelope), 'utf8');
  const frame = encodeClusterFrame(envelope);
  assert.equal(frame.readUInt32BE(30), upstreamCrc32.unsigned(payload));
});

test('cluster consensus storage, fencing and snapshots delegate to db-cluster primitives', () => {
  const raftSource = readFileSync(join(ROOT, 'packages/cluster/src/raft.ts'), 'utf8');
  const protocolSource = readFileSync(join(ROOT, 'packages/cluster/src/protocol.ts'), 'utf8');
  for (const primitive of [
    'RaftGroup as BaseRaftGroup',
    'SqliteStorage',
    'FencingTokenGuard',
    'mintFencingToken',
  ]) {
    assert.equal(raftSource.includes(primitive), true, `raft runtime must use ${primitive}`);
  }
  assert.equal(protocolSource.includes('crc32'), true);
  for (const legacy of ['StateStore', 'PersistedGroupState', 'RequestVoteMessage', 'AppendEntriesMessage']) {
    assert.equal(
      `${raftSource}${protocolSource}`.includes(legacy),
      false,
      `legacy self-written raft symbol ${legacy} must be gone`,
    );
  }
});

test('the node package runtime surface no longer exports cluster or federation classes', async () => {
  const node = (await import('@agentix-e/novadb-node')) as Record<string, unknown>;
  assert.equal('ClusterNode' in node, false);
  assert.equal('FederationRuntime' in node, false);
  assert.equal('createNovaServer' in node, true);
});

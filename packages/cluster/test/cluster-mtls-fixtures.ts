import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface ClusterMtlsNodeFixture {
  readonly certPath: string;
  readonly keyPath: string;
  readonly certPem: string;
  readonly keyPem: string;
}

export interface ClusterMtlsFixtures {
  readonly dir: string;
  readonly caPath: string;
  readonly caPem: string;
  readonly nodes: Record<string, ClusterMtlsNodeFixture>;
  readonly cleanup: () => void;
}

function openssl(cwd: string, args: readonly string[]): void {
  execFileSync('openssl', args, { cwd, stdio: 'ignore' });
}

/**
 * Generate a throwaway cluster test CA and one RSA certificate per node id.
 * The certificate common name equals the node id, which is the identity the
 * cluster consensus transport verifies on both ends of a TLS 1.3 handshake.
 * An empty common name generates a certificate without a CN subject entry so
 * tests can cover the missing-identity rejection path.
 */
export function createClusterMtlsFixtures(nodeIds: readonly string[]): ClusterMtlsFixtures {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-cluster-mtls-'));
  openssl(dir, [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '3650',
    '-subj', '/CN=NovaDB Cluster Test CA',
  ]);
  const nodes: Record<string, ClusterMtlsNodeFixture> = {};
  nodeIds.forEach((nodeId, index) => {
    const base = `node-${index + 1}`;
    const subject = nodeId.length === 0 ? '/O=NovaDB Test' : `/CN=${nodeId}`;
    openssl(dir, [
      'req', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', `${base}.key`, '-out', `${base}.csr`, '-subj', subject,
    ]);
    openssl(dir, [
      'x509', '-req', '-in', `${base}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key',
      '-CAcreateserial', '-out', `${base}.pem`, '-days', '3650', '-sha256',
    ]);
    nodes[nodeId] = {
      certPath: join(dir, `${base}.pem`),
      keyPath: join(dir, `${base}.key`),
      certPem: readFileSync(join(dir, `${base}.pem`), 'utf8'),
      keyPem: readFileSync(join(dir, `${base}.key`), 'utf8'),
    };
  });
  return {
    dir,
    caPath: join(dir, 'ca.pem'),
    caPem: readFileSync(join(dir, 'ca.pem'), 'utf8'),
    nodes,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Write a certificate or key file into a fixture directory for CLI tests. */
export function writeClusterFixtureFile(dir: string, name: string, content: string): string {
  const path = join(dir, name);
  writeFileSync(path, content, 'utf8');
  return path;
}

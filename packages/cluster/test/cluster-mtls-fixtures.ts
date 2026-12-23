import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface ClusterMtlsNodeFixture {
  readonly certPath: string;
  readonly keyPath: string;
  readonly certPem: string;
  readonly keyPem: string;
  readonly serial: string;
}

export interface ClusterMtlsFixtures {
  readonly dir: string;
  readonly caPath: string;
  readonly caPem: string;
  readonly nodes: Record<string, ClusterMtlsNodeFixture>;
  /** Issue a fresh certificate (new key) for an existing common name signed by this CA. */
  readonly rotate: (nodeId: string, label: string) => ClusterMtlsNodeFixture;
  /** Build a CA-signed CRL that revokes exactly the given certificate serial numbers. */
  readonly crl: (serials: readonly string[]) => string;
  readonly cleanup: () => void;
}

function openssl(cwd: string, args: readonly string[]): void {
  execFileSync('openssl', args, { cwd, stdio: 'ignore' });
}

function opensslOutput(cwd: string, args: readonly string[]): string {
  return execFileSync('openssl', args, { cwd, encoding: 'utf8' });
}

function crlTimestamp(date: Date): string {
  return date.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z';
}

const CA_CONFIG = `[ ca ]
default_ca = CA_default
[ CA_default ]
dir = .
database = $dir/index.txt
new_certs_dir = $dir/newcerts
certificate = $dir/ca.pem
private_key = $dir/ca.key
serial = $dir/serial
crlnumber = $dir/crlnumber
default_md = sha256
default_crl_days = 30
policy = policy_any
[ policy_any ]
commonName = supplied
`;

function issueCertificate(
  dir: string,
  base: string,
  nodeId: string,
): ClusterMtlsNodeFixture {
  const subject = nodeId.length === 0 ? '/O=NovaDB Test' : `/CN=${nodeId}`;
  openssl(dir, [
    'req', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', `${base}.key`, '-out', `${base}.csr`, '-subj', subject,
  ]);
  openssl(dir, [
    'x509', '-req', '-in', `${base}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key',
    '-CAcreateserial', '-out', `${base}.pem`, '-days', '3650', '-sha256',
  ]);
  const serial = /serial=([0-9A-F]+)/.exec(
    opensslOutput(dir, ['x509', '-in', `${base}.pem`, '-noout', '-serial']),
  )?.[1];
  if (serial === undefined) throw new Error(`missing serial for ${base}`);
  return {
    certPath: join(dir, `${base}.pem`),
    keyPath: join(dir, `${base}.key`),
    certPem: readFileSync(join(dir, `${base}.pem`), 'utf8'),
    keyPem: readFileSync(join(dir, `${base}.key`), 'utf8'),
    serial,
  };
}

/**
 * Generate a throwaway cluster test CA and one RSA certificate per node id.
 * The certificate common name equals the node id, which is the identity the
 * cluster consensus transport verifies on both ends of a TLS 1.3 handshake.
 * An empty common name generates a certificate without a CN subject entry so
 * tests can cover the missing-identity rejection path. The fixture also
 * supports issuing replacement certificates and CA-signed revocation lists.
 */
export function createClusterMtlsFixtures(nodeIds: readonly string[]): ClusterMtlsFixtures {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-cluster-mtls-'));
  openssl(dir, [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '3650',
    '-subj', '/CN=NovaDB Cluster Test CA',
  ]);
  mkdirSync(join(dir, 'newcerts'));
  writeFileSync(join(dir, 'index.txt'), '', 'utf8');
  writeFileSync(join(dir, 'crlnumber'), '01\n', 'utf8');
  writeFileSync(join(dir, 'openssl.cnf'), CA_CONFIG, 'utf8');
  const nodes: Record<string, ClusterMtlsNodeFixture> = {};
  nodeIds.forEach((nodeId, index) => {
    nodes[nodeId] = issueCertificate(dir, `node-${index + 1}`, nodeId);
  });
  let crlCounter = 0;
  let rotatedCounter = 0;
  const expiry = crlTimestamp(new Date(Date.now() + 3650 * 24 * 60 * 60 * 1000));
  return {
    dir,
    caPath: join(dir, 'ca.pem'),
    caPem: readFileSync(join(dir, 'ca.pem'), 'utf8'),
    nodes,
    rotate: (nodeId, label) => {
      rotatedCounter += 1;
      return issueCertificate(dir, `rot-${rotatedCounter}-${label}`, nodeId);
    },
    crl: (serials) => {
      const revokedAt = crlTimestamp(new Date());
      const lines = serials.map(
        (serial) => `R\t${expiry}\t${revokedAt}\t${serial}\tunknown\t/CN=revoked`,
      );
      writeFileSync(join(dir, 'index.txt'), lines.length === 0 ? '' : `${lines.join('\n')}\n`, 'utf8');
      crlCounter += 1;
      const output = `crl-${crlCounter}.pem`;
      openssl(dir, ['ca', '-gencrl', '-config', 'openssl.cnf', '-out', output]);
      return readFileSync(join(dir, output), 'utf8');
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Write a certificate or key file into a fixture directory for CLI tests. */
export function writeClusterFixtureFile(dir: string, name: string, content: string): string {
  const path = join(dir, name);
  writeFileSync(path, content, 'utf8');
  return path;
}

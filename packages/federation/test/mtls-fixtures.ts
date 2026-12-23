import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface MtlsNodeFixture {
  readonly certPath: string;
  readonly keyPath: string;
  readonly certPem: string;
  readonly keyPem: string;
}

export interface MtlsFixtures {
  readonly dir: string;
  readonly caPath: string;
  readonly caPem: string;
  readonly nodes: Record<string, MtlsNodeFixture>;
  /** Re-sign a certificate with the same common name and a fresh key pair. */
  readonly rotate: (commonName: string, label: string) => MtlsNodeFixture;
  readonly cleanup: () => void;
}

function openssl(cwd: string, args: readonly string[]): void {
  execFileSync('openssl', args, { cwd, stdio: 'ignore' });
}

/**
 * Generate a throwaway test CA and one RSA certificate per common name.
 * Certificates are signed by the generated CA without SAN or EKU extensions,
 * which is exactly what the db-cluster TLS verifier expects for `raft-node-<n>`.
 */
export function createMtlsFixtures(commonNames: readonly string[]): MtlsFixtures {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-federation-mtls-'));
  openssl(dir, [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '3650',
    '-subj', '/CN=NovaDB Federation Test CA',
  ]);
  const nodes: Record<string, MtlsNodeFixture> = {};
  const baseByCommonName = new Map<string, string>();
  commonNames.forEach((commonName, index) => {
    const base = `node-${index + 1}`;
    baseByCommonName.set(commonName, base);
    openssl(dir, [
      'req', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', `${base}.key`, '-out', `${base}.csr`, '-subj', `/CN=${commonName}`,
    ]);
    openssl(dir, [
      'x509', '-req', '-in', `${base}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key',
      '-CAcreateserial', '-out', `${base}.pem`, '-days', '3650', '-sha256',
    ]);
    nodes[commonName] = {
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
    rotate: (commonName, label) => {
      const base = baseByCommonName.get(commonName);
      if (base === undefined) throw new Error(`unknown mTLS fixture ${commonName}`);
      const rotated = `${base}-${label}`;
      openssl(dir, [
        'req', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', `${rotated}.key`, '-out', `${rotated}.csr`, '-subj', `/CN=${commonName}`,
      ]);
      openssl(dir, [
        'x509', '-req', '-in', `${rotated}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key',
        '-CAcreateserial', '-out', `${rotated}.pem`, '-days', '3650', '-sha256',
      ]);
      return {
        certPath: join(dir, `${rotated}.pem`),
        keyPath: join(dir, `${rotated}.key`),
        certPem: readFileSync(join(dir, `${rotated}.pem`), 'utf8'),
        keyPem: readFileSync(join(dir, `${rotated}.key`), 'utf8'),
      };
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Write a certificate or key file into a fixture directory for CLI tests. */
export function writeFixtureFile(dir: string, name: string, content: string): string {
  const path = join(dir, name);
  writeFileSync(path, content, 'utf8');
  return path;
}

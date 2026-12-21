import { createHash, X509Certificate } from 'node:crypto';
import type { Socket } from 'node:net';
import { TLSSocket, createSecureContext, type SecureContext } from 'node:tls';
import type { PgTlsConfig } from '@agentix-e/novadb-specs';
import type { ScramChannelBinding } from './scram.ts';

export type ChannelBindingHash = 'sha256' | 'sha384' | 'sha512';

interface DerNode {
  readonly tag: number;
  readonly start: number;
  readonly end: number;
}

function derNode(der: Buffer, offset: number): DerNode {
  const tag = der[offset]!;
  let cursor = offset + 1;
  let length = der[cursor]!;
  cursor += 1;
  if (length >= 0x80) {
    const size = length & 0x7f;
    length = 0;
    for (let i = 0; i < size; i += 1) {
      length = length * 256 + der[cursor + i]!;
    }
    cursor += size;
  }
  return { tag, start: cursor, end: cursor + length };
}

// DER contents of the signature AlgorithmIdentifier OID. SHA-1 and MD5
// network orders map to SHA-256 as required by RFC 5929; Ed25519, Ed448 and
// RSASSA-PSS are deliberately absent so they return null and only TLS
// exporter channel binding remains available.
const SIGNATURE_OID_HASHES: Readonly<Record<string, ChannelBindingHash>> = {
  '2a864886f70d010104': 'sha256',
  '2a864886f70d010105': 'sha256',
  '2a864886f70d01010b': 'sha256',
  '2a864886f70d01010c': 'sha384',
  '2a864886f70d01010d': 'sha512',
  '2a8648ce3d0401': 'sha256',
  '2a8648ce3d040302': 'sha256',
  '2a8648ce3d040303': 'sha384',
  '2a8648ce3d040304': 'sha512',
  '608648016503040302': 'sha256',
  '608648016503040303': 'sha384',
  '608648016503040304': 'sha512',
};

/**
 * Map a certificate's DER-encoded signature algorithm to the RFC 5929
 * tls-server-end-point hash, or null when no single hash applies.
 */
export function certificateSignatureHash(der: Buffer): ChannelBindingHash | null {
  const outer = derNode(der, 0);
  if (outer.tag !== 0x30) return null;
  const tbs = derNode(der, outer.start);
  const alg = derNode(der, tbs.end);
  if (alg.tag !== 0x30) return null;
  const oid = derNode(der, alg.start);
  if (oid.tag !== 0x06) return null;
  return SIGNATURE_OID_HASHES[der.subarray(oid.start, oid.end).toString('hex')] ?? null;
}

export interface PgPeerCertificate {
  readonly authorized: boolean;
  readonly subject: string;
}

export interface PgTlsInfo {
  readonly protocol: string;
  readonly bindings: readonly ScramChannelBinding[];
  readonly peer: PgPeerCertificate | null;
}

/** Transport seam between the session state machine and its socket. */
export interface PgConnection {
  readonly remoteAddress: string;
  write(buffer: Buffer): void;
  end(): void;
  tlsInfo(): PgTlsInfo | null;
  readonly upgradeTls: (() => void) | null;
}

function peerSubject(subject: Readonly<Record<string, string | string[] | undefined>>): string {
  const cn = subject.CN;
  return typeof cn === 'string' ? cn : '';
}

/**
 * TLS 1.3 (minimum and maximum) provider for the PostgreSQL wire listener.
 * Client certificates are requested and verified against the configured CA
 * when present; handshake admission is decided by pg_hba, not by the socket.
 */
export class PgTlsProvider {
  readonly #context: SecureContext;
  readonly #endpoint: Buffer | null;
  readonly #ca: X509Certificate | null;

  constructor(config: PgTlsConfig) {
    const certificate = new X509Certificate(config.cert);
    const hash = certificateSignatureHash(certificate.raw);
    this.#endpoint = hash === null ? null : createHash(hash).update(certificate.raw).digest();
    this.#ca = config.ca === null ? null : new X509Certificate(config.ca);
    this.#context = createSecureContext({
      key: config.key,
      cert: config.cert,
      maxVersion: 'TLSv1.3',
      minVersion: 'TLSv1.3',
      ...(config.ca === null ? {} : { ca: config.ca }),
    });
  }

  upgrade(raw: Socket): TLSSocket {
    return new TLSSocket(raw, {
      isServer: true,
      secureContext: this.#context,
      requestCert: true,
      rejectUnauthorized: false,
      ALPNProtocols: ['postgresql'],
      maxVersion: 'TLSv1.3',
      minVersion: 'TLSv1.3',
    });
  }

  describe(socket: TLSSocket): PgTlsInfo {
    const bindings: ScramChannelBinding[] = [];
    if (this.#endpoint !== null) {
      bindings.push({ type: 'tls-server-end-point', data: this.#endpoint });
    }
    bindings.push({
      type: 'tls-exporter',
      data: socket.exportKeyingMaterial(32, 'EXPORTER-Channel-Binding', Buffer.alloc(0)),
    });
    const rawCert = socket.getPeerCertificate();
    const peer =
      rawCert.raw === undefined
        ? null
        : { authorized: this.#verifyPeer(rawCert.raw), subject: peerSubject(rawCert.subject) };
    return { protocol: socket.getProtocol() as string, bindings, peer };
  }

  #verifyPeer(der: Buffer): boolean {
    const ca = this.#ca;
    if (ca === null) return false;
    const certificate = new X509Certificate(der);
    return (
      certificate.checkIssued(ca) &&
      certificate.verify(ca.publicKey) &&
      certificate.validToDate.getTime() >= Date.now()
    );
  }
}

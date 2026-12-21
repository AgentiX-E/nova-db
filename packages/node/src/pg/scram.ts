import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PgScramVerifier } from '@agentix-e/novadb-specs';

export const SCRAM_MECHANISM = 'SCRAM-SHA-256';
export const SCRAM_PLUS_MECHANISM = 'SCRAM-SHA-256-PLUS';

export type ScramMechanism = typeof SCRAM_MECHANISM | typeof SCRAM_PLUS_MECHANISM;
export type ChannelBindingType = 'tls-server-end-point' | 'tls-exporter';

export interface ScramChannelBinding {
  readonly type: ChannelBindingType;
  readonly data: Buffer;
}

export interface ScramServerOptions {
  readonly mechanism?: ScramMechanism;
  readonly serverNonce?: string;
  readonly channelBindings?: readonly ScramChannelBinding[];
  readonly plusAdvertised?: boolean;
}

/** Derive a SCRAM-SHA-256 verifier; the plaintext password is discarded. */
export function deriveScramVerifier(
  password: string,
  salt: Buffer,
  iterations: number,
): PgScramVerifier {
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const clientKey = hmac(salted, 'Client Key');
  const storedKey = sha256(clientKey);
  const serverKey = hmac(salted, 'Server Key');
  return {
    salt: salt.toString('base64'),
    iterations,
    storedKey: storedKey.toString('base64'),
    serverKey: serverKey.toString('base64'),
  };
}

function hmac(key: Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

function sha256(data: Buffer): Buffer {
  return createHash('sha256').update(data).digest();
}

/** Raised for every authentication failure; callers map it to SQLSTATE 42501. */
export class ScramAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScramAuthError';
  }
}

const NONCE_PATTERN = /^[\x21-\x2b\x2d-\x7e]{8,256}$/;

interface Attribute {
  readonly key: string;
  readonly value: string;
}

function parseAttributes(text: string): Attribute[] {
  return text.split(',').map((part) => {
    const eq = part.indexOf('=');
    if (eq <= 0) {
      throw new ScramAuthError('malformed SCRAM attribute');
    }
    return { key: part.slice(0, eq), value: part.slice(eq + 1) };
  });
}

function findAttribute(attrs: readonly Attribute[], key: string): string {
  const found = attrs.find((attr) => attr.key === key);
  if (found === undefined) {
    throw new ScramAuthError(`missing SCRAM attribute ${key}`);
  }
  return found.value;
}

function unescapeUsername(raw: string): string {
  return raw.replaceAll('=2C', ',').replaceAll('=3D', '=');
}

function xor(a: Buffer, b: Buffer): Buffer {
  const out = Buffer.allocUnsafe(a.length);
  for (let i = 0; i < a.length; i += 1) {
    out[i] = a[i]! ^ b[i]!;
  }
  return out;
}

/**
 * Server half of SASL SCRAM-SHA-256 and SCRAM-SHA-256-PLUS (RFC 5802 /
 * RFC 7677). Only the derived verifier is needed: no plaintext password
 * enters the exchange. The GS2 flag enforces downgrade protection: `y` is
 * refused whenever the server advertises the PLUS mechanism, and `p=` is
 * only accepted with SCRAM-SHA-256-PLUS and a matching channel binding.
 */
export class ScramServer {
  readonly #username: string;
  readonly #verifier: PgScramVerifier;
  readonly #mechanism: ScramMechanism;
  readonly #channelBindings: readonly ScramChannelBinding[];
  readonly #plusAdvertised: boolean;
  readonly #serverNonce: string;
  #clientFirstBare = '';
  #gs2Header = '';
  #channelBinding: ScramChannelBinding | null = null;
  #serverFirst = '';
  #combinedNonce = '';

  constructor(
    username: string,
    verifier: PgScramVerifier,
    options: ScramServerOptions = {},
  ) {
    this.#username = username;
    this.#verifier = verifier;
    this.#mechanism = options.mechanism ?? SCRAM_MECHANISM;
    this.#channelBindings = options.channelBindings ?? [];
    this.#plusAdvertised = options.plusAdvertised ?? false;
    this.#serverNonce = options.serverNonce ?? randomBytes(18).toString('base64');
  }

  /** Consume client-first-message and return server-first-message. */
  first(clientFirst: string): string {
    const firstComma = clientFirst.indexOf(',');
    const secondComma = firstComma === -1 ? -1 : clientFirst.indexOf(',', firstComma + 1);
    if (firstComma === -1 || secondComma === -1) {
      throw new ScramAuthError('malformed client-first-message');
    }
    const flag = clientFirst.slice(0, firstComma);
    const authzid = clientFirst.slice(firstComma + 1, secondComma);
    if (authzid.length > 0) {
      throw new ScramAuthError('authorization identity is not supported');
    }
    if (this.#mechanism === SCRAM_PLUS_MECHANISM) {
      if (!flag.startsWith('p=')) {
        throw new ScramAuthError('SCRAM-SHA-256-PLUS requires channel binding');
      }
      const binding = this.#channelBindings.find((entry) => `p=${entry.type}` === flag);
      if (binding === undefined) {
        throw new ScramAuthError(`channel binding type ${flag.slice(2)} is not available`);
      }
      this.#channelBinding = binding;
    } else if (flag.startsWith('p=')) {
      throw new ScramAuthError('channel binding requires SCRAM-SHA-256-PLUS');
    } else if (flag === 'y' && this.#plusAdvertised) {
      throw new ScramAuthError('channel binding downgrade detected');
    } else if (flag !== 'n' && flag !== 'y') {
      throw new ScramAuthError('unsupported GS2 flag');
    }
    const bare = clientFirst.slice(secondComma + 1);
    const attrs = parseAttributes(bare);
    if (attrs[0]?.key !== 'n') {
      throw new ScramAuthError('client-first-message must start with n=');
    }
    const username = unescapeUsername(attrs[0].value);
    // PostgreSQL clients send an empty n= because the startup user is
    // authoritative; reject only a conflicting non-empty name.
    if (username.length > 0 && username !== this.#username) {
      throw new ScramAuthError('SCRAM username does not match the startup user');
    }
    const clientNonce = findAttribute(attrs, 'r');
    if (!NONCE_PATTERN.test(clientNonce)) {
      throw new ScramAuthError('invalid client nonce');
    }
    this.#clientFirstBare = bare;
    this.#gs2Header = `${flag},${authzid},`;
    this.#combinedNonce = clientNonce + this.#serverNonce;
    this.#serverFirst = `r=${this.#combinedNonce},s=${this.#verifier.salt},i=${this.#verifier.iterations}`;
    return this.#serverFirst;
  }

  /** Consume client-final-message, verify the proof and return server-final-message. */
  final(clientFinal: string): string {
    if (this.#serverFirst.length === 0) {
      throw new ScramAuthError('SASL response arrived before initial response');
    }
    const attrs = parseAttributes(clientFinal);
    const channelBinding = findAttribute(attrs, 'c');
    const nonce = findAttribute(attrs, 'r');
    const proofText = findAttribute(attrs, 'p');
    const expected = this.#channelBinding === null
      ? Buffer.from(this.#gs2Header, 'utf8')
      : Buffer.concat([Buffer.from(this.#gs2Header, 'utf8'), this.#channelBinding.data]);
    const supplied = Buffer.from(channelBinding, 'base64');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      throw new ScramAuthError('channel binding data does not match GS2 header');
    }
    if (nonce !== this.#combinedNonce) {
      throw new ScramAuthError('SCRAM nonce mismatch');
    }
    const proof = Buffer.from(proofText, 'base64');
    if (proof.length !== 32) {
      throw new ScramAuthError('invalid client proof length');
    }
    const finalWithoutProof = `c=${channelBinding},r=${nonce}`;
    const authMessage = `${this.#clientFirstBare},${this.#serverFirst},${finalWithoutProof}`;
    const storedKey = Buffer.from(this.#verifier.storedKey, 'base64');
    const clientSignature = hmac(storedKey, authMessage);
    const recoveredClientKey = xor(proof, clientSignature);
    if (!timingSafeEqual(sha256(recoveredClientKey), storedKey)) {
      throw new ScramAuthError('authentication failed');
    }
    const serverSignature = hmac(Buffer.from(this.#verifier.serverKey, 'base64'), authMessage);
    return `v=${serverSignature.toString('base64')}`;
  }
}

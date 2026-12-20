import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PgScramVerifier } from '@agentix-e/novadb-specs';

export const SCRAM_MECHANISM = 'SCRAM-SHA-256';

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
 * Server half of SASL SCRAM-SHA-256 (RFC 5802 / RFC 7677). Only the derived
 * verifier is needed: no plaintext password enters the exchange.
 */
export class ScramServer {
  readonly #username: string;
  readonly #verifier: PgScramVerifier;
  readonly #serverNonce: string;
  #clientFirstBare = '';
  #gs2Header = '';
  #serverFirst = '';
  #combinedNonce = '';

  constructor(username: string, verifier: PgScramVerifier, serverNonce?: string) {
    this.#username = username;
    this.#verifier = verifier;
    this.#serverNonce = serverNonce ?? randomBytes(18).toString('base64');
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
    if (flag.startsWith('p=')) {
      throw new ScramAuthError('channel binding is not supported');
    }
    if (flag !== 'n' && flag !== 'y') {
      throw new ScramAuthError('unsupported GS2 flag');
    }
    if (authzid.length > 0) {
      throw new ScramAuthError('authorization identity is not supported');
    }
    const bare = clientFirst.slice(secondComma + 1);
    const attrs = parseAttributes(bare);
    if (attrs[0]?.key !== 'n') {
      throw new ScramAuthError('client-first-message must start with n=');
    }
    const username = unescapeUsername(attrs[0].value);
    if (username !== this.#username) {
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
    if (Buffer.from(channelBinding, 'base64').toString('utf8') !== this.#gs2Header) {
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

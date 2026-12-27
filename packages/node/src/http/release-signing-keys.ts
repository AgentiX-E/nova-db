/**
 * Durable signing key revocation ledger shared across nodes.
 *
 * A rotation list keeps retiring keys configured while receivers still accept
 * them, but a compromised or retired key must stop signing and verify as
 * revoked immediately without restarting every node. Control requests append a
 * revocation to an atomically replaced JSON checkpoint scoped to the watched
 * manifest path, guarded by the shared cross-process ledger lock so concurrent
 * requests on several nodes serialize instead of overwriting each other. The
 * record keeps the key id, revocation instant and optional reason as an audit
 * trail. Revocation is permanent and idempotent: repeating it answers the
 * existing record without writing again.
 *
 * Reads are tolerant: a missing, malformed or foreign checkpoint answers an
 * empty list and malformed records are skipped.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ConfigError, NovaError } from '../errors.ts';
import { isPlainObject } from '../envelope.ts';
import {
  DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS,
  DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  MAX_EXTENSION_LEDGER_LOCK_STALE_MS,
  MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  parseExtensionLedgerLockBudget,
  withExtensionLedgerLock,
} from './extension-ledger-lock.ts';
import {
  MAX_EXTENSION_RELEASE_GATE_SIGNING_REVOCATION_REASON_LENGTH,
  MAX_EXTENSION_RELEASE_GATE_SIGNING_REVOCATIONS,
  cloneExtensionReleaseSigningKeyRevocation,
  type ExtensionReleaseSigningKeyRevocation,
} from './release-gate.ts';

/** File inside `dataDir` holding durable webhook signing key revocations. */
export const EXTENSION_RELEASE_SIGNING_REVOCATIONS_FILE =
  'extension-release-signing-revocations.json';

/** Checkpoint schema version written to disk. */
export const EXTENSION_RELEASE_SIGNING_REVOCATIONS_SCHEMA = 1;

/** Newest signing key revocations kept in memory and on disk. */
export const MAX_EXTENSION_RELEASE_SIGNING_REVOCATIONS =
  MAX_EXTENSION_RELEASE_GATE_SIGNING_REVOCATIONS;

/** Longest human-readable reason attached to a signing key revocation. */
export const MAX_EXTENSION_RELEASE_SIGNING_REVOCATION_REASON_LENGTH =
  MAX_EXTENSION_RELEASE_GATE_SIGNING_REVOCATION_REASON_LENGTH;

/** Safe identifier grammar for webhook signing keys. */
const SIGNING_KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/** Default longest wait for a held cross-node revocation ledger lock, in ms. */
export const DEFAULT_EXTENSION_RELEASE_SIGNING_REVOCATION_LOCK_TIMEOUT_MS =
  DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS;

/** Largest lock wait a revocation store may configure, in ms. */
export const MAX_EXTENSION_RELEASE_SIGNING_REVOCATION_LOCK_TIMEOUT_MS =
  MAX_EXTENSION_LEDGER_LOCK_TIMEOUT_MS;

/** Default age after which a leftover cross-node revocation lock is reclaimed, in ms. */
export const DEFAULT_EXTENSION_RELEASE_SIGNING_REVOCATION_LOCK_STALE_MS =
  DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS;

/** Largest lock age a revocation store may configure before reclaiming it, in ms. */
export const MAX_EXTENSION_RELEASE_SIGNING_REVOCATION_LOCK_STALE_MS =
  MAX_EXTENSION_LEDGER_LOCK_STALE_MS;

/** Validated body of one signing key revocation request. */
export interface ExtensionReleaseSigningKeyRevocationBody {
  /** Key id to revoke permanently. */
  readonly keyId: string;
  /** Optional human-readable reason recorded beside the revocation. */
  readonly reason?: string;
}

/** On-disk document persisting signing key revocations of one manifest. */
export interface ExtensionReleaseSigningRevocationDocument {
  readonly schema: number;
  /** Manifest path the revocations belong to. */
  readonly manifest: string;
  /** Revocations, oldest first. */
  readonly revocations: readonly ExtensionReleaseSigningKeyRevocation[];
}

export interface ExtensionReleaseSigningRevocationStoreOptions {
  /** Path of the JSON checkpoint file. */
  readonly file: string;
  /** Longest wait for the cross-node ledger lock, in ms (default 2000). */
  readonly lockTimeoutMs?: number;
  /** Age after which a leftover ledger lock is reclaimed, in ms (default 10000). */
  readonly lockStaleMs?: number;
}

/** Outcome of one locked read-modify-write of the signing revocation ledger. */
export interface ExtensionReleaseSigningRevocationStoreUpdate<T> {
  /** New revocations, or `null` to leave the checkpoint unchanged. */
  readonly revocations: readonly ExtensionReleaseSigningKeyRevocation[] | null;
  /** Value returned to the caller. */
  readonly result: T;
}

const REVOCATION_BODY_KEYS = new Set(['keyId', 'reason']);
const STORED_REVOCATION_KEYS = new Set(['keyId', 'revokedAt', 'reason']);

let revocationTemporarySequence = 0;

function invalid(message: string): never {
  throw new NovaError('E_VALIDATION_FAILED', message);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isValidSigningKeyId(value: unknown): value is string {
  return typeof value === 'string' && SIGNING_KEY_ID_PATTERN.test(value);
}

/** Validate one `POST /control/extensions/releases/signing-keys/revoke` body. */
export function parseExtensionReleaseSigningKeyRevocationBody(
  body: unknown,
): ExtensionReleaseSigningKeyRevocationBody {
  if (!isPlainObject(body)) invalid('request body must be a JSON object');
  for (const key of Object.keys(body)) {
    if (!REVOCATION_BODY_KEYS.has(key)) invalid(`body.${key} is not a supported field`);
  }
  const keyId = body['keyId'];
  if (!isValidSigningKeyId(keyId)) {
    invalid('body.keyId must match [A-Za-z0-9][A-Za-z0-9._:-]{0,63}');
  }
  const rawReason = body['reason'];
  if (rawReason === undefined) return { keyId };
  if (
    !isNonEmptyString(rawReason) ||
    rawReason.length > MAX_EXTENSION_RELEASE_SIGNING_REVOCATION_REASON_LENGTH
  ) {
    invalid(
      `body.reason must be a non-empty string of at most ${MAX_EXTENSION_RELEASE_SIGNING_REVOCATION_REASON_LENGTH} characters`,
    );
  }
  return { keyId, reason: rawReason };
}

function parseStoredRevocation(value: unknown): ExtensionReleaseSigningKeyRevocation | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!STORED_REVOCATION_KEYS.has(key)) return null;
  }
  const keyId = value['keyId'];
  const revokedAt = value['revokedAt'];
  const reason = value['reason'];
  if (!isValidSigningKeyId(keyId) || !isSafeNonNegativeInteger(revokedAt)) return null;
  if (
    reason !== undefined &&
    (!isNonEmptyString(reason) ||
      reason.length > MAX_EXTENSION_RELEASE_SIGNING_REVOCATION_REASON_LENGTH)
  ) {
    return null;
  }
  return {
    keyId,
    revokedAt,
    ...(reason === undefined ? {} : { reason }),
  };
}

/** Durable shared ledger of revoked webhook signing keys. */
export class ExtensionReleaseSigningKeyRevocationStore {
  readonly #file: string;
  readonly #lockTimeoutMs: number;
  readonly #lockStaleMs: number;

  constructor(options: ExtensionReleaseSigningRevocationStoreOptions) {
    if (!isPlainObject(options) || !isNonEmptyString(options.file)) {
      throw new ConfigError(
        'extensionReleaseSigningRevocations.file',
        'must be a non-empty string',
      );
    }
    this.#file = options.file;
    this.#lockTimeoutMs = parseExtensionLedgerLockBudget(
      options.lockTimeoutMs,
      'extensionReleaseSigningRevocations.lockTimeoutMs',
      DEFAULT_EXTENSION_RELEASE_SIGNING_REVOCATION_LOCK_TIMEOUT_MS,
      MAX_EXTENSION_RELEASE_SIGNING_REVOCATION_LOCK_TIMEOUT_MS,
    );
    this.#lockStaleMs = parseExtensionLedgerLockBudget(
      options.lockStaleMs,
      'extensionReleaseSigningRevocations.lockStaleMs',
      DEFAULT_EXTENSION_RELEASE_SIGNING_REVOCATION_LOCK_STALE_MS,
      MAX_EXTENSION_RELEASE_SIGNING_REVOCATION_LOCK_STALE_MS,
    );
  }

  /**
   * Read signing key revocations for one manifest path, oldest first. Returns
   * an empty list for a missing, malformed or foreign checkpoint.
   */
  read(manifest: string): readonly ExtensionReleaseSigningKeyRevocation[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.#file, 'utf8'));
    } catch {
      return [];
    }
    if (!isPlainObject(parsed)) return [];
    if (parsed['schema'] !== EXTENSION_RELEASE_SIGNING_REVOCATIONS_SCHEMA) return [];
    if (parsed['manifest'] !== manifest) return [];
    const revocations = parsed['revocations'];
    if (!Array.isArray(revocations)) return [];
    const kept: ExtensionReleaseSigningKeyRevocation[] = [];
    const seen = new Set<string>();
    for (const rawRevocation of revocations) {
      const record = parseStoredRevocation(rawRevocation);
      if (record === null || seen.has(record.keyId)) continue;
      seen.add(record.keyId);
      kept.push(record);
    }
    return kept
      .slice(-MAX_EXTENSION_RELEASE_SIGNING_REVOCATIONS)
      .map(cloneExtensionReleaseSigningKeyRevocation);
  }

  /**
   * Atomically replace the checkpoint with the given revocations, oldest first.
   * Returns `false` instead of throwing when the destination cannot be written.
   */
  write(
    manifest: string,
    revocations: readonly ExtensionReleaseSigningKeyRevocation[],
  ): boolean {
    const document: ExtensionReleaseSigningRevocationDocument = {
      schema: EXTENSION_RELEASE_SIGNING_REVOCATIONS_SCHEMA,
      manifest,
      revocations: revocations
        .slice(-MAX_EXTENSION_RELEASE_SIGNING_REVOCATIONS)
        .map(cloneExtensionReleaseSigningKeyRevocation),
    };
    const directory = dirname(this.#file);
    revocationTemporarySequence += 1;
    const temporary = `${this.#file}.${process.pid}.${revocationTemporarySequence}.tmp`;
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(temporary, `${JSON.stringify(document)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      renameSync(temporary, this.#file);
      return true;
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // The temporary file was never created or already moved.
      }
      return false;
    }
  }

  /**
   * Run one read-modify-write cycle against the shared checkpoint under the
   * cross-process ledger lock. The callback sees the latest revocations any
   * node wrote; returning `null` revocations skips the write, otherwise the
   * checkpoint is atomically replaced before the result is returned. Lock or
   * write failures raise the retryable `E_EXTENSION_RELEASE_STORE_FAILED`.
   */
  update<T>(
    manifest: string,
    mutate: (
      revocations: readonly ExtensionReleaseSigningKeyRevocation[],
    ) => ExtensionReleaseSigningRevocationStoreUpdate<T>,
  ): T {
    return withExtensionLedgerLock(
      {
        file: this.#file,
        lockTimeoutMs: this.#lockTimeoutMs,
        lockStaleMs: this.#lockStaleMs,
        errorCode: 'E_EXTENSION_RELEASE_STORE_FAILED',
        label: 'extension release signing revocation ledger',
      },
      () => {
        const outcome = mutate(this.read(manifest));
        if (outcome.revocations !== null && !this.write(manifest, outcome.revocations)) {
          throw new NovaError(
            'E_EXTENSION_RELEASE_STORE_FAILED',
            `extension release signing revocation ledger ${this.#file} could not be written`,
            { file: this.#file, manifest },
          );
        }
        return outcome.result;
      },
    );
  }
}

/**
 * Persisted runtime signing-secret rotations for Workbench download approval
 * notification targets.
 *
 * One atomically replaced schema 1 document (`0600`) under `dataDir` holds at
 * most one entry per target: the new generated secret, the configured secret
 * it replaced and the replaced secret with the epoch millisecond instant at
 * which it stops being accepted. An entry applies only while the configured
 * target still carries the configured secret it replaced, so editing the
 * configuration supersedes a stale rotation instead of silently masking it.
 * Expired previous secrets are collapsed whenever the store is read or
 * mutated and the document is rewritten. Malformed or unreadable documents
 * load as an empty rotation table. Persistence is best effort: a failed write
 * leaves the in-memory table intact.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SECRET_LENGTH,
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TARGETS,
  isWorkbenchDownloadApprovalNotificationTargetId,
} from '@agentix-e/novadb-extension-workbench';
import { isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';
import type { WorkbenchDownloadApprovalNotifyTargetSettings } from './workbench-download-approvals.ts';

/** File inside `dataDir` holding runtime notification signing-secret rotations. */
export const WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_ROTATIONS_FILE =
  'workbench-download-approval-notify-rotations.json';

/** Schema version written to the rotation document. */
export const WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_ROTATIONS_SCHEMA = 1;

const DOCUMENT_KEYS: ReadonlySet<string> = new Set(['schema', 'rotations']);
const ROTATION_KEYS: ReadonlySet<string> = new Set([
  'target',
  'configuredSecret',
  'secret',
  'previousSecret',
  'previousSecretExpiresAt',
]);
const VISIBLE_ASCII_PATTERN = /^[\x21-\x7e]+$/;

/** One persisted runtime rotation of a notification target signing secret. */
export interface WorkbenchDownloadApprovalNotifySecretRotation {
  /** Notification target identifier. */
  readonly target: string;
  /** Configured secret the rotation replaced; the override applies while the config still carries it. */
  readonly configuredSecret: string;
  /** Generated secret replacing the configured secret. */
  readonly secret: string;
  /** Replaced secret still co-signed and accepted until its expiry, or `null` once the window passed. */
  readonly previousSecret: string | null;
  /** Epoch millisecond instant at which the replaced secret stops being accepted, or `null`. */
  readonly previousSecretExpiresAt: number | null;
}

/** Input recorded by one runtime rotation. */
export interface WorkbenchDownloadApprovalNotifySecretRotationInput {
  readonly target: string;
  readonly configuredSecret: string;
  readonly secret: string;
  readonly previousSecret: string;
  readonly expiresAt: number;
}

/** Options accepted by {@link WorkbenchDownloadApprovalNotifySecretRotationStore}. */
export interface WorkbenchDownloadApprovalNotifySecretRotationStoreOptions {
  /** Optional document path; when set, rotations load from and persist there. */
  readonly filePath?: string;
}

function isVisibleSecret(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_SECRET_LENGTH &&
    VISIBLE_ASCII_PATTERN.test(value)
  );
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function parseRotationEntry(value: unknown): WorkbenchDownloadApprovalNotifySecretRotation | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!ROTATION_KEYS.has(key)) return null;
  }
  const target = value['target'];
  const configuredSecret = value['configuredSecret'];
  const secret = value['secret'];
  const previousSecret = value['previousSecret'];
  const previousSecretExpiresAt = value['previousSecretExpiresAt'];
  if (!isWorkbenchDownloadApprovalNotificationTargetId(target)) return null;
  if (!isVisibleSecret(configuredSecret) || !isVisibleSecret(secret)) return null;
  if (previousSecret === null || previousSecretExpiresAt === null) {
    if (previousSecret !== null || previousSecretExpiresAt !== null) return null;
    return Object.freeze({
      target,
      configuredSecret,
      secret,
      previousSecret: null,
      previousSecretExpiresAt: null,
    });
  }
  if (!isVisibleSecret(previousSecret) || !isPositiveSafeInteger(previousSecretExpiresAt)) {
    return null;
  }
  return Object.freeze({
    target,
    configuredSecret,
    secret,
    previousSecret,
    previousSecretExpiresAt,
  });
}

function decodeDocument(
  value: unknown,
): readonly WorkbenchDownloadApprovalNotifySecretRotation[] | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!DOCUMENT_KEYS.has(key)) return null;
  }
  if (value['schema'] !== WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_ROTATIONS_SCHEMA) return null;
  const raw = value['rotations'];
  if (!Array.isArray(raw) || raw.length > MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TARGETS) {
    return null;
  }
  const rotations: WorkbenchDownloadApprovalNotifySecretRotation[] = [];
  const seen = new Set<string>();
  for (const candidate of raw) {
    const rotation = parseRotationEntry(candidate);
    if (rotation === null) return null;
    if (seen.has(rotation.target)) return null;
    seen.add(rotation.target);
    rotations.push(rotation);
  }
  return Object.freeze(rotations);
}

function pruneExpired(
  rotations: readonly WorkbenchDownloadApprovalNotifySecretRotation[],
  now: number,
): { readonly rotations: readonly WorkbenchDownloadApprovalNotifySecretRotation[]; readonly pruned: boolean } {
  let pruned = false;
  const next = rotations.map((rotation) => {
    if (
      rotation.previousSecretExpiresAt === null ||
      rotation.previousSecretExpiresAt > now
    ) {
      return rotation;
    }
    pruned = true;
    return Object.freeze({
      ...rotation,
      previousSecret: null,
      previousSecretExpiresAt: null,
    });
  });
  return { rotations: Object.freeze(next), pruned };
}

function sortRotations(
  rotations: readonly WorkbenchDownloadApprovalNotifySecretRotation[],
): readonly WorkbenchDownloadApprovalNotifySecretRotation[] {
  return Object.freeze(
    [...rotations].sort((left, right) => (left.target < right.target ? -1 : 1)),
  );
}

function parseRotationInput(
  input: WorkbenchDownloadApprovalNotifySecretRotationInput,
): WorkbenchDownloadApprovalNotifySecretRotation {
  function bad(detail: string): never {
    throw new NovaError('E_VIEW_BAD_INPUT', detail);
  }
  if (!isPlainObject(input)) bad('rotation must be a JSON object');
  const target: unknown = input.target;
  const configuredSecret: unknown = input.configuredSecret;
  const secret: unknown = input.secret;
  const previousSecret: unknown = input.previousSecret;
  const expiresAt: unknown = input.expiresAt;
  if (!isWorkbenchDownloadApprovalNotificationTargetId(target)) {
    bad('rotation.target must be a valid notification target identifier');
  }
  if (!isVisibleSecret(configuredSecret)) {
    bad('rotation.configuredSecret must be a visible ASCII secret');
  }
  if (!isVisibleSecret(secret)) {
    bad('rotation.secret must be a visible ASCII secret');
  }
  if (!isVisibleSecret(previousSecret)) {
    bad('rotation.previousSecret must be a visible ASCII secret');
  }
  if (!isPositiveSafeInteger(expiresAt)) {
    bad('rotation.expiresAt must be a positive integer epoch millisecond timestamp');
  }
  return Object.freeze({
    target,
    configuredSecret,
    secret,
    previousSecret,
    previousSecretExpiresAt: expiresAt,
  });
}

/** Bounded rotation table of runtime signing secrets with one JSON document. */
export class WorkbenchDownloadApprovalNotifySecretRotationStore {
  readonly #filePath: string | null;
  #rotations: readonly WorkbenchDownloadApprovalNotifySecretRotation[] = Object.freeze([]);

  constructor(options: WorkbenchDownloadApprovalNotifySecretRotationStoreOptions = {}) {
    this.#filePath = options.filePath ?? null;
    this.#restore();
  }

  #restore(): void {
    if (this.#filePath === null) return;
    let text: string;
    try {
      text = readFileSync(this.#filePath, 'utf8');
    } catch {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    const decoded = decodeDocument(parsed);
    if (decoded !== null) this.#rotations = sortRotations(decoded);
  }

  #save(): void {
    if (this.#filePath === null) return;
    const payload = `${JSON.stringify({
      schema: WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_ROTATIONS_SCHEMA,
      rotations: this.#rotations,
    })}\n`;
    const temporary = `${this.#filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(this.#filePath), { recursive: true });
      writeFileSync(temporary, payload, { encoding: 'utf8', mode: 0o600 });
      renameSync(temporary, this.#filePath);
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // A write that failed before creating the temporary file leaves nothing to remove.
      }
    }
  }

  /**
   * Return every rotation sorted by target, collapsing previous secrets whose
   * window ended at or before `now` and persisting the pruned document.
   */
  list(now: number): readonly WorkbenchDownloadApprovalNotifySecretRotation[] {
    const { rotations, pruned } = pruneExpired(this.#rotations, now);
    if (pruned) {
      this.#rotations = rotations;
      this.#save();
    }
    return this.#rotations;
  }

  /**
   * Record one rotation, replacing an earlier rotation of the same target and
   * returning the sorted rotation table with expired previous secrets already
   * collapsed at `now`. Malformed input is rejected with 422 `E_VIEW_BAD_INPUT`.
   */
  set(
    input: WorkbenchDownloadApprovalNotifySecretRotationInput,
    now: number,
  ): readonly WorkbenchDownloadApprovalNotifySecretRotation[] {
    const rotation = parseRotationInput(input);
    const existing = this.list(now).filter((entry) => entry.target !== rotation.target);
    if (existing.length >= MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TARGETS) {
      throw new NovaError('E_VIEW_BAD_INPUT', 'too many notification secret rotations');
    }
    this.#rotations = sortRotations([...existing, rotation]);
    this.#save();
    return this.#rotations;
  }
}

/**
 * Overlay persisted rotations on configured notification targets. A rotation
 * applies only to the target carrying the configured secret it replaced;
 * targets without a matching rotation are returned unchanged.
 */
export function applyWorkbenchDownloadApprovalNotifySecretRotations(
  targets: readonly WorkbenchDownloadApprovalNotifyTargetSettings[],
  rotations: readonly WorkbenchDownloadApprovalNotifySecretRotation[],
): readonly WorkbenchDownloadApprovalNotifyTargetSettings[] {
  if (rotations.length === 0) return targets;
  return Object.freeze(
    targets.map((target) => {
      const rotation = rotations.find(
        (entry) => entry.target === target.id && entry.configuredSecret === target.secret,
      );
      if (rotation === undefined) return target;
      return Object.freeze({
        ...target,
        secret: rotation.secret,
        previousSecret: rotation.previousSecret,
        previousSecretExpiresAt: rotation.previousSecretExpiresAt,
      });
    }),
  );
}

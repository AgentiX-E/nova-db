/**
 * Durable extension release declaration history checkpoint.
 *
 * The release watcher keeps only its latest accepted manifest declaration in
 * memory. After a restart the node cannot tell which declaration it already
 * accepted, so the structured diff and the accepted timestamp reset and the
 * first refresh looks like a brand-new manifest. Every accepted declaration is
 * appended to one atomically replaced JSON file inside `dataDir`; the file is
 * scoped to the manifest path so a deployment that points its manifest
 * elsewhere never restores a foreign baseline.
 *
 * Reads are tolerant: a missing, malformed or foreign checkpoint answers an
 * empty history, and malformed declaration entries are skipped while valid
 * entries survive. Writes are best effort: a checkpoint that cannot be written
 * is reported as `false` and never fails the refresh it describes.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ConfigError } from '../errors.ts';
import { isPlainObject } from '../envelope.ts';

/** File inside `dataDir` holding accepted release declaration checkpoints. */
export const EXTENSION_RELEASE_HISTORY_FILE = 'extension-release-history.json';

/** Checkpoint schema version written to disk. */
export const EXTENSION_RELEASE_HISTORY_SCHEMA = 1;

/** Oldest accepted declarations kept in one checkpoint. */
export const MAX_EXTENSION_RELEASE_HISTORY = 32;

/** Longest slot id accepted in a declaration checkpoint. */
const MAX_HISTORY_SLOT_ID_LENGTH = 64;

/** One slot declaration stored in an accepted release checkpoint. */
export interface ExtensionReleaseHistorySlot {
  readonly slotId: string;
  readonly version: string;
  readonly entry: string;
}

/** One accepted release declaration and when it was accepted. */
export interface ExtensionReleaseHistoryEntry {
  /** Epoch ms when the declaration was accepted. */
  readonly acceptedAt: number;
  /** Slots declared by the accepted manifest, sorted by slot id. */
  readonly slots: readonly ExtensionReleaseHistorySlot[];
}

/** On-disk document persisting the accepted declarations of one manifest. */
export interface ExtensionReleaseHistoryDocument {
  readonly schema: number;
  /** Manifest path the declarations were accepted from. */
  readonly manifest: string;
  /** Accepted declarations, oldest first. */
  readonly declarations: readonly ExtensionReleaseHistoryEntry[];
}

export interface ExtensionReleaseHistoryStoreOptions {
  /** Path of the JSON checkpoint file. */
  readonly file: string;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function parseHistorySlot(value: unknown): ExtensionReleaseHistorySlot | null {
  if (!isPlainObject(value)) return null;
  const slotId = value['slotId'];
  const version = value['version'];
  const entry = value['entry'];
  if (
    !isNonEmptyString(slotId) ||
    slotId.length > MAX_HISTORY_SLOT_ID_LENGTH ||
    !isNonEmptyString(version) ||
    !isNonEmptyString(entry)
  ) {
    return null;
  }
  return { slotId, version, entry };
}

function parseHistoryEntry(value: unknown): ExtensionReleaseHistoryEntry | null {
  if (!isPlainObject(value)) return null;
  const acceptedAt = value['acceptedAt'];
  if (typeof acceptedAt !== 'number' || !Number.isSafeInteger(acceptedAt) || acceptedAt < 0) {
    return null;
  }
  const rawSlots = value['slots'];
  if (!Array.isArray(rawSlots) || rawSlots.length === 0) return null;
  const slots: ExtensionReleaseHistorySlot[] = [];
  const seen = new Set<string>();
  for (const rawSlot of rawSlots) {
    const slot = parseHistorySlot(rawSlot);
    if (slot === null || seen.has(slot.slotId)) return null;
    seen.add(slot.slotId);
    slots.push(slot);
  }
  return { acceptedAt, slots };
}

function cloneHistoryEntry(entry: ExtensionReleaseHistoryEntry): ExtensionReleaseHistoryEntry {
  return {
    acceptedAt: entry.acceptedAt,
    slots: entry.slots.map((slot) => ({
      slotId: slot.slotId,
      version: slot.version,
      entry: slot.entry,
    })),
  };
}

/**
 * Persist the accepted release declaration history of one manifest path.
 *
 * The checkpoint lives in a single atomically replaced JSON file. The store
 * validates every entry while reading so a partially written or hand-edited
 * file degrades to the valid prefix instead of failing startup.
 */
export class ExtensionReleaseHistoryStore {
  readonly #file: string;

  constructor(options: ExtensionReleaseHistoryStoreOptions) {
    if (!isPlainObject(options) || !isNonEmptyString(options.file)) {
      throw new ConfigError('extensionUpgrades.releaseHistoryFile', 'must be a non-empty string');
    }
    this.#file = options.file;
  }

  /**
   * Read accepted declarations for one manifest path, oldest first. Returns an
   * empty history for a missing, malformed or foreign checkpoint.
   */
  read(manifest: string): readonly ExtensionReleaseHistoryEntry[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.#file, 'utf8'));
    } catch {
      return [];
    }
    if (!isPlainObject(parsed)) return [];
    if (parsed['schema'] !== EXTENSION_RELEASE_HISTORY_SCHEMA) return [];
    if (parsed['manifest'] !== manifest) return [];
    const declarations = parsed['declarations'];
    if (!Array.isArray(declarations)) return [];
    const entries: ExtensionReleaseHistoryEntry[] = [];
    for (const rawEntry of declarations) {
      const entry = parseHistoryEntry(rawEntry);
      if (entry !== null) entries.push(entry);
    }
    return entries.slice(-MAX_EXTENSION_RELEASE_HISTORY).map(cloneHistoryEntry);
  }

  /**
   * Atomically replace the checkpoint with the given declarations, oldest
   * first. Returns `false` instead of throwing when the destination cannot be
   * written.
   */
  write(manifest: string, declarations: readonly ExtensionReleaseHistoryEntry[]): boolean {
    const document: ExtensionReleaseHistoryDocument = {
      schema: EXTENSION_RELEASE_HISTORY_SCHEMA,
      manifest,
      declarations: declarations.slice(-MAX_EXTENSION_RELEASE_HISTORY).map(cloneHistoryEntry),
    };
    const directory = dirname(this.#file);
    const temporary = `${this.#file}.tmp`;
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
}

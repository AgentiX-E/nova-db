import { constants, createReadStream, createWriteStream } from 'node:fs';
import { access, copyFile, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { InMemoryStorageBackend } from '@agentix-e/db-node/backup';
import type { IStorageBackend } from '@agentix-e/db-node/backup';
import { NovaError } from '../errors.ts';
import { throwIfStorageAborted } from './storage-abort.ts';
import {
  ObjectStoreRegistry,
  type ObjectStoreBackendRegistration,
} from './storage-registry.ts';

/** Longest accepted object key or key prefix, in characters. */
export const MAX_OBJECT_STORE_KEY_LENGTH = 1024;

/** Suffix of a half-written file; listings and usage never report one. */
export const FILE_OBJECT_STORE_PARTIAL_SUFFIX = '.partial';

/**
 * Package credited for the backends registered by the composition root when no
 * explicit registry is injected. Priority and epochs are zero so a deployment
 * or extension backend with a positive priority always wins arbitration.
 */
export const BUILTIN_OBJECT_STORE_PACKAGE = '@agentix-e/novadb-node';

/** Routing name of the built-in in-memory backend. */
export const BUILTIN_MEMORY_BACKEND_NAME = 'novadb-memory';

/** Routing name of the built-in file backend. */
export const BUILTIN_FILE_BACKEND_NAME = 'novadb-file';

/** Priority of every built-in backend. */
export const BUILTIN_OBJECT_STORE_PRIORITY = 0;

/** Configuration epoch of every built-in backend. */
export const BUILTIN_OBJECT_STORE_CONFIG_EPOCH = 0;

/** Global epoch of every built-in backend. */
export const BUILTIN_OBJECT_STORE_GLOBAL_EPOCH = 0;

/** Characters rejected in keys, prefixes and configured roots. */
const UNSAFE_PATH_CHARACTERS = /[\\\u0000-\u001f\u007f]/;

/** Options for the built-in file backend. */
export interface FileObjectStoreOptions {
  /** Directory keys are relative to; defaults to the filesystem root. */
  readonly root?: string;
}

/** Options for composing the built-in backend set. */
export interface BuiltinObjectStoreOptions {
  /** Directory the built-in file backend is rooted at; defaults to `/`. */
  readonly fileRoot?: string;
}

function invalidKey(detail: string): never {
  throw new NovaError('E_VALIDATION_FAILED', detail);
}

/**
 * Split and validate a key or prefix. Object keys carry non-empty relative
 * segments; prefixes may additionally end with one separator. Absolute paths,
 * backslashes, control characters, empty segments and `.`/`..` are refused so a
 * key can never name something outside the configured root.
 */
function splitKeySegments(value: unknown, label: string, allowTrailingSlash: boolean): string[] {
  if (typeof value !== 'string') invalidKey(`${label} must be a string`);
  if (value.length > MAX_OBJECT_STORE_KEY_LENGTH) invalidKey(`${label} length is out of range`);
  if (UNSAFE_PATH_CHARACTERS.test(value)) {
    invalidKey(`${label} contains control characters or backslashes`);
  }
  if (value.startsWith('/')) invalidKey(`${label} must be relative to the store root`);
  if (value.length === 0) {
    if (allowTrailingSlash) return [];
    invalidKey(`${label} must not be empty`);
  }
  const body = allowTrailingSlash && value.endsWith('/') ? value.slice(0, -1) : value;
  const segments = body.split('/');
  for (const segment of segments) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      invalidKey(`${label} contains an invalid path segment`);
    }
  }
  return segments;
}

/**
 * Filesystem-backed object store for the `file` scheme.
 *
 * Keys are POSIX-style paths relative to the root directory; with the default
 * root `/` a location `file:///var/lib/novadb/archive` maps to
 * `/var/lib/novadb/archive`. Writes stage through a `.partial` sibling and
 * rename into place so an interrupted upload never looks like an object, and
 * listing walks only the directory the prefix names instead of the whole root.
 */
export class FileObjectStoreBackend implements IStorageBackend {
  readonly name = 'filesystem';
  readonly #root: string;

  constructor(options: FileObjectStoreOptions = {}) {
    const root = options.root ?? '/';
    if (root.length === 0) invalidKey('file object store root must not be empty');
    if (UNSAFE_PATH_CHARACTERS.test(root)) {
      invalidKey('file object store root contains control characters or backslashes');
    }
    this.#root = resolve(root);
  }

  #pathFor(key: string): string {
    return resolve(this.#root, ...splitKeySegments(key, 'object key', false));
  }

  async #walkFiles(directory: string, visit: (full: string) => Promise<void>): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.endsWith(FILE_OBJECT_STORE_PARTIAL_SUFFIX)) continue;
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        await this.#walkFiles(full, visit);
        continue;
      }
      if (!entry.isFile()) continue;
      await visit(full);
    }
  }

  async upload(sourcePath: string, destKey: string, signal?: AbortSignal): Promise<void> {
    const target = this.#pathFor(destKey);
    throwIfStorageAborted(signal, `file upload ${destKey}`);
    await mkdir(dirname(target), { recursive: true });
    const partial = `${target}${FILE_OBJECT_STORE_PARTIAL_SUFFIX}`;
    try {
      if (signal === undefined) {
        await copyFile(sourcePath, partial);
      } else {
        await pipeline(createReadStream(sourcePath), createWriteStream(partial), { signal });
      }
      await rename(partial, target);
    } catch (error) {
      await rm(partial, { force: true });
      throw error;
    }
  }

  async download(sourceKey: string, destPath: string): Promise<void> {
    const source = this.#pathFor(sourceKey);
    await mkdir(dirname(destPath), { recursive: true });
    const partial = `${destPath}${FILE_OBJECT_STORE_PARTIAL_SUFFIX}`;
    try {
      await copyFile(source, partial);
      await rename(partial, destPath);
    } catch (error) {
      await rm(partial, { force: true });
      throw error;
    }
  }

  async list(prefix: string): Promise<Array<{ key: string; size: number; lastModified: string }>> {
    const segments = splitKeySegments(prefix, 'object key prefix', true);
    const direct = prefix.endsWith('/') ? segments : segments.slice(0, -1);
    const scanDirectory = resolve(this.#root, ...direct);
    const found: Array<{ key: string; size: number; lastModified: string }> = [];
    await this.#walkFiles(scanDirectory, async (full) => {
      const key = relative(this.#root, full).split(sep).join('/');
      if (!key.startsWith(prefix)) return;
      const info = await stat(full);
      found.push({ key, size: info.size, lastModified: info.mtime.toISOString() });
    });
    found.sort((left, right) => left.key.localeCompare(right.key));
    return found;
  }

  async delete(key: string): Promise<void> {
    await rm(this.#pathFor(key), { force: true });
  }

  async health(): Promise<{ ok: boolean; message?: string }> {
    try {
      await access(this.#root, constants.W_OK);
      return { ok: true };
    } catch (error) {
      return { ok: false, message: String(error) };
    }
  }

  async getUsageBytes(): Promise<number> {
    let total = 0;
    await this.#walkFiles(this.#root, async (full) => {
      const info = await stat(full);
      total += info.size;
    });
    return total;
  }
}

/**
 * Built-in registrations for the `memory` and `file` schemes. Without an
 * injected registry the composition root uses these so declared `file://`
 * tiers and memory tiers resolve out of the box; other schemes stay
 * fail-closed with `E_NO_BACKEND` until an extension contributes them.
 */
export function createBuiltinObjectStoreRegistrations(
  options: BuiltinObjectStoreOptions = {},
): ObjectStoreBackendRegistration[] {
  const fileBackend =
    options.fileRoot === undefined
      ? new FileObjectStoreBackend()
      : new FileObjectStoreBackend({ root: options.fileRoot });
  return [
    {
      name: BUILTIN_MEMORY_BACKEND_NAME,
      package: BUILTIN_OBJECT_STORE_PACKAGE,
      schemes: ['memory'],
      priority: BUILTIN_OBJECT_STORE_PRIORITY,
      configEpoch: BUILTIN_OBJECT_STORE_CONFIG_EPOCH,
      globalEpoch: BUILTIN_OBJECT_STORE_GLOBAL_EPOCH,
      backend: new InMemoryStorageBackend(),
    },
    {
      name: BUILTIN_FILE_BACKEND_NAME,
      package: BUILTIN_OBJECT_STORE_PACKAGE,
      schemes: ['file'],
      priority: BUILTIN_OBJECT_STORE_PRIORITY,
      configEpoch: BUILTIN_OBJECT_STORE_CONFIG_EPOCH,
      globalEpoch: BUILTIN_OBJECT_STORE_GLOBAL_EPOCH,
      backend: fileBackend,
    },
  ];
}

/** Registry preloaded with the built-in `memory` and `file` backends. */
export function createDefaultObjectStoreRegistry(
  options: BuiltinObjectStoreOptions = {},
): ObjectStoreRegistry {
  return new ObjectStoreRegistry(createBuiltinObjectStoreRegistrations(options));
}

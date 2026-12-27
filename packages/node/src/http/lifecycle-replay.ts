/**
 * Offline rehydration of checkpointed extension installations.
 *
 * The upstream lifecycle manager keeps installed versions in process memory,
 * so a restart that only restores snapshot records cannot start an extension
 * again without touching the registry. `ExtensionReplayDownloader` sits in
 * front of the configured downloader: while a replay is running it resolves a
 * package from the lifecycle root (`<root>/<slot>/<version>`) with the same
 * manifest, entry and containment checks the default downloader applies, and
 * refuses to reach the network. Outside a replay every call passes through to
 * the configured downloader unchanged.
 *
 * A missing directory, unreadable manifest, mismatched version or entry that
 * escapes the package raises `ExtensionDownloadError`; the surface records
 * that failure and keeps the restored snapshot instead of guessing a state.
 */
import { readFile, rm, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import {
  ExtensionDownloadError,
  type DownloadedExtension,
  type ExtensionDownloader,
  type ExtensionDownloadOptions,
  type ExtensionPackageRef,
} from '@agentix-e/db-node/extension';

function requireSegment(value: string, label: string): string {
  if (
    value.length === 0 ||
    value === '.' ||
    value === '..' ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('\0')
  ) {
    throw new ExtensionDownloadError(
      'E_EXTENSION_PATH_UNSAFE',
      `the ${label} "${value}" cannot be used as one directory name`,
    );
  }
  return value;
}

function entryField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Resolve one installed version from the lifecycle root without network I/O.
 *
 * The directory must exist, carry a readable `package.json` whose `version`
 * matches the requested version (and whose `name` matches an explicit package
 * name), declare an entry through `ref.entry` or the manifest `module`/`main`
 * fields, and keep that entry a file inside the package directory.
 */
export async function inspectInstalledExtension(
  rootDirectory: string,
  ref: ExtensionPackageRef,
): Promise<DownloadedExtension> {
  const slotSegment = requireSegment(ref.slotId, 'slot');
  const versionSegment = requireSegment(ref.version, 'version');
  const directory = join(rootDirectory, slotSegment, versionSegment);
  let info;
  try {
    info = await stat(directory);
  } catch (cause) {
    throw new ExtensionDownloadError(
      'E_EXTENSION_PACKAGE_NOT_FOUND',
      `installed extension "${ref.slotId}@${ref.version}" is missing at "${directory}"`,
      { cause },
    );
  }
  if (!info.isDirectory()) {
    throw new ExtensionDownloadError(
      'E_EXTENSION_PACKAGE_NOT_FOUND',
      `installed extension "${ref.slotId}@${ref.version}" at "${directory}" is not a directory`,
    );
  }
  let manifestText: string;
  try {
    manifestText = (await readFile(join(directory, 'package.json'))).toString();
  } catch (cause) {
    throw new ExtensionDownloadError(
      'E_EXTENSION_MANIFEST_INVALID',
      `installed extension "${ref.slotId}@${ref.version}" ships no readable package.json`,
      { cause },
    );
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestText) as unknown;
  } catch (cause) {
    throw new ExtensionDownloadError(
      'E_EXTENSION_MANIFEST_INVALID',
      `the package.json of "${ref.slotId}@${ref.version}" is not JSON`,
      { cause },
    );
  }
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    throw new ExtensionDownloadError(
      'E_EXTENSION_MANIFEST_INVALID',
      `the package.json of "${ref.slotId}@${ref.version}" is not an object`,
    );
  }
  const fields = manifest as Record<string, unknown>;
  const packageName = fields['name'];
  if (typeof packageName !== 'string' || packageName.length === 0) {
    throw new ExtensionDownloadError(
      'E_EXTENSION_MANIFEST_INVALID',
      `the package.json of "${ref.slotId}@${ref.version}" declares no package name`,
    );
  }
  if (ref.packageName !== undefined && ref.packageName !== packageName) {
    throw new ExtensionDownloadError(
      'E_EXTENSION_PACKAGE_MISMATCH',
      `the installed package for "${ref.slotId}@${ref.version}" declares "${packageName}" instead of "${ref.packageName}"`,
    );
  }
  if (fields['version'] !== ref.version) {
    throw new ExtensionDownloadError(
      'E_EXTENSION_PACKAGE_MISMATCH',
      `the installed package for "${ref.slotId}@${ref.version}" declares version "${String(fields['version'])}"`,
    );
  }
  const declared = ref.entry ?? entryField(fields['module']) ?? entryField(fields['main']);
  if (declared === undefined) {
    throw new ExtensionDownloadError(
      'E_EXTENSION_ENTRY_MISSING',
      `"${packageName}@${ref.version}" declares no entry point; pass entry or set module/main`,
    );
  }
  const root = resolve(directory);
  const rootPrefix = `${root}${sep}`;
  const entryAbsolute = resolve(root, declared);
  if (!entryAbsolute.startsWith(rootPrefix)) {
    throw new ExtensionDownloadError(
      'E_EXTENSION_ENTRY_OUTSIDE',
      `the entry "${declared}" of "${packageName}@${ref.version}" resolves outside the package`,
    );
  }
  try {
    const entryInfo = await stat(entryAbsolute);
    if (!entryInfo.isFile()) throw new Error('the entry is not a file');
  } catch (cause) {
    throw new ExtensionDownloadError(
      'E_EXTENSION_ENTRY_MISSING',
      `the entry "${declared}" of "${packageName}@${ref.version}" does not exist`,
      { cause },
    );
  }
  return {
    slotId: ref.slotId,
    version: ref.version,
    packageName,
    directory,
    entry: entryAbsolute,
  };
}

/**
 * Downloader adapter that resolves packages locally while a replay is active
 * and delegates to the configured downloader at every other moment.
 */
export class ExtensionReplayDownloader implements ExtensionDownloader {
  readonly #base: ExtensionDownloader;
  #replaying = false;

  constructor(base: ExtensionDownloader) {
    this.#base = base;
  }

  /** Whether a replay window is currently resolving packages offline. */
  get replaying(): boolean {
    return this.#replaying;
  }

  /**
   * Run `action` with local-only resolution enabled. Replays never overlap: a
   * nested call is refused rather than silently switching the inner window.
   */
  async replay<T>(action: () => Promise<T>): Promise<T> {
    if (this.#replaying) {
      throw new ExtensionDownloadError(
        'E_EXTENSION_PACKAGE_MISMATCH',
        'an extension replay is already in progress',
      );
    }
    this.#replaying = true;
    try {
      return await action();
    } finally {
      this.#replaying = false;
    }
  }

  download(
    ref: ExtensionPackageRef,
    options: ExtensionDownloadOptions,
  ): Promise<DownloadedExtension> {
    if (this.#replaying) return inspectInstalledExtension(options.rootDirectory, ref);
    return this.#base.download(ref, options);
  }

  remove(directory: string): Promise<void> {
    const remove = this.#base.remove;
    if (remove === undefined) return rm(directory, { recursive: true, force: true });
    return remove.call(this.#base, directory);
  }
}

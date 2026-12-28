import type { IStorageBackend } from '@agentix-e/db-node/backup';
import { NovaError } from '../errors.ts';

/** Tier identifiers declared by the storage placement contract. */
export const STORAGE_TIER_IDS = Object.freeze(['hot', 'warm', 'cold', 'archive'] as const);

/** Placement tier a location belongs to. */
export type StorageTierId = (typeof STORAGE_TIER_IDS)[number];

/** Schemes implemented by NovaDB itself. */
export const OBJECT_STORE_BUILTIN_SCHEMES = Object.freeze([
  's3',
  'gs',
  'azure',
  'file',
  'memory',
] as const);

/** One built-in object store scheme. */
export type ObjectStoreBuiltinScheme = (typeof OBJECT_STORE_BUILTIN_SCHEMES)[number];

/** Upper bound on backends in one registry; keeps listings bounded. */
export const MAX_OBJECT_STORE_BACKENDS = 64;

/** Upper bound on schemes one backend may claim. */
export const MAX_OBJECT_STORE_BACKEND_SCHEMES = 16;

/** Longest accepted declarative location string. */
export const MAX_OBJECT_STORE_LOCATION_LENGTH = 2048;

/** Longest accepted normalized object prefix. */
export const MAX_OBJECT_STORE_PREFIX_LENGTH = 1024;

/** Upper bound on query pairs in one location. */
export const MAX_OBJECT_STORE_LOCATION_QUERY_KEYS = 32;

/**
 * Declarative object store location parsed into a serializable value.
 *
 * `bucket` is `null` only for the `file` scheme, whose authority must be
 * empty. `query` keys are sorted so two equal locations serialize identically.
 */
export interface ObjectStoreLocation {
  readonly scheme: string;
  readonly bucket: string | null;
  readonly prefix: string;
  readonly region: string | null;
  readonly query: Readonly<Record<string, string>>;
}

/** A backend registered with the object store registry. */
export interface ObjectStoreBackendRegistration {
  /** Routing identifier returned by resolution. */
  readonly name: string;
  /** Package that contributes the backend; the resolution audit key. */
  readonly package: string;
  /** Canonical scheme names this backend serves. */
  readonly schemes: readonly string[];
  /** Higher priority wins before epochs are consulted. */
  readonly priority: number;
  /** Per-configuration epoch, consulted after priority. */
  readonly configEpoch: number;
  /** Global epoch, consulted after the configuration epoch. */
  readonly globalEpoch: number;
  /** Six-method storage backend carrying the actual bytes. */
  readonly backend: IStorageBackend;
}

/** Backend descriptor exposed by listings and resolution candidates. */
export interface ObjectStoreBackendSummary {
  readonly name: string;
  readonly package: string;
  readonly schemes: readonly string[];
  readonly priority: number;
  readonly configEpoch: number;
  readonly globalEpoch: number;
  /** Name reported by the injected backend implementation. */
  readonly backendName: string;
}

/** Decisive rule that picked the selected backend. */
export type ObjectStoreResolutionReason =
  | 'only-candidate'
  | 'priority'
  | 'configEpoch'
  | 'globalEpoch';

/** Deterministic backend decision for one tier and location. */
export interface ObjectStoreResolution {
  readonly selected: string;
  readonly reason: ObjectStoreResolutionReason;
  readonly candidates: readonly ObjectStoreBackendSummary[];
}

/** Resolution paired with the six-method backend it selected. */
export interface ObjectStoreResolvedTarget {
  readonly resolution: ObjectStoreResolution;
  readonly backend: IStorageBackend;
}

/** Request accepted by `ObjectStoreRegistry.resolve`. */
export interface ObjectStoreResolveRequest {
  readonly tier: StorageTierId;
  readonly location: string;
}

/**
 * Per-tier arbitration inputs. Entries override the registration values of
 * every backend contributed by the matching package for one resolution.
 */
export interface StorageTierBackendPriority {
  readonly package: string;
  readonly priority: number;
  readonly configEpoch: number;
  readonly globalEpoch: number;
}

/** Upper bound on per-tier backend priority overrides. */
export const MAX_STORAGE_TIER_BACKEND_PRIORITIES = MAX_OBJECT_STORE_BACKENDS;

const BACKEND_PRIORITY_KEYS = new Set(['package', 'priority', 'configEpoch', 'globalEpoch']);

const SCHEME_PATTERN = /^[A-Za-z][A-Za-z0-9-]*$/;
const CUSTOM_SCHEME_PATTERN = /^x-[a-z0-9][a-z0-9-]*$/;
const BUCKET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const BACKEND_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
const PACKAGE_PATTERN = /^\S{1,256}$/;
const QUERY_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function malformed(detail: string): never {
  throw new NovaError('E_LOCATION_MALFORMED', detail);
}

function invalid(detail: string): never {
  throw new NovaError('E_VALIDATION_FAILED', detail);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBuiltinScheme(scheme: string): boolean {
  return (OBJECT_STORE_BUILTIN_SCHEMES as readonly string[]).includes(scheme);
}

/** Report whether a value is a well-formed object store backend identifier. */
export function isObjectStoreBackendName(value: unknown): value is string {
  return typeof value === 'string' && BACKEND_NAME_PATTERN.test(value);
}

function compareBackendNames(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  for (let index = 0; index < limit; index += 1) {
    const difference = left.charCodeAt(index) - right.charCodeAt(index);
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
}

/**
 * Report whether a canonical lower-case scheme is built in or a registered
 * extension scheme of the `x-` form.
 */
export function isObjectStoreScheme(value: string): boolean {
  return isBuiltinScheme(value) || CUSTOM_SCHEME_PATTERN.test(value);
}

function parsePrefixSegments(rawPath: string): readonly string[] {
  const body = rawPath.slice(1);
  if (body.length === 0) return Object.freeze([]);
  const segments: string[] = [];
  for (const rawSegment of body.split('/')) {
    if (rawSegment.length === 0) return malformed('location path must not contain empty segments');
    if (rawSegment === '.' || rawSegment === '..') {
      return malformed('location path must not contain traversal segments');
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      return malformed('location path contains malformed percent-encoding');
    }
    if (
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      CONTROL_CHARACTERS.test(decoded)
    ) {
      return malformed('location path segment is not valid');
    }
    segments.push(decoded);
  }
  return Object.freeze(segments);
}

function parseLocationQuery(rawQuery: string): Readonly<Record<string, string>> {
  if (rawQuery.length === 0) return malformed('location query must not be empty');
  const seen = new Map<string, string>();
  for (const [key, value] of new URLSearchParams(rawQuery)) {
    if (!QUERY_KEY_PATTERN.test(key)) {
      malformed(`location query key ${JSON.stringify(key)} is not valid`);
    }
    if (seen.has(key)) malformed(`location query key ${key} is repeated`);
    if (CONTROL_CHARACTERS.test(value)) malformed('location query value contains control characters');
    seen.set(key, value);
  }
  if (seen.size > MAX_OBJECT_STORE_LOCATION_QUERY_KEYS) {
    malformed('location query has too many keys');
  }
  const sorted: Record<string, string> = {};
  for (const key of [...seen.keys()].sort()) sorted[key] = seen.get(key)!;
  return Object.freeze(sorted);
}

/**
 * Parse a declarative location such as `s3://bucket/prefix?region=us-east-1`
 * or `file:///var/lib/novadb/hot` into a serializable pure value.
 */
export function parseObjectStoreLocation(
  value: unknown,
  path = 'location',
): ObjectStoreLocation {
  if (typeof value !== 'string') return malformed(`${path} must be a string`);
  if (value.length === 0 || value.length > MAX_OBJECT_STORE_LOCATION_LENGTH) {
    malformed(`${path} length is out of range`);
  }
  if (CONTROL_CHARACTERS.test(value)) malformed(`${path} contains control characters`);
  const separator = value.indexOf('://');
  if (separator <= 0) malformed(`${path} must have the form <scheme>://<bucket>/<prefix>`);
  const rawScheme = value.slice(0, separator);
  if (!SCHEME_PATTERN.test(rawScheme)) malformed(`${path} scheme is malformed`);
  const scheme = rawScheme.toLowerCase();
  if (!isObjectStoreScheme(scheme)) {
    throw new NovaError('E_SCHEME_UNKNOWN', `${path} scheme ${rawScheme} is not supported`);
  }
  const rest = value.slice(separator + 3);
  if (rest.includes('#')) malformed(`${path} must not include a fragment`);
  const queryIndex = rest.indexOf('?');
  const head = queryIndex === -1 ? rest : rest.slice(0, queryIndex);
  const rawQuery = queryIndex === -1 ? null : rest.slice(queryIndex + 1);
  const slashIndex = head.indexOf('/');
  const authority = slashIndex === -1 ? head : head.slice(0, slashIndex);
  const rawPath = slashIndex === -1 ? '' : head.slice(slashIndex);
  let bucket: string | null = null;
  let prefix = '';
  if (scheme === 'file') {
    if (authority.length > 0) malformed(`${path} file locations must not include a host`);
    if (rawPath.length === 0) malformed(`${path} file locations require an absolute path`);
    const segments = parsePrefixSegments(rawPath);
    if (segments.length === 0) malformed(`${path} file locations require a non-empty path`);
    prefix = segments.join('/');
  } else {
    if (authority.length === 0) {
      throw new NovaError('E_BUCKET_REQUIRED', `${path} requires a bucket`);
    }
    if (!BUCKET_PATTERN.test(authority)) malformed(`${path} bucket is malformed`);
    bucket = authority;
    if (rawPath.length > 0) prefix = parsePrefixSegments(rawPath).join('/');
  }
  if (prefix.length > MAX_OBJECT_STORE_PREFIX_LENGTH) malformed(`${path} prefix is too long`);
  const query: Readonly<Record<string, string>> =
    rawQuery === null ? Object.freeze({}) : parseLocationQuery(rawQuery);
  const region = Object.prototype.hasOwnProperty.call(query, 'region') ? query['region']! : null;
  return Object.freeze({ scheme, bucket, prefix, region, query });
}

function requireNonNegativeInteger(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    invalid(`${path} must be a non-negative safe integer`);
  }
  return value;
}

/**
 * Validate per-tier arbitration inputs. Each entry names one contributing
 * package and the three ranking values applied to its backends for the tier.
 */
export function validateStorageTierBackendPriority(
  value: unknown,
  path = 'backendPriority',
): readonly StorageTierBackendPriority[] {
  if (!Array.isArray(value)) invalid(`${path} must be an array`);
  if (value.length > MAX_STORAGE_TIER_BACKEND_PRIORITIES) {
    invalid(`${path} declares too many entries`);
  }
  const seen = new Set<string>();
  const entries: StorageTierBackendPriority[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    if (!isRecord(entry)) invalid(`${path}[${index}] must be an object`);
    for (const key of Object.keys(entry)) {
      if (!BACKEND_PRIORITY_KEYS.has(key)) {
        invalid(`${path}[${index}].${key} is not a known field`);
      }
    }
    const packageName = entry['package'];
    if (typeof packageName !== 'string' || !PACKAGE_PATTERN.test(packageName)) {
      invalid(`${path}[${index}].package is malformed`);
    }
    if (seen.has(packageName)) invalid(`${path}[${index}].package ${packageName} is repeated`);
    seen.add(packageName);
    entries.push(
      Object.freeze({
        package: packageName,
        priority: requireNonNegativeInteger(entry['priority'], `${path}[${index}].priority`),
        configEpoch: requireNonNegativeInteger(entry['configEpoch'], `${path}[${index}].configEpoch`),
        globalEpoch: requireNonNegativeInteger(entry['globalEpoch'], `${path}[${index}].globalEpoch`),
      }),
    );
  }
  return Object.freeze(entries);
}

function applyBackendPriority(
  summary: ObjectStoreBackendSummary,
  override: StorageTierBackendPriority | undefined,
): ObjectStoreBackendSummary {
  if (override === undefined) return summary;
  return Object.freeze({
    name: summary.name,
    package: summary.package,
    schemes: summary.schemes,
    priority: override.priority,
    configEpoch: override.configEpoch,
    globalEpoch: override.globalEpoch,
    backendName: summary.backendName,
  });
}

function validateRegistration(registration: unknown): {
  readonly summary: ObjectStoreBackendSummary;
  readonly backend: IStorageBackend;
} {
  if (!isRecord(registration)) invalid('object store registration must be an object');
  const name = registration['name'];
  if (!isObjectStoreBackendName(name)) {
    invalid('object store backend name is malformed');
  }
  const packageName = registration['package'];
  if (typeof packageName !== 'string' || !PACKAGE_PATTERN.test(packageName)) {
    invalid('object store backend package is malformed');
  }
  const rawSchemes = registration['schemes'];
  if (!Array.isArray(rawSchemes) || rawSchemes.length === 0) {
    invalid('object store backend schemes must be a non-empty array');
  }
  if (rawSchemes.length > MAX_OBJECT_STORE_BACKEND_SCHEMES) {
    invalid('object store backend claims too many schemes');
  }
  const schemeSet = new Set<string>();
  for (const rawScheme of rawSchemes) {
    if (typeof rawScheme !== 'string') invalid('object store backend scheme must be a string');
    const scheme = rawScheme.toLowerCase();
    if (!SCHEME_PATTERN.test(scheme) || !isObjectStoreScheme(scheme)) {
      throw new NovaError('E_SCHEME_UNKNOWN', `object store scheme ${rawScheme} is not supported`);
    }
    if (schemeSet.has(scheme)) invalid(`object store scheme ${scheme} is repeated`);
    schemeSet.add(scheme);
  }
  const priority = requireNonNegativeInteger(registration['priority'], 'priority');
  const configEpoch = requireNonNegativeInteger(registration['configEpoch'], 'configEpoch');
  const globalEpoch = requireNonNegativeInteger(registration['globalEpoch'], 'globalEpoch');
  const backend = registration['backend'];
  if (!isRecord(backend)) invalid('object store backend must be a six-method implementation');
  if (typeof backend['name'] !== 'string' || backend['name'].length === 0) {
    invalid('object store backend name property must be a non-empty string');
  }
  for (const method of ['upload', 'download', 'list', 'delete', 'health', 'getUsageBytes']) {
    if (typeof backend[method] !== 'function') {
      invalid(`object store backend is missing method ${method}`);
    }
  }
  const schemes = Object.freeze([...schemeSet].sort());
  const summary: ObjectStoreBackendSummary = Object.freeze({
    name,
    package: packageName,
    schemes,
    priority,
    configEpoch,
    globalEpoch,
    backendName: backend['name'],
  });
  return { summary, backend: backend as unknown as IStorageBackend };
}

/**
 * Registry and deterministic arbitrator for pluggable object store backends.
 *
 * Registrations are accepted until the first resolution, which freezes the
 * registry so a resolution can never depend on registration order. Resolution
 * ranks candidates by priority, then configuration epoch, then global epoch;
 * an exact three-field tie is refused with `E_TIE_BROKEN`.
 */
export class ObjectStoreRegistry {
  readonly #backends = new Map<string, { readonly summary: ObjectStoreBackendSummary; readonly backend: IStorageBackend }>();
  #frozen = false;

  constructor(registrations: readonly ObjectStoreBackendRegistration[] = []) {
    if (!Array.isArray(registrations)) invalid('object store registrations must be an array');
    for (const registration of registrations) this.register(registration);
  }

  /** Whether registration is closed. */
  get frozen(): boolean {
    return this.#frozen;
  }

  /** Register one backend; refused with `E_REGISTRY_FROZEN` once frozen. */
  register(registration: ObjectStoreBackendRegistration): void {
    if (this.#frozen) {
      throw new NovaError(
        'E_REGISTRY_FROZEN',
        'object store registry is frozen after the first resolution',
      );
    }
    const validated = validateRegistration(registration);
    if (this.#backends.has(validated.summary.name)) {
      throw new NovaError(
        'E_DUPLICATE_BACKEND',
        `object store backend ${validated.summary.name} is already registered`,
      );
    }
    if (this.#backends.size >= MAX_OBJECT_STORE_BACKENDS) {
      invalid('object store registry is full');
    }
    this.#backends.set(validated.summary.name, validated);
  }

  /** Freeze the registry explicitly; registering afterwards is refused. */
  freeze(): void {
    this.#frozen = true;
  }

  /** Registered backend descriptors sorted by name. */
  list(): readonly ObjectStoreBackendSummary[] {
    return Object.freeze(
      [...this.#backends.values()]
        .map((entry) => entry.summary)
        .sort((left, right) => compareBackendNames(left.name, right.name)),
    );
  }

  /** Backend implementation registered under a routing name, or `null`. */
  backend(name: string): IStorageBackend | null {
    return this.#backends.get(name)?.backend ?? null;
  }

  /**
   * Resolve the backend for a tier and declarative location. The first call
   * freezes the registry before any validation so a failed resolution cannot be
   * followed by a registration that changes its meaning. Optional per-tier
   * `backendPriority` entries replace the matching package's registration
   * values before ranking; backends from unlisted packages keep their own.
   */
  resolve(
    request: ObjectStoreResolveRequest,
    backendPriority: readonly StorageTierBackendPriority[] = [],
  ): ObjectStoreResolution {
    this.#frozen = true;
    if (!isRecord(request)) invalid('object store resolve request must be an object');
    const tier = request['tier'];
    if (typeof tier !== 'string' || !(STORAGE_TIER_IDS as readonly string[]).includes(tier)) {
      invalid(`tier must be one of ${STORAGE_TIER_IDS.join(', ')}`);
    }
    const location = parseObjectStoreLocation(request['location']);
    const overrides = validateStorageTierBackendPriority(backendPriority);
    const byPackage = new Map(overrides.map((entry) => [entry.package, entry] as const));
    const candidates = [...this.#backends.values()]
      .map((entry) => applyBackendPriority(entry.summary, byPackage.get(entry.summary.package)))
      .filter((summary) => summary.schemes.includes(location.scheme))
      .sort((left, right) => {
        if (left.priority !== right.priority) return right.priority - left.priority;
        if (left.configEpoch !== right.configEpoch) return right.configEpoch - left.configEpoch;
        if (left.globalEpoch !== right.globalEpoch) return right.globalEpoch - left.globalEpoch;
        return compareBackendNames(left.name, right.name);
      });
    const first = candidates[0];
    if (first === undefined) {
      throw new NovaError(
        'E_NO_BACKEND',
        `no object store backend supports scheme ${location.scheme}`,
        { tier, scheme: location.scheme },
      );
    }
    const second = candidates[1];
    if (second === undefined) {
      return Object.freeze({
        selected: first.name,
        reason: 'only-candidate' as const,
        candidates: Object.freeze(candidates),
      });
    }
    let reason: ObjectStoreResolutionReason;
    if (first.priority !== second.priority) reason = 'priority';
    else if (first.configEpoch !== second.configEpoch) reason = 'configEpoch';
    else if (first.globalEpoch !== second.globalEpoch) reason = 'globalEpoch';
    else {
      throw new NovaError(
        'E_TIE_BROKEN',
        `object store backends ${first.name} and ${second.name} are tied on priority, configEpoch and globalEpoch`,
        { tier, scheme: location.scheme, candidates: [first.name, second.name] },
      );
    }
    return Object.freeze({ selected: first.name, reason, candidates: Object.freeze(candidates) });
  }

  /**
   * Resolve the backend for a tier and declarative location and return the
   * selected six-method implementation alongside the decision. Selection is
   * exactly `resolve`; the implementation lookup cannot miss because the
   * registry freezes before ranking.
   */
  resolveTarget(
    request: ObjectStoreResolveRequest,
    backendPriority: readonly StorageTierBackendPriority[] = [],
  ): ObjectStoreResolvedTarget {
    const resolution = this.resolve(request, backendPriority);
    const backend = this.#backends.get(resolution.selected)!.backend;
    return Object.freeze({ resolution, backend });
  }
}

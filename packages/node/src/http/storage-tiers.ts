import { availableParallelism as hostParallelism } from 'node:os';
import { NovaError } from '../errors.ts';
import {
  STORAGE_TIER_IDS,
  parseObjectStoreLocation,
  validateStorageTierBackendPriority,
  type ObjectStoreLocation,
  type ObjectStoreRegistry,
  type StorageTierBackendPriority,
  type StorageTierId,
} from './storage-registry.ts';

/** Lower bound of the archive pool object store request budget. */
export const MIN_OBJECT_STORE_REQUEST_BUDGET = 1;

/** Upper bound of an explicitly configured object store request budget. */
export const MAX_OBJECT_STORE_REQUEST_BUDGET = 1024;

/** Cap applied to a request budget derived from host parallelism. */
export const MAX_DERIVED_OBJECT_STORE_REQUEST_BUDGET = 16;

/** Built-in local locations used when `storage.tiers` is omitted. */
export const DEFAULT_STORAGE_TIER_LOCATIONS: Readonly<Record<StorageTierId, string>> = Object.freeze({
  hot: 'file:///var/lib/novadb/hot',
  warm: 'file:///var/lib/novadb/warm',
  cold: 'file:///var/lib/novadb/cold',
  archive: 'file:///var/lib/novadb/archive',
});

/** One storage tier as declared under `storage.tiers[]`. */
export interface StorageTierDeclaration {
  readonly tier: StorageTierId;
  readonly location: string;
  readonly backendPriority?: readonly StorageTierBackendPriority[];
  readonly objectStoreRequestBudget?: number;
}

/** Validated storage tier with parsed location and effective budget. */
export interface StorageTierDescriptor {
  readonly tier: StorageTierId;
  readonly location: string;
  readonly parsed: ObjectStoreLocation;
  readonly backendPriority: readonly StorageTierBackendPriority[];
  readonly objectStoreRequestBudget: number;
}

/** Resolved tier entry returned by `GET /admin/storage/tiers`. */
export interface StorageTierStatus {
  readonly tier: StorageTierId;
  readonly location: string;
  readonly backendId: string;
  readonly priority: number;
}

const TIER_DECLARATION_KEYS = new Set([
  'tier',
  'location',
  'backendPriority',
  'objectStoreRequestBudget',
]);

function invalid(detail: string): never {
  throw new NovaError('E_VALIDATION_FAILED', detail);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Derive the default archive pool request budget from the host's available
 * parallelism: half the parallelism, clamped to the derived range.
 */
export function deriveObjectStoreRequestBudget(parallelism: number = hostParallelism()): number {
  if (typeof parallelism !== 'number' || !Number.isSafeInteger(parallelism) || parallelism < 1) {
    invalid('available parallelism must be a positive safe integer');
  }
  const derived = Math.floor(parallelism / 2);
  if (derived < MIN_OBJECT_STORE_REQUEST_BUDGET) return MIN_OBJECT_STORE_REQUEST_BUDGET;
  if (derived > MAX_DERIVED_OBJECT_STORE_REQUEST_BUDGET) {
    return MAX_DERIVED_OBJECT_STORE_REQUEST_BUDGET;
  }
  return derived;
}

function validateBudget(value: unknown): number {
  if (value === undefined) return deriveObjectStoreRequestBudget();
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < MIN_OBJECT_STORE_REQUEST_BUDGET ||
    value > MAX_OBJECT_STORE_REQUEST_BUDGET
  ) {
    invalid(
      `objectStoreRequestBudget must be an integer in [${MIN_OBJECT_STORE_REQUEST_BUDGET}, ${MAX_OBJECT_STORE_REQUEST_BUDGET}]`,
    );
  }
  return value;
}

function validateDeclaration(declaration: unknown): StorageTierDescriptor {
  if (!isRecord(declaration)) invalid('storage tier declaration must be an object');
  for (const key of Object.keys(declaration)) {
    if (!TIER_DECLARATION_KEYS.has(key)) {
      invalid(`storage tier field ${key} is not known`);
    }
  }
  const tier = declaration['tier'];
  if (typeof tier !== 'string' || !(STORAGE_TIER_IDS as readonly string[]).includes(tier)) {
    invalid(`tier must be one of ${STORAGE_TIER_IDS.join(', ')}`);
  }
  const location = declaration['location'];
  const parsed = parseObjectStoreLocation(location, 'location');
  const backendPriority =
    declaration['backendPriority'] === undefined
      ? Object.freeze([])
      : validateStorageTierBackendPriority(declaration['backendPriority']);
  const objectStoreRequestBudget = validateBudget(declaration['objectStoreRequestBudget']);
  return Object.freeze({
    tier: tier as StorageTierId,
    location: location as string,
    parsed,
    backendPriority,
    objectStoreRequestBudget,
  });
}

/**
 * Catalog of declared storage tiers. Omitting declarations yields the four
 * built-in tiers pointing at local `file://` locations; explicit declarations
 * replace the defaults and may cover any non-empty subset of the tiers.
 */
export class StorageTierCatalog {
  readonly #tiers = new Map<StorageTierId, StorageTierDescriptor>();

  constructor(declarations?: readonly StorageTierDeclaration[]) {
    if (declarations === undefined) {
      for (const tier of STORAGE_TIER_IDS) {
        this.#tiers.set(
          tier,
          validateDeclaration({ tier, location: DEFAULT_STORAGE_TIER_LOCATIONS[tier] }),
        );
      }
      return;
    }
    if (!Array.isArray(declarations)) invalid('storage tiers must be an array');
    if (declarations.length === 0) invalid('storage tiers must not be empty');
    if (declarations.length > STORAGE_TIER_IDS.length) {
      invalid('storage tiers declare more than the built-in tier count');
    }
    for (const declaration of declarations) {
      const descriptor = validateDeclaration(declaration);
      if (this.#tiers.has(descriptor.tier)) {
        invalid(`storage tier ${descriptor.tier} is declared more than once`);
      }
      this.#tiers.set(descriptor.tier, descriptor);
    }
  }

  /** Declared tiers in canonical `hot`, `warm`, `cold`, `archive` order. */
  list(): readonly StorageTierDescriptor[] {
    const entries: StorageTierDescriptor[] = [];
    for (const tier of STORAGE_TIER_IDS) {
      const descriptor = this.#tiers.get(tier);
      if (descriptor !== undefined) entries.push(descriptor);
    }
    return Object.freeze(entries);
  }

  /** One declared tier descriptor, or `null` when the tier is not declared. */
  tier(tier: StorageTierId): StorageTierDescriptor | null {
    return this.#tiers.get(tier) ?? null;
  }

  /**
   * Resolve every declared tier through the object store registry using each
   * tier's location and per-tier backend priority inputs. The first resolution
   * freezes the registry.
   */
  resolveAll(registry: ObjectStoreRegistry): readonly StorageTierStatus[] {
    const resolved: StorageTierStatus[] = [];
    for (const descriptor of this.list()) {
      const resolution = registry.resolve(
        { tier: descriptor.tier, location: descriptor.location },
        descriptor.backendPriority,
      );
      const selected = resolution.candidates[0]!;
      resolved.push(
        Object.freeze({
          tier: descriptor.tier,
          location: descriptor.location,
          backendId: resolution.selected,
          priority: selected.priority,
        }),
      );
    }
    return Object.freeze(resolved);
  }
}

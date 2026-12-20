import type {
  Envelope,
  EnvelopeChecks,
  EnvelopeExplain,
} from '@agentix-e/novadb-specs';

export interface EnvelopeOptions {
  readonly applied: number;
  readonly idempotentDuplicate?: boolean;
  readonly degraded?: boolean;
  readonly readBarrier?: string;
  readonly capabilities?: readonly string[];
  readonly projection?: string;
  readonly via?: string;
  readonly extraChecks?: Readonly<Record<string, unknown>>;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

/**
 * Build a frozen five-key envelope. The key set is fixed; checks and explain
 * never leak into the top level.
 */
export function envelope<T>(results: T, options: EnvelopeOptions): Envelope<T> {
  const baseChecks: EnvelopeChecks = {
    readBarrier: options.readBarrier ?? 'LOCAL_COMMIT',
    engineWriteDelta: 0,
    idempotentDuplicate: options.idempotentDuplicate ?? false,
    capabilities: options.capabilities ?? [],
  };
  const checks: EnvelopeChecks =
    options.extraChecks === undefined
      ? baseChecks
      : ({ ...baseChecks, ...options.extraChecks } as EnvelopeChecks);
  const explain: EnvelopeExplain = {
    projection: options.projection ?? 'native',
    via: options.via ?? 'node',
    watermark: options.applied,
  };
  return deepFreeze({
    results,
    applied: options.applied,
    degraded: options.degraded ?? false,
    checks,
    explain,
  });
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Deterministic JSON rendering with sorted object keys, used for digests. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : 1,
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/**
 * RFC 7386 JSON Merge Patch, used by conditional PATCH updates.
 * Returning undefined signals deletion of the member.
 */
export function mergePatch(target: unknown, patch: unknown): unknown {
  if (!isPlainObject(patch)) {
    return patch;
  }
  const base = isPlainObject(target) ? target : {};
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete out[key];
    } else {
      out[key] = mergePatch(out[key], value);
    }
  }
  return out;
}

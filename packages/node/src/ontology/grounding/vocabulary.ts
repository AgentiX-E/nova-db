import { NovaError } from '../../errors.ts';

/** Default upper bound on the number of mentions accepted by one ground call. */
export const DEFAULT_MAX_MENTIONS = 256;
/** Case-folding whitespace normalizer; deterministic and locale-free. */
const WHITESPACE_RUN = /\s+/g;
const MENTION_KEYS: ReadonlySet<string> = new Set(['surface', 'proposed']);
const IDENTITY_KEYS: ReadonlySet<string> = new Set(['id', 'label', 'aliases']);

/** One declared identity in the closed identifier set used for grounding. */
export interface DeclaredIdentity {
  readonly id: string;
  readonly label: string;
  readonly aliases: readonly string[];
}

/** A grounded mention linked to exactly one declared identity. */
export interface GroundedMention {
  readonly index: number;
  readonly surface: string;
  readonly id: string;
  readonly label: string;
  readonly via: 'proposed' | 'label' | 'alias';
}

/** Reason a mention was held rather than silently dropped or guessed. */
export type HeldReason =
  | 'unknown-identifier'
  | 'label-mismatch'
  | 'unknown-label'
  | 'ambiguous-label'
  | 'empty-surface'
  | 'not-a-mention';

/** A held mention with every deterministic candidate identifier. */
export interface HeldMention {
  readonly index: number;
  readonly surface: string;
  readonly reason: HeldReason;
  readonly detail: string;
  readonly candidates: readonly string[];
}

/** Closed-set grounding report; `fabricated` is always zero. */
export interface GroundingReport {
  readonly grounded: readonly GroundedMention[];
  readonly held: readonly HeldMention[];
  readonly fabricated: 0;
  readonly total: number;
}

function bad(message: string): never {
  throw new NovaError('E_ONTOLOGY_BAD_QUERY', message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) bad(`${label}.${key} is not a supported field`);
  }
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    bad(`${label} must be a non-empty string`);
  }
  return value;
}

function requireStringArray(value: unknown, label: string): readonly string[] {
  if (!Array.isArray(value)) bad(`${label} must be an array of strings`);
  return value.map((entry, index) => requireText(entry, `${label}[${index}]`));
}

/**
 * Normalize a surface form for label matching: trim, collapse whitespace runs
 * to a single space and lower-case without consulting a locale.
 */
export function normalizeSurface(surface: string): string {
  return surface.trim().replace(WHITESPACE_RUN, ' ').toLowerCase();
}

/**
 * Validate and freeze the closed identifier set. Duplicate identifiers make
 * the identity set ambiguous and are rejected rather than resolved by order.
 */
export function declareIds(raw: unknown): readonly DeclaredIdentity[] {
  if (!Array.isArray(raw)) bad('identities must be an array');
  const seen = new Set<string>();
  const identities: DeclaredIdentity[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    if (!isRecord(entry)) bad(`identities[${index}] must be an object`);
    rejectUnknownKeys(entry, IDENTITY_KEYS, `identities[${index}]`);
    const id = requireText(entry['id'], `identities[${index}].id`);
    const label = requireText(entry['label'], `identities[${index}].label`);
    const rawAliases = entry['aliases'];
    const aliases =
      rawAliases === undefined ? [] : requireStringArray(rawAliases, `identities[${index}].aliases`);
    if (seen.has(id)) bad(`identities[${index}].id ${id} is declared more than once`);
    seen.add(id);
    identities.push({ id, label, aliases });
  }
  return identities;
}

function addCandidate(index: Map<string, Set<string>>, key: string, id: string): void {
  if (key.length === 0) return;
  let bucket = index.get(key);
  if (bucket === undefined) {
    bucket = new Set<string>();
    index.set(key, bucket);
  }
  bucket.add(id);
}

function mentionSurface(mention: Record<string, unknown>): string | null {
  const surface = mention['surface'];
  return typeof surface === 'string' ? surface : null;
}

function groundOne(
  index: number,
  raw: unknown,
  byId: ReadonlyMap<string, DeclaredIdentity>,
  labelIndex: ReadonlyMap<string, Set<string>>,
  aliasIndex: ReadonlyMap<string, Set<string>>,
): GroundedMention | HeldMention {
  if (!isRecord(raw)) {
    return {
      index,
      surface: '',
      reason: 'not-a-mention',
      detail: 'mention must be an object with a string surface',
      candidates: [],
    };
  }
  rejectUnknownKeys(raw, MENTION_KEYS, `mentions[${index}]`);
  const surface = mentionSurface(raw);
  if (surface === null) {
    return {
      index,
      surface: '',
      reason: 'not-a-mention',
      detail: 'mention.surface must be a string',
      candidates: [],
    };
  }
  const normalized = normalizeSurface(surface);
  if (normalized.length === 0) {
    return {
      index,
      surface,
      reason: 'empty-surface',
      detail: 'surface is empty after normalization',
      candidates: [],
    };
  }
  const proposedRaw = raw['proposed'];
  if (proposedRaw !== undefined) {
    if (typeof proposedRaw !== 'string' || proposedRaw.length === 0) {
      bad(`mentions[${index}].proposed must be a non-empty string`);
    }
    const declared = byId.get(proposedRaw);
    if (declared === undefined) {
      return {
        index,
        surface,
        reason: 'unknown-identifier',
        detail: `proposed identifier ${proposedRaw} is not declared`,
        candidates: [],
      };
    }
    const labels = [declared.label, ...declared.aliases].map((candidate) => normalizeSurface(candidate));
    if (labels.includes(normalized)) {
      return { index, surface, id: declared.id, label: declared.label, via: 'proposed' };
    }
    return {
      index,
      surface,
      reason: 'label-mismatch',
      detail: `proposed identifier ${proposedRaw} has a different label`,
      candidates: [declared.id],
    };
  }
  const labelHits = labelIndex.get(normalized);
  const aliasHits = aliasIndex.get(normalized);
  const candidates = [...new Set([...(labelHits ?? []), ...(aliasHits ?? [])])].sort();
  if (candidates.length === 0) {
    return {
      index,
      surface,
      reason: 'unknown-label',
      detail: 'no declared identity carries this label or alias',
      candidates: [],
    };
  }
  if (candidates.length > 1) {
    return {
      index,
      surface,
      reason: 'ambiguous-label',
      detail: 'multiple declared identities share this label or alias',
      candidates,
    };
  }
  const id = candidates[0]!;
  const declared = byId.get(id)!;
  return {
    index,
    surface,
    id,
    label: declared.label,
    via: labelHits === undefined ? 'alias' : 'label',
  };
}

/**
 * Ground a batch of mentions against the closed identifier set. Ambiguous and
 * unknown mentions are held with their candidates; the report never fabricates
 * an identifier that is absent from the declared set.
 */
export function groundMentions(
  identities: readonly DeclaredIdentity[],
  mentions: unknown,
  options: { readonly maxMentions?: number } = {},
): GroundingReport {
  const maxMentions = options.maxMentions ?? DEFAULT_MAX_MENTIONS;
  if (!Number.isInteger(maxMentions) || maxMentions < 1) {
    bad('maxMentions must be a positive integer');
  }
  if (!Array.isArray(mentions)) bad('mentions must be an array');
  if (mentions.length > maxMentions) {
    bad(`mentions exceeds the limit of ${maxMentions} per request`);
  }
  const byId = new Map<string, DeclaredIdentity>();
  const labelIndex = new Map<string, Set<string>>();
  const aliasIndex = new Map<string, Set<string>>();
  for (const identity of identities) {
    byId.set(identity.id, identity);
    addCandidate(labelIndex, normalizeSurface(identity.label), identity.id);
    for (const alias of identity.aliases) addCandidate(aliasIndex, normalizeSurface(alias), identity.id);
  }
  const grounded: GroundedMention[] = [];
  const held: HeldMention[] = [];
  for (let index = 0; index < mentions.length; index += 1) {
    const result = groundOne(index, mentions[index], byId, labelIndex, aliasIndex);
    if ('reason' in result) held.push(result);
    else grounded.push(result);
  }
  return { grounded, held, fabricated: 0, total: mentions.length };
}

import type { LearningAxiom } from './axioms.ts';

/** One text observed while learning: a table cell string or a literal passage. */
export interface LearningSample {
  readonly table: string | null;
  readonly text: string;
}

/** Observed shape and content of one requested table that exists in the tenant. */
export interface LearnedTableSample {
  readonly name: string;
  readonly rowCount: number;
  /** Field names observed across sampled rows, with one entry per observing row. */
  readonly fields: readonly string[];
  /** String leaves observed in sampled rows, in deterministic scan order. */
  readonly texts: readonly string[];
}

/** Folding and ranking controls applied to term extraction. */
export interface TermFoldOptions {
  readonly sourceId: string;
  readonly stopwords: readonly string[];
  readonly minCount: number;
  readonly maxWords: number;
  readonly minCohesion: number;
  readonly limit: number;
}

/** Input for one deterministic candidate composition. */
export interface LearnComposeInput {
  readonly sourceId: string;
  readonly requestedTables: readonly string[];
  readonly tables: readonly LearnedTableSample[];
  readonly literalTexts: readonly string[];
  readonly options: Omit<TermFoldOptions, 'sourceId'>;
}

/** Deterministic composition output before digests or persistence. */
export interface LearnComposeResult {
  readonly axioms: readonly LearningAxiom[];
  readonly coverage: number;
  readonly missingTables: readonly string[];
}

const WORD_PATTERN = /[\p{L}\p{N}]+/gu;

/** Lower-case and split text into letter/digit tokens. */
export function tokeniseSurface(text: string): readonly string[] {
  return text.toLowerCase().match(WORD_PATTERN) ?? [];
}

/** Collect every string leaf of a JSON value in deterministic key order. */
export function collectStrings(value: unknown): readonly string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap((entry) => collectStrings(entry));
  if (isRecord(value)) {
    return Object.keys(value)
      .sort()
      .flatMap((key) => collectStrings(value[key]));
  }
  return [];
}

/** Collect top-level field names of a JSON object value; non-objects contribute none. */
export function collectFields(value: unknown): readonly string[] {
  return isRecord(value) ? Object.keys(value).sort() : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Build a deterministic learning IRI for the given source and kind segments. */
export function learningIri(
  sourceId: string,
  kind: 'class' | 'property' | 'term',
  segments: readonly string[],
): string {
  const tail = segments.map((segment) => encodeURIComponent(segment)).join(':');
  return `urn:novadb:learn:${encodeURIComponent(sourceId)}:${kind}:${tail}`;
}

interface GramBucket {
  count: number;
  readonly tables: Set<string>;
}

interface CandidateGram {
  readonly words: readonly string[];
  readonly label: string;
  readonly count: number;
  readonly tables: readonly string[];
}

function containsSequence(longer: readonly string[], shorter: readonly string[]): boolean {
  for (let start = 0; start <= longer.length - shorter.length; start += 1) {
    let matched = true;
    for (let offset = 0; offset < shorter.length; offset += 1) {
      if (longer[start + offset] !== shorter[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

/**
 * Extract ranked term axioms from text samples by deterministic n-gram
 * folding: n-grams up to `maxWords` are counted, filtered by `minCount` and
 * `minCohesion` (n-gram count over its rarest token), folded into any longer
 * gram with the same count, and ranked by count then label. Zero model calls
 * are involved.
 */
export function extractTermAxioms(
  samples: readonly LearningSample[],
  options: TermFoldOptions,
): readonly LearningAxiom[] {
  const stopwords = new Set(options.stopwords.map((word) => word.toLowerCase()));
  const counts = new Map<string, GramBucket>();
  const unigramCounts = new Map<string, number>();
  const addGram = (label: string, table: string | null): void => {
    const bucket = counts.get(label);
    if (bucket === undefined) {
      counts.set(label, { count: 1, tables: new Set(table === null ? [] : [table]) });
    } else {
      bucket.count += 1;
      if (table !== null) bucket.tables.add(table);
    }
  };
  for (const sample of samples) {
    const tokens = tokeniseSurface(sample.text).filter((token) => !stopwords.has(token));
    for (const token of tokens) unigramCounts.set(token, (unigramCounts.get(token) ?? 0) + 1);
    const maxWidth = Math.min(options.maxWords, tokens.length);
    for (let width = 1; width <= maxWidth; width += 1) {
      for (let start = 0; start + width <= tokens.length; start += 1) {
        addGram(tokens.slice(start, start + width).join(' '), sample.table);
      }
    }
  }
  const candidates: CandidateGram[] = [];
  for (const [label, bucket] of counts) {
    if (bucket.count < options.minCount) continue;
    const words = label.split(' ');
    if (words.length > 1) {
      let rarest = Number.POSITIVE_INFINITY;
      for (const word of words) rarest = Math.min(rarest, unigramCounts.get(word)!);
      if (bucket.count / rarest < options.minCohesion) continue;
    }
    candidates.push({ words, label, count: bucket.count, tables: [...bucket.tables].sort() });
  }
  candidates.sort((left, right) => right.words.length - left.words.length);
  const kept: CandidateGram[] = [];
  for (const candidate of candidates) {
    const folded = kept.some(
      (longer) =>
        longer.count === candidate.count &&
        longer.words.length > candidate.words.length &&
        containsSequence(longer.words, candidate.words),
    );
    if (!folded) kept.push(candidate);
  }
  kept.sort((left, right) => right.count - left.count || (left.label < right.label ? -1 : 1));
  return kept.slice(0, options.limit).map((gram) => ({
    kind: 'term',
    iri: learningIri(options.sourceId, 'term', [gram.words.join('-')]),
    label: gram.label,
    provenance: {
      sourceId: options.sourceId,
      tables: gram.tables,
      count: gram.count,
    },
  }));
}

/**
 * Compose one deterministic learning candidate from sampled tables and literal
 * texts: a class axiom per learned table, a property axiom per observed field,
 * and ranked term axioms from observed strings. Unknown requested tables lower
 * `coverage` and are reported in `missingTables` instead of being invented.
 */
export function composeCandidate(input: LearnComposeInput): LearnComposeResult {
  const requested = [...new Set(input.requestedTables)].sort();
  const requestedSet = new Set(requested);
  const learned = input.tables
    .filter((table) => requestedSet.has(table.name))
    .sort((left, right) => (left.name < right.name ? -1 : 1));
  const learnedNames = new Set(learned.map((table) => table.name));
  const missingTables = requested.filter((name) => !learnedNames.has(name));
  const coverage =
    requested.length === 0
      ? 0
      : Math.round((learned.length / requested.length) * 10_000) / 10_000;
  const axioms: LearningAxiom[] = [];
  for (const table of learned) {
    axioms.push({
      kind: 'class',
      iri: learningIri(input.sourceId, 'class', [table.name]),
      label: table.name,
      provenance: { sourceId: input.sourceId, table: table.name, count: table.rowCount },
    });
  }
  for (const table of learned) {
    const fieldCounts = new Map<string, number>();
    for (const field of table.fields) fieldCounts.set(field, (fieldCounts.get(field) ?? 0) + 1);
    for (const field of [...fieldCounts.keys()].sort()) {
      axioms.push({
        kind: 'property',
        iri: learningIri(input.sourceId, 'property', [table.name, field]),
        label: field,
        provenance: {
          sourceId: input.sourceId,
          table: table.name,
          field,
          count: fieldCounts.get(field)!,
        },
      });
    }
  }
  const samples: LearningSample[] = [];
  for (const table of learned) {
    for (const text of table.texts) samples.push({ table: table.name, text });
  }
  for (const text of input.literalTexts) samples.push({ table: null, text });
  axioms.push(
    ...extractTermAxioms(samples, {
      sourceId: input.sourceId,
      stopwords: input.options.stopwords,
      minCount: input.options.minCount,
      maxWords: input.options.maxWords,
      minCohesion: input.options.minCohesion,
      limit: input.options.limit,
    }),
  );
  return { axioms, coverage, missingTables };
}

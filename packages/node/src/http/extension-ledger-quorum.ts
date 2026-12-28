/**
 * Multi-writer quorum ledger for shared extension control data.
 *
 * The single-writer release gate ledger serializes one read-modify-write
 * cycle under a cross-process lock, which keeps a shared checkpoint coherent
 * but still lets the first writer that wins the lock change the ledger alone.
 * This module adds a durable proposal ledger beside the checkpoint. Any
 * configured writer may propose a typed payload, every distinct configured
 * writer may vote once, and the payload commits only after the configured
 * quorum of approving votes. Rejecting votes reaching the same quorum park the
 * proposal instead, and proposals whose base revision fell behind a committed
 * mutation become stale so an obsolete payload can never overwrite a newer
 * ledger revision.
 *
 * Every mutation runs under the shared ledger lock, writes atomically, and
 * tolerates a missing or malformed document as an empty proposal ledger with
 * revision zero. Proposal payloads stay opaque here; the release gate layer
 * interprets and applies them when a proposal commits.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';
import {
  DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS,
  DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
  withExtensionLedgerLock,
} from './extension-ledger-lock.ts';

/** Schema version written into every proposal ledger document. */
export const EXTENSION_LEDGER_QUORUM_SCHEMA = 1;

/** Suffix appended to a ledger path to derive its default proposal ledger. */
export const EXTENSION_LEDGER_QUORUM_SUFFIX = '.quorum';

/** Smallest writer quorum a deployment may configure. */
export const MIN_EXTENSION_LEDGER_QUORUM = 2;

/** Largest writer quorum a deployment may configure. */
export const MAX_EXTENSION_LEDGER_QUORUM = 10;

/** Largest writer roster a deployment may configure. */
export const MAX_EXTENSION_LEDGER_QUORUM_WRITERS = 16;

/** Most proposals kept in one ledger document, oldest pruned first. */
export const MAX_EXTENSION_LEDGER_QUORUM_PROPOSALS = 64;

/** Most proposals carried by a bounded summary. */
export const MAX_EXTENSION_LEDGER_QUORUM_SUMMARY_PROPOSALS = 8;

/** Default proposal lifetime in ms. */
export const DEFAULT_EXTENSION_LEDGER_QUORUM_TTL_MS = 300_000;

/** Shortest proposal lifetime a deployment may configure in ms. */
export const MIN_EXTENSION_LEDGER_QUORUM_TTL_MS = 1_000;

/** Longest proposal lifetime a deployment may configure in ms. */
export const MAX_EXTENSION_LEDGER_QUORUM_TTL_MS = 604_800_000;

/** Longest opaque payload accepted for one proposal, in characters. */
export const MAX_EXTENSION_LEDGER_QUORUM_PAYLOAD_LENGTH = 16_384;

/** Longest vote reason accepted, in characters. */
export const MAX_EXTENSION_LEDGER_QUORUM_REASON_LENGTH = 256;

/** Shape a proposal kind must match so it survives JSON, logs and summaries. */
export const EXTENSION_LEDGER_QUORUM_KIND_PATTERN = /^[a-z][a-z0-9.-]{0,63}$/;

/** Shape a writer id must match so it survives JSON, logs and summaries. */
export const EXTENSION_LEDGER_QUORUM_WRITER_ID_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

/** Decision values of both votes and quorum results. */
export const EXTENSION_LEDGER_QUORUM_DECISIONS = Object.freeze(['approve', 'reject'] as const);

/** One vote cast by a writer on a proposal. */
export type ExtensionLedgerQuorumDecision = (typeof EXTENSION_LEDGER_QUORUM_DECISIONS)[number];

/** Lifecycle states of one quorum proposal. */
export const EXTENSION_LEDGER_QUORUM_PROPOSAL_STATES = Object.freeze([
  'pending',
  'committed',
  'rejected',
  'expired',
  'stale',
] as const);

/** Lifecycle state of one quorum proposal. */
export type ExtensionLedgerQuorumProposalState =
  (typeof EXTENSION_LEDGER_QUORUM_PROPOSAL_STATES)[number];

/** One writer's vote on a proposal. */
export interface ExtensionLedgerQuorumVote {
  readonly writerId: string;
  readonly decision: ExtensionLedgerQuorumDecision;
  readonly at: number;
  readonly reason?: string;
}

/** One durable proposal in the multi-writer ledger. */
export interface ExtensionLedgerQuorumProposal {
  readonly id: string;
  readonly kind: string;
  readonly payload: string;
  readonly proposer: string;
  readonly baseRevision: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly state: ExtensionLedgerQuorumProposalState;
  readonly votes: readonly ExtensionLedgerQuorumVote[];
  readonly decidedAt?: number;
  readonly commitRevision?: number;
}

/** On-disk document persisting proposals of one shared control ledger. */
export interface ExtensionLedgerQuorumDocument {
  readonly schema: number;
  readonly revision: number;
  readonly nextProposal: number;
  readonly proposals: readonly ExtensionLedgerQuorumProposal[];
}

/** Writer identity, quorum size and proposal lifetime of one ledger. */
export interface ExtensionLedgerQuorumSettings {
  readonly writerId: string;
  readonly quorum: number;
  readonly writers: readonly string[] | null;
  readonly ttlMs: number;
}

/** Parsed deployment option; the document path is optional when derived. */
export interface ParsedExtensionLedgerQuorumOption extends ExtensionLedgerQuorumSettings {
  readonly file?: string;
}

/** Fully resolved quorum ledger settings including the document path. */
export interface ResolvedExtensionLedgerQuorum extends ExtensionLedgerQuorumSettings {
  readonly file: string;
}

/** Bounded summary of one vote, omitting free-form reasons. */
export interface ExtensionLedgerQuorumVoteSummary {
  readonly writerId: string;
  readonly decision: ExtensionLedgerQuorumDecision;
  readonly at: number;
}

/** Bounded summary of one proposal. */
export interface ExtensionLedgerQuorumProposalSummary {
  readonly id: string;
  readonly kind: string;
  readonly state: ExtensionLedgerQuorumProposalState;
  readonly proposer: string;
  readonly baseRevision: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly approvals: number;
  readonly rejections: number;
  readonly votes: readonly ExtensionLedgerQuorumVoteSummary[];
  readonly decidedAt: number | null;
  readonly commitRevision: number | null;
}

/** Bounded state of the proposal ledger for status routes and projection. */
export interface ExtensionLedgerQuorumSummary {
  readonly revision: number;
  readonly pending: number;
  readonly committed: number;
  readonly rejected: number;
  readonly expired: number;
  readonly stale: number;
  readonly proposals: readonly ExtensionLedgerQuorumProposalSummary[];
}

/** Options of one proposal creation. */
export interface ExtensionLedgerQuorumProposeOptions {
  readonly file: string;
  readonly settings: ExtensionLedgerQuorumSettings;
  readonly kind: string;
  readonly payload: string;
  readonly now?: () => number;
}

/** Outcome kind of one vote. */
export type ExtensionLedgerQuorumVoteOutcomeKind = 'recorded' | 'committed' | 'rejected';

/** Options of one vote, including the synchronous commit hook. */
export interface ExtensionLedgerQuorumVoteOptions<T = undefined> {
  readonly file: string;
  readonly settings: ExtensionLedgerQuorumSettings;
  readonly proposalId: string;
  readonly decision: ExtensionLedgerQuorumDecision;
  readonly reason?: string;
  readonly now?: () => number;
  /** Apply the committed payload; throwing aborts the commit without a write. */
  readonly commit?: (proposal: ExtensionLedgerQuorumProposal) => T;
}

/** Result of one vote. */
export interface ExtensionLedgerQuorumVoteOutcome<T = undefined> {
  readonly proposal: ExtensionLedgerQuorumProposal;
  readonly outcome: ExtensionLedgerQuorumVoteOutcomeKind;
  readonly commitResult?: T;
}

const QUORUM_OPTION_KEYS = new Set(['writerId', 'quorum', 'writers', 'ttlMs']);
const QUORUM_OPTION_KEYS_WITH_FILE = new Set([
  'writerId',
  'quorum',
  'writers',
  'ttlMs',
  'file',
]);

let quorumWriteSequence = 0;

function emptyQuorumDocument(): ExtensionLedgerQuorumDocument {
  return Object.freeze({
    schema: EXTENSION_LEDGER_QUORUM_SCHEMA,
    revision: 0,
    nextProposal: 1,
    proposals: Object.freeze([]) as readonly ExtensionLedgerQuorumProposal[],
  });
}

function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isValidWriterId(value: unknown): value is string {
  return typeof value === 'string' && EXTENSION_LEDGER_QUORUM_WRITER_ID_PATTERN.test(value);
}

/**
 * Validate one quorum ledger option object. `allowFile` adds the `file` key
 * accepted by surface-level options; server-level options derive the path from
 * the release gate checkpoint instead.
 */
export function parseExtensionLedgerQuorumOption(
  value: unknown,
  path: string,
  allowFile = false,
): ParsedExtensionLedgerQuorumOption {
  if (!isPlainObject(value)) throw new ConfigError(path, 'must be an object');
  const allowed = allowFile ? QUORUM_OPTION_KEYS_WITH_FILE : QUORUM_OPTION_KEYS;
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw new ConfigError(`${path}.${key}`, 'is not a supported field');
    }
  }
  const writerId = value['writerId'];
  if (!isValidWriterId(writerId)) {
    throw new ConfigError(
      `${path}.writerId`,
      'must match [A-Za-z0-9][A-Za-z0-9._:@-]{0,127}',
    );
  }
  const rawQuorum = value['quorum'];
  let quorum = MIN_EXTENSION_LEDGER_QUORUM;
  if (rawQuorum !== undefined) {
    if (
      typeof rawQuorum !== 'number' ||
      !Number.isInteger(rawQuorum) ||
      rawQuorum < MIN_EXTENSION_LEDGER_QUORUM ||
      rawQuorum > MAX_EXTENSION_LEDGER_QUORUM
    ) {
      throw new ConfigError(
        `${path}.quorum`,
        `must be an integer in [${MIN_EXTENSION_LEDGER_QUORUM}, ${MAX_EXTENSION_LEDGER_QUORUM}]`,
      );
    }
    quorum = rawQuorum;
  }
  let writers: readonly string[] | null = null;
  const rawWriters = value['writers'];
  if (rawWriters !== undefined) {
    if (
      !Array.isArray(rawWriters) ||
      rawWriters.length === 0 ||
      rawWriters.length > MAX_EXTENSION_LEDGER_QUORUM_WRITERS
    ) {
      throw new ConfigError(
        `${path}.writers`,
        `must be an array of 1..${MAX_EXTENSION_LEDGER_QUORUM_WRITERS} writer ids`,
      );
    }
    const list: string[] = [];
    for (let index = 0; index < rawWriters.length; index += 1) {
      const entry = rawWriters[index];
      if (!isValidWriterId(entry)) {
        throw new ConfigError(
          `${path}.writers[${index}]`,
          'must match [A-Za-z0-9][A-Za-z0-9._:@-]{0,127}',
        );
      }
      if (list.includes(entry)) {
        throw new ConfigError(`${path}.writers[${index}]`, 'must not repeat writer ids');
      }
      list.push(entry);
    }
    if (!list.includes(writerId)) {
      throw new ConfigError(`${path}.writerId`, 'must be listed in writers');
    }
    if (quorum > list.length) {
      throw new ConfigError(
        `${path}.quorum`,
        `must not exceed the ${list.length} configured writers`,
      );
    }
    writers = Object.freeze(list);
  }
  const rawTtl = value['ttlMs'];
  let ttlMs = DEFAULT_EXTENSION_LEDGER_QUORUM_TTL_MS;
  if (rawTtl !== undefined) {
    if (
      typeof rawTtl !== 'number' ||
      !Number.isInteger(rawTtl) ||
      rawTtl < MIN_EXTENSION_LEDGER_QUORUM_TTL_MS ||
      rawTtl > MAX_EXTENSION_LEDGER_QUORUM_TTL_MS
    ) {
      throw new ConfigError(
        `${path}.ttlMs`,
        `must be an integer in [${MIN_EXTENSION_LEDGER_QUORUM_TTL_MS}, ${MAX_EXTENSION_LEDGER_QUORUM_TTL_MS}]`,
      );
    }
    ttlMs = rawTtl;
  }
  let file: string | undefined;
  if (allowFile) {
    const rawFile = value['file'];
    if (rawFile !== undefined) {
      if (typeof rawFile !== 'string' || rawFile.length === 0) {
        throw new ConfigError(`${path}.file`, 'must be a non-empty string');
      }
      file = rawFile;
    }
  }
  return Object.freeze({
    writerId,
    quorum,
    writers,
    ttlMs,
    ...(file === undefined ? {} : { file }),
  });
}

function parseQuorumKind(value: unknown): string {
  if (typeof value !== 'string' || !EXTENSION_LEDGER_QUORUM_KIND_PATTERN.test(value)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      'quorum proposal kind must match [a-z][a-z0-9.-]{0,63}',
    );
  }
  return value;
}

function parseQuorumPayload(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_EXTENSION_LEDGER_QUORUM_PAYLOAD_LENGTH
  ) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `quorum proposal payload must be a non-empty string of at most ${MAX_EXTENSION_LEDGER_QUORUM_PAYLOAD_LENGTH} characters`,
    );
  }
  return value;
}

function parseQuorumDecision(value: unknown): ExtensionLedgerQuorumDecision {
  if (value !== 'approve' && value !== 'reject') {
    throw new NovaError('E_VALIDATION_FAILED', 'quorum decision must be approve or reject');
  }
  return value;
}

function parseQuorumReason(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_EXTENSION_LEDGER_QUORUM_REASON_LENGTH
  ) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `quorum vote reason must be a non-empty string of at most ${MAX_EXTENSION_LEDGER_QUORUM_REASON_LENGTH} characters`,
    );
  }
  return value;
}

function assertQuorumWriter(settings: ExtensionLedgerQuorumSettings): void {
  if (settings.writers !== null && !settings.writers.includes(settings.writerId)) {
    throw new NovaError(
      'E_EXTENSION_RELEASE_QUORUM_STATE',
      `writer ${settings.writerId} is not a configured quorum writer`,
      { writerId: settings.writerId },
    );
  }
}

function parseQuorumVote(raw: unknown): ExtensionLedgerQuorumVote | null {
  if (!isPlainObject(raw)) return null;
  const writerId = raw['writerId'];
  if (!isValidWriterId(writerId)) return null;
  const decision = raw['decision'];
  if (decision !== 'approve' && decision !== 'reject') return null;
  const at = raw['at'];
  if (!isSafeNonNegativeInteger(at)) return null;
  const rawReason = raw['reason'];
  if (
    rawReason !== undefined &&
    (typeof rawReason !== 'string' ||
      rawReason.length === 0 ||
      rawReason.length > MAX_EXTENSION_LEDGER_QUORUM_REASON_LENGTH)
  ) {
    return null;
  }
  return {
    writerId,
    decision,
    at,
    ...(rawReason === undefined ? {} : { reason: rawReason }),
  };
}

function parseQuorumProposal(raw: unknown): ExtensionLedgerQuorumProposal | null {
  if (!isPlainObject(raw)) return null;
  const id = raw['id'];
  if (typeof id !== 'string' || !/^q-[1-9][0-9]{0,11}$/.test(id)) return null;
  const kind = raw['kind'];
  if (typeof kind !== 'string' || !EXTENSION_LEDGER_QUORUM_KIND_PATTERN.test(kind)) return null;
  const payload = raw['payload'];
  if (
    typeof payload !== 'string' ||
    payload.length === 0 ||
    payload.length > MAX_EXTENSION_LEDGER_QUORUM_PAYLOAD_LENGTH
  ) {
    return null;
  }
  const proposer = raw['proposer'];
  if (!isValidWriterId(proposer)) return null;
  const baseRevision = raw['baseRevision'];
  if (!isSafeNonNegativeInteger(baseRevision)) return null;
  const createdAt = raw['createdAt'];
  if (!isSafeNonNegativeInteger(createdAt)) return null;
  const expiresAt = raw['expiresAt'];
  if (!isSafeNonNegativeInteger(expiresAt) || expiresAt <= createdAt) return null;
  const state = raw['state'];
  if (
    state !== 'pending' &&
    state !== 'committed' &&
    state !== 'rejected' &&
    state !== 'expired' &&
    state !== 'stale'
  ) {
    return null;
  }
  const rawVotes = raw['votes'];
  if (!Array.isArray(rawVotes) || rawVotes.length > MAX_EXTENSION_LEDGER_QUORUM_WRITERS) {
    return null;
  }
  const votes: ExtensionLedgerQuorumVote[] = [];
  const seen = new Set<string>();
  for (const rawVote of rawVotes) {
    const vote = parseQuorumVote(rawVote);
    if (vote === null || seen.has(vote.writerId)) return null;
    seen.add(vote.writerId);
    votes.push(vote);
  }
  const rawDecidedAt = raw['decidedAt'];
  if (rawDecidedAt !== undefined && !isSafeNonNegativeInteger(rawDecidedAt)) return null;
  const rawCommitRevision = raw['commitRevision'];
  if (rawCommitRevision !== undefined && !isSafeNonNegativeInteger(rawCommitRevision)) {
    return null;
  }
  if (rawCommitRevision !== undefined && rawCommitRevision < 1) return null;
  if (state === 'committed' && (rawDecidedAt === undefined || rawCommitRevision === undefined)) {
    return null;
  }
  if (state !== 'pending' && state !== 'committed' && rawDecidedAt === undefined) return null;
  return {
    id,
    kind,
    payload,
    proposer,
    baseRevision,
    createdAt,
    expiresAt,
    state,
    votes: Object.freeze(votes),
    ...(rawDecidedAt === undefined ? {} : { decidedAt: rawDecidedAt }),
    ...(rawCommitRevision === undefined ? {} : { commitRevision: rawCommitRevision }),
  };
}

function cloneQuorumVote(vote: ExtensionLedgerQuorumVote): ExtensionLedgerQuorumVote {
  return {
    writerId: vote.writerId,
    decision: vote.decision,
    at: vote.at,
    ...(vote.reason === undefined ? {} : { reason: vote.reason }),
  };
}

function cloneQuorumProposal(
  proposal: ExtensionLedgerQuorumProposal,
): ExtensionLedgerQuorumProposal {
  return {
    id: proposal.id,
    kind: proposal.kind,
    payload: proposal.payload,
    proposer: proposal.proposer,
    baseRevision: proposal.baseRevision,
    createdAt: proposal.createdAt,
    expiresAt: proposal.expiresAt,
    state: proposal.state,
    votes: proposal.votes.map(cloneQuorumVote),
    ...(proposal.decidedAt === undefined ? {} : { decidedAt: proposal.decidedAt }),
    ...(proposal.commitRevision === undefined
      ? {}
      : { commitRevision: proposal.commitRevision }),
  };
}

/**
 * Read the proposal ledger. A missing, malformed or foreign document degrades
 * to an empty ledger with revision zero; invalid proposal entries are skipped
 * and duplicate identifiers keep the first entry. `nextProposal` always stays
 * ahead of every kept identifier so a hand-edited file cannot reuse an id.
 */
export function readExtensionLedgerQuorum(file: string): ExtensionLedgerQuorumDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return emptyQuorumDocument();
  }
  if (!isPlainObject(parsed)) return emptyQuorumDocument();
  if (parsed['schema'] !== EXTENSION_LEDGER_QUORUM_SCHEMA) return emptyQuorumDocument();
  const revision = parsed['revision'];
  const nextProposal = parsed['nextProposal'];
  if (!isSafeNonNegativeInteger(revision) || !isSafeNonNegativeInteger(nextProposal)) {
    return emptyQuorumDocument();
  }
  if (nextProposal < 1) return emptyQuorumDocument();
  const rawProposals = parsed['proposals'];
  if (!Array.isArray(rawProposals)) return emptyQuorumDocument();
  const proposals: ExtensionLedgerQuorumProposal[] = [];
  const seen = new Set<string>();
  let maxSuffix = 0;
  for (const rawProposal of rawProposals) {
    const proposal = parseQuorumProposal(rawProposal);
    if (proposal === null || seen.has(proposal.id)) continue;
    seen.add(proposal.id);
    maxSuffix = Math.max(maxSuffix, Number(proposal.id.slice(2)));
    proposals.push(proposal);
  }
  const kept = proposals.slice(-MAX_EXTENSION_LEDGER_QUORUM_PROPOSALS);
  return Object.freeze({
    schema: EXTENSION_LEDGER_QUORUM_SCHEMA,
    revision,
    nextProposal: Math.max(nextProposal, maxSuffix + 1),
    proposals: Object.freeze(kept),
  });
}

function writeQuorumDocument(file: string, document: ExtensionLedgerQuorumDocument): void {
  const body: ExtensionLedgerQuorumDocument = {
    schema: EXTENSION_LEDGER_QUORUM_SCHEMA,
    revision: document.revision,
    nextProposal: document.nextProposal,
    proposals: document.proposals
      .slice(-MAX_EXTENSION_LEDGER_QUORUM_PROPOSALS)
      .map(cloneQuorumProposal),
  };
  const directory = dirname(file);
  quorumWriteSequence += 1;
  const temporary = `${file}.${process.pid}.${quorumWriteSequence}.tmp`;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(temporary, `${JSON.stringify(body)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    renameSync(temporary, file);
  } catch {
    try {
      unlinkSync(temporary);
    } catch {
      // The temporary file was never created or already moved.
    }
    throw new NovaError(
      'E_EXTENSION_RELEASE_STORE_FAILED',
      `extension release quorum ledger ${file} could not be written`,
      { file },
    );
  }
}

function normalizeQuorumDocument(
  document: ExtensionLedgerQuorumDocument,
  now: number,
): ExtensionLedgerQuorumDocument {
  let changed = false;
  const proposals = document.proposals.map((proposal) => {
    if (proposal.state !== 'pending') return proposal;
    if (now >= proposal.expiresAt) {
      changed = true;
      return { ...proposal, state: 'expired' as const, decidedAt: now };
    }
    if (proposal.baseRevision < document.revision) {
      changed = true;
      return { ...proposal, state: 'stale' as const, decidedAt: now };
    }
    return proposal;
  });
  if (!changed) return document;
  return { ...document, proposals };
}

function replaceQuorumProposal(
  proposals: readonly ExtensionLedgerQuorumProposal[],
  next: ExtensionLedgerQuorumProposal,
): readonly ExtensionLedgerQuorumProposal[] {
  return proposals.map((proposal) => (proposal.id === next.id ? next : proposal));
}

function lockOptions(file: string): {
  readonly file: string;
  readonly lockTimeoutMs: number;
  readonly lockStaleMs: number;
  readonly errorCode: 'E_EXTENSION_RELEASE_STORE_FAILED';
  readonly label: string;
} {
  return {
    file,
    lockTimeoutMs: DEFAULT_EXTENSION_LEDGER_LOCK_TIMEOUT_MS,
    lockStaleMs: DEFAULT_EXTENSION_LEDGER_LOCK_STALE_MS,
    errorCode: 'E_EXTENSION_RELEASE_STORE_FAILED',
    label: 'extension release quorum ledger',
  };
}

/**
 * Create one pending proposal with the proposer's approving vote already
 * recorded. Proposing the same kind and payload again while an identical
 * pending proposal by the same writer exists answers that proposal instead of
 * opening a duplicate. The new proposal captures the current ledger revision
 * as its base so an older payload cannot commit over a newer revision.
 */
export function proposeExtensionLedgerProposal(
  options: ExtensionLedgerQuorumProposeOptions,
): ExtensionLedgerQuorumProposal {
  const kind = parseQuorumKind(options.kind);
  const payload = parseQuorumPayload(options.payload);
  const settings = options.settings;
  assertQuorumWriter(settings);
  const now = options.now ?? Date.now;
  const at = now();
  return withExtensionLedgerLock(lockOptions(options.file), () => {
    const current = normalizeQuorumDocument(readExtensionLedgerQuorum(options.file), at);
    const duplicate = current.proposals.find(
      (proposal) =>
        proposal.state === 'pending' &&
        proposal.proposer === settings.writerId &&
        proposal.kind === kind &&
        proposal.payload === payload &&
        proposal.baseRevision === current.revision,
    );
    if (duplicate !== undefined) return cloneQuorumProposal(duplicate);
    if (current.nextProposal >= Number.MAX_SAFE_INTEGER) {
      throw new NovaError(
        'E_EXTENSION_RELEASE_STORE_FAILED',
        `extension release quorum ledger ${options.file} proposal counter exhausted`,
        { file: options.file },
      );
    }
    const proposal: ExtensionLedgerQuorumProposal = {
      id: `q-${current.nextProposal}`,
      kind,
      payload,
      proposer: settings.writerId,
      baseRevision: current.revision,
      createdAt: at,
      expiresAt: at + settings.ttlMs,
      state: 'pending',
      votes: [{ writerId: settings.writerId, decision: 'approve', at }],
    };
    const document: ExtensionLedgerQuorumDocument = {
      schema: EXTENSION_LEDGER_QUORUM_SCHEMA,
      revision: current.revision,
      nextProposal: current.nextProposal + 1,
      proposals: [...current.proposals, proposal].slice(
        -MAX_EXTENSION_LEDGER_QUORUM_PROPOSALS,
      ),
    };
    writeQuorumDocument(options.file, document);
    return cloneQuorumProposal(proposal);
  });
}

/**
 * Cast one writer's vote on a pending proposal. Each writer votes once per
 * proposal; a quorum of approving votes invokes the commit hook and advances
 * the ledger revision atomically under the same lock, while a quorum of
 * rejecting votes parks the proposal. A throwing commit hook leaves the
 * proposal and its votes unchanged so the caller can retry.
 */
export function voteExtensionLedgerProposal<T = undefined>(
  options: ExtensionLedgerQuorumVoteOptions<T>,
): ExtensionLedgerQuorumVoteOutcome<T> {
  const decision = parseQuorumDecision(options.decision);
  const reason = parseQuorumReason(options.reason);
  const settings = options.settings;
  assertQuorumWriter(settings);
  const now = options.now ?? Date.now;
  const at = now();
  return withExtensionLedgerLock(lockOptions(options.file), () => {
    const current = normalizeQuorumDocument(readExtensionLedgerQuorum(options.file), at);
    const proposal = current.proposals.find((entry) => entry.id === options.proposalId);
    if (proposal === undefined) {
      throw new NovaError(
        'E_NOT_FOUND',
        `quorum proposal ${options.proposalId} is not known`,
        { proposalId: options.proposalId },
      );
    }
    if (proposal.state !== 'pending') {
      throw new NovaError(
        'E_EXTENSION_RELEASE_QUORUM_STATE',
        `quorum proposal ${proposal.id} is already ${proposal.state}`,
        { proposalId: proposal.id, state: proposal.state },
      );
    }
    if (proposal.votes.some((vote) => vote.writerId === settings.writerId)) {
      throw new NovaError(
        'E_EXTENSION_RELEASE_QUORUM_STATE',
        `writer ${settings.writerId} already voted on quorum proposal ${proposal.id}`,
        { proposalId: proposal.id, writerId: settings.writerId },
      );
    }
    const vote: ExtensionLedgerQuorumVote = {
      writerId: settings.writerId,
      decision,
      at,
      ...(reason === undefined ? {} : { reason }),
    };
    const voted: ExtensionLedgerQuorumProposal = {
      ...proposal,
      votes: [...proposal.votes, vote],
    };
    const approvals = voted.votes.filter((entry) => entry.decision === 'approve').length;
    const rejections = voted.votes.filter((entry) => entry.decision === 'reject').length;
    if (approvals >= settings.quorum) {
      if (current.revision >= Number.MAX_SAFE_INTEGER) {
        throw new NovaError(
          'E_EXTENSION_RELEASE_STORE_FAILED',
          `extension release quorum ledger ${options.file} revision exhausted`,
          { file: options.file },
        );
      }
      let commitResult: T | undefined;
      let hasCommitResult = false;
      if (options.commit !== undefined) {
        const result = options.commit(cloneQuorumProposal(voted));
        if (result !== undefined) {
          commitResult = result;
          hasCommitResult = true;
        }
      }
      const commitRevision = current.revision + 1;
      const committed: ExtensionLedgerQuorumProposal = {
        ...voted,
        state: 'committed',
        decidedAt: at,
        commitRevision,
      };
      const document: ExtensionLedgerQuorumDocument = {
        schema: EXTENSION_LEDGER_QUORUM_SCHEMA,
        revision: commitRevision,
        nextProposal: current.nextProposal,
        proposals: replaceQuorumProposal(current.proposals, committed),
      };
      writeQuorumDocument(options.file, document);
      return {
        proposal: cloneQuorumProposal(committed),
        outcome: 'committed',
        ...(hasCommitResult ? { commitResult: commitResult as T } : {}),
      };
    }
    if (rejections >= settings.quorum) {
      const rejected: ExtensionLedgerQuorumProposal = {
        ...voted,
        state: 'rejected',
        decidedAt: at,
      };
      writeQuorumDocument(options.file, {
        schema: EXTENSION_LEDGER_QUORUM_SCHEMA,
        revision: current.revision,
        nextProposal: current.nextProposal,
        proposals: replaceQuorumProposal(current.proposals, rejected),
      });
      return { proposal: cloneQuorumProposal(rejected), outcome: 'rejected' };
    }
    writeQuorumDocument(options.file, {
      schema: EXTENSION_LEDGER_QUORUM_SCHEMA,
      revision: current.revision,
      nextProposal: current.nextProposal,
      proposals: replaceQuorumProposal(current.proposals, voted),
    });
    return { proposal: cloneQuorumProposal(voted), outcome: 'recorded' };
  });
}

/**
 * Summarize the proposal ledger at `now` without writing. Expired and stale
 * proposals are counted in their normalized state, and the most recent
 * proposals are projected without payloads or free-form reasons.
 */
export function summarizeExtensionLedgerQuorum(
  file: string,
  now: number,
): ExtensionLedgerQuorumSummary {
  const document = normalizeQuorumDocument(readExtensionLedgerQuorum(file), now);
  const counts = {
    pending: 0,
    committed: 0,
    rejected: 0,
    expired: 0,
    stale: 0,
  };
  for (const proposal of document.proposals) counts[proposal.state] += 1;
  const recent = document.proposals.slice(-MAX_EXTENSION_LEDGER_QUORUM_SUMMARY_PROPOSALS);
  return {
    revision: document.revision,
    pending: counts.pending,
    committed: counts.committed,
    rejected: counts.rejected,
    expired: counts.expired,
    stale: counts.stale,
    proposals: recent.map((proposal) => ({
      id: proposal.id,
      kind: proposal.kind,
      state: proposal.state,
      proposer: proposal.proposer,
      baseRevision: proposal.baseRevision,
      createdAt: proposal.createdAt,
      expiresAt: proposal.expiresAt,
      approvals: proposal.votes.filter((vote) => vote.decision === 'approve').length,
      rejections: proposal.votes.filter((vote) => vote.decision === 'reject').length,
      votes: proposal.votes.map((vote) => ({
        writerId: vote.writerId,
        decision: vote.decision,
        at: vote.at,
      })),
      decidedAt: proposal.decidedAt ?? null,
      commitRevision: proposal.commitRevision ?? null,
    })),
  };
}

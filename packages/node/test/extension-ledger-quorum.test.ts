import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  DEFAULT_EXTENSION_LEDGER_QUORUM_TTL_MS,
  EXTENSION_LEDGER_QUORUM_SCHEMA,
  MAX_EXTENSION_LEDGER_QUORUM,
  MAX_EXTENSION_LEDGER_QUORUM_PAYLOAD_LENGTH,
  MAX_EXTENSION_LEDGER_QUORUM_PROPOSALS,
  MAX_EXTENSION_LEDGER_QUORUM_REASON_LENGTH,
  MAX_EXTENSION_LEDGER_QUORUM_TTL_MS,
  MAX_EXTENSION_LEDGER_QUORUM_WRITERS,
  MIN_EXTENSION_LEDGER_QUORUM_TTL_MS,
  parseExtensionLedgerQuorumOption,
  proposeExtensionLedgerProposal,
  readExtensionLedgerQuorum,
  summarizeExtensionLedgerQuorum,
  voteExtensionLedgerProposal,
  type ExtensionLedgerQuorumDocument,
  type ExtensionLedgerQuorumProposal,
  type ExtensionLedgerQuorumSettings,
} from '../src/http/extension-ledger-quorum.ts';

const root = mkdtempSync(join(tmpdir(), 'novadb-quorum-'));
process.on('exit', () => rmSync(root, { recursive: true, force: true }));

let caseSeq = 0;
function newLedgerFile(): string {
  caseSeq += 1;
  const dir = mkdtempSync(join(root, `case-${caseSeq}-`));
  return join(dir, 'ledger.quorum.json');
}

function settingsOf(
  writerId: string,
  options: Partial<ExtensionLedgerQuorumSettings> = {},
): ExtensionLedgerQuorumSettings {
  return {
    writerId,
    quorum: options.quorum ?? 2,
    writers: options.writers === undefined ? ['alpha', 'beta', 'gamma'] : options.writers,
    ttlMs: options.ttlMs ?? 300_000,
  };
}

function validProposal(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'q-1',
    kind: 'release-gate-decision',
    payload: '{"decision":"approve"}',
    proposer: 'alpha',
    baseRevision: 0,
    createdAt: 100,
    expiresAt: 1_000,
    state: 'pending',
    votes: [{ writerId: 'alpha', decision: 'approve', at: 100 }],
    ...overrides,
  };
}

function validDocument(
  overrides: Record<string, unknown> = {},
  proposals: readonly unknown[] = [validProposal()],
): Record<string, unknown> {
  return {
    schema: EXTENSION_LEDGER_QUORUM_SCHEMA,
    revision: 0,
    nextProposal: 2,
    proposals,
    ...overrides,
  };
}

function writeRaw(file: string, value: unknown): void {
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

function expectConfigError(run: () => unknown, path: string): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ConfigError, String(error));
    assert.equal(error.path, path);
    return true;
  });
}

function expectNovaError(run: () => unknown, code: string): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof NovaError, String(error));
    assert.equal(error.code, code);
    return true;
  });
}

test('quorum option parser validates closed shapes and materializes defaults', () => {
  assert.deepEqual(parseExtensionLedgerQuorumOption({ writerId: 'alpha' }, 'q'), {
    writerId: 'alpha',
    quorum: 2,
    writers: null,
    ttlMs: DEFAULT_EXTENSION_LEDGER_QUORUM_TTL_MS,
  });
  assert.deepEqual(
    parseExtensionLedgerQuorumOption(
      {
        writerId: 'alpha',
        quorum: 3,
        writers: ['alpha', 'beta', 'gamma'],
        ttlMs: 1_000,
        file: '/tmp/q.json',
      },
      'q',
      true,
    ),
    {
      writerId: 'alpha',
      quorum: 3,
      writers: ['alpha', 'beta', 'gamma'],
      ttlMs: 1_000,
      file: '/tmp/q.json',
    },
  );
  const range = [2, MAX_EXTENSION_LEDGER_QUORUM] as const;
  assert.deepEqual(
    parseExtensionLedgerQuorumOption(
      { writerId: 'alpha', quorum: range[1], writers: Array.from({ length: 10 }, (_, i) => `w${i}`).concat('alpha') },
      'q',
    ).quorum,
    range[1],
  );
  assert.equal(
    parseExtensionLedgerQuorumOption(
      { writerId: 'alpha', ttlMs: MIN_EXTENSION_LEDGER_QUORUM_TTL_MS },
      'q',
    ).ttlMs,
    MIN_EXTENSION_LEDGER_QUORUM_TTL_MS,
  );
  assert.equal(
    parseExtensionLedgerQuorumOption(
      { writerId: 'alpha', ttlMs: MAX_EXTENSION_LEDGER_QUORUM_TTL_MS },
      'q',
    ).ttlMs,
    MAX_EXTENSION_LEDGER_QUORUM_TTL_MS,
  );
  assert.throws(() => parseExtensionLedgerQuorumOption(null, 'q'), ConfigError);
  assert.throws(() => parseExtensionLedgerQuorumOption([], 'q'), ConfigError);
  expectConfigError(() => parseExtensionLedgerQuorumOption({}, 'q'), 'q.writerId');
  expectConfigError(
    () => parseExtensionLedgerQuorumOption({ writerId: 'bad id' }, 'q'),
    'q.writerId',
  );
  expectConfigError(
    () => parseExtensionLedgerQuorumOption({ writerId: 'alpha', extra: 1 }, 'q'),
    'q.extra',
  );
  expectConfigError(
    () => parseExtensionLedgerQuorumOption({ writerId: 'alpha', file: '/tmp/x' }, 'q'),
    'q.file',
  );
  for (const quorum of [0, 1, MAX_EXTENSION_LEDGER_QUORUM + 1, 1.5, '2']) {
    expectConfigError(
      () => parseExtensionLedgerQuorumOption({ writerId: 'alpha', quorum }, 'q'),
      'q.quorum',
    );
  }
  expectConfigError(
    () => parseExtensionLedgerQuorumOption({ writerId: 'alpha', writers: [] }, 'q'),
    'q.writers',
  );
  expectConfigError(
    () =>
      parseExtensionLedgerQuorumOption(
        { writerId: 'alpha', writers: Array.from({ length: MAX_EXTENSION_LEDGER_QUORUM_WRITERS + 1 }, (_, i) => `w${i}`) },
        'q',
      ),
    'q.writers',
  );
  expectConfigError(
    () => parseExtensionLedgerQuorumOption({ writerId: 'alpha', writers: 'alpha' }, 'q'),
    'q.writers',
  );
  expectConfigError(
    () => parseExtensionLedgerQuorumOption({ writerId: 'alpha', writers: ['bad id'] }, 'q'),
    'q.writers[0]',
  );
  expectConfigError(
    () => parseExtensionLedgerQuorumOption({ writerId: 'alpha', writers: ['alpha', 'alpha'] }, 'q'),
    'q.writers[1]',
  );
  expectConfigError(
    () => parseExtensionLedgerQuorumOption({ writerId: 'alpha', writers: ['beta'] }, 'q'),
    'q.writerId',
  );
  expectConfigError(
    () =>
      parseExtensionLedgerQuorumOption(
        { writerId: 'alpha', quorum: 3, writers: ['alpha', 'beta'] },
        'q',
      ),
    'q.quorum',
  );
  for (const ttlMs of [MIN_EXTENSION_LEDGER_QUORUM_TTL_MS - 1, MAX_EXTENSION_LEDGER_QUORUM_TTL_MS + 1, 1.5, 'x']) {
    expectConfigError(
      () => parseExtensionLedgerQuorumOption({ writerId: 'alpha', ttlMs }, 'q'),
      'q.ttlMs',
    );
  }
  expectConfigError(
    () => parseExtensionLedgerQuorumOption({ writerId: 'alpha', file: '' }, 'q', true),
    'q.file',
  );
  expectConfigError(
    () => parseExtensionLedgerQuorumOption({ writerId: 'alpha', file: 5 }, 'q', true),
    'q.file',
  );
});

test('quorum ledger reads tolerate missing, malformed and foreign documents', () => {
  const file = newLedgerFile();
  assert.deepEqual(readExtensionLedgerQuorum(file), {
    schema: 1,
    revision: 0,
    nextProposal: 1,
    proposals: [],
  });
  writeRaw(file, '{not json');
  assert.equal(readExtensionLedgerQuorum(file).revision, 0);
  for (const raw of [null, [], 'text', 5]) {
    writeRaw(file, raw);
    assert.equal(readExtensionLedgerQuorum(file).proposals.length, 0);
  }
  writeRaw(file, validDocument({ schema: 2 }));
  assert.equal(readExtensionLedgerQuorum(file).revision, 0);
  for (const patch of [
    { revision: -1 },
    { revision: 1.5 },
    { revision: '1' },
    { nextProposal: 0 },
    { nextProposal: -1 },
    { nextProposal: '2' },
    { proposals: 'none' },
  ]) {
    writeRaw(file, validDocument(patch));
    assert.equal(readExtensionLedgerQuorum(file).revision, 0, JSON.stringify(patch));
  }
});

test('quorum ledger reads skip malformed proposals and keep the valid subset', () => {
  const file = newLedgerFile();
  const longPayload = 'x'.repeat(MAX_EXTENSION_LEDGER_QUORUM_PAYLOAD_LENGTH + 1);
  const longReason = 'r'.repeat(MAX_EXTENSION_LEDGER_QUORUM_REASON_LENGTH + 1);
  const invalid: unknown[] = [
    null,
    [],
    validProposal({ id: 'bad' }),
    validProposal({ id: 'q-0' }),
    validProposal({ kind: 'Bad' }),
    validProposal({ kind: 5 }),
    validProposal({ payload: '' }),
    validProposal({ payload: 5 }),
    validProposal({ payload: longPayload }),
    validProposal({ proposer: 'bad id' }),
    validProposal({ baseRevision: -1 }),
    validProposal({ baseRevision: 1.5 }),
    validProposal({ createdAt: -1 }),
    validProposal({ expiresAt: 100 }),
    validProposal({ expiresAt: 50 }),
    validProposal({ state: 'bogus' }),
    validProposal({ votes: 'none' }),
    validProposal({ votes: Array.from({ length: MAX_EXTENSION_LEDGER_QUORUM_WRITERS + 1 }, () => ({ writerId: 'alpha', decision: 'approve', at: 1 })) }),
    validProposal({ votes: [null] }),
    validProposal({ votes: [{ writerId: 'bad id', decision: 'approve', at: 1 }] }),
    validProposal({ votes: [{ writerId: 'alpha', decision: 'maybe', at: 1 }] }),
    validProposal({ votes: [{ writerId: 'alpha', decision: 'approve', at: -1 }] }),
    validProposal({ votes: [{ writerId: 'alpha', decision: 'approve', at: 1, reason: '' }] }),
    validProposal({ votes: [{ writerId: 'alpha', decision: 'approve', at: 1, reason: longReason }] }),
    validProposal({ votes: [{ writerId: 'alpha', decision: 'approve', at: 1 }, { writerId: 'alpha', decision: 'reject', at: 2 }] }),
    validProposal({ decidedAt: -1 }),
    validProposal({ decidedAt: 1.5 }),
    validProposal({ commitRevision: 0 }),
    validProposal({ commitRevision: -1 }),
    validProposal({ commitRevision: 1.5 }),
    validProposal({ state: 'committed', decidedAt: 200 }),
    validProposal({ state: 'committed', commitRevision: 1 }),
    validProposal({ state: 'rejected' }),
    validProposal({ state: 'expired' }),
    validProposal({ state: 'stale' }),
  ];
  const validOne = validProposal({
    id: 'q-2',
    votes: [{ writerId: 'alpha', decision: 'approve', at: 1, reason: 'ok' }],
  });
  const validCommitted = validProposal({
    id: 'q-3',
    state: 'committed',
    decidedAt: 200,
    commitRevision: 1,
    votes: [{ writerId: 'alpha', decision: 'approve', at: 1 }],
  });
  const validRejected = validProposal({
    id: 'q-4',
    state: 'rejected',
    decidedAt: 200,
  });
  writeRaw(file, validDocument({ nextProposal: 2 }, [...invalid, validOne, validOne, validCommitted, validRejected]));
  const doc = readExtensionLedgerQuorum(file);
  assert.deepEqual(
    doc.proposals.map((proposal) => proposal.id),
    ['q-2', 'q-3', 'q-4'],
  );
  assert.equal(doc.nextProposal, 5);
  assert.equal(doc.proposals[0]?.votes[0]?.reason, 'ok');
});

test('quorum ledger keeps at most the newest bounded proposals', () => {
  const file = newLedgerFile();
  const proposals = Array.from({ length: MAX_EXTENSION_LEDGER_QUORUM_PROPOSALS + 3 }, (_, index) =>
    validProposal({ id: `q-${index + 1}`, payload: `{"n":${index + 1}}` }),
  );
  writeRaw(file, validDocument({ nextProposal: proposals.length + 1 }, proposals));
  const doc = readExtensionLedgerQuorum(file);
  assert.equal(doc.proposals.length, MAX_EXTENSION_LEDGER_QUORUM_PROPOSALS);
  assert.equal(doc.proposals[0]?.id, 'q-4');
  assert.equal(doc.proposals.at(-1)?.id, `q-${MAX_EXTENSION_LEDGER_QUORUM_PROPOSALS + 3}`);
  assert.equal(doc.nextProposal, proposals.length + 1);
});

test('proposals record the proposer vote, deduplicate and advance identifiers', () => {
  const file = newLedgerFile();
  const alpha = settingsOf('alpha');
  const beta = settingsOf('beta');
  const first = proposeExtensionLedgerProposal({
    file,
    settings: alpha,
    kind: 'release-gate-decision',
    payload: '{"a":1}',
    now: () => 1_000,
  });
  assert.equal(first.id, 'q-1');
  assert.equal(first.state, 'pending');
  assert.equal(first.baseRevision, 0);
  assert.equal(first.createdAt, 1_000);
  assert.equal(first.expiresAt, 301_000);
  assert.deepEqual(first.votes, [{ writerId: 'alpha', decision: 'approve', at: 1_000 }]);
  assert.deepEqual(
    proposeExtensionLedgerProposal({
      file,
      settings: alpha,
      kind: 'release-gate-decision',
      payload: '{"a":1}',
      now: () => 2_000,
    }),
    first,
  );
  const second = proposeExtensionLedgerProposal({
    file,
    settings: alpha,
    kind: 'release-gate-decision',
    payload: '{"a":2}',
    now: () => 2_000,
  });
  assert.equal(second.id, 'q-2');
  const third = proposeExtensionLedgerProposal({
    file,
    settings: beta,
    kind: 'release-gate-decision',
    payload: '{"a":1}',
    now: () => 3_000,
  });
  assert.equal(third.id, 'q-3');
  const stored = readExtensionLedgerQuorum(file);
  assert.equal(stored.revision, 0);
  assert.equal(stored.nextProposal, 4);
  assert.equal(stored.proposals.length, 3);
  assert.equal(stored.proposals[1]?.proposer, 'alpha');
  assert.equal(stored.proposals[2]?.proposer, 'beta');
});

test('proposals validate input, roster membership and exhausted counters', () => {
  const file = newLedgerFile();
  const alpha = settingsOf('alpha');
  for (const kind of ['', 'Bad', 'has space', 'a'.repeat(65), 5]) {
    expectNovaError(
      () =>
        proposeExtensionLedgerProposal({
          file,
          settings: alpha,
          kind: kind as string,
          payload: '{}',
        }),
      'E_VALIDATION_FAILED',
    );
  }
  for (const payload of ['', 'x'.repeat(MAX_EXTENSION_LEDGER_QUORUM_PAYLOAD_LENGTH + 1), 5]) {
    expectNovaError(
      () =>
        proposeExtensionLedgerProposal({
          file,
          settings: alpha,
          kind: 'release-gate-decision',
          payload: payload as string,
        }),
      'E_VALIDATION_FAILED',
    );
  }
  expectNovaError(
    () =>
      proposeExtensionLedgerProposal({
        file,
        settings: settingsOf('outsider'),
        kind: 'release-gate-decision',
        payload: '{}',
      }),
    'E_EXTENSION_RELEASE_QUORUM_STATE',
  );
  writeRaw(file, validDocument({ nextProposal: Number.MAX_SAFE_INTEGER }, []));
  expectNovaError(
    () =>
      proposeExtensionLedgerProposal({
        file,
        settings: alpha,
        kind: 'release-gate-decision',
        payload: '{}',
      }),
    'E_EXTENSION_RELEASE_STORE_FAILED',
  );
  const broken = newLedgerFile();
  writeRaw(broken, '{}');
  rmSync(broken);
  const blocking = join(root, 'blocking-file');
  writeRaw(blocking, 'x');
  expectNovaError(
    () =>
      proposeExtensionLedgerProposal({
        file: join(blocking, 'nested', 'ledger.json'),
        settings: alpha,
        kind: 'release-gate-decision',
        payload: '{}',
      }),
    'E_EXTENSION_RELEASE_STORE_FAILED',
  );
  const directoryTarget = mkdtempSync(join(root, 'target-directory-'));
  expectNovaError(
    () =>
      proposeExtensionLedgerProposal({
        file: directoryTarget,
        settings: alpha,
        kind: 'release-gate-decision',
        payload: '{}',
      }),
    'E_EXTENSION_RELEASE_STORE_FAILED',
  );
});

test('proposals trim the ledger and persist normalized expired entries', () => {
  const file = newLedgerFile();
  let now = 1_000;
  const alpha = settingsOf('alpha', { ttlMs: 1_000 });
  for (let index = 0; index < MAX_EXTENSION_LEDGER_QUORUM_PROPOSALS + 2; index += 1) {
    now += 1;
    proposeExtensionLedgerProposal({
      file,
      settings: alpha,
      kind: 'release-gate-decision',
      payload: `{"n":${index}}`,
      now: () => now,
    });
  }
  const stored = readExtensionLedgerQuorum(file);
  assert.equal(stored.proposals.length, MAX_EXTENSION_LEDGER_QUORUM_PROPOSALS);
  assert.equal(stored.proposals[0]?.id, 'q-3');
  // Move the clock past every pending lifetime; the next proposal persists
  // their expired state while opening a fresh pending record.
  const late = now + 10_000;
  const fresh = proposeExtensionLedgerProposal({
    file,
    settings: alpha,
    kind: 'release-gate-decision',
    payload: '{"fresh":true}',
    now: () => late,
  });
  const after = readExtensionLedgerQuorum(file);
  assert.equal(after.proposals.at(-1)?.id, fresh.id);
  assert.ok(after.proposals.slice(0, -1).every((proposal) => proposal.state === 'expired'));
  assert.equal(after.proposals[0]?.decidedAt, late);
});

test('votes reach quorum, commit once and return the hook result', () => {
  const file = newLedgerFile();
  const alpha = settingsOf('alpha');
  const beta = settingsOf('beta');
  const proposal = proposeExtensionLedgerProposal({
    file,
    settings: alpha,
    kind: 'release-gate-decision',
    payload: '{"decision":"approve"}',
    now: () => 100,
  });
  const seen: ExtensionLedgerQuorumProposal[] = [];
  const outcome = voteExtensionLedgerProposal({
    file,
    settings: beta,
    proposalId: proposal.id,
    decision: 'approve',
    reason: 'checked',
    now: () => 200,
    commit: (committed) => {
      seen.push(committed);
      return 'applied';
    },
  });
  assert.equal(outcome.outcome, 'committed');
  assert.equal(outcome.commitResult, 'applied');
  assert.equal(outcome.proposal.state, 'committed');
  assert.equal(outcome.proposal.decidedAt, 200);
  assert.equal(outcome.proposal.commitRevision, 1);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0]?.votes, [
    { writerId: 'alpha', decision: 'approve', at: 100 },
    { writerId: 'beta', decision: 'approve', at: 200, reason: 'checked' },
  ]);
  const stored = readExtensionLedgerQuorum(file);
  assert.equal(stored.revision, 1);
  assert.equal(stored.proposals[0]?.state, 'committed');
  assert.equal(stored.proposals[0]?.commitRevision, 1);
  expectNovaError(
    () => voteExtensionLedgerProposal({ file, settings: beta, proposalId: proposal.id, decision: 'approve' }),
    'E_EXTENSION_RELEASE_QUORUM_STATE',
  );
});

test('votes without a commit hook or with an undefined result leave commitResult absent', () => {
  const file = newLedgerFile();
  const alpha = settingsOf('alpha');
  const beta = settingsOf('beta');
  const first = proposeExtensionLedgerProposal({
    file,
    settings: alpha,
    kind: 'release-gate-decision',
    payload: '{"n":1}',
    now: () => 10,
  });
  const noHook = voteExtensionLedgerProposal({
    file,
    settings: beta,
    proposalId: first.id,
    decision: 'approve',
    now: () => 20,
  });
  assert.equal(noHook.outcome, 'committed');
  assert.equal('commitResult' in noHook, false);
  assert.equal(readExtensionLedgerQuorum(file).revision, 1);

  const second = proposeExtensionLedgerProposal({
    file,
    settings: alpha,
    kind: 'release-gate-decision',
    payload: '{"n":2}',
    now: () => 30,
  });
  const undefinedHook = voteExtensionLedgerProposal({
    file,
    settings: beta,
    proposalId: second.id,
    decision: 'approve',
    now: () => 40,
    commit: () => undefined,
  });
  assert.equal(undefinedHook.outcome, 'committed');
  assert.equal('commitResult' in undefinedHook, false);
  assert.equal(undefinedHook.proposal.commitRevision, 2);
});

test('partial votes stay pending and reaching rejection quorum parks the proposal', () => {
  const file = newLedgerFile();
  const alpha = settingsOf('alpha', { writers: ['alpha', 'beta', 'gamma'], quorum: 2 });
  const beta = settingsOf('beta', { writers: ['alpha', 'beta', 'gamma'], quorum: 2 });
  const gamma = settingsOf('gamma', { writers: ['alpha', 'beta', 'gamma'], quorum: 2 });
  const proposal = proposeExtensionLedgerProposal({
    file,
    settings: alpha,
    kind: 'release-gate-decision',
    payload: '{"decision":"approve"}',
    now: () => 100,
  });
  const partial = voteExtensionLedgerProposal({
    file,
    settings: beta,
    proposalId: proposal.id,
    decision: 'reject',
    now: () => 200,
  });
  assert.equal(partial.outcome, 'recorded');
  assert.equal(partial.proposal.state, 'pending');
  assert.equal(partial.proposal.votes.length, 2);
  const rejected = voteExtensionLedgerProposal({
    file,
    settings: gamma,
    proposalId: proposal.id,
    decision: 'reject',
    now: () => 300,
  });
  assert.equal(rejected.outcome, 'rejected');
  assert.equal(rejected.proposal.state, 'rejected');
  assert.equal(rejected.proposal.decidedAt, 300);
  assert.equal(readExtensionLedgerQuorum(file).revision, 0);
});

test('votes validate input, roster, unknown ids, duplicates and terminal states', () => {
  const file = newLedgerFile();
  const alpha = settingsOf('alpha');
  const beta = settingsOf('beta');
  const proposal = proposeExtensionLedgerProposal({
    file,
    settings: alpha,
    kind: 'release-gate-decision',
    payload: '{}',
    now: () => 100,
  });
  expectNovaError(
    () =>
      voteExtensionLedgerProposal({
        file,
        settings: beta,
        proposalId: proposal.id,
        decision: 'maybe' as 'approve',
      }),
    'E_VALIDATION_FAILED',
  );
  for (const reason of ['', 'r'.repeat(MAX_EXTENSION_LEDGER_QUORUM_REASON_LENGTH + 1), 5]) {
    expectNovaError(
      () =>
        voteExtensionLedgerProposal({
          file,
          settings: beta,
          proposalId: proposal.id,
          decision: 'approve',
          reason: reason as string,
        }),
      'E_VALIDATION_FAILED',
    );
  }
  expectNovaError(
    () =>
      voteExtensionLedgerProposal({
        file,
        settings: settingsOf('outsider'),
        proposalId: proposal.id,
        decision: 'approve',
      }),
    'E_EXTENSION_RELEASE_QUORUM_STATE',
  );
  expectNovaError(
    () => voteExtensionLedgerProposal({ file, settings: beta, proposalId: 'q-99', decision: 'approve' }),
    'E_NOT_FOUND',
  );
  expectNovaError(
    () =>
      voteExtensionLedgerProposal({
        file,
        settings: alpha,
        proposalId: proposal.id,
        decision: 'approve',
        now: () => 200,
      }),
    'E_EXTENSION_RELEASE_QUORUM_STATE',
  );
});

test('expired and stale proposals refuse votes while summary normalizes them', () => {
  const file = newLedgerFile();
  const alpha = settingsOf('alpha', { ttlMs: 1_000 });
  const beta = settingsOf('beta', { ttlMs: 1_000 });
  const gamma = settingsOf('gamma', { ttlMs: 1_000 });
  const expiring = proposeExtensionLedgerProposal({
    file,
    settings: alpha,
    kind: 'release-gate-decision',
    payload: '{"n":1}',
    now: () => 100,
  });
  expectNovaError(
    () =>
      voteExtensionLedgerProposal({
        file,
        settings: beta,
        proposalId: expiring.id,
        decision: 'approve',
        now: () => 2_000,
      }),
    'E_EXTENSION_RELEASE_QUORUM_STATE',
  );
  const summary = summarizeExtensionLedgerQuorum(file, 2_000);
  assert.equal(summary.expired, 1);
  assert.equal(summary.pending, 0);
  assert.equal(summary.proposals[0]?.state, 'expired');
  // The file is still pending until another mutation writes the normalized view.
  assert.equal(readExtensionLedgerQuorum(file).proposals[0]?.state, 'pending');

  const file2 = newLedgerFile();
  const current = proposeExtensionLedgerProposal({
    file: file2,
    settings: alpha,
    kind: 'release-gate-decision',
    payload: '{"n":1}',
    now: () => 100,
  });
  const obsolete = proposeExtensionLedgerProposal({
    file: file2,
    settings: beta,
    kind: 'release-gate-decision',
    payload: '{"n":2}',
    now: () => 100,
  });
  assert.equal(obsolete.id, 'q-2');
  voteExtensionLedgerProposal({
    file: file2,
    settings: gamma,
    proposalId: current.id,
    decision: 'approve',
    now: () => 200,
  });
  expectNovaError(
    () =>
      voteExtensionLedgerProposal({
        file: file2,
        settings: gamma,
        proposalId: obsolete.id,
        decision: 'approve',
        now: () => 300,
      }),
    'E_EXTENSION_RELEASE_QUORUM_STATE',
  );
  const staleSummary = summarizeExtensionLedgerQuorum(file2, 300);
  assert.equal(staleSummary.revision, 1);
  assert.equal(staleSummary.committed, 1);
  assert.equal(staleSummary.stale, 1);
  const stale = staleSummary.proposals.find((entry) => entry.id === obsolete.id);
  assert.equal(stale?.state, 'stale');
  assert.equal(stale?.decidedAt, 300);
});

test('a throwing commit hook leaves the proposal pending and retryable', () => {
  const file = newLedgerFile();
  const alpha = settingsOf('alpha');
  const beta = settingsOf('beta');
  const proposal = proposeExtensionLedgerProposal({
    file,
    settings: alpha,
    kind: 'release-gate-decision',
    payload: '{}',
    now: () => 100,
  });
  assert.throws(
    () =>
      voteExtensionLedgerProposal({
        file,
        settings: beta,
        proposalId: proposal.id,
        decision: 'approve',
        now: () => 200,
        commit: () => {
          throw new Error('apply failed');
        },
      }),
    (error: unknown) => error instanceof Error && error.message === 'apply failed',
  );
  const afterFailure = readExtensionLedgerQuorum(file);
  assert.equal(afterFailure.revision, 0);
  assert.equal(afterFailure.proposals[0]?.state, 'pending');
  assert.equal(afterFailure.proposals[0]?.votes.length, 1);
  const retried = voteExtensionLedgerProposal({
    file,
    settings: beta,
    proposalId: proposal.id,
    decision: 'approve',
    now: () => 300,
    commit: () => 'ok',
  });
  assert.equal(retried.outcome, 'committed');
  assert.equal(retried.commitResult, 'ok');
  assert.equal(readExtensionLedgerQuorum(file).revision, 1);
});

test('an exhausted commit revision refuses votes before running the hook', () => {
  const file = newLedgerFile();
  writeRaw(
    file,
    validDocument(
      { revision: Number.MAX_SAFE_INTEGER, nextProposal: 2 },
      [validProposal({ id: 'q-1', baseRevision: Number.MAX_SAFE_INTEGER })],
    ),
  );
  let called = false;
  expectNovaError(
    () =>
      voteExtensionLedgerProposal({
        file,
        settings: settingsOf('beta'),
        proposalId: 'q-1',
        decision: 'approve',
        now: () => 500,
        commit: () => {
          called = true;
          return 'never';
        },
      }),
    'E_EXTENSION_RELEASE_STORE_FAILED',
  );
  assert.equal(called, false);
  assert.equal(readExtensionLedgerQuorum(file).revision, Number.MAX_SAFE_INTEGER);
});

test('summary counts states, bounds recent proposals and redacts payload and reasons', () => {
  const empty = summarizeExtensionLedgerQuorum(newLedgerFile(), 100);
  assert.deepEqual(empty, {
    revision: 0,
    pending: 0,
    committed: 0,
    rejected: 0,
    expired: 0,
    stale: 0,
    proposals: [],
  });
  const file = newLedgerFile();
  const alpha = settingsOf('alpha', { writers: ['alpha', 'beta', 'gamma'], quorum: 2, ttlMs: 1_000 });
  const beta = settingsOf('beta', { writers: ['alpha', 'beta', 'gamma'], quorum: 2, ttlMs: 1_000 });
  const gamma = settingsOf('gamma', { writers: ['alpha', 'beta', 'gamma'], quorum: 2, ttlMs: 1_000 });
  for (let index = 0; index < 10; index += 1) {
    const proposal = proposeExtensionLedgerProposal({
      file,
      settings: alpha,
      kind: 'release-gate-decision',
      payload: `{"secret":${index}}`,
      now: () => 100 + index,
    });
    if (index === 0) {
      voteExtensionLedgerProposal({
        file,
        settings: beta,
        proposalId: proposal.id,
        decision: 'approve',
        reason: 'top-secret',
        now: () => 200,
      });
    }
    if (index === 1) {
      voteExtensionLedgerProposal({
        file,
        settings: beta,
        proposalId: proposal.id,
        decision: 'reject',
        now: () => 200,
      });
      voteExtensionLedgerProposal({
        file,
        settings: gamma,
        proposalId: proposal.id,
        decision: 'reject',
        now: () => 210,
      });
    }
  }
  const summary = summarizeExtensionLedgerQuorum(file, 5_000);
  assert.equal(summary.revision, 1);
  assert.equal(summary.committed, 1);
  assert.equal(summary.rejected, 1);
  assert.equal(summary.expired, 8);
  assert.equal(summary.pending, 0);
  assert.equal(summary.stale, 0);
  assert.equal(summary.proposals.length, 8);
  assert.equal(summary.proposals[0]?.id, 'q-3');
  assert.equal(summary.proposals.at(-1)?.id, 'q-10');
  assert.ok(summary.proposals.every((proposal) => proposal.state === 'expired'));
  const serialized = JSON.stringify(summary);
  assert.equal(serialized.includes('secret'), false);
  assert.equal(serialized.includes('top-secret'), false);

  const detailFile = newLedgerFile();
  const detail = proposeExtensionLedgerProposal({
    file: detailFile,
    settings: alpha,
    kind: 'release-gate-decision',
    payload: '{"hidden":true}',
    now: () => 100,
  });
  voteExtensionLedgerProposal({
    file: detailFile,
    settings: beta,
    proposalId: detail.id,
    decision: 'approve',
    reason: 'top-secret',
    now: () => 200,
  });
  const detailed = summarizeExtensionLedgerQuorum(detailFile, 300);
  const detailedText = JSON.stringify(detailed);
  assert.equal(detailedText.includes('hidden'), false);
  assert.equal(detailedText.includes('top-secret'), false);
  assert.deepEqual(detailed.proposals[0], {
    id: 'q-1',
    kind: 'release-gate-decision',
    state: 'committed',
    proposer: 'alpha',
    baseRevision: 0,
    createdAt: 100,
    expiresAt: 1_100,
    approvals: 2,
    rejections: 0,
    votes: [
      { writerId: 'alpha', decision: 'approve', at: 100 },
      { writerId: 'beta', decision: 'approve', at: 200 },
    ],
    decidedAt: 200,
    commitRevision: 1,
  });
});

test('read documents expose frozen proposals and cloned votes', () => {
  const file = newLedgerFile();
  const alpha = settingsOf('alpha');
  proposeExtensionLedgerProposal({
    file,
    settings: alpha,
    kind: 'release-gate-decision',
    payload: '{}',
    now: () => 100,
  });
  const doc: ExtensionLedgerQuorumDocument = readExtensionLedgerQuorum(file);
  assert.equal(Object.isFrozen(doc), true);
  assert.equal(Object.isFrozen(doc.proposals), true);
  assert.equal(Object.isFrozen(doc.proposals[0]?.votes), true);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).schema, EXTENSION_LEDGER_QUORUM_SCHEMA);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  EXTENSION_RELEASE_GATE_SCHEMA,
  ExtensionReleaseGateStore,
  MAX_EXTENSION_RELEASE_GATE_RECORDS,
  appendExtensionReleaseGateRecord,
  decideExtensionReleaseGate,
  findExtensionReleaseGateRecord,
  parseExtensionReleaseGateDecisionBody,
  parseExtensionReleaseGatePolicy,
  replaceExtensionReleaseGateRecord,
  type ExtensionReleaseGateRecord,
  type ResolvedExtensionReleaseGatePolicy,
} from '../src/http/release-gate.ts';

function record(overrides: Partial<ExtensionReleaseGateRecord> = {}): ExtensionReleaseGateRecord {
  return {
    id: 'rel-approval-1',
    slotId: 'ai',
    action: 'updated',
    fromVersion: '1.0.0',
    fromEntry: '/srv/ai/1.0.0/index.js',
    toVersion: '2.0.0',
    toEntry: '/srv/ai/2.0.0/index.js',
    requestedAt: 100,
    state: 'pending',
    quorum: 1,
    signoffs: [],
    ...overrides,
  };
}

const policy: ResolvedExtensionReleaseGatePolicy = {
  actions: ['added', 'removed', 'updated'],
  slots: [],
  quorum: 1,
  rules: [],
};

test('release gate policy parsing validates its closed shape', () => {
  const defaults = parseExtensionReleaseGatePolicy({});
  assert.deepEqual(defaults, {
    actions: ['added', 'removed', 'updated'],
    slots: [],
    quorum: 1,
    rules: [],
  });
  assert.equal(Object.isFrozen(defaults), true);
  assert.equal(Object.isFrozen(defaults.actions), true);
  assert.equal(Object.isFrozen(defaults.slots), true);
  assert.equal(Object.isFrozen(defaults.rules), true);

  const narrowed = parseExtensionReleaseGatePolicy({ actions: ['updated'], slots: ['ai', 'monitor'] });
  assert.deepEqual(narrowed, {
    actions: ['updated'],
    slots: ['ai', 'monitor'],
    quorum: 1,
    rules: [],
  });
  assert.equal(Object.isFrozen(narrowed.actions), true);

  assert.equal(parseExtensionReleaseGatePolicy({ quorum: 1 }).quorum, 1);
  assert.equal(parseExtensionReleaseGatePolicy({ quorum: 3 }).quorum, 3);
  assert.equal(parseExtensionReleaseGatePolicy({ quorum: 10 }).quorum, 10);
  for (const quorum of [null, 0, -1, 1.5, '2', 11]) {
    assert.throws(
      () => parseExtensionReleaseGatePolicy({ quorum }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionReleases.gate.quorum',
    );
  }

  for (const bad of [null, [], 'gate', 7, true]) {
    assert.throws(
      () => parseExtensionReleaseGatePolicy(bad),
      (error: unknown) => error instanceof ConfigError && error.path === 'extensionReleases.gate',
    );
  }
  assert.throws(
    () => parseExtensionReleaseGatePolicy({ extra: true }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'extensionReleases.gate.extra',
  );
  for (const actions of [null, 'added', [], ['bogus'], ['updated', 'updated']]) {
    assert.throws(
      () => parseExtensionReleaseGatePolicy({ actions }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionReleases.gate.actions',
    );
  }
  for (const slots of [null, 'ai', [], [''], [7], ['ai', 'ai'], ['x'.repeat(65)]]) {
    assert.throws(
      () => parseExtensionReleaseGatePolicy({ slots }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionReleases.gate.slots',
    );
  }
  assert.throws(
    () => parseExtensionReleaseGatePolicy({ actions: [] }, 'custom.gate'),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'custom.gate.actions',
  );
});

test('release gate conditional rules validate their closed shape and normalize', () => {
  const parsed = parseExtensionReleaseGatePolicy({
    rules: [
      { minMajorDelta: 1, quorum: 3 },
      { actions: ['added'], toMajorAtLeast: 2 },
      { slots: ['ai'], actions: ['updated'], minMajorDelta: 2, toMajorAtLeast: 4, quorum: 2 },
      { slots: [] },
    ],
  });
  assert.deepEqual(parsed.rules, [
    {
      actions: ['added', 'removed', 'updated'],
      slots: [],
      minMajorDelta: 1,
      quorum: 3,
    },
    {
      actions: ['added'],
      slots: [],
      toMajorAtLeast: 2,
      quorum: 1,
    },
    {
      actions: ['updated'],
      slots: ['ai'],
      minMajorDelta: 2,
      toMajorAtLeast: 4,
      quorum: 2,
    },
    {
      actions: ['added', 'removed', 'updated'],
      slots: [],
      quorum: 1,
    },
  ]);
  assert.equal(Object.isFrozen(parsed.rules), true);
  for (const rule of parsed.rules) {
    assert.equal(Object.isFrozen(rule), true);
    assert.equal(Object.isFrozen(rule.actions), true);
    assert.equal(Object.isFrozen(rule.slots), true);
  }
  assert.deepEqual(parseExtensionReleaseGatePolicy({ rules: parsed.rules }).rules, parsed.rules);
  assert.deepEqual(parseExtensionReleaseGatePolicy({ rules: [{ toMajorAtLeast: 0, quorum: 10 }] }).rules, [
    { actions: ['added', 'removed', 'updated'], slots: [], toMajorAtLeast: 0, quorum: 10 },
  ]);
  assert.deepEqual(parseExtensionReleaseGatePolicy({ rules: [{ slots: [] }] }).rules, [
    { actions: ['added', 'removed', 'updated'], slots: [], quorum: 1 },
  ]);
  for (const rules of [null, 'rule', [], {}]) {
    assert.throws(
      () => parseExtensionReleaseGatePolicy({ rules }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionReleases.gate.rules',
    );
  }
  assert.throws(
    () => parseExtensionReleaseGatePolicy({ rules: Array.from({ length: 17 }, () => ({ slots: ['ai'] })) }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'extensionReleases.gate.rules',
  );
  for (const [rule, path] of [
    [5, 'extensionReleases.gate.rules[0]'],
    [{ quorum: 2 }, 'extensionReleases.gate.rules[0]'],
    [{ extra: true }, 'extensionReleases.gate.rules[0].extra'],
    [{ actions: [] }, 'extensionReleases.gate.rules[0].actions'],
    [{ actions: ['bogus'] }, 'extensionReleases.gate.rules[0].actions'],
    [{ actions: ['updated', 'updated'] }, 'extensionReleases.gate.rules[0].actions'],
    [{ slots: 'ai' }, 'extensionReleases.gate.rules[0].slots'],
    [{ slots: [''] }, 'extensionReleases.gate.rules[0].slots'],
    [{ slots: ['ai', 'ai'] }, 'extensionReleases.gate.rules[0].slots'],
    [{ minMajorDelta: 0 }, 'extensionReleases.gate.rules[0].minMajorDelta'],
    [{ minMajorDelta: 1.5 }, 'extensionReleases.gate.rules[0].minMajorDelta'],
    [{ minMajorDelta: 1001 }, 'extensionReleases.gate.rules[0].minMajorDelta'],
    [{ minMajorDelta: '1' }, 'extensionReleases.gate.rules[0].minMajorDelta'],
    [{ toMajorAtLeast: -1 }, 'extensionReleases.gate.rules[0].toMajorAtLeast'],
    [{ toMajorAtLeast: 1001 }, 'extensionReleases.gate.rules[0].toMajorAtLeast'],
    [{ toMajorAtLeast: 1.5 }, 'extensionReleases.gate.rules[0].toMajorAtLeast'],
    [{ slots: ['ai'], quorum: 0 }, 'extensionReleases.gate.rules[0].quorum'],
    [{ slots: ['ai'], quorum: 11 }, 'extensionReleases.gate.rules[0].quorum'],
  ] as const) {
    assert.throws(
      () => parseExtensionReleaseGatePolicy({ rules: [rule] }),
      (error: unknown) => error instanceof ConfigError && error.path === path,
    );
  }
});

test('release gate decision bodies validate their closed shape', () => {
  assert.deepEqual(parseExtensionReleaseGateDecisionBody(undefined), {});
  assert.deepEqual(parseExtensionReleaseGateDecisionBody({}), {});
  assert.deepEqual(parseExtensionReleaseGateDecisionBody({ decidedBy: 'ops' }), {
    decidedBy: 'ops',
  });
  assert.deepEqual(parseExtensionReleaseGateDecisionBody({ reason: 'window' }), {
    reason: 'window',
  });
  assert.deepEqual(
    parseExtensionReleaseGateDecisionBody({ decidedBy: 'ops', reason: 'window' }),
    { decidedBy: 'ops', reason: 'window' },
  );
  for (const bad of [null, [], 'body', 7]) {
    assert.throws(
      () => parseExtensionReleaseGateDecisionBody(bad),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_VALIDATION_FAILED' &&
        /body must be a JSON object/.test(error.message),
    );
  }
  assert.throws(
    () => parseExtensionReleaseGateDecisionBody({ extra: true }),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_VALIDATION_FAILED' &&
      /body\.extra is not a supported field/.test(error.message),
  );
  for (const decidedBy of ['', 5, 'x'.repeat(65)]) {
    assert.throws(
      () => parseExtensionReleaseGateDecisionBody({ decidedBy }),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_VALIDATION_FAILED' &&
        /body\.decidedBy/.test(error.message),
    );
  }
  for (const reason of ['', 5, 'x'.repeat(513)]) {
    assert.throws(
      () => parseExtensionReleaseGateDecisionBody({ reason }),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_VALIDATION_FAILED' &&
        /body\.reason/.test(error.message),
    );
  }
});

test('release gate decisions cover policy matching, pending reuse and decisions', () => {
  const input = {
    slotId: 'ai',
    version: '2.0.0',
    entry: '/srv/ai/2.0.0/index.js',
    change: { action: 'updated' as const, fromVersion: '1.0.0', fromEntry: '/srv/ai/1.0.0/index.js' },
    now: 500,
    id: 'new-id',
  };
  assert.deepEqual(decideExtensionReleaseGate(policy, [], { ...input, change: null }), {
    kind: 'skip',
  });
  assert.deepEqual(
    decideExtensionReleaseGate(policy, [record({ state: 'approved' })], { ...input, change: null }),
    { kind: 'allow', record: record({ state: 'approved' }) },
  );
  assert.deepEqual(
    decideExtensionReleaseGate(policy, [record({ state: 'applied' })], { ...input, change: null }),
    { kind: 'skip' },
  );
  assert.deepEqual(
    decideExtensionReleaseGate({ actions: ['added'], slots: [], quorum: 1, rules: [] }, [], input),
    { kind: 'skip' },
  );
  assert.deepEqual(
    decideExtensionReleaseGate(
      { actions: ['updated'], slots: ['monitor'], quorum: 1, rules: [] },
      [],
      input,
    ),
    { kind: 'skip' },
  );

  const opened = decideExtensionReleaseGate(policy, [], input);
  assert.deepEqual(opened, {
    kind: 'required',
    record: record({ id: 'new-id', requestedAt: 500 }),
  });

  const quorumTwo = decideExtensionReleaseGate({ ...policy, quorum: 2 }, [], input);
  assert.deepEqual(quorumTwo, {
    kind: 'required',
    record: record({ id: 'new-id', requestedAt: 500, quorum: 2 }),
  });

  const withoutEntry = decideExtensionReleaseGate(policy, [], { ...input, entry: undefined });
  assert.deepEqual(withoutEntry, {
    kind: 'required',
    record: record({ id: 'new-id', requestedAt: 500, toEntry: '' }),
  });
  const emptyEntryRecord = record({ toEntry: '' });
  assert.deepEqual(decideExtensionReleaseGate(policy, [emptyEntryRecord, record()], { ...input, entry: undefined }), {
    kind: 'required',
    record: emptyEntryRecord,
  });

  const pending = record({ state: 'pending' });
  assert.deepEqual(decideExtensionReleaseGate(policy, [record({ id: 'old' }), pending], input), {
    kind: 'required',
    record: pending,
  });
  const rejected = record({ state: 'rejected' });
  assert.deepEqual(decideExtensionReleaseGate(policy, [rejected], input), {
    kind: 'rejected',
    record: rejected,
  });
  const otherEntry = record({ id: 'other', toEntry: '/srv/ai/2.0.0/other.js' });
  for (const state of ['approved', 'applied', 'failed'] as const) {
    const allowed = record({ state });
    assert.deepEqual(
      decideExtensionReleaseGate(policy, [otherEntry, allowed], input),
      { kind: 'allow', record: allowed },
    );
  }
  assert.deepEqual(
    decideExtensionReleaseGate(policy, [record({ state: 'approved' })], {
      ...input,
      change: { action: 'added', fromVersion: null, fromEntry: null },
    }),
    { kind: 'allow', record: record({ state: 'approved' }) },
  );
});

test('release gate conditional rules raise quorum and widen gating by severity', () => {
  const base: ResolvedExtensionReleaseGatePolicy = {
    actions: ['updated'],
    slots: [],
    quorum: 1,
    rules: [],
  };
  const input = {
    slotId: 'ai',
    version: '2.0.0',
    entry: '/srv/ai/2.0.0/index.js',
    change: { action: 'updated' as const, fromVersion: '1.0.0', fromEntry: '/srv/ai/1.0.0/index.js' },
    now: 500,
    id: 'rule-id',
  };
  const majorRule: ResolvedExtensionReleaseGatePolicy = {
    ...base,
    rules: [
      {
        actions: ['updated'],
        slots: [],
        minMajorDelta: 1,
        quorum: 3,
      },
    ],
  };
  assert.deepEqual(decideExtensionReleaseGate(majorRule, [], input), {
    kind: 'required',
    record: record({ id: 'rule-id', requestedAt: 500, quorum: 3 }),
  });
  assert.deepEqual(
    decideExtensionReleaseGate(majorRule, [], { ...input, version: '1.1.0', change: { action: 'updated', fromVersion: '1.0.0', fromEntry: '/srv/ai/1.0.0/index.js' } }),
    {
      kind: 'required',
      record: record({ id: 'rule-id', requestedAt: 500, toVersion: '1.1.0', quorum: 1 }),
    },
  );
  assert.deepEqual(
    decideExtensionReleaseGate(majorRule, [], {
      ...input,
      version: '3.0.0',
      change: { action: 'added', fromVersion: null, fromEntry: null },
    }),
    { kind: 'skip' },
  );
  assert.deepEqual(
    decideExtensionReleaseGate(majorRule, [], {
      ...input,
      version: '3.0.0',
      change: { action: 'updated', fromVersion: null, fromEntry: null },
    }),
    {
      kind: 'required',
      record: record({
        id: 'rule-id',
        requestedAt: 500,
        fromVersion: null,
        fromEntry: null,
        toVersion: '3.0.0',
        quorum: 1,
      }),
    },
  );
  assert.deepEqual(
    decideExtensionReleaseGate(majorRule, [], {
      ...input,
      change: { action: 'updated', fromVersion: 'nightly', fromEntry: '/srv/ai/nightly/index.js' },
    }),
    { kind: 'required', record: record({ id: 'rule-id', requestedAt: 500, fromVersion: 'nightly', fromEntry: '/srv/ai/nightly/index.js', quorum: 1 }) },
  );
  assert.deepEqual(
    decideExtensionReleaseGate(majorRule, [], { ...input, version: '02.0.0' }),
    { kind: 'required', record: record({ id: 'rule-id', requestedAt: 500, toVersion: '02.0.0', quorum: 1 }) },
  );
  assert.deepEqual(
    decideExtensionReleaseGate(majorRule, [], {
      ...input,
      version: '99999999999999999999.0.0',
      change: { action: 'updated', fromVersion: '1.0.0', fromEntry: '/srv/ai/1.0.0/index.js' },
    }),
    {
      kind: 'required',
      record: record({
        id: 'rule-id',
        requestedAt: 500,
        toVersion: '99999999999999999999.0.0',
        quorum: 1,
      }),
    },
  );

  const targetRule: ResolvedExtensionReleaseGatePolicy = {
    actions: ['updated'],
    slots: [],
    quorum: 1,
    rules: [{ actions: ['updated'], slots: ['ai'], toMajorAtLeast: 2, quorum: 2 }],
  };
  assert.equal(
    (decideExtensionReleaseGate(targetRule, [], input) as { record: ExtensionReleaseGateRecord }).record.quorum,
    2,
  );
  assert.equal(
    (decideExtensionReleaseGate(targetRule, [], { ...input, version: '1.9.9' }) as { record: ExtensionReleaseGateRecord }).record.quorum,
    1,
  );
  assert.equal(
    (decideExtensionReleaseGate(targetRule, [], { ...input, version: 'nightly' }) as { record: ExtensionReleaseGateRecord }).record.quorum,
    1,
  );
  assert.deepEqual(decideExtensionReleaseGate(targetRule, [], { ...input, slotId: 'monitor' }), {
    kind: 'required',
    record: record({ id: 'rule-id', requestedAt: 500, slotId: 'monitor', quorum: 1 }),
  });

  const widened: ResolvedExtensionReleaseGatePolicy = {
    actions: ['added'],
    slots: [],
    quorum: 1,
    rules: [
      { actions: ['updated'], slots: ['ai'], minMajorDelta: 1, toMajorAtLeast: 2, quorum: 2 },
      { actions: ['updated'], slots: [], toMajorAtLeast: 2, quorum: 4 },
      { actions: ['removed'], slots: [], quorum: 5 },
    ],
  };
  assert.deepEqual(decideExtensionReleaseGate(widened, [], input), {
    kind: 'required',
    record: record({ id: 'rule-id', requestedAt: 500, quorum: 4 }),
  });
  assert.deepEqual(
    decideExtensionReleaseGate({ ...widened, actions: ['updated'], quorum: 6 }, [], input),
    {
      kind: 'required',
      record: record({ id: 'rule-id', requestedAt: 500, quorum: 6 }),
    },
  );
  assert.deepEqual(
    decideExtensionReleaseGate(widened, [], {
      ...input,
      change: { action: 'removed', fromVersion: '1.0.0', fromEntry: '/srv/ai/1.0.0/index.js' },
    }),
    {
      kind: 'required',
      record: record({ id: 'rule-id', requestedAt: 500, action: 'removed', quorum: 5 }),
    },
  );
  assert.deepEqual(
    decideExtensionReleaseGate(widened, [], {
      ...input,
      slotId: 'monitor',
      version: '1.9.0',
    }),
    { kind: 'skip' },
  );
});

test('release gate record helpers append, bound, replace and find', () => {
  const first = record({ id: 'first' });
  const second = record({ id: 'second' });
  assert.deepEqual(appendExtensionReleaseGateRecord([first], second), [first, second]);
  const full = Array.from({ length: MAX_EXTENSION_RELEASE_GATE_RECORDS }, (_, index) =>
    record({ id: `id-${index}`, requestedAt: index }),
  );
  const appended = appendExtensionReleaseGateRecord(full, record({ id: 'latest' }));
  assert.equal(appended.length, MAX_EXTENSION_RELEASE_GATE_RECORDS);
  assert.equal(appended[0]?.id, 'id-1');
  assert.equal(appended[appended.length - 1]?.id, 'latest');

  const replaced = replaceExtensionReleaseGateRecord([first, second], { ...first, state: 'approved' });
  assert.deepEqual(replaced, [{ ...first, state: 'approved' }, second]);
  assert.deepEqual(replaceExtensionReleaseGateRecord([first], record({ id: 'unknown' })), [first]);

  assert.deepEqual(findExtensionReleaseGateRecord([first, second], 'second'), second);
  assert.equal(findExtensionReleaseGateRecord([first, second], 'missing'), undefined);
});

test('release gate store persists, trims and tolerates malformed checkpoints', () => {
  for (const bad of [
    null,
    [],
    {},
    { file: '' },
    { file: 5 },
  ]) {
    assert.throws(
      () => new ExtensionReleaseGateStore(bad as unknown as { file: string }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionReleases.gateFile',
    );
  }
  const dir = mkdtempSync(join(tmpdir(), 'novadb-relgate-'));
  try {
    const file = join(dir, 'gate.json');
    const store = new ExtensionReleaseGateStore({ file });
    assert.deepEqual(store.read('/srv/releases.json'), []);

    const decided = record({
      id: 'rel-approval-decided',
      state: 'applied',
      decidedAt: 200,
      decidedBy: 'ops',
      reason: 'window',
    });
    const failed = record({ id: 'rel-approval-2', state: 'failed', error: 'unreadable' });
    assert.equal(store.write('/srv/releases.json', [record(), decided, failed]), true);
    const read = store.read('/srv/releases.json');
    assert.deepEqual(read, [record(), decided, failed]);
    assert.deepEqual(read[2], failed);
    assert.deepEqual(store.read('/srv/other.json'), []);

    const onDisk = JSON.parse(readFileSync(file, 'utf8')) as {
      schema: number;
      manifest: string;
      records: unknown[];
    };
    assert.equal(onDisk.schema, EXTENSION_RELEASE_GATE_SCHEMA);
    assert.equal(onDisk.manifest, '/srv/releases.json');
    assert.equal(onDisk.records.length, 3);

    for (const raw of [
      '{',
      '[]',
      JSON.stringify({ schema: 2, manifest: '/srv/releases.json', records: [] }),
      JSON.stringify({ schema: EXTENSION_RELEASE_GATE_SCHEMA, manifest: '/srv/other.json', records: [] }),
      JSON.stringify({ schema: EXTENSION_RELEASE_GATE_SCHEMA, manifest: '/srv/releases.json', records: {} }),
    ]) {
      writeFileSync(file, raw, 'utf8');
      assert.deepEqual(store.read('/srv/releases.json'), []);
    }

    const valid = record({ id: 'valid' });
    const malformed = [
      null,
      {},
      record({ id: '' }),
      record({ id: 'x'.repeat(129) }),
      record({ id: 'bad-slot-empty', slotId: '' }),
      record({ id: 'bad-slot-long', slotId: 'x'.repeat(65) }),
      record({ id: 'bad-action', action: 'bogus' as unknown as ExtensionReleaseGateRecord['action'] }),
      record({ id: 'bad-from-version', fromVersion: 5 as unknown as string }),
      record({ id: 'bad-from-version-long', fromVersion: 'x'.repeat(65) }),
      record({ id: 'bad-from-entry', fromEntry: '' }),
      record({ id: 'bad-from-entry-long', fromEntry: 'x'.repeat(4097) }),
      record({ id: 'bad-to-version', toVersion: '' }),
      record({ id: 'bad-to-version-long', toVersion: 'x'.repeat(65) }),
      record({ id: 'bad-to-entry', toEntry: '' }),
      record({ id: 'bad-to-entry-long', toEntry: 'x'.repeat(4097) }),
      record({ id: 'bad-requested-at', requestedAt: -1 }),
      record({ id: 'bad-requested-float', requestedAt: 1.5 }),
      record({ id: 'bad-state', state: 'bogus' as unknown as ExtensionReleaseGateRecord['state'] }),
      record({ id: 'bad-decided-at', decidedAt: -1 }),
      record({ id: 'bad-decided-by', decidedBy: '' }),
      record({ id: 'bad-decided-by-long', decidedBy: 'x'.repeat(65) }),
      record({ id: 'bad-reason', reason: '' }),
      record({ id: 'bad-reason-long', reason: 'x'.repeat(513) }),
      record({ id: 'bad-error', error: '' }),
      record({ id: 'bad-error-long', error: 'x'.repeat(1025) }),
      record({ id: 'bad-quorum-low', quorum: 0 }),
      record({ id: 'bad-quorum-high', quorum: 11 }),
      record({ id: 'bad-quorum-float', quorum: 1.5 }),
      record({ id: 'bad-expires-at-null', expiresAt: null as unknown as number }),
      record({ id: 'bad-expires-at-float', expiresAt: 100.5 }),
      record({ id: 'bad-expires-at-negative', expiresAt: -1 }),
      record({ id: 'bad-expires-at-before', expiresAt: 99 }),
      record({
        id: 'bad-signoffs',
        signoffs: 'sre' as unknown as ExtensionReleaseGateRecord['signoffs'],
      }),
      record({
        id: 'bad-signoffs-entry',
        signoffs: [null] as unknown as ExtensionReleaseGateRecord['signoffs'],
      }),
      record({ id: 'bad-signoff-at', signoffs: [{ decidedAt: -1 }] }),
      record({ id: 'bad-signoff-by', signoffs: [{ decidedBy: '', decidedAt: 1 }] }),
      record({ id: 'bad-signoff-reason', signoffs: [{ decidedAt: 1, reason: '' }] }),
      valid,
      record({ id: 'valid' }),
      record({ id: 'timed', expiresAt: 300 }),
      record({ id: 'null-versions', fromVersion: null, fromEntry: null }),
      {
        id: 'legacy',
        slotId: 'ai',
        action: 'updated',
        fromVersion: '1.0.0',
        fromEntry: '/srv/ai/1.0.0/index.js',
        toVersion: '2.0.0',
        toEntry: '/srv/ai/2.0.0/index.js',
        requestedAt: 100,
        state: 'pending',
      },
      record({
        id: 'signed',
        quorum: 2,
        signoffs: [{ decidedBy: 'sre', decidedAt: 150, reason: 'window' }, { decidedAt: 160 }],
      }),
    ];
    writeFileSync(
      file,
      JSON.stringify({
        schema: EXTENSION_RELEASE_GATE_SCHEMA,
        manifest: '/srv/releases.json',
        records: malformed,
      }),
      'utf8',
    );
    const kept = store.read('/srv/releases.json');
    assert.deepEqual(
      kept.map((entry) => entry.id),
      ['valid', 'timed', 'null-versions', 'legacy', 'signed'],
    );
    assert.deepEqual(kept[1], record({ id: 'timed', expiresAt: 300 }));
    assert.deepEqual(kept[3], record({ id: 'legacy' }));
    assert.deepEqual(kept[4], record({
      id: 'signed',
      quorum: 2,
      signoffs: [{ decidedBy: 'sre', decidedAt: 150, reason: 'window' }, { decidedAt: 160 }],
    }));

    const many = Array.from({ length: MAX_EXTENSION_RELEASE_GATE_RECORDS + 3 }, (_, index) =>
      record({ id: `many-${index}` }),
    );
    writeFileSync(
      file,
      JSON.stringify({
        schema: EXTENSION_RELEASE_GATE_SCHEMA,
        manifest: '/srv/releases.json',
        records: many,
      }),
      'utf8',
    );
    const trimmed = store.read('/srv/releases.json');
    assert.equal(trimmed.length, MAX_EXTENSION_RELEASE_GATE_RECORDS);
    assert.equal(trimmed[0]?.id, 'many-3');
    assert.equal(trimmed[trimmed.length - 1]?.id, `many-${MAX_EXTENSION_RELEASE_GATE_RECORDS + 2}`);

    const fileAsDir = join(dir, 'regular.txt');
    writeFileSync(fileAsDir, 'occupied', 'utf8');
    const unusableParent = new ExtensionReleaseGateStore({ file: join(fileAsDir, 'gate.json') });
    assert.equal(unusableParent.write('/srv/releases.json', [record()]), false);
    const directoryTarget = new ExtensionReleaseGateStore({ file: join(dir, 'target-dir') });
    mkdirSync(join(dir, 'target-dir'));
    assert.equal(directoryTarget.write('/srv/releases.json', [record()]), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate ttlMs bounds apply to the policy and its rules', () => {
  assert.deepEqual(parseExtensionReleaseGatePolicy({ ttlMs: 1_000 }), {
    actions: ['added', 'removed', 'updated'],
    slots: [],
    quorum: 1,
    ttlMs: 1_000,
    rules: [],
  });
  assert.equal(parseExtensionReleaseGatePolicy({ ttlMs: 604_800_000 }).ttlMs, 604_800_000);
  const parsed = parseExtensionReleaseGatePolicy({
    ttlMs: 60_000,
    rules: [{ slots: ['ai'], ttlMs: 5_000 }],
  });
  assert.equal(parsed.ttlMs, 60_000);
  assert.equal(parsed.rules[0]?.ttlMs, 5_000);
  assert.equal(Object.isFrozen(parsed), true);
  assert.deepEqual(parseExtensionReleaseGatePolicy({ rules: parsed.rules }).rules, parsed.rules);
  for (const ttlMs of [null, 0, -1, 999, 604_800_001, 1.5, '1000']) {
    assert.throws(
      () => parseExtensionReleaseGatePolicy({ ttlMs }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionReleases.gate.ttlMs',
    );
    assert.throws(
      () => parseExtensionReleaseGatePolicy({ rules: [{ slots: ['ai'], ttlMs }] }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.path === 'extensionReleases.gate.rules[0].ttlMs',
    );
  }
  assert.throws(
    () => parseExtensionReleaseGatePolicy({ rules: [{ ttlMs: 1_000 }] }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'extensionReleases.gate.rules[0]',
  );
});

test('release gate records expire at the captured deadline and reopen after expiry', () => {
  const ttlPolicy: ResolvedExtensionReleaseGatePolicy = {
    actions: ['updated'],
    slots: [],
    quorum: 2,
    ttlMs: 3_000,
    rules: [],
  };
  const input = {
    slotId: 'ai',
    version: '2.0.0',
    entry: '/srv/ai/2.0.0/index.js',
    change: {
      action: 'updated' as const,
      fromVersion: '1.0.0',
      fromEntry: '/srv/ai/1.0.0/index.js',
    },
    now: 500,
    id: 'ttl-id',
  };
  assert.deepEqual(decideExtensionReleaseGate(ttlPolicy, [], input), {
    kind: 'required',
    record: record({ id: 'ttl-id', requestedAt: 500, quorum: 2, expiresAt: 3_500 }),
  });
  const pending = record({ id: 'ttl-id', requestedAt: 500, quorum: 2, expiresAt: 3_500 });
  assert.deepEqual(
    decideExtensionReleaseGate(ttlPolicy, [pending], { ...input, now: 3_499, id: 'next' }),
    { kind: 'required', record: pending },
  );
  assert.deepEqual(
    decideExtensionReleaseGate(ttlPolicy, [pending], { ...input, now: 3_500, id: 'next' }),
    { kind: 'expired', record: pending },
  );
  const expired = record({
    id: 'old',
    requestedAt: 500,
    quorum: 2,
    expiresAt: 3_500,
    state: 'expired',
  });
  assert.deepEqual(
    decideExtensionReleaseGate(ttlPolicy, [pending, expired], {
      ...input,
      now: 3_600,
      id: 'fresh',
    }),
    {
      kind: 'required',
      record: record({ id: 'fresh', requestedAt: 3_600, quorum: 2, expiresAt: 6_600 }),
    },
  );
  const rejected = record({ id: 'rejected', state: 'rejected', expiresAt: 3_500 });
  assert.deepEqual(
    decideExtensionReleaseGate(ttlPolicy, [rejected], { ...input, now: 9_999 }),
    { kind: 'rejected', record: rejected },
  );
  const approved = record({ id: 'approved', state: 'approved', expiresAt: 3_500 });
  assert.deepEqual(
    decideExtensionReleaseGate({ ...ttlPolicy, quorum: 1 }, [approved], { ...input, now: 9_999 }),
    { kind: 'allow', record: approved },
  );

  const ruleTtl: ResolvedExtensionReleaseGatePolicy = {
    actions: ['added'],
    slots: [],
    quorum: 1,
    rules: [
      { actions: ['updated'], slots: [], quorum: 1, ttlMs: 5_000 },
      { actions: ['updated'], slots: ['ai'], quorum: 2, ttlMs: 2_000 },
    ],
  };
  assert.deepEqual(decideExtensionReleaseGate(ruleTtl, [], input), {
    kind: 'required',
    record: record({ id: 'ttl-id', requestedAt: 500, quorum: 2, expiresAt: 2_500 }),
  });
  const baseShort: ResolvedExtensionReleaseGatePolicy = {
    ...ruleTtl,
    actions: ['updated'],
    ttlMs: 1_000,
  };
  const short = decideExtensionReleaseGate(baseShort, [], input);
  assert.equal((short as { record: ExtensionReleaseGateRecord }).record.expiresAt, 1_500);
  const ruleLong: ResolvedExtensionReleaseGatePolicy = {
    actions: ['updated'],
    slots: [],
    quorum: 1,
    ttlMs: 4_000,
    rules: [{ actions: ['updated'], slots: [], quorum: 1, ttlMs: 9_000 }],
  };
  const kept = decideExtensionReleaseGate(ruleLong, [], input);
  assert.equal((kept as { record: ExtensionReleaseGateRecord }).record.expiresAt, 4_500);
});

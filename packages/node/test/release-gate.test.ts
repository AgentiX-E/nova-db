import { test } from 'node:test';
import { createHmac } from 'node:crypto';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, NovaError } from '../src/errors.ts';
import {
  EXTENSION_RELEASE_GATE_SCHEMA,
  ExtensionReleaseGateStore,
  MAX_EXTENSION_RELEASE_GATE_RECORDS,
  appendExtensionReleaseGateRecord,
  applyExtensionReleaseGateManagedWindows,
  cloneExtensionReleaseGateFreezeWindow,
  decideExtensionReleaseGate,
  extensionReleaseGateFrozenUntil,
  extensionReleaseGateRecordFrozenUntil,
  extensionReleaseGateRedriveDelay,
  findExtensionReleaseGateRecord,
  parseExtensionReleaseGateCallbackBody,
  parseExtensionReleaseGateDeadLetterRedrivePolicy,
  parseExtensionReleaseGateDeadLetterReplayBody,
  parseExtensionReleaseGateDecisionBody,
  parseExtensionReleaseGatePolicy,
  parseExtensionReleaseGateRetryPolicy,
  parseExtensionReleaseGateSignatureTolerancePolicy,
  parseExtensionReleaseGateWebhookSigning,
  parseExtensionReleaseGateWebhookTemplate,
  releaseGateConditionFacts,
  renderExtensionReleaseGateWebhookTemplate,
  replaceExtensionReleaseGateRecord,
  selectExtensionReleaseGateSigningKey,
  signExtensionReleaseGateWebhook,
  summarizeExtensionReleaseGateEffectivePolicy,
  summarizeExtensionReleaseGateRule,
  summarizeExtensionReleaseGateSigningKeys,
  verifyExtensionReleaseGateWebhook,
  verifyExtensionReleaseGateWebhookSignature,
  type ExtensionReleaseGateChange,
  type ExtensionReleaseGateDecision,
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
  escalations: [],
  freezeWindows: [],
  rules: [],
};

test('release gate policy parsing validates its closed shape', () => {
  const defaults = parseExtensionReleaseGatePolicy({});
  assert.deepEqual(defaults, {
    actions: ['added', 'removed', 'updated'],
    slots: [],
    quorum: 1,
    escalations: [],
    freezeWindows: [],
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
    escalations: [],
    freezeWindows: [],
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
    decideExtensionReleaseGate(
      { actions: ['added'], slots: [], quorum: 1, escalations: [], freezeWindows: [], rules: [] },
      [],
      input,
    ),
    { kind: 'skip' },
  );
  assert.deepEqual(
    decideExtensionReleaseGate(
      { actions: ['updated'], slots: ['monitor'], quorum: 1, escalations: [], freezeWindows: [], rules: [] },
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
    escalations: [],
    freezeWindows: [],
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
    escalations: [],
    freezeWindows: [],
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
    escalations: [],
    freezeWindows: [],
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
    escalations: [],
    freezeWindows: [],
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
    escalations: [],
    freezeWindows: [],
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
    escalations: [],
    freezeWindows: [],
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
    escalations: [],
    freezeWindows: [],
    rules: [{ actions: ['updated'], slots: [], quorum: 1, ttlMs: 9_000 }],
  };
  const kept = decideExtensionReleaseGate(ruleLong, [], input);
  assert.equal((kept as { record: ExtensionReleaseGateRecord }).record.expiresAt, 4_500);
});


test('release gate freeze windows validate their closed shape and UTC minute bounds', () => {
  const empty = parseExtensionReleaseGatePolicy({});
  assert.deepEqual(empty.freezeWindows, []);
  assert.equal(Object.isFrozen(empty.freezeWindows), true);

  const parsed = parseExtensionReleaseGatePolicy({
    freezeWindows: [
      { days: [0, 6], startMinute: 0, endMinute: 1440 },
      { days: [3], startMinute: 600, endMinute: 900 },
    ],
  });
  assert.deepEqual(parsed.freezeWindows, [
    { days: [0, 6], startMinute: 0, endMinute: 1440 },
    { days: [3], startMinute: 600, endMinute: 900 },
  ]);
  assert.equal(Object.isFrozen(parsed.freezeWindows), true);
  assert.equal(Object.isFrozen(parsed.freezeWindows[0]), true);
  assert.equal(Object.isFrozen(parsed.freezeWindows[0]?.days), true);

  const tooMany = Array.from({ length: 17 }, () => ({
    days: [1],
    startMinute: 0,
    endMinute: 60,
  }));
  for (const freezeWindows of [null, [], 'freeze', tooMany]) {
    assert.throws(
      () => parseExtensionReleaseGatePolicy({ freezeWindows }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.path === 'extensionReleases.gate.freezeWindows',
    );
  }
  for (const freezeWindows of [[null], [7], ['sun'], [[]]]) {
    assert.throws(
      () => parseExtensionReleaseGatePolicy({ freezeWindows }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.path === 'extensionReleases.gate.freezeWindows[0]',
    );
  }
  assert.throws(
    () =>
      parseExtensionReleaseGatePolicy({
        freezeWindows: [{ days: [1], startMinute: 0, endMinute: 60, label: 'x' }],
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'extensionReleases.gate.freezeWindows[0].label',
  );
  for (const days of [undefined, [], 'mon', [7], [-1], [1.5], ['1'], [1, 1], [0, 6, 7]]) {
    assert.throws(
      () => parseExtensionReleaseGatePolicy({ freezeWindows: [{ days, startMinute: 0, endMinute: 60 }] }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.path === 'extensionReleases.gate.freezeWindows[0].days',
    );
  }
  for (const startMinute of [undefined, -1, 1440, 1.5, '60', null]) {
    assert.throws(
      () => parseExtensionReleaseGatePolicy({ freezeWindows: [{ days: [1], startMinute, endMinute: 1440 }] }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.path === 'extensionReleases.gate.freezeWindows[0].startMinute',
    );
  }
  for (const endMinute of [undefined, 0, 1441, 1.5, '60', null]) {
    assert.throws(
      () => parseExtensionReleaseGatePolicy({ freezeWindows: [{ days: [1], startMinute: 0, endMinute }] }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.path === 'extensionReleases.gate.freezeWindows[0].endMinute',
    );
  }
  for (const window of [
    { days: [1], startMinute: 600, endMinute: 600 },
    { days: [1], startMinute: 600, endMinute: 300 },
  ]) {
    assert.throws(
      () => parseExtensionReleaseGatePolicy({ freezeWindows: [window] }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.path === 'extensionReleases.gate.freezeWindows[0].endMinute',
    );
  }
  assert.throws(
    () => parseExtensionReleaseGatePolicy({ freezeWindows: [] }, 'custom.gate'),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'custom.gate.freezeWindows',
  );
});

test('release gate freeze windows evaluate weekly UTC windows and report the latest end', () => {
  // 2026-01-04 is a Sunday.
  const sundayStart = Date.UTC(2026, 0, 4);
  assert.equal(new Date(sundayStart).getUTCDay(), 0);
  assert.equal(extensionReleaseGateFrozenUntil([], sundayStart), null);

  const wholeDay = [{ days: [0], startMinute: 0, endMinute: 1440 }];
  assert.equal(extensionReleaseGateFrozenUntil(wholeDay, sundayStart), Date.UTC(2026, 0, 5));
  assert.equal(
    extensionReleaseGateFrozenUntil(wholeDay, Date.UTC(2026, 0, 4, 23, 59)),
    Date.UTC(2026, 0, 5),
  );
  assert.equal(extensionReleaseGateFrozenUntil(wholeDay, Date.UTC(2026, 0, 5, 0, 0)), null);
  assert.equal(extensionReleaseGateFrozenUntil(wholeDay, Date.UTC(2026, 0, 3, 12, 0)), null);

  const daytime = [{ days: [0], startMinute: 720, endMinute: 1020 }];
  assert.equal(extensionReleaseGateFrozenUntil(daytime, Date.UTC(2026, 0, 4, 11, 59)), null);
  assert.equal(
    extensionReleaseGateFrozenUntil(daytime, Date.UTC(2026, 0, 4, 12, 0)),
    Date.UTC(2026, 0, 4, 17, 0),
  );
  assert.equal(
    extensionReleaseGateFrozenUntil(daytime, Date.UTC(2026, 0, 4, 16, 59)),
    Date.UTC(2026, 0, 4, 17, 0),
  );
  assert.equal(extensionReleaseGateFrozenUntil(daytime, Date.UTC(2026, 0, 4, 17, 0)), null);

  const overlapping = [
    { days: [0], startMinute: 0, endMinute: 600 },
    { days: [0, 1], startMinute: 300, endMinute: 900 },
  ];
  assert.equal(
    extensionReleaseGateFrozenUntil(overlapping, Date.UTC(2026, 0, 4, 5, 0)),
    Date.UTC(2026, 0, 4, 15, 0),
  );
  assert.equal(
    extensionReleaseGateFrozenUntil(overlapping, Date.UTC(2026, 0, 4, 2, 0)),
    Date.UTC(2026, 0, 4, 10, 0),
  );
  assert.equal(
    extensionReleaseGateFrozenUntil(overlapping, Date.UTC(2026, 0, 5, 10, 0)),
    Date.UTC(2026, 0, 5, 15, 0),
  );
});

test('release gate dated and slot-scoped freeze windows parse and reject malformed shapes', () => {
  const parsed = parseExtensionReleaseGatePolicy({
    freezeWindows: [
      { startAt: 1_000, endAt: 2_000 },
      { startAt: 3_000, endAt: 4_000, slots: ['ai'] },
      { days: [1], startMinute: 60, endMinute: 120, slots: ['monitor', 'ai'] },
    ],
    rules: [{ actions: ['updated'], freezeWindows: [{ startAt: 10, endAt: 20 }] }],
  });
  assert.deepEqual(parsed.freezeWindows, [
    { startAt: 1_000, endAt: 2_000 },
    { startAt: 3_000, endAt: 4_000, slots: ['ai'] },
    { days: [1], startMinute: 60, endMinute: 120, slots: ['monitor', 'ai'] },
  ]);
  assert.equal(Object.isFrozen(parsed.freezeWindows), true);
  assert.equal(Object.isFrozen(parsed.freezeWindows[0]), true);
  assert.deepEqual(parsed.rules[0]?.freezeWindows, [{ startAt: 10, endAt: 20 }]);
  assert.equal(Object.isFrozen(parsed.rules[0]?.freezeWindows), true);
  const malformed: Array<[unknown, string]> = [
    [{}, 'extensionReleases.gate.freezeWindows[0]'],
    [
      { startAt: 1_000, endAt: 2_000, days: [1], startMinute: 0, endMinute: 60 },
      'extensionReleases.gate.freezeWindows[0]',
    ],
    [{ startAt: -1, endAt: 2_000 }, 'extensionReleases.gate.freezeWindows[0].startAt'],
    [{ startAt: 1.5, endAt: 2_000 }, 'extensionReleases.gate.freezeWindows[0].startAt'],
    [{ startAt: '1000', endAt: 2_000 }, 'extensionReleases.gate.freezeWindows[0].startAt'],
    [{ startAt: 1_000 }, 'extensionReleases.gate.freezeWindows[0].endAt'],
    [{ endAt: 2_000 }, 'extensionReleases.gate.freezeWindows[0].startAt'],
    [{ startAt: 1_000, endAt: 1_000 }, 'extensionReleases.gate.freezeWindows[0].endAt'],
    [{ startAt: 2_000, endAt: 1_000 }, 'extensionReleases.gate.freezeWindows[0].endAt'],
    [{ startAt: 1_000, endAt: 1.5 }, 'extensionReleases.gate.freezeWindows[0].endAt'],
    [{ startAt: 1_000, endAt: 2_000, slots: [] }, 'extensionReleases.gate.freezeWindows[0].slots'],
    [
      { startAt: 1_000, endAt: 2_000, slots: ['ai', 'ai'] },
      'extensionReleases.gate.freezeWindows[0].slots',
    ],
    [{ startAt: 1_000, endAt: 2_000, slots: [''] }, 'extensionReleases.gate.freezeWindows[0].slots'],
    [{ startAt: 1_000, endAt: 2_000, slots: 'ai' }, 'extensionReleases.gate.freezeWindows[0].slots'],
  ];
  for (const [entry, path] of malformed) {
    assert.throws(
      () => parseExtensionReleaseGatePolicy({ freezeWindows: [entry] }),
      (error: unknown) => error instanceof ConfigError && error.path === path,
    );
  }
  assert.throws(
    () =>
      parseExtensionReleaseGatePolicy({
        rules: [{ actions: ['updated'], freezeWindows: [] }],
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'extensionReleases.gate.rules[0].freezeWindows',
  );
});

test('release gate dated and slot-scoped freeze windows evaluate and combine with rule windows', () => {
  const start = Date.UTC(2026, 0, 4, 1, 0);
  const end = Date.UTC(2026, 0, 4, 3, 0);
  const dated = [{ startAt: start, endAt: end }];
  assert.equal(extensionReleaseGateFrozenUntil(dated, start - 1), null);
  assert.equal(extensionReleaseGateFrozenUntil(dated, start), end);
  assert.equal(extensionReleaseGateFrozenUntil(dated, end - 1), end);
  assert.equal(extensionReleaseGateFrozenUntil(dated, end), null);

  const scoped = [{ startAt: start, endAt: end, slots: ['ai'] }];
  assert.equal(extensionReleaseGateFrozenUntil(scoped, start, 'ai'), end);
  assert.equal(extensionReleaseGateFrozenUntil(scoped, start, 'monitor'), null);
  assert.equal(extensionReleaseGateFrozenUntil(scoped, start), end);
  assert.equal(
    extensionReleaseGateFrozenUntil(
      [{ days: [0], startMinute: 0, endMinute: 720 }],
      start,
      'ai',
    ),
    Date.UTC(2026, 0, 4, 12, 0),
  );

  const datedWins = [
    { days: [0], startMinute: 0, endMinute: 120 },
    { startAt: start, endAt: end },
  ];
  assert.equal(extensionReleaseGateFrozenUntil(datedWins, start), end);
  const weeklyWins = [
    { startAt: start, endAt: Date.UTC(2026, 0, 4, 1, 30) },
    { days: [0], startMinute: 0, endMinute: 180 },
  ];
  assert.equal(extensionReleaseGateFrozenUntil(weeklyWins, start), end);

  const recordPolicy: ResolvedExtensionReleaseGatePolicy = {
    actions: ['updated'],
    slots: [],
    quorum: 1,
    escalations: [],
    freezeWindows: [{ startAt: start, endAt: end, slots: ['monitor'] }],
    rules: [
      {
        actions: ['updated'],
        slots: ['ai'],
        quorum: 1,
        freezeWindows: [{ startAt: start, endAt: end }],
      },
      {
        actions: ['removed'],
        slots: ['monitor'],
        quorum: 1,
        freezeWindows: [{ startAt: start, endAt: end + 3_600_000 }],
      },
      { actions: ['updated'], slots: [], quorum: 1 },
    ],
  };
  const aiUpdated = record({ slotId: 'ai', action: 'updated' });
  assert.equal(extensionReleaseGateRecordFrozenUntil(recordPolicy, aiUpdated, start + 1), end);
  assert.equal(extensionReleaseGateRecordFrozenUntil(recordPolicy, aiUpdated, end), null);
  const monitorUpdated = record({ slotId: 'monitor', action: 'updated' });
  assert.equal(
    extensionReleaseGateRecordFrozenUntil(recordPolicy, monitorUpdated, start + 1),
    end,
  );
  const monitorRemoved = record({ slotId: 'monitor', action: 'removed' });
  assert.equal(
    extensionReleaseGateRecordFrozenUntil(recordPolicy, monitorRemoved, start + 1),
    end + 3_600_000,
  );
});

test('release gate decisions apply slot-scoped and rule-scoped freeze windows', () => {
  const start = Date.UTC(2026, 0, 4, 1, 0);
  const end = Date.UTC(2026, 0, 4, 3, 0);
  const scopedPolicy: ResolvedExtensionReleaseGatePolicy = {
    actions: ['updated'],
    slots: [],
    quorum: 1,
    escalations: [],
    freezeWindows: [{ startAt: start, endAt: end, slots: ['monitor'] }],
    rules: [],
  };
  const addedMonitor = {
    slotId: 'monitor',
    version: '1.0.0',
    entry: '/srv/monitor/index.js',
    change: { action: 'added' as const, fromVersion: null, fromEntry: null },
    now: start + 1,
    id: 'next-id',
  };
  assert.deepEqual(decideExtensionReleaseGate(scopedPolicy, [], addedMonitor), {
    kind: 'frozen',
    until: end,
  });
  assert.deepEqual(
    decideExtensionReleaseGate(scopedPolicy, [], {
      ...addedMonitor,
      slotId: 'ai',
      entry: '/srv/ai/index.js',
    }),
    { kind: 'skip' },
  );

  const rulePolicy: ResolvedExtensionReleaseGatePolicy = {
    actions: ['updated'],
    slots: [],
    quorum: 1,
    escalations: [],
    freezeWindows: [],
    rules: [
      {
        actions: ['removed'],
        slots: ['ai'],
        quorum: 1,
        freezeWindows: [{ startAt: start, endAt: end }],
      },
    ],
  };
  const removedAi = {
    ...addedMonitor,
    slotId: 'ai',
    version: '2.0.0',
    entry: '/srv/ai/2.0.0/index.js',
    change: {
      action: 'removed' as const,
      fromVersion: '1.0.0',
      fromEntry: '/srv/ai/1.0.0/index.js',
    },
  };
  const approvedAi = record({ id: 'removed-ai', slotId: 'ai', action: 'removed', state: 'approved' });
  assert.deepEqual(decideExtensionReleaseGate(rulePolicy, [approvedAi], removedAi), {
    kind: 'frozen',
    until: end,
  });
  assert.deepEqual(
    decideExtensionReleaseGate(rulePolicy, [approvedAi], { ...removedAi, now: end }),
    { kind: 'allow', record: approvedAi },
  );
  assert.deepEqual(
    decideExtensionReleaseGate(rulePolicy, [], {
      ...removedAi,
      slotId: 'monitor',
      entry: '/srv/monitor/2.0.0/index.js',
    }),
    { kind: 'skip' },
  );

  const combinedLongerRule: ResolvedExtensionReleaseGatePolicy = {
    ...rulePolicy,
    freezeWindows: [{ startAt: start, endAt: end, slots: ['ai'] }],
    rules: [
      {
        actions: ['removed'],
        slots: ['ai'],
        quorum: 1,
        freezeWindows: [{ startAt: start, endAt: end + 3_600_000 }],
      },
    ],
  };
  assert.deepEqual(decideExtensionReleaseGate(combinedLongerRule, [approvedAi], removedAi), {
    kind: 'frozen',
    until: end + 3_600_000,
  });
  const combinedLongerPolicy: ResolvedExtensionReleaseGatePolicy = {
    ...rulePolicy,
    freezeWindows: [{ startAt: start, endAt: end + 7_200_000, slots: ['ai'] }],
    rules: [
      {
        actions: ['removed'],
        slots: ['ai'],
        quorum: 1,
        freezeWindows: [{ startAt: start, endAt: end }],
      },
    ],
  };
  assert.deepEqual(decideExtensionReleaseGate(combinedLongerPolicy, [approvedAi], removedAi), {
    kind: 'frozen',
    until: end + 7_200_000,
  });
});

test('release gate weekly freeze windows accept IANA time zones and reject malformed zones', () => {
  const parsed = parseExtensionReleaseGatePolicy({
    freezeWindows: [
      { days: [1], startMinute: 540, endMinute: 1020, timezone: 'America/New_York' },
      { days: [5], startMinute: 0, endMinute: 1440, timezone: 'Asia/Kolkata', slots: ['ai'] },
    ],
    rules: [
      {
        actions: ['updated'],
        freezeWindows: [
          { days: [2], startMinute: 60, endMinute: 120, timezone: 'Europe/Berlin' },
        ],
      },
    ],
  });
  assert.deepEqual(parsed.freezeWindows, [
    { days: [1], startMinute: 540, endMinute: 1020, timezone: 'America/New_York' },
    { days: [5], startMinute: 0, endMinute: 1440, timezone: 'Asia/Kolkata', slots: ['ai'] },
  ]);
  assert.equal(Object.isFrozen(parsed.freezeWindows[0]), true);
  assert.deepEqual(parsed.rules[0]?.freezeWindows, [
    { days: [2], startMinute: 60, endMinute: 120, timezone: 'Europe/Berlin' },
  ]);
  const malformed: Array<[unknown, string]> = [
    [
      { days: [1], startMinute: 0, endMinute: 60, timezone: '' },
      'extensionReleases.gate.freezeWindows[0].timezone',
    ],
    [
      { days: [1], startMinute: 0, endMinute: 60, timezone: 5 },
      'extensionReleases.gate.freezeWindows[0].timezone',
    ],
    [
      { days: [1], startMinute: 0, endMinute: 60, timezone: 'Mars/Olympus' },
      'extensionReleases.gate.freezeWindows[0].timezone',
    ],
    [
      { days: [1], startMinute: 0, endMinute: 60, timezone: ' UTC' },
      'extensionReleases.gate.freezeWindows[0].timezone',
    ],
    [
      { days: [1], startMinute: 0, endMinute: 60, timezone: 'A'.repeat(65) },
      'extensionReleases.gate.freezeWindows[0].timezone',
    ],
    [
      { startAt: 1_000, endAt: 2_000, timezone: 'UTC' },
      'extensionReleases.gate.freezeWindows[0].timezone',
    ],
  ];
  for (const [entry, path] of malformed) {
    assert.throws(
      () => parseExtensionReleaseGatePolicy({ freezeWindows: [entry] }),
      (error: unknown) => error instanceof ConfigError && error.path === path,
    );
  }
});

test('release gate weekly freeze windows evaluate in named IANA time zones with daylight saving', () => {
  const newYork = [
    { days: [1], startMinute: 540, endMinute: 1020, timezone: 'America/New_York' },
  ];
  // Monday 2026-01-05 13:30 UTC is 08:30 EST (outside); 14:30 UTC is 09:30 EST.
  assert.equal(extensionReleaseGateFrozenUntil(newYork, Date.UTC(2026, 0, 5, 13, 30)), null);
  assert.equal(
    extensionReleaseGateFrozenUntil(newYork, Date.UTC(2026, 0, 5, 14, 30)),
    Date.UTC(2026, 0, 5, 22, 0),
  );
  assert.equal(extensionReleaseGateFrozenUntil(newYork, Date.UTC(2026, 0, 5, 22, 0)), null);
  // Monday 2026-07-06 14:30 UTC is 10:30 EDT; the same window ends at 17:00 EDT = 21:00 UTC.
  assert.equal(
    extensionReleaseGateFrozenUntil(newYork, Date.UTC(2026, 6, 6, 14, 30)),
    Date.UTC(2026, 6, 6, 21, 0),
  );
  // Sunday 2026-01-04 15:30 UTC is Monday 00:30 in Tokyo, so the local weekday decides.
  const tokyo = [{ days: [1], startMinute: 0, endMinute: 60, timezone: 'Asia/Tokyo' }];
  assert.equal(
    extensionReleaseGateFrozenUntil(tokyo, Date.UTC(2026, 0, 4, 15, 30)),
    Date.UTC(2026, 0, 4, 16, 0),
  );
  assert.equal(extensionReleaseGateFrozenUntil(tokyo, Date.UTC(2026, 0, 4, 14, 30)), null);
  // Half-hour offset: Asia/Kolkata stays at UTC+05:30 year round.
  const kolkata = [{ days: [1], startMinute: 540, endMinute: 600, timezone: 'Asia/Kolkata' }];
  assert.equal(
    extensionReleaseGateFrozenUntil(kolkata, Date.UTC(2026, 0, 5, 4, 0)),
    Date.UTC(2026, 0, 5, 4, 30),
  );
  assert.equal(extensionReleaseGateFrozenUntil(kolkata, Date.UTC(2026, 0, 5, 4, 30)), null);
  // Spring-forward: 2026-03-08 02:00 EST jumps to 03:00 EDT; 01:00-03:00 ends at 07:00 UTC.
  const spring = [{ days: [0], startMinute: 60, endMinute: 180, timezone: 'America/New_York' }];
  assert.equal(
    extensionReleaseGateFrozenUntil(spring, Date.UTC(2026, 2, 8, 6, 30)),
    Date.UTC(2026, 2, 8, 7, 0),
  );
  assert.equal(extensionReleaseGateFrozenUntil(spring, Date.UTC(2026, 2, 8, 5, 59)), null);
  // Fall-back: 2026-11-01 02:00 EDT falls back to 01:00 EST; 01:00-02:01 ends at 02:01 EST.
  const fall = [{ days: [0], startMinute: 60, endMinute: 121, timezone: 'America/New_York' }];
  assert.equal(
    extensionReleaseGateFrozenUntil(fall, Date.UTC(2026, 10, 1, 5, 30)),
    Date.UTC(2026, 10, 1, 7, 1),
  );
  assert.equal(
    extensionReleaseGateFrozenUntil(fall, Date.UTC(2026, 10, 1, 6, 30)),
    Date.UTC(2026, 10, 1, 7, 1),
  );
  // Slot scoping and UTC windows still apply alongside zoned windows.
  const scoped = [
    {
      days: [1],
      startMinute: 540,
      endMinute: 1020,
      timezone: 'America/New_York',
      slots: ['ai'],
    },
  ];
  assert.equal(
    extensionReleaseGateFrozenUntil(scoped, Date.UTC(2026, 0, 5, 14, 30), 'ai'),
    Date.UTC(2026, 0, 5, 22, 0),
  );
  assert.equal(
    extensionReleaseGateFrozenUntil(scoped, Date.UTC(2026, 0, 5, 14, 30), 'monitor'),
    null,
  );
  const shorterUtc = [
    { days: [1], startMinute: 0, endMinute: 1200 },
    { days: [1], startMinute: 540, endMinute: 1020, timezone: 'America/New_York' },
  ];
  assert.equal(
    extensionReleaseGateFrozenUntil(shorterUtc, Date.UTC(2026, 0, 5, 14, 30)),
    Date.UTC(2026, 0, 5, 22, 0),
  );
  const longerUtc = [
    { days: [1], startMinute: 0, endMinute: 1440 },
    { days: [1], startMinute: 540, endMinute: 1020, timezone: 'America/New_York' },
  ];
  assert.equal(
    extensionReleaseGateFrozenUntil(longerUtc, Date.UTC(2026, 0, 5, 14, 30)),
    Date.UTC(2026, 0, 6, 0, 0),
  );
});

test('release gate freeze windows hold back applying changes but keep approvals open', () => {
  const windowEnd = Date.UTC(2026, 0, 4, 12, 0);
  const frozenPolicy: ResolvedExtensionReleaseGatePolicy = {
    actions: ['updated'],
    slots: [],
    quorum: 2,
    escalations: [],
    freezeWindows: [{ days: [0], startMinute: 0, endMinute: 720 }],
    rules: [],
  };
  const noon = Date.UTC(2026, 0, 4, 12, 0);
  const base = {
    slotId: 'ai',
    version: '2.0.0',
    entry: '/srv/ai/2.0.0/index.js',
    change: { action: 'updated' as const, fromVersion: '1.0.0', fromEntry: '/srv/ai/1.0.0/index.js' },
    id: 'next-id',
  };
  const frozenInput = { ...base, now: Date.UTC(2026, 0, 4, 1, 0) };

  // A freeze window never blocks opening or keeping an approval record.
  assert.deepEqual(decideExtensionReleaseGate(frozenPolicy, [], frozenInput), {
    kind: 'required',
    record: record({ id: 'next-id', requestedAt: frozenInput.now, quorum: 2 }),
  });
  assert.deepEqual(decideExtensionReleaseGate(frozenPolicy, [], { ...frozenInput, now: noon }), {
    kind: 'required',
    record: record({ id: 'next-id', requestedAt: noon, quorum: 2 }),
  });

  const addedInput = {
    ...frozenInput,
    change: { action: 'added' as const, fromVersion: null, fromEntry: null },
  };
  assert.deepEqual(decideExtensionReleaseGate(frozenPolicy, [], addedInput), {
    kind: 'frozen',
    until: windowEnd,
  });
  assert.deepEqual(
    decideExtensionReleaseGate(frozenPolicy, [], { ...addedInput, change: null }),
    { kind: 'frozen', until: windowEnd },
  );
  assert.deepEqual(
    decideExtensionReleaseGate(frozenPolicy, [], { ...addedInput, now: noon }),
    { kind: 'skip' },
  );
  assert.deepEqual(
    decideExtensionReleaseGate(frozenPolicy, [record({ state: 'approved' })], addedInput),
    { kind: 'frozen', until: windowEnd },
  );
  assert.deepEqual(
    decideExtensionReleaseGate(
      frozenPolicy,
      [record({ state: 'approved' })],
      { ...addedInput, change: null, now: noon },
    ),
    { kind: 'allow', record: record({ state: 'approved' }) },
  );

  const pending = record({ quorum: 2 });
  assert.deepEqual(decideExtensionReleaseGate(frozenPolicy, [pending], frozenInput), {
    kind: 'required',
    record: pending,
  });
  const rejected = record({ state: 'rejected' });
  assert.deepEqual(decideExtensionReleaseGate(frozenPolicy, [rejected], frozenInput), {
    kind: 'rejected',
    record: rejected,
  });
  const approved = record({ state: 'approved' });
  assert.deepEqual(decideExtensionReleaseGate(frozenPolicy, [approved], frozenInput), {
    kind: 'frozen',
    until: windowEnd,
  });
  assert.deepEqual(decideExtensionReleaseGate(frozenPolicy, [approved], { ...frozenInput, now: noon }), {
    kind: 'allow',
    record: approved,
  });
  const applied = record({ state: 'applied' });
  assert.deepEqual(decideExtensionReleaseGate(frozenPolicy, [applied], frozenInput), {
    kind: 'frozen',
    until: windowEnd,
  });

  const due = record({ quorum: 2, expiresAt: 1_500 });
  assert.deepEqual(decideExtensionReleaseGate(frozenPolicy, [due], { ...frozenInput, now: 2_000 }), {
    kind: 'expired',
    record: due,
  });
});

test('release gate remind lead time validates and reminder timestamps round-trip', () => {
  const defaults = parseExtensionReleaseGatePolicy({});
  assert.equal('remindBeforeMs' in defaults, false);
  assert.equal(parseExtensionReleaseGatePolicy({ remindBeforeMs: 1_000 }).remindBeforeMs, 1_000);
  assert.equal(
    parseExtensionReleaseGatePolicy({ remindBeforeMs: 604_800_000 }).remindBeforeMs,
    604_800_000,
  );
  for (const remindBeforeMs of [null, 0, -1, 999, 604_800_001, 1.5, '1000']) {
    assert.throws(
      () => parseExtensionReleaseGatePolicy({ remindBeforeMs }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.path === 'extensionReleases.gate.remindBeforeMs',
    );
  }
  const dir = mkdtempSync(join(tmpdir(), 'novadb-relgate-remind-'));
  try {
    const file = join(dir, 'gate.json');
    const store = new ExtensionReleaseGateStore({ file });
    const reminded = record({
      id: 'reminded',
      requestedAt: 100,
      expiresAt: 5_000,
      remindedAt: 4_000,
    });
    assert.equal(store.write('/srv/releases.json', [reminded]), true);
    const read = store.read('/srv/releases.json');
    assert.deepEqual(read, [reminded]);
    assert.equal(read[0]?.remindedAt, 4_000);

    const malformed = [
      record({ id: 'remind-before-request', requestedAt: 100, expiresAt: 5_000, remindedAt: 99 }),
      record({ id: 'remind-after-expiry', requestedAt: 100, expiresAt: 5_000, remindedAt: 5_001 }),
      record({ id: 'remind-without-expiry', requestedAt: 100, remindedAt: 200 }),
      record({ id: 'remind-null', expiresAt: 5_000, remindedAt: null as unknown as number }),
      record({ id: 'remind-float', expiresAt: 5_000, remindedAt: 1.5 }),
      record({ id: 'remind-string', expiresAt: 5_000, remindedAt: '4000' as unknown as number }),
      record({ id: 'remind-ok', requestedAt: 100, expiresAt: 5_000, remindedAt: 5_000 }),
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
    assert.deepEqual(store.read('/srv/releases.json').map((entry) => entry.id), ['remind-ok']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate escalation ladder validates, sorts steps and round-trips delivered levels', () => {
  const defaults = parseExtensionReleaseGatePolicy({});
  assert.deepEqual(defaults.escalations, []);
  const parsed = parseExtensionReleaseGatePolicy({
    escalations: [{ beforeMs: 1_000 }, { beforeMs: 60_000 }],
  });
  assert.deepEqual(parsed.escalations, [{ beforeMs: 60_000 }, { beforeMs: 1_000 }]);
  assert.equal(Object.isFrozen(parsed.escalations), true);
  assert.equal(Object.isFrozen(parsed.escalations[0]), true);
  assert.equal(
    parseExtensionReleaseGatePolicy({ escalations: [{ beforeMs: 604_800_000 }] }).escalations.length,
    1,
  );
  for (const escalations of [
    [],
    'nope',
    [null],
    [{}],
    [{ beforeMs: 999 }],
    [{ beforeMs: 604_800_001 }],
    [{ beforeMs: 1.5 }],
    [{ beforeMs: '1000' }],
    [{ beforeMs: null }],
    [{ beforeMs: 1_000, label: 'x' }],
    [{ beforeMs: 1_000 }, { beforeMs: 1_000 }],
    Array.from({ length: 9 }, (_, index) => ({ beforeMs: 1_000 * (index + 1) })),
  ]) {
    assert.throws(
      () => parseExtensionReleaseGatePolicy({ escalations }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.path.startsWith('extensionReleases.gate.escalations'),
    );
  }
  const dir = mkdtempSync(join(tmpdir(), 'novadb-relgate-escalate-'));
  try {
    const file = join(dir, 'gate.json');
    const store = new ExtensionReleaseGateStore({ file });
    const escalated = record({
      id: 'escalated',
      requestedAt: 100,
      expiresAt: 5_000,
      escalatedLevel: 2,
      escalatedAt: 4_000,
    });
    assert.equal(store.write('/srv/releases.json', [escalated]), true);
    assert.deepEqual(store.read('/srv/releases.json'), [escalated]);
    const malformed = [
      record({
        id: 'level-zero',
        requestedAt: 100,
        expiresAt: 5_000,
        escalatedLevel: 0,
        escalatedAt: 4_000,
      }),
      record({
        id: 'level-high',
        requestedAt: 100,
        expiresAt: 5_000,
        escalatedLevel: 9,
        escalatedAt: 4_000,
      }),
      record({ id: 'level-only', requestedAt: 100, expiresAt: 5_000, escalatedLevel: 1 }),
      record({ id: 'time-only', requestedAt: 100, expiresAt: 5_000, escalatedAt: 4_000 }),
      record({
        id: 'before-request',
        requestedAt: 100,
        expiresAt: 5_000,
        escalatedLevel: 1,
        escalatedAt: 99,
      }),
      record({
        id: 'after-expiry',
        requestedAt: 100,
        expiresAt: 5_000,
        escalatedLevel: 1,
        escalatedAt: 5_001,
      }),
      record({ id: 'without-expiry', requestedAt: 100, escalatedLevel: 1, escalatedAt: 200 }),
      record({
        id: 'float-level',
        requestedAt: 100,
        expiresAt: 5_000,
        escalatedLevel: 1.5,
        escalatedAt: 4_000,
      }),
      record({
        id: 'string-time',
        requestedAt: 100,
        expiresAt: 5_000,
        escalatedLevel: 1,
        escalatedAt: '4000' as unknown as number,
      }),
      record({
        id: 'null-level',
        requestedAt: 100,
        expiresAt: 5_000,
        escalatedLevel: null as unknown as number,
        escalatedAt: 4_000,
      }),
      record({
        id: 'ok-boundary',
        requestedAt: 100,
        expiresAt: 5_000,
        escalatedLevel: 8,
        escalatedAt: 5_000,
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
    assert.deepEqual(store.read('/srv/releases.json').map((entry) => entry.id), ['ok-boundary']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate webhook timestamps and callback receipts validate and round-trip', () => {
  assert.deepEqual(parseExtensionReleaseGateCallbackBody({ callbackId: 'cb-1', decision: 'approve' }), {
    callbackId: 'cb-1',
    decision: 'approve',
  });
  assert.deepEqual(
    parseExtensionReleaseGateCallbackBody({
      callbackId: 'cb-2',
      decision: 'reject',
      decidedBy: 'sre@corp',
      reason: 'change window closed',
    }),
    { callbackId: 'cb-2', decision: 'reject', decidedBy: 'sre@corp', reason: 'change window closed' },
  );
  for (const bad of [
    undefined,
    null,
    [],
    {},
    { callbackId: '', decision: 'approve' },
    { callbackId: 'x'.repeat(129), decision: 'approve' },
    { callbackId: 5, decision: 'approve' },
    { callbackId: 'cb-1' },
    { callbackId: 'cb-1', decision: 'allow' },
    { callbackId: 'cb-1', decision: 'approve', decidedBy: '' },
    { callbackId: 'cb-1', decision: 'approve', decidedBy: 'x'.repeat(65) },
    { callbackId: 'cb-1', decision: 'approve', reason: '' },
    { callbackId: 'cb-1', decision: 'approve', reason: 'x'.repeat(513) },
    { callbackId: 'cb-1', decision: 'approve', extra: true },
  ]) {
    assert.throws(
      () => parseExtensionReleaseGateCallbackBody(bad),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );
  }
  const dir = mkdtempSync(join(tmpdir(), 'novadb-relgate-callback-'));
  try {
    const file = join(dir, 'gate.json');
    const store = new ExtensionReleaseGateStore({ file });
    const receipt = {
      callbackId: 'cb-1',
      decision: 'approve' as const,
      receivedAt: 3_000,
      decidedBy: 'sre@corp',
      reason: 'approved externally',
    };
    const accepted = record({
      id: 'callback-accepted',
      state: 'approved',
      expiresAt: 5_000,
      webhookAt: 5_000,
      decidedAt: 3_000,
      decidedBy: 'sre@corp',
      callbackReceipts: [receipt],
    });
    assert.equal(store.write('/srv/releases.json', [accepted]), true);
    const read = store.read('/srv/releases.json');
    assert.deepEqual(read, [accepted]);
    assert.equal(read[0]?.webhookAt, 5_000);
    assert.deepEqual(read[0]?.callbackReceipts, [receipt]);

    const boundary = record({
      id: 'callback-boundary',
      state: 'approved',
      webhookAt: 100,
      callbackReceipts: [
        { callbackId: 'cb-boundary', decision: 'reject', receivedAt: 100 },
      ],
    });
    const malformed = [
      record({ id: 'webhook-before-request', webhookAt: 99 }),
      record({ id: 'webhook-after-expiry', expiresAt: 5_000, webhookAt: 5_001 }),
      record({ id: 'webhook-float', webhookAt: 1.5 }),
      record({ id: 'webhook-null', webhookAt: null as unknown as number }),
      record({ id: 'receipts-empty', callbackReceipts: [] }),
      record({
        id: 'receipts-too-many',
        callbackReceipts: Array.from({ length: 11 }, (_, index) => ({
          callbackId: `cb-${index}`,
          decision: 'approve' as const,
          receivedAt: 100,
        })),
      }),
      record({
        id: 'receipts-duplicate',
        callbackReceipts: [
          { callbackId: 'dup', decision: 'approve', receivedAt: 100 },
          { callbackId: 'dup', decision: 'approve', receivedAt: 100 },
        ],
      }),
      record({
        id: 'receipt-bad-decision',
        callbackReceipts: [
          { callbackId: 'cb', decision: 'allow' as unknown as 'approve', receivedAt: 100 },
        ],
      }),
      record({
        id: 'receipt-before-request',
        callbackReceipts: [{ callbackId: 'cb', decision: 'approve', receivedAt: 99 }],
      }),
      record({
        id: 'receipt-extra',
        callbackReceipts: [
          {
            callbackId: 'cb',
            decision: 'approve',
            receivedAt: 100,
            extra: 1,
          } as unknown as never,
        ],
      }),
      record({
        id: 'receipt-bad-actor',
        callbackReceipts: [
          { callbackId: 'cb', decision: 'approve', receivedAt: 100, decidedBy: '' },
        ],
      }),
      record({
        id: 'receipt-non-object',
        callbackReceipts: ['nope' as unknown as never],
      }),
      record({
        id: 'receipt-bad-id-empty',
        callbackReceipts: [{ callbackId: '', decision: 'approve', receivedAt: 100 }],
      }),
      record({
        id: 'receipt-bad-id-long',
        callbackReceipts: [
          { callbackId: 'x'.repeat(129), decision: 'approve', receivedAt: 100 },
        ],
      }),
      record({
        id: 'receipt-bad-time',
        callbackReceipts: [{ callbackId: 'cb', decision: 'approve', receivedAt: 1.5 }],
      }),
      record({
        id: 'receipt-bad-reason',
        callbackReceipts: [
          { callbackId: 'cb', decision: 'approve', receivedAt: 100, reason: '' },
        ],
      }),
      boundary,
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
    assert.deepEqual(
      store.read('/srv/releases.json').map((entry) => entry.id),
      ['callback-boundary'],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate entry path patterns validate their closed shape and normalize', () => {
  const parsed = parseExtensionReleaseGatePolicy({
    rules: [
      { entryPatterns: ['/srv/**/index.js', 'ai/*.mjs'] },
      { slots: ['ai'], fromEntryPatterns: ['legacy/?/**'], quorum: 2 },
    ],
  });
  assert.deepEqual(parsed.rules, [
    {
      actions: ['added', 'removed', 'updated'],
      slots: [],
      entryPatterns: ['/srv/**/index.js', 'ai/*.mjs'],
      quorum: 1,
    },
    {
      actions: ['added', 'removed', 'updated'],
      slots: ['ai'],
      fromEntryPatterns: ['legacy/?/**'],
      quorum: 2,
    },
  ]);
  assert.equal(Object.isFrozen(parsed.rules[0]?.entryPatterns), true);
  assert.equal(Object.isFrozen(parsed.rules[1]?.fromEntryPatterns), true);
  assert.deepEqual(parseExtensionReleaseGatePolicy({ rules: parsed.rules }).rules, parsed.rules);
  const maxPatterns = Array.from({ length: 16 }, (_, index) => `p${index}/*.js`);
  assert.equal(
    parseExtensionReleaseGatePolicy({ rules: [{ entryPatterns: maxPatterns }] }).rules[0]
      ?.entryPatterns?.length,
    16,
  );
  assert.equal(
    parseExtensionReleaseGatePolicy({ rules: [{ fromEntryPatterns: ['*.js'] }] }).rules.length,
    1,
  );
  assert.throws(
    () => parseExtensionReleaseGatePolicy({ rules: [{}] }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'extensionReleases.gate.rules[0]' &&
      /entryPatterns/.test(error.message),
  );
  const badPatterns = [
    ['entryPatterns', []],
    ['entryPatterns', '*.js'],
    ['entryPatterns', null],
    ['entryPatterns', [7]],
    ['entryPatterns', ['']],
    ['entryPatterns', ['   ']],
    ['entryPatterns', [' *.js']],
    ['entryPatterns', ['*.js ']],
    ['entryPatterns', ['x'.repeat(257)]],
    ['entryPatterns', ['a.js', 'a.js']],
    ['entryPatterns', ['a\nb.js']],
    ['entryPatterns', ['a\u0000b']],
    ['entryPatterns', ['a\u007fb']],
    ['entryPatterns', Array.from({ length: 17 }, (_, index) => `p${index}.js`)],
    ['fromEntryPatterns', []],
    ['fromEntryPatterns', ['*.js', '*.js']],
    ['fromEntryPatterns', ['/x ']],
    ['fromEntryPatterns', ['x'.repeat(257)]],
  ] as const;
  for (const [key, value] of badPatterns) {
    assert.throws(
      () => parseExtensionReleaseGatePolicy({ rules: [{ [key]: value }] }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.path.startsWith(`extensionReleases.gate.rules[0].${key}`),
    );
  }
});

test('release gate rules match target and previous entry paths with bounded globs', () => {
  const updated: ExtensionReleaseGateChange = {
    action: 'updated',
    fromVersion: '1.0.0',
    fromEntry: 'legacy/ai/1.0.0/index.js',
  };
  const added: ExtensionReleaseGateChange = {
    action: 'added',
    fromVersion: null,
    fromEntry: null,
  };
  const removed: ExtensionReleaseGateChange = {
    action: 'removed',
    fromVersion: '1.0.0',
    fromEntry: 'legacy/ai/1.0.0/index.js',
  };
  const evaluate = (
    rules: unknown,
    change: ExtensionReleaseGateChange,
    entry?: string,
  ): ExtensionReleaseGateDecision =>
    decideExtensionReleaseGate(
      parseExtensionReleaseGatePolicy({ actions: ['removed'], rules }),
      [],
      {
        slotId: 'ai',
        version: '2.0.0',
        ...(entry === undefined ? {} : { entry }),
        change,
        now: 1_000,
        id: 'opened',
      },
    );
  const kindOf = (rules: unknown, change: ExtensionReleaseGateChange, entry?: string): string =>
    evaluate(rules, change, entry).kind;

  // `*` stays inside one path segment, `?` matches one non-slash code unit.
  assert.equal(kindOf([{ entryPatterns: ['*.js'] }], updated, 'index.js'), 'required');
  assert.equal(kindOf([{ entryPatterns: ['*.js'] }], updated, 'src/index.js'), 'skip');
  assert.equal(kindOf([{ entryPatterns: ['*.js'] }], updated, 'index.ts'), 'skip');
  assert.equal(kindOf([{ entryPatterns: ['a?c.js'] }], updated, 'abc.js'), 'required');
  assert.equal(kindOf([{ entryPatterns: ['a?c.js'] }], updated, 'ac.js'), 'skip');
  assert.equal(kindOf([{ entryPatterns: ['a?c.js'] }], updated, 'a/c.js'), 'skip');

  // `**` crosses slashes; a `**/` prefix matches zero or more whole segments.
  assert.equal(kindOf([{ entryPatterns: ['src/**'] }], updated, 'src/a/b.js'), 'required');
  assert.equal(kindOf([{ entryPatterns: ['src/**'] }], updated, 'other/src/a.js'), 'skip');
  assert.equal(kindOf([{ entryPatterns: ['ai/**.js'] }], updated, 'ai/a/b.js'), 'required');
  assert.equal(kindOf([{ entryPatterns: ['a/**/b'] }], updated, 'a/b'), 'required');
  assert.equal(kindOf([{ entryPatterns: ['a/**/b'] }], updated, 'a/x/y/b'), 'required');
  assert.equal(kindOf([{ entryPatterns: ['a/**/b'] }], updated, 'a/xb'), 'skip');
  assert.equal(kindOf([{ entryPatterns: ['**/legacy/**'] }], updated, 'legacy/ai.js'), 'required');
  assert.equal(
    kindOf([{ entryPatterns: ['**/legacy/**'] }], updated, 'opt/legacy/x/ai.js'),
    'required',
  );
  assert.equal(kindOf([{ entryPatterns: ['**/legacy/**'] }], updated, 'legacyx/ai.js'), 'skip');
  assert.equal(kindOf([{ entryPatterns: ['**'] }], updated, 'a/b.js'), 'required');
  assert.equal(kindOf([{ entryPatterns: ['***'] }], updated, 'a/b.js'), 'required');

  // Any pattern of the list may match; regex metacharacters stay literal.
  const listRule = [{ entryPatterns: ['ai/*', 'monitor/*'] }];
  assert.equal(kindOf(listRule, updated, 'ai/x.js'), 'required');
  assert.equal(kindOf(listRule, updated, 'monitor/y.js'), 'required');
  assert.equal(kindOf(listRule, updated, 'aws/z.js'), 'skip');
  const literalRule = [{ entryPatterns: ['ai/[v1]+(x).js'] }];
  assert.equal(kindOf(literalRule, updated, 'ai/[v1]+(x).js'), 'required');
  assert.equal(kindOf(literalRule, updated, 'ai/v1x.js'), 'skip');

  // An empty target entry never satisfies an entry pattern.
  assert.equal(kindOf([{ entryPatterns: ['*'] }], updated, undefined), 'skip');
  assert.equal(kindOf([{ entryPatterns: ['*'] }], updated, ''), 'skip');

  // `fromEntryPatterns` needs a previous entry and matches added changes never.
  const fromRule = [{ fromEntryPatterns: ['**/legacy/**'] }];
  assert.equal(kindOf(fromRule, updated, 'ai/2.0.0/index.js'), 'required');
  assert.equal(kindOf(fromRule, added, 'ai/2.0.0/index.js'), 'skip');
  assert.equal(
    kindOf(fromRule, { action: 'updated', fromVersion: '1.0.0', fromEntry: 'ai/1.0.0/index.js' }, 'ai/2.0.0/index.js'),
    'skip',
  );
  assert.equal(kindOf(fromRule, removed, 'ai/2.0.0/index.js'), 'required');

  // Both predicates on one rule are conjunctive.
  const bothRule = [{ entryPatterns: ['ai/**'], fromEntryPatterns: ['**/legacy/**'] }];
  assert.equal(kindOf(bothRule, updated, 'ai/2.0.0/index.js'), 'required');
  assert.equal(kindOf(bothRule, updated, 'monitor/2.0.0/index.js'), 'skip');
  assert.equal(
    kindOf(
      bothRule,
      { action: 'updated', fromVersion: '1.0.0', fromEntry: 'monitor/1.0.0/index.js' },
      'ai/2.0.0/index.js',
    ),
    'skip',
  );

  // Matching rules raise quorum and shorten ttl like every other predicate.
  const raised = evaluate(
    [
      { entryPatterns: ['ai/**'], quorum: 2, ttlMs: 9_000 },
      { entryPatterns: ['ai/2.*/index.js'], quorum: 4, ttlMs: 5_000 },
      { entryPatterns: ['monitor/*'], quorum: 8, ttlMs: 1_000 },
    ],
    updated,
    'ai/2.0.0/index.js',
  );
  assert.equal(raised.kind, 'required');
  if (raised.kind === 'required') {
    assert.equal(raised.record.quorum, 4);
    assert.equal(raised.record.expiresAt, 6_000);
  }

  // Rule-scoped freeze windows follow the same path predicates for decisions and records.
  const frozenPolicy = parseExtensionReleaseGatePolicy({
    actions: ['removed'],
    rules: [
      {
        entryPatterns: ['ai/**'],
        freezeWindows: [{ startAt: 500, endAt: 2_000 }],
      },
      {
        fromEntryPatterns: ['**/legacy/**'],
        freezeWindows: [{ startAt: 500, endAt: 3_000 }],
      },
    ],
  });
  const freshUpdated: ExtensionReleaseGateChange = {
    action: 'updated',
    fromVersion: '1.0.0',
    fromEntry: 'monitor/1.0.0/index.js',
  };
  const decideFrozen = (
    entry: string,
    change: ExtensionReleaseGateChange,
  ): ExtensionReleaseGateDecision =>
    decideExtensionReleaseGate(
      frozenPolicy,
      [record({ id: 'approved', state: 'approved', toEntry: entry })],
      {
        slotId: 'ai',
        version: '2.0.0',
        entry,
        change,
        now: 1_000,
        id: 'opened',
      },
    );
  assert.deepEqual(decideFrozen('ai/2.0.0/index.js', updated), { kind: 'frozen', until: 3_000 });
  assert.deepEqual(decideFrozen('monitor/2.0.0/index.js', updated), {
    kind: 'frozen',
    until: 3_000,
  });
  assert.deepEqual(decideFrozen('ai/2.0.0/index.js', freshUpdated), {
    kind: 'frozen',
    until: 2_000,
  });
  assert.equal(decideFrozen('monitor/2.0.0/index.js', freshUpdated).kind, 'allow');
  assert.equal(
    extensionReleaseGateRecordFrozenUntil(
      frozenPolicy,
      record({ toEntry: 'ai/2.0.0/index.js' }),
      1_000,
    ),
    2_000,
  );
  assert.equal(
    extensionReleaseGateRecordFrozenUntil(
      frozenPolicy,
      record({
        fromEntry: 'opt/legacy/monitor/index.js',
        toEntry: 'monitor/2.0.0/index.js',
      }),
      1_000,
    ),
    3_000,
  );
  assert.equal(
    extensionReleaseGateRecordFrozenUntil(
      frozenPolicy,
      record({ fromEntry: 'monitor/1.0.0/index.js', toEntry: 'monitor/2.0.0/index.js' }),
      1_000,
    ),
    null,
  );
  const withoutTarget = {
    slotId: 'ai',
    action: 'updated' as const,
    fromVersion: '1.0.0',
    fromEntry: 'monitor/1.0.0/index.js',
    toVersion: '2.0.0',
  };
  assert.equal(extensionReleaseGateRecordFrozenUntil(frozenPolicy, withoutTarget, 1_000), null);
});

test('release gate rule conditions evaluate change facts for gating, ttl and freeze windows', () => {
  const updated: ExtensionReleaseGateChange = {
    action: 'updated',
    fromVersion: '1.0.0',
    fromEntry: 'legacy/ai/1.0.0/index.js',
  };
  assert.deepEqual(releaseGateConditionFacts('ai', '2.0.0', updated, '/srv/ai/2.0.0/index.js'), {
    action: 'updated',
    slot: 'ai',
    version: '2.0.0',
    fromVersion: '1.0.0',
    entry: '/srv/ai/2.0.0/index.js',
    fromEntry: 'legacy/ai/1.0.0/index.js',
    major: 2,
    fromMajor: 1,
    majorDelta: 1,
  });
  const addedFacts = releaseGateConditionFacts(
    'monitor',
    '1.0.0',
    { action: 'added', fromVersion: null, fromEntry: null },
    '/srv/monitor/index.js',
  );
  assert.deepEqual(addedFacts, {
    action: 'added',
    slot: 'monitor',
    version: '1.0.0',
    fromVersion: null,
    entry: '/srv/monitor/index.js',
    fromEntry: null,
    major: 1,
    fromMajor: null,
    majorDelta: null,
  });
  const nightlyFacts = releaseGateConditionFacts('ai', 'nightly', updated, '/srv/ai/nightly/index.js');
  assert.equal(nightlyFacts.major, null);
  assert.equal(nightlyFacts.fromMajor, 1);
  assert.equal(nightlyFacts.majorDelta, null);
  const legacyFacts = releaseGateConditionFacts(
    'ai',
    '2.0.0',
    { action: 'updated', fromVersion: 'latest', fromEntry: null },
    '/srv/ai/2.0.0/index.js',
  );
  assert.equal(legacyFacts.fromMajor, null);
  assert.equal(legacyFacts.majorDelta, null);

  const source = 'slot == "ai" && majorDelta >= 1 && !fromEntry.startsWith("legacy/")';
  const policy = parseExtensionReleaseGatePolicy({
    actions: ['removed'],
    rules: [
      {
        condition: source,
        quorum: 2,
        ttlMs: 9_000,
        freezeWindows: [{ startAt: 500, endAt: 2_000 }],
      },
    ],
  });
  assert.equal(policy.rules[0]?.condition?.source, source);
  assert.equal(Object.isFrozen(policy.rules[0]?.condition?.node), true);

  const decide = (
    slotId: string,
    version: string,
    change: ExtensionReleaseGateChange,
    entry: string,
    records: readonly ExtensionReleaseGateRecord[] = [],
    now = 1_000,
  ): ExtensionReleaseGateDecision =>
    decideExtensionReleaseGate(policy, records, {
      slotId,
      version,
      entry,
      change,
      now,
      id: 'opened',
    });

  const fresh: ExtensionReleaseGateChange = {
    action: 'updated',
    fromVersion: '1.0.0',
    fromEntry: 'srv/ai/1.0.0/index.js',
  };
  const required = decide('ai', '2.0.0', fresh, '/srv/ai/2.0.0/index.js');
  assert.equal(required.kind, 'required');
  if (required.kind === 'required') {
    assert.equal(required.record.quorum, 2);
    assert.equal(required.record.expiresAt, 10_000);
  }
  assert.deepEqual(decide('monitor', '2.0.0', fresh, '/srv/monitor/2.0.0/index.js'), {
    kind: 'skip',
  });
  assert.deepEqual(decide('ai', '2.0.0', updated, '/srv/ai/2.0.0/index.js'), { kind: 'skip' });
  assert.deepEqual(decide('ai', 'nightly', fresh, '/srv/ai/nightly/index.js'), { kind: 'skip' });
  const removed = decide(
    'monitor',
    '2.0.0',
    { action: 'removed', fromVersion: '1.0.0', fromEntry: 'srv/monitor/1.0.0/index.js' },
    '/srv/monitor/2.0.0/index.js',
  );
  assert.equal(removed.kind, 'required');

  const approvedAi = record({ state: 'approved', toEntry: '/srv/ai/2.0.0/index.js' });
  assert.deepEqual(decide('ai', '2.0.0', fresh, '/srv/ai/2.0.0/index.js', [approvedAi], 600), {
    kind: 'frozen',
    until: 2_000,
  });
  assert.equal(decide('monitor', '2.0.0', fresh, '/srv/monitor/2.0.0/index.js', [], 600).kind, 'skip');
  assert.equal(
    extensionReleaseGateRecordFrozenUntil(
      policy,
      record({ toEntry: '/srv/ai/2.0.0/index.js' }),
      600,
    ),
    2_000,
  );
  assert.equal(
    extensionReleaseGateRecordFrozenUntil(
      policy,
      record({ slotId: 'monitor', toEntry: '/srv/monitor/2.0.0/index.js' }),
      600,
    ),
    null,
  );

  assert.throws(
    () => parseExtensionReleaseGatePolicy({ rules: [{ condition: 'slot ==' }] }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'extensionReleases.gate.rules[0].condition',
  );
});

test('release gate store update serializes shared ledger writes and validates lock budgets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-relgate-update-'));
  try {
    const file = join(dir, 'gate.json');
    for (const options of [
      { file, lockTimeoutMs: 0 },
      { file, lockTimeoutMs: 60_001 },
      { file, lockTimeoutMs: 1.5 },
      { file, lockStaleMs: 0 },
      { file, lockStaleMs: 600_001 },
      { file, lockStaleMs: '10' },
    ]) {
      assert.throws(
        () => new ExtensionReleaseGateStore(options as unknown as { file: string }),
        (error: unknown) => error instanceof ConfigError,
      );
    }
    const store = new ExtensionReleaseGateStore({ file, lockTimeoutMs: 20, lockStaleMs: 1_000 });
    assert.equal(
      store.update('/srv/releases.json', () => ({ records: null, result: 'skipped' })),
      'skipped',
    );
    assert.equal(
      store.update('/srv/releases.json', (records) => ({
        records: records.length === 0 ? [record({ id: 'opened' })] : records,
        result: records.length,
      })),
      0,
    );
    const outcome = store.update('/srv/releases.json', (records) => ({
      records: [...records, record({ id: 'second' })],
      result: records.map((entry) => entry.id),
    }));
    assert.deepEqual(outcome, ['opened']);
    assert.deepEqual(
      store.read('/srv/releases.json').map((entry) => entry.id),
      ['opened', 'second'],
    );
    assert.equal(existsSync(`${file}.lock`), false);

    // A fresh lock blocks the update until the timeout expires.
    writeFileSync(`${file}.lock`, '123\n', { mode: 0o600 });
    const started = Date.now();
    assert.throws(
      () =>
        store.update('/srv/releases.json', (records) => ({ records, result: null })),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_EXTENSION_RELEASE_STORE_FAILED',
    );
    assert.ok(Date.now() - started >= 15);
    // A stale lock is reclaimed instead of blocking forever.
    utimesSync(`${file}.lock`, new Date(Date.now() - 5_000), new Date(Date.now() - 5_000));
    assert.equal(
      store.update('/srv/releases.json', (records) => ({
        records: [...records, record({ id: 'reclaimed' })],
        result: records.length,
      })),
      2,
    );
    assert.equal(existsSync(`${file}.lock`), false);
    assert.deepEqual(
      store.read('/srv/releases.json').map((entry) => entry.id),
      ['opened', 'second', 'reclaimed'],
    );

    // A checkpoint whose atomic replacement fails rolls the transaction back
    // with the retryable code and leaves no temporary file behind.
    const directoryTarget = join(dir, 'target-dir');
    mkdirSync(directoryTarget);
    const unwritable = new ExtensionReleaseGateStore({ file: directoryTarget });
    assert.throws(
      () =>
        unwritable.update('/srv/releases.json', (records) => ({
          records: [...records, record()],
          result: null,
        })),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_EXTENSION_RELEASE_STORE_FAILED',
    );
    assert.equal(existsSync(`${directoryTarget}.lock`), false);
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.includes('.tmp')),
      [],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate retry budgets materialize defaults and validate their closed shape', () => {
  const defaults = parseExtensionReleaseGateRetryPolicy(undefined, 'retry');
  assert.deepEqual(defaults, { maxAttempts: 3, backoffMs: 1_000 });
  assert.equal(Object.isFrozen(defaults), true);
  assert.deepEqual(parseExtensionReleaseGateRetryPolicy(null, 'retry'), defaults);
  assert.deepEqual(parseExtensionReleaseGateRetryPolicy({}, 'retry'), defaults);
  assert.deepEqual(parseExtensionReleaseGateRetryPolicy({ maxAttempts: 1 }, 'retry'), {
    maxAttempts: 1,
    backoffMs: 1_000,
  });
  assert.deepEqual(parseExtensionReleaseGateRetryPolicy({ backoffMs: 0 }, 'retry'), {
    maxAttempts: 3,
    backoffMs: 0,
  });
  assert.deepEqual(
    parseExtensionReleaseGateRetryPolicy({ maxAttempts: 10, backoffMs: 3_600_000 }, 'retry'),
    { maxAttempts: 10, backoffMs: 3_600_000 },
  );
  for (const bad of [[], 'retry', 7, true]) {
    assert.throws(
      () => parseExtensionReleaseGateRetryPolicy(bad, 'custom.retry'),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'custom.retry',
    );
  }
  assert.throws(
    () => parseExtensionReleaseGateRetryPolicy({ maxAttempts: 1, extra: true }, 'custom.retry'),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'custom.retry.extra',
  );
  for (const maxAttempts of [0, 11, 1.5, -1, '3', null]) {
    assert.throws(
      () => parseExtensionReleaseGateRetryPolicy({ maxAttempts }, 'custom.retry'),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'custom.retry.maxAttempts',
    );
  }
  for (const backoffMs of [-1, 3_600_001, 1.5, '1000', null]) {
    assert.throws(
      () => parseExtensionReleaseGateRetryPolicy({ backoffMs }, 'custom.retry'),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'custom.retry.backoffMs',
    );
  }
});

test('release gate freeze window cloning preserves every variant', () => {
  assert.deepEqual(cloneExtensionReleaseGateFreezeWindow({ startAt: 1, endAt: 2 }), {
    startAt: 1,
    endAt: 2,
  });
  const dated = { startAt: 1, endAt: 2, slots: ['ai'] };
  const datedCopy = cloneExtensionReleaseGateFreezeWindow(dated);
  assert.deepEqual(datedCopy, dated);
  assert.notEqual(datedCopy.slots, dated.slots);
  assert.deepEqual(
    cloneExtensionReleaseGateFreezeWindow({ days: [1, 2], startMinute: 0, endMinute: 60 }),
    { days: [1, 2], startMinute: 0, endMinute: 60 },
  );
  const weekly = {
    days: [0, 6],
    startMinute: 10,
    endMinute: 20,
    timezone: 'Europe/Berlin',
    slots: ['monitor'],
  };
  const weeklyCopy = cloneExtensionReleaseGateFreezeWindow(weekly);
  assert.deepEqual(weeklyCopy, weekly);
  assert.notEqual(weeklyCopy.days, weekly.days);
  assert.notEqual(weeklyCopy.slots, weekly.slots);
});

test('release gate record parsing keeps retry and per-recipient webhook delivery state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-gate-retry-records-'));
  const file = join(dir, 'gate.json');
  const store = new ExtensionReleaseGateStore({ file, lockTimeoutMs: 50 });
  const manifest = '/srv/releases.json';
  try {
    const validRetry = record({
      id: 'retry-state',
      expiresAt: 1_000,
      reminderRetry: { attempts: 2, nextAttemptAt: 500 },
      escalationRetry: { level: 1, attempts: 1, nextAttemptAt: 600 },
      webhookDeliveries: [
        { recipient: 0, attempts: 1 },
        { recipient: 1, attempts: 2, deliveredAt: 700 },
      ],
    });
    const validSecond = record({
      id: 'retry-done',
      expiresAt: 1_000,
      escalatedLevel: 1,
      escalatedAt: 400,
      reminderRetry: { attempts: 3 },
      escalationRetry: { level: 2, attempts: 2 },
      webhookDeliveries: [
        { recipient: 0, attempts: 0, nextAttemptAt: 200 },
        { recipient: 1, attempts: 3 },
      ],
    });
    const retryRecords: unknown[] = [
      record({ id: 'rem-null', expiresAt: 1_000, reminderRetry: null as never }),
      record({ id: 'rem-array', expiresAt: 1_000, reminderRetry: [] as never }),
      record({
        id: 'rem-extra',
        expiresAt: 1_000,
        reminderRetry: { attempts: 1, nextAttemptAt: 200, extra: true } as never,
      }),
      record({ id: 'rem-no-expiry', reminderRetry: { attempts: 1 } }),
      record({
        id: 'rem-reminded',
        expiresAt: 1_000,
        remindedAt: 200,
        reminderRetry: { attempts: 1 },
      }),
      record({
        id: 'esc-null',
        expiresAt: 1_000,
        escalationRetry: null as never,
      }),
      record({
        id: 'esc-array',
        expiresAt: 1_000,
        escalationRetry: [] as never,
      }),
      record({
        id: 'esc-extra',
        expiresAt: 1_000,
        escalationRetry: { level: 1, attempts: 1, extra: true } as never,
      }),
      record({ id: 'esc-no-expiry', escalationRetry: { level: 1, attempts: 1 } }),
      record({
        id: 'esc-level-covered',
        expiresAt: 1_000,
        escalatedLevel: 1,
        escalatedAt: 500,
        escalationRetry: { level: 1, attempts: 1 },
      }),
      record({
        id: 'webhook-string',
        webhookDeliveries: 'state' as never,
      }),
      record({
        id: 'webhook-empty',
        webhookDeliveries: [],
      }),
      record({
        id: 'webhook-too-many',
        webhookDeliveries: Array.from({ length: 9 }, (_, recipient) => ({
          recipient,
          attempts: 1,
        })),
      }),
      record({
        id: 'webhook-duplicate',
        webhookDeliveries: [
          { recipient: 0, attempts: 1 },
          { recipient: 0, attempts: 2 },
        ],
      }),
      record({
        id: 'webhook-null-entry',
        webhookDeliveries: [null as never],
      }),
      record({
        id: 'webhook-extra-entry',
        webhookDeliveries: [{ recipient: 0, attempts: 1, extra: true } as never],
      }),
      record({
        id: 'webhook-both',
        webhookDeliveries: [{ recipient: 0, attempts: 1, nextAttemptAt: 200, deliveredAt: 300 }],
      }),
    ];
    for (const attempts of [0, 11, 1.5, true]) {
      retryRecords.push(
        record({
          id: `rem-attempts-${String(attempts)}`,
          expiresAt: 1_000,
          reminderRetry: { attempts: attempts as number },
        }),
      );
    }
    for (const nextAttemptAt of [-1, 99, 100.5, 'x']) {
      retryRecords.push(
        record({
          id: `rem-next-${String(nextAttemptAt)}`,
          expiresAt: 1_000,
          reminderRetry: { attempts: 1, nextAttemptAt: nextAttemptAt as number },
        }),
      );
    }
    for (const level of [0, 9, 1.5, '1']) {
      retryRecords.push(
        record({
          id: `esc-level-${String(level)}`,
          expiresAt: 1_000,
          escalationRetry: { level: level as number, attempts: 1 },
        }),
      );
    }
    for (const attempts of [0, 11, 1.5]) {
      retryRecords.push(
        record({
          id: `esc-attempts-${String(attempts)}`,
          expiresAt: 1_000,
          escalationRetry: { level: 1, attempts },
        }),
      );
    }
    for (const nextAttemptAt of [-1, 99, 100.5, 'x']) {
      retryRecords.push(
        record({
          id: `esc-next-${String(nextAttemptAt)}`,
          expiresAt: 1_000,
          escalationRetry: { level: 1, attempts: 1, nextAttemptAt: nextAttemptAt as number },
        }),
      );
    }
    for (const recipient of [-1, 8, 1.5, '0']) {
      retryRecords.push(
        record({
          id: `webhook-recipient-${String(recipient)}`,
          webhookDeliveries: [{ recipient: recipient as number, attempts: 1 }],
        }),
      );
    }
    for (const attempts of [-1, 11, 1.5, '1', null]) {
      retryRecords.push(
        record({
          id: `webhook-attempts-${String(attempts)}`,
          webhookDeliveries: [{ recipient: 0, attempts: attempts as number }],
        }),
      );
    }
    for (const nextAttemptAt of [-1, 99, 100.5, 'x']) {
      retryRecords.push(
        record({
          id: `webhook-next-${String(nextAttemptAt)}`,
          webhookDeliveries: [{ recipient: 0, attempts: 1, nextAttemptAt: nextAttemptAt as number }],
        }),
      );
    }
    for (const deliveredAt of [-1, 99, 1_001, 100.5, 'x']) {
      retryRecords.push(
        record({
          id: `webhook-delivered-${String(deliveredAt)}`,
          expiresAt: 1_000,
          webhookDeliveries: [{ recipient: 0, attempts: 1, deliveredAt: deliveredAt as number }],
        }),
      );
    }
    writeFileSync(
      file,
      JSON.stringify({
        schema: EXTENSION_RELEASE_GATE_SCHEMA,
        manifest,
        records: [...retryRecords, validRetry, validSecond],
      }),
      'utf8',
    );
    const kept = store.read(manifest);
    assert.deepEqual(kept, [validRetry, validSecond]);
    assert.notEqual(kept[0]?.reminderRetry, validRetry.reminderRetry);
    assert.notEqual(kept[0]?.escalationRetry, validRetry.escalationRetry);
    assert.notEqual(kept[0]?.webhookDeliveries, validRetry.webhookDeliveries);
    assert.notEqual(kept[0]?.webhookDeliveries?.[0], validRetry.webhookDeliveries?.[0]);
    assert.deepEqual(kept[1]?.webhookDeliveries, validSecond.webhookDeliveries);

    const updated = store.update(manifest, () => ({
      records: [validRetry, validSecond],
      result: 'stored',
    }));
    assert.equal(updated, 'stored');
    assert.deepEqual(store.read(manifest), [validRetry, validSecond]);

    const openDeadline = record({
      id: 'open-delivery',
      webhookDeliveries: [{ recipient: 0, attempts: 1, deliveredAt: 150 }],
    });
    writeFileSync(
      file,
      JSON.stringify({
        schema: EXTENSION_RELEASE_GATE_SCHEMA,
        manifest,
        records: [openDeadline],
      }),
      'utf8',
    );
    assert.deepEqual(store.read(manifest), [openDeadline]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('release gate webhook signing validates keys, signs payloads and verifies signatures', () => {
  assert.equal(parseExtensionReleaseGateWebhookSigning(undefined, 'signing'), null);
  assert.equal(parseExtensionReleaseGateWebhookSigning(null, 'signing'), null);
  const single = parseExtensionReleaseGateWebhookSigning('bare-secret', 'signing');
  assert.deepEqual(single, {
    activeKeyId: 'default',
    keys: [{ id: 'default', secret: 'bare-secret' }],
  });
  assert.equal(Object.isFrozen(single), true);
  assert.equal(Object.isFrozen(single?.keys), true);
  assert.deepEqual(parseExtensionReleaseGateWebhookSigning({ secret: 'one' }, 'signing'), {
    activeKeyId: 'default',
    keys: [{ id: 'default', secret: 'one' }],
  });
  assert.deepEqual(
    parseExtensionReleaseGateWebhookSigning({ id: 'v2', secret: 'two' }, 'signing'),
    { activeKeyId: 'v2', keys: [{ id: 'v2', secret: 'two' }] },
  );
  assert.deepEqual(
    parseExtensionReleaseGateWebhookSigning(
      [{ id: 'v2', secret: 'two' }, { secret: 'fallback' }],
      'signing',
    ),
    {
      activeKeyId: 'v2',
      keys: [
        { id: 'v2', secret: 'two' },
        { id: 'default', secret: 'fallback' },
      ],
    },
  );
  const expectConfigError = (value: unknown, path: string): void => {
    assert.throws(
      () => parseExtensionReleaseGateWebhookSigning(value, 'custom.signing'),
      (error: unknown) => error instanceof ConfigError && error.path === path,
    );
  };
  expectConfigError('', 'custom.signing');
  expectConfigError('x'.repeat(257), 'custom.signing');
  expectConfigError(7, 'custom.signing');
  expectConfigError([], 'custom.signing');
  expectConfigError(Array.from({ length: 9 }, () => ({ secret: 's' })), 'custom.signing');
  expectConfigError([null], 'custom.signing[0]');
  expectConfigError([{ secret: 's', extra: 1 }], 'custom.signing[0].extra');
  expectConfigError([{ id: 'k1' }], 'custom.signing[0].secret');
  expectConfigError([{ secret: '' }], 'custom.signing[0].secret');
  expectConfigError([{ id: 'bad id', secret: 's' }], 'custom.signing[0].id');
  expectConfigError([{ id: 5, secret: 's' }], 'custom.signing[0].id');
  expectConfigError(
    [{ id: 'dup', secret: 'a' }, { id: 'dup', secret: 'b' }],
    'custom.signing[1].id',
  );
  expectConfigError([{ secret: 'a' }, { secret: 'b' }], 'custom.signing[1].id');

  const payload = { approvalId: 'rel-1', slotId: 'ai', toVersion: '2.0.0' };
  const signature = signExtensionReleaseGateWebhook('secret-a', 1_700, payload);
  assert.match(signature, /^[0-9a-f]{64}$/);
  assert.equal(
    signature,
    createHmac('sha256', 'secret-a').update(`1700.${JSON.stringify(payload)}`).digest('hex'),
  );
  assert.equal(verifyExtensionReleaseGateWebhookSignature('secret-a', 1_700, payload, signature), true);
  assert.equal(verifyExtensionReleaseGateWebhookSignature('secret-b', 1_700, payload, signature), false);
  assert.equal(verifyExtensionReleaseGateWebhookSignature('secret-a', 1_701, payload, signature), false);
  assert.equal(
    verifyExtensionReleaseGateWebhookSignature('secret-a', 1_700, payload, 'not-a-signature'),
    false,
  );
  assert.equal(
    verifyExtensionReleaseGateWebhookSignature(
      'secret-a',
      1_700,
      { ...payload, toVersion: '2.0.1' },
      signature,
    ),
    false,
  );
});

test('release gate dead letters validate, clone and parse replay bodies', () => {
  assert.deepEqual(parseExtensionReleaseGateDeadLetterReplayBody({ recipient: 0 }), {
    recipient: 0,
  });
  assert.deepEqual(parseExtensionReleaseGateDeadLetterReplayBody({ recipient: 7 }), {
    recipient: 7,
  });
  for (const good of [{ recipient: 0 }]) {
    assert.deepEqual(parseExtensionReleaseGateDeadLetterReplayBody(good), good);
  }
  for (const bad of [undefined, null, [], 'replay', 3, {}, { recipient: -1 }, { recipient: 8 }, { recipient: 1.5 }, { recipient: '0' }, { recipient: 0, extra: 1 }]) {
    assert.throws(
      () => parseExtensionReleaseGateDeadLetterReplayBody(bad),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );
  }

  const dir = mkdtempSync(join(tmpdir(), 'novadb-gate-dead-letters-'));
  const file = join(dir, 'gate.json');
  const store = new ExtensionReleaseGateStore({ file, lockTimeoutMs: 50 });
  const manifest = '/srv/releases.json';
  try {
    const valid = record({
      id: 'dead-letter-valid',
      expiresAt: 1_000,
      webhookDeliveries: [
        { recipient: 0, attempts: 2 },
        { recipient: 1, attempts: 1 },
      ],
      webhookDeadLetters: [{ recipient: 0, attempts: 2, failedAt: 300 }],
    });
    const validEmpty = record({
      id: 'dead-letter-empty',
      webhookDeliveries: [{ recipient: 0, attempts: 1, deliveredAt: 200 }],
      webhookDeadLetters: [],
    });
    const invalid: unknown[] = [
      record({ id: 'dl-string', webhookDeadLetters: 'bad' as never }),
      record({
        id: 'dl-too-many',
        webhookDeliveries: Array.from({ length: 8 }, (_, recipient) => ({
          recipient,
          attempts: 1,
        })),
        webhookDeadLetters: Array.from({ length: 9 }, () => ({
          recipient: 0,
          attempts: 1,
          failedAt: 200,
        })),
      }),
      record({
        id: 'dl-null-entry',
        webhookDeliveries: [{ recipient: 0, attempts: 1 }],
        webhookDeadLetters: [null as never],
      }),
      record({
        id: 'dl-extra-entry',
        webhookDeliveries: [{ recipient: 0, attempts: 1 }],
        webhookDeadLetters: [{ recipient: 0, attempts: 1, failedAt: 200, extra: true } as never],
      }),
      record({
        id: 'dl-duplicate',
        webhookDeliveries: [
          { recipient: 0, attempts: 1 },
          { recipient: 1, attempts: 1 },
        ],
        webhookDeadLetters: [
          { recipient: 0, attempts: 1, failedAt: 200 },
          { recipient: 0, attempts: 1, failedAt: 200 },
        ],
      }),
      record({
        id: 'dl-no-deliveries',
        webhookDeadLetters: [{ recipient: 0, attempts: 1, failedAt: 200 }],
      }),
      record({
        id: 'dl-attempt-mismatch',
        webhookDeliveries: [{ recipient: 0, attempts: 1 }],
        webhookDeadLetters: [{ recipient: 0, attempts: 2, failedAt: 200 }],
      }),
      record({
        id: 'dl-delivered',
        webhookDeliveries: [{ recipient: 0, attempts: 1, deliveredAt: 200 }],
        webhookDeadLetters: [{ recipient: 0, attempts: 1, failedAt: 200 }],
      }),
      record({
        id: 'dl-scheduled',
        webhookDeliveries: [{ recipient: 0, attempts: 1, nextAttemptAt: 200 }],
        webhookDeadLetters: [{ recipient: 0, attempts: 1, failedAt: 200 }],
      }),
    ];
    for (const recipient of [-1, 8, 1.5, '0']) {
      invalid.push(
        record({
          id: `dl-recipient-${String(recipient)}`,
          webhookDeliveries: [{ recipient: 0, attempts: 1 }],
          webhookDeadLetters: [
            {
              recipient: recipient as number,
              attempts: 1,
              failedAt: 200,
            },
          ],
        }),
      );
    }
    for (const attempts of [0, 11, 1.5, '1']) {
      invalid.push(
        record({
          id: `dl-attempts-${String(attempts)}`,
          webhookDeliveries: [{ recipient: 0, attempts: 1 }],
          webhookDeadLetters: [
            { recipient: 0, attempts: attempts as number, failedAt: 200 },
          ],
        }),
      );
    }
    for (const failedAt of [-1, 99, 1_001, 1.5, 'x']) {
      invalid.push(
        record({
          id: `dl-failed-${String(failedAt)}`,
          expiresAt: 1_000,
          webhookDeliveries: [{ recipient: 0, attempts: 1 }],
          webhookDeadLetters: [
            { recipient: 0, attempts: 1, failedAt: failedAt as number },
          ],
        }),
      );
    }
    writeFileSync(
      file,
      JSON.stringify({
        schema: EXTENSION_RELEASE_GATE_SCHEMA,
        manifest,
        records: [...invalid, valid, validEmpty],
      }),
      'utf8',
    );
    const kept = store.read(manifest);
    assert.deepEqual(kept, [valid, validEmpty]);
    assert.notEqual(kept[0]?.webhookDeadLetters, valid.webhookDeadLetters);
    assert.notEqual(kept[0]?.webhookDeadLetters?.[0], valid.webhookDeadLetters?.[0]);
    assert.deepEqual(kept[1]?.webhookDeadLetters, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('release gate dead-letter redrive policy validates and materializes defaults', () => {
  assert.equal(parseExtensionReleaseGateDeadLetterRedrivePolicy(undefined, 'p'), null);
  assert.equal(parseExtensionReleaseGateDeadLetterRedrivePolicy(null, 'p'), null);
  assert.deepEqual(parseExtensionReleaseGateDeadLetterRedrivePolicy({}, 'p'), {
    delayMs: 60_000,
    maxRedrives: 3,
    backoffMultiplier: 2,
    maxDelayMs: 3_600_000,
  });
  assert.deepEqual(
    parseExtensionReleaseGateDeadLetterRedrivePolicy({ delayMs: 0, maxRedrives: 10 }, 'p'),
    { delayMs: 0, maxRedrives: 10, backoffMultiplier: 2, maxDelayMs: 3_600_000 },
  );
  assert.deepEqual(
    parseExtensionReleaseGateDeadLetterRedrivePolicy({ delayMs: 3_600_000, maxRedrives: 1 }, 'p'),
    { delayMs: 3_600_000, maxRedrives: 1, backoffMultiplier: 2, maxDelayMs: 3_600_000 },
  );
  for (const bad of ['x', 1, [], true]) {
    assert.throws(
      () => parseExtensionReleaseGateDeadLetterRedrivePolicy(bad, 'p'),
      (error: unknown) => error instanceof ConfigError && error.message.includes('p'),
    );
  }
  for (const [bad, expected] of [
    [{ delayMs: -1 }, 'p.delayMs'],
    [{ delayMs: 1.5 }, 'p.delayMs'],
    [{ delayMs: 3_600_001 }, 'p.delayMs'],
    [{ delayMs: '10' }, 'p.delayMs'],
    [{ maxRedrives: 0 }, 'p.maxRedrives'],
    [{ maxRedrives: 11 }, 'p.maxRedrives'],
    [{ maxRedrives: 1.5 }, 'p.maxRedrives'],
    [{ maxRedrives: '1' }, 'p.maxRedrives'],
    [{ extra: true }, 'p.extra'],
  ] as const) {
    assert.throws(
      () => parseExtensionReleaseGateDeadLetterRedrivePolicy(bad, 'p'),
      (error: unknown) =>
        error instanceof ConfigError && error.message.includes(expected),
    );
  }
});

test('release gate dead-letter redrive metadata validates and clones', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-gate-redrive-'));
  const file = join(dir, 'gate.json');
  const store = new ExtensionReleaseGateStore({ file, lockTimeoutMs: 50 });
  const manifest = '/srv/releases.json';
  try {
    const valid = record({
      id: 'redrive-valid',
      webhookDeliveries: [{ recipient: 0, attempts: 1, redrives: 2 }],
      webhookDeadLetters: [
        { recipient: 0, attempts: 1, failedAt: 300, nextRedriveAt: 400 },
      ],
    });
    const terminal = record({
      id: 'redrive-terminal',
      webhookDeliveries: [{ recipient: 0, attempts: 1, redrives: 10 }],
      webhookDeadLetters: [{ recipient: 0, attempts: 1, failedAt: 300 }],
    });
    const invalid: unknown[] = [
      record({
        id: 'redrive-delivery-negative',
        webhookDeliveries: [{ recipient: 0, attempts: 1, redrives: -1 as never }],
      }),
      record({
        id: 'redrive-delivery-too-many',
        webhookDeliveries: [{ recipient: 0, attempts: 1, redrives: 11 as never }],
      }),
      record({
        id: 'redrive-delivery-fraction',
        webhookDeliveries: [{ recipient: 0, attempts: 1, redrives: 1.5 as never }],
      }),
      record({
        id: 'redrive-letter-early',
        webhookDeliveries: [{ recipient: 0, attempts: 1, redrives: 1 }],
        webhookDeadLetters: [
          { recipient: 0, attempts: 1, failedAt: 300, nextRedriveAt: 299 } as never,
        ],
      }),
      record({
        id: 'redrive-letter-late',
        expiresAt: 1_000,
        webhookDeliveries: [{ recipient: 0, attempts: 1, redrives: 1 }],
        webhookDeadLetters: [
          { recipient: 0, attempts: 1, failedAt: 300, nextRedriveAt: 1_001 } as never,
        ],
      }),
      record({
        id: 'redrive-letter-budget',
        webhookDeliveries: [{ recipient: 0, attempts: 1, redrives: 10 }],
        webhookDeadLetters: [
          { recipient: 0, attempts: 1, failedAt: 300, nextRedriveAt: 400 } as never,
        ],
      }),
    ];
    writeFileSync(
      file,
      JSON.stringify({
        schema: EXTENSION_RELEASE_GATE_SCHEMA,
        manifest,
        records: [...invalid, valid, terminal],
      }),
      'utf8',
    );
    const kept = store.read(manifest);
    assert.deepEqual(kept, [valid, terminal]);
    assert.notEqual(kept[0]?.webhookDeliveries, valid.webhookDeliveries);
    assert.notEqual(kept[0]?.webhookDeadLetters, valid.webhookDeadLetters);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate signing keys expire, select usable signers and summarize lifecycle state', () => {
  const signing = parseExtensionReleaseGateWebhookSigning(
    [
      { id: 'k1', secret: 's1', expiresAt: 1_000 },
      { id: 'k2', secret: 's2' },
    ],
    'signing',
  )!;
  assert.deepEqual(signing.keys, [
    { id: 'k1', secret: 's1', expiresAt: 1_000 },
    { id: 'k2', secret: 's2' },
  ]);
  assert.equal(Object.isFrozen(signing.keys[0]), true);
  assert.equal('expiresAt' in signing.keys[1]!, false);

  const expectExpiryError = (value: unknown, path: string): void => {
    assert.throws(
      () => parseExtensionReleaseGateWebhookSigning(value, 'custom.signing'),
      (error: unknown) => error instanceof ConfigError && error.path === path,
    );
  };
  for (const expiresAt of [-1, 1.5, '1000', null, Number.NaN]) {
    expectExpiryError([{ id: 'k1', secret: 's', expiresAt }], 'custom.signing[0].expiresAt');
  }
  expectExpiryError({ secret: 5 }, 'custom.signing.secret');
  expectExpiryError(7, 'custom.signing');

  const payload = { approvalId: 'rel-9', toVersion: '2.0.0' };
  const signature = {
    algorithm: 'hmac-sha256' as const,
    keyId: 'k1',
    timestamp: 500,
    signature: signExtensionReleaseGateWebhook('s1', 500, payload),
  };

  assert.equal(selectExtensionReleaseGateSigningKey(signing, 500)?.id, 'k1');
  assert.equal(selectExtensionReleaseGateSigningKey(signing, 999)?.id, 'k1');
  assert.equal(selectExtensionReleaseGateSigningKey(signing, 1_000)?.id, 'k2');
  assert.equal(selectExtensionReleaseGateSigningKey(signing, 500, ['k1'])?.id, 'k2');
  assert.equal(selectExtensionReleaseGateSigningKey(signing, 500, ['k1', 'k2']), null);
  assert.equal(selectExtensionReleaseGateSigningKey(signing, 10_000, ['k2']), null);

  assert.deepEqual(summarizeExtensionReleaseGateSigningKeys(null, 500), []);
  assert.deepEqual(summarizeExtensionReleaseGateSigningKeys(signing, 500), [
    { id: 'k1', status: 'active', expiresAt: 1_000 },
    { id: 'k2', status: 'standby', expiresAt: null },
  ]);
  assert.deepEqual(summarizeExtensionReleaseGateSigningKeys(signing, 1_000), [
    { id: 'k1', status: 'expired', expiresAt: 1_000 },
    { id: 'k2', status: 'active', expiresAt: null },
  ]);
  assert.deepEqual(summarizeExtensionReleaseGateSigningKeys(signing, 500, ['k1']), [
    { id: 'k1', status: 'revoked', expiresAt: 1_000 },
    { id: 'k2', status: 'active', expiresAt: null },
  ]);
  assert.deepEqual(summarizeExtensionReleaseGateSigningKeys(signing, 500, ['k2']), [
    { id: 'k1', status: 'active', expiresAt: 1_000 },
    { id: 'k2', status: 'revoked', expiresAt: null },
  ]);
  assert.deepEqual(summarizeExtensionReleaseGateSigningKeys(signing, 1_000, ['k1']), [
    { id: 'k1', status: 'revoked', expiresAt: 1_000 },
    { id: 'k2', status: 'active', expiresAt: null },
  ]);

  assert.deepEqual(
    verifyExtensionReleaseGateWebhook({ signature, payload, signing, now: 500 }),
    { ok: true, reason: null },
  );
  assert.deepEqual(
    verifyExtensionReleaseGateWebhook({
      signature,
      payload,
      signing,
      now: 500,
      toleranceMs: 100,
    }),
    { ok: true, reason: null },
  );
  const at = (timestamp: number): typeof signature => ({
    ...signature,
    timestamp,
    signature: signExtensionReleaseGateWebhook('s1', timestamp, payload),
  });
  assert.deepEqual(
    verifyExtensionReleaseGateWebhook({
      signature: at(400),
      payload,
      signing,
      now: 500,
      toleranceMs: 100,
    }),
    { ok: true, reason: null },
  );
  assert.deepEqual(
    verifyExtensionReleaseGateWebhook({
      signature: at(600),
      payload,
      signing,
      now: 500,
      toleranceMs: 100,
    }),
    { ok: true, reason: null },
  );
  assert.deepEqual(
    verifyExtensionReleaseGateWebhook({
      signature: at(399),
      payload,
      signing,
      now: 500,
      toleranceMs: 100,
    }),
    { ok: false, reason: 'stale-timestamp' },
  );
  assert.deepEqual(
    verifyExtensionReleaseGateWebhook({
      signature: at(601),
      payload,
      signing,
      now: 500,
      toleranceMs: 100,
    }),
    { ok: false, reason: 'future-timestamp' },
  );
  assert.deepEqual(
    verifyExtensionReleaseGateWebhook({
      signature: { ...signature, algorithm: 'sha1' as never },
      payload,
      signing,
      now: 500,
    }),
    { ok: false, reason: 'unsupported-algorithm' },
  );
  assert.deepEqual(
    verifyExtensionReleaseGateWebhook({
      signature: { ...signature, timestamp: Number.NaN },
      payload,
      signing,
      now: 500,
    }),
    { ok: false, reason: 'invalid-signature' },
  );
  assert.deepEqual(
    verifyExtensionReleaseGateWebhook({
      signature: { ...signature, keyId: 'missing' },
      payload,
      signing,
      now: 500,
    }),
    { ok: false, reason: 'unknown-key' },
  );
  assert.deepEqual(
    verifyExtensionReleaseGateWebhook({
      signature,
      payload,
      signing,
      now: 500,
      revokedKeyIds: ['k1'],
    }),
    { ok: false, reason: 'key-revoked' },
  );
  assert.deepEqual(
    verifyExtensionReleaseGateWebhook({ signature, payload, signing, now: 1_000 }),
    { ok: false, reason: 'key-expired' },
  );
  assert.deepEqual(
    verifyExtensionReleaseGateWebhook({
      signature: { ...signature, signature: signExtensionReleaseGateWebhook('other', 500, payload) },
      payload,
      signing,
      now: 500,
    }),
    { ok: false, reason: 'invalid-signature' },
  );
  assert.throws(
    () =>
      verifyExtensionReleaseGateWebhook({
        signature,
        payload,
        signing,
        now: 500,
        toleranceMs: 1.5,
      }),
    (error: unknown) => error instanceof ConfigError && error.path === 'verification.toleranceMs',
  );
});

test('release gate signature tolerance policy validates its closed shape', () => {
  assert.equal(parseExtensionReleaseGateSignatureTolerancePolicy(undefined, 't'), 300_000);
  assert.equal(parseExtensionReleaseGateSignatureTolerancePolicy(null, 't'), 300_000);
  assert.equal(parseExtensionReleaseGateSignatureTolerancePolicy({}, 't'), 300_000);
  assert.equal(parseExtensionReleaseGateSignatureTolerancePolicy(0, 't'), 0);
  assert.equal(parseExtensionReleaseGateSignatureTolerancePolicy(3_600_000, 't'), 3_600_000);
  assert.equal(parseExtensionReleaseGateSignatureTolerancePolicy({ toleranceMs: 5_000 }, 't'), 5_000);

  const expectConfigError = (value: unknown, path: string): void => {
    assert.throws(
      () => parseExtensionReleaseGateSignatureTolerancePolicy(value, 'custom.tolerance'),
      (error: unknown) => error instanceof ConfigError && error.path === path,
    );
  };
  for (const value of [-1, 1.5, 3_600_001, '500', true, []]) {
    expectConfigError(value, 'custom.tolerance');
  }
  expectConfigError({ toleranceMs: -1 }, 'custom.tolerance.toleranceMs');
  expectConfigError({ toleranceMs: '500' }, 'custom.tolerance.toleranceMs');
  expectConfigError({ extra: 1 }, 'custom.tolerance.extra');
});


test('release gate exponential redrive policy scales delays with a ceiling and validates bounds', () => {
  const parsed = parseExtensionReleaseGateDeadLetterRedrivePolicy(
    { delayMs: 100, maxRedrives: 4, backoffMultiplier: 3, maxDelayMs: 500 },
    'p',
  )!;
  assert.deepEqual(parsed, {
    delayMs: 100,
    maxRedrives: 4,
    backoffMultiplier: 3,
    maxDelayMs: 500,
  });
  assert.equal(extensionReleaseGateRedriveDelay(parsed, 0), 100);
  assert.equal(extensionReleaseGateRedriveDelay(parsed, 1), 300);
  assert.equal(extensionReleaseGateRedriveDelay(parsed, 2), 500);
  assert.equal(extensionReleaseGateRedriveDelay(parsed, 9), 500);
  const flat = parseExtensionReleaseGateDeadLetterRedrivePolicy(
    { delayMs: 900, maxRedrives: 1, backoffMultiplier: 1, maxDelayMs: 300 },
    'p',
  )!;
  assert.equal(extensionReleaseGateRedriveDelay(flat, 0), 300);
  assert.equal(extensionReleaseGateRedriveDelay(flat, 5), 300);
  const zero = parseExtensionReleaseGateDeadLetterRedrivePolicy(
    { delayMs: 0, maxRedrives: 1, backoffMultiplier: 10, maxDelayMs: 0 },
    'p',
  )!;
  assert.equal(extensionReleaseGateRedriveDelay(zero, 9), 0);
  for (const [bad, expected] of [
    [{ backoffMultiplier: 0 }, 'p.backoffMultiplier'],
    [{ backoffMultiplier: 11 }, 'p.backoffMultiplier'],
    [{ backoffMultiplier: 1.5 }, 'p.backoffMultiplier'],
    [{ backoffMultiplier: '2' }, 'p.backoffMultiplier'],
    [{ maxDelayMs: -1 }, 'p.maxDelayMs'],
    [{ maxDelayMs: 3_600_001 }, 'p.maxDelayMs'],
    [{ maxDelayMs: 1.5 }, 'p.maxDelayMs'],
    [{ maxDelayMs: '10' }, 'p.maxDelayMs'],
  ] as const) {
    assert.throws(
      () => parseExtensionReleaseGateDeadLetterRedrivePolicy(bad, 'p'),
      (error: unknown) => error instanceof ConfigError && error.message.includes(expected),
    );
  }
});

test('release gate webhook templates validate closed placeholders and render payload values', () => {
  const template = parseExtensionReleaseGateWebhookTemplate(
    '{{approvalId}} {{slotId}} {{action}} {{fromVersion}}->{{toVersion}} {{fromEntry}}|{{toEntry}} at {{requestedAt}} expires {{expiresAt}} quorum {{quorum}} signed {{signoffs}}',
    'tpl',
  );
  assert.equal(
    renderExtensionReleaseGateWebhookTemplate(template, {
      approvalId: 'a1',
      slotId: 'ai',
      action: 'updated',
      fromVersion: null,
      fromEntry: null,
      toVersion: '2.0.0',
      toEntry: '/ai/2/index.js',
      requestedAt: 100,
      expiresAt: null,
      quorum: 2,
      signoffs: 1,
    }),
    'a1 ai updated ->2.0.0 |/ai/2/index.js at 100 expires  quorum 2 signed 1',
  );
  assert.equal(parseExtensionReleaseGateWebhookTemplate('plain text', 'tpl'), 'plain text');
  assert.equal(
    renderExtensionReleaseGateWebhookTemplate('{{slotId}} {{fromVersion}} {{expiresAt}}', {
      approvalId: 'a1',
      slotId: 'ai',
      action: 'added',
      fromVersion: '1.2.3',
      fromEntry: '/ai/1.2.3/index.js',
      toVersion: '2.0.0',
      toEntry: '/ai/2/index.js',
      requestedAt: 100,
      expiresAt: 500,
      quorum: 1,
      signoffs: 0,
    }),
    'ai 1.2.3 500',
  );
  for (const bad of [
    '',
    'x'.repeat(1025),
    7,
    null,
    '{{unknown}}',
    '{{slot-id}}',
    '{{slotId}} {{',
    '}} {{slotId}}',
    '{{slotId}}}} tail',
    'prefix {{slotId}} {{bad',
  ]) {
    assert.throws(
      () => parseExtensionReleaseGateWebhookTemplate(bad, 'tpl'),
      (error: unknown) => error instanceof ConfigError && error.message.includes('tpl'),
    );
  }
});

test('release gate callback dead letters validate, clone and reject malformed state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-gate-callback-dead-'));
  const file = join(dir, 'gate.json');
  const store = new ExtensionReleaseGateStore({ file, lockTimeoutMs: 50 });
  const manifest = '/srv/releases.json';
  try {
    const validReminder = record({
      id: 'reminder-valid',
      expiresAt: 5_000,
      reminderRetry: { attempts: 2 },
      reminderRedrives: 1,
      reminderDeadLetter: { attempts: 2, failedAt: 1_000, nextRedriveAt: 2_000 },
    });
    const validEscalation = record({
      id: 'escalation-valid',
      expiresAt: 5_000,
      escalatedLevel: 1,
      escalatedAt: 500,
      escalationRetry: { level: 2, attempts: 2 },
      escalationRedrives: 2,
      escalationDeadLetters: [
        { level: 2, attempts: 2, failedAt: 1_000, nextRedriveAt: 3_000 },
        { level: 3, attempts: 1, failedAt: 1_200 },
      ],
    });
    const terminal = record({
      id: 'terminal-valid',
      expiresAt: 5_000,
      reminderRetry: { attempts: 3 },
      reminderDeadLetter: { attempts: 3, failedAt: 1_500 },
      escalationRetry: { level: 1, attempts: 3 },
      escalationDeadLetters: [{ level: 1, attempts: 3, failedAt: 1_500 }],
    });
    const invalid: unknown[] = [
      record({
        id: 'reminder-no-deadline',
        reminderRetry: { attempts: 1 },
        reminderDeadLetter: { attempts: 1, failedAt: 1_100 },
      }),
      record({
        id: 'reminder-reminded',
        expiresAt: 5_000,
        remindedAt: 1_100,
        reminderRetry: { attempts: 1 },
        reminderDeadLetter: { attempts: 1, failedAt: 1_050 },
      }),
      ...[
        { attempts: 1, failedAt: 1_000, extra: true },
        { attempts: 0, failedAt: 1_000 },
        { attempts: 11, failedAt: 1_000 },
        { attempts: 1.5, failedAt: 1_000 },
        { attempts: 1, failedAt: 99 },
        { attempts: 1, failedAt: 5_001 },
        { attempts: 1, failedAt: 1_000, nextRedriveAt: 999 },
        { attempts: 1, failedAt: 1_000, nextRedriveAt: 5_001 },
        { attempts: 1, failedAt: 1_000, nextRedriveAt: 1.5 },
        'not-an-object',
      ].map((letter) =>
        record({
          id: 'reminder-bad-letter',
          expiresAt: 5_000,
          reminderRetry: { attempts: 1 },
          reminderDeadLetter: letter as never,
        }),
      ),
      record({
        id: 'reminder-no-retry',
        expiresAt: 5_000,
        reminderDeadLetter: { attempts: 1, failedAt: 1_000 },
      }),
      record({
        id: 'reminder-attempts-mismatch',
        expiresAt: 5_000,
        reminderRetry: { attempts: 2 },
        reminderDeadLetter: { attempts: 1, failedAt: 1_000 },
      }),
      record({
        id: 'reminder-retry-timed',
        expiresAt: 5_000,
        reminderRetry: { attempts: 1, nextAttemptAt: 1_200 },
        reminderDeadLetter: { attempts: 1, failedAt: 1_000 },
      }),
      record({
        id: 'reminder-redrive-budget',
        expiresAt: 5_000,
        reminderRetry: { attempts: 1 },
        reminderRedrives: 10,
        reminderDeadLetter: { attempts: 1, failedAt: 1_000, nextRedriveAt: 2_000 },
      }),
      record({
        id: 'reminder-redrives-negative',
        reminderRedrives: -1 as never,
      }),
      record({
        id: 'reminder-redrives-fraction',
        reminderRedrives: 1.5 as never,
      }),
      record({
        id: 'reminder-redrives-high',
        reminderRedrives: 11 as never,
      }),
      record({
        id: 'escalation-no-deadline',
        escalationRetry: { level: 1, attempts: 1 },
        escalationDeadLetters: [{ level: 1, attempts: 1, failedAt: 1_000 }],
      }),
      record({
        id: 'escalation-not-array',
        expiresAt: 5_000,
        escalationDeadLetters: {} as never,
      }),
      record({
        id: 'escalation-empty',
        expiresAt: 5_000,
        escalationDeadLetters: [],
      }),
      record({
        id: 'escalation-too-many',
        expiresAt: 5_000,
        escalatedLevel: 0 as never,
        escalationDeadLetters: Array.from({ length: 9 }, (_, index) => ({
          level: index + 1,
          attempts: 1,
          failedAt: 1_000,
        })),
      }),
      ...[
        { level: 1, attempts: 1, failedAt: 1_000, extra: true },
        { level: 0, attempts: 1, failedAt: 1_000 },
        { level: 9, attempts: 1, failedAt: 1_000 },
        { level: 1.5, attempts: 1, failedAt: 1_000 },
        { level: 1, attempts: 0, failedAt: 1_000 },
        { level: 1, attempts: 11, failedAt: 1_000 },
        { level: 1, attempts: 1, failedAt: 99 },
        { level: 1, attempts: 1, failedAt: 5_001 },
        { level: 1, attempts: 1, failedAt: 1_000, nextRedriveAt: 999 },
        { level: 1, attempts: 1, failedAt: 1_000, nextRedriveAt: 5_001 },
        'not-an-object',
      ].map((letter) =>
        record({
          id: 'escalation-bad-letter',
          expiresAt: 5_000,
          escalationDeadLetters: [letter as never],
        }),
      ),
      record({
        id: 'escalation-unsorted',
        expiresAt: 5_000,
        escalationDeadLetters: [
          { level: 2, attempts: 1, failedAt: 1_000 },
          { level: 1, attempts: 1, failedAt: 1_000 },
        ],
      }),
      record({
        id: 'escalation-duplicate',
        expiresAt: 5_000,
        escalationDeadLetters: [
          { level: 1, attempts: 1, failedAt: 1_000 },
          { level: 1, attempts: 1, failedAt: 1_000 },
        ],
      }),
      record({
        id: 'escalation-below-delivered',
        expiresAt: 5_000,
        escalatedLevel: 2,
        escalatedAt: 600,
        escalationDeadLetters: [{ level: 1, attempts: 1, failedAt: 1_000 }],
      }),
      record({
        id: 'escalation-retry-mismatch',
        expiresAt: 5_000,
        escalationRetry: { level: 1, attempts: 2 },
        escalationDeadLetters: [{ level: 1, attempts: 1, failedAt: 1_000 }],
      }),
      record({
        id: 'escalation-retry-timed',
        expiresAt: 5_000,
        escalationRetry: { level: 1, attempts: 1, nextAttemptAt: 1_200 },
        escalationDeadLetters: [{ level: 1, attempts: 1, failedAt: 1_000 }],
      }),
      record({
        id: 'escalation-redrive-budget',
        expiresAt: 5_000,
        escalationRetry: { level: 1, attempts: 1 },
        escalationRedrives: 10,
        escalationDeadLetters: [
          { level: 1, attempts: 1, failedAt: 1_000, nextRedriveAt: 2_000 },
        ],
      }),
      record({
        id: 'escalation-redrives-negative',
        escalationRedrives: -1 as never,
      }),
      record({
        id: 'escalation-redrives-fraction',
        escalationRedrives: 1.5 as never,
      }),
      record({
        id: 'escalation-redrives-high',
        escalationRedrives: 11 as never,
      }),
      record({
        id: 'escalation-bad-attempts-type',
        escalationRetry: { level: 1, attempts: 1 },
        escalationDeadLetters: [{ level: 1, attempts: '1', failedAt: 1_000 } as never],
      }),
    ];
    writeFileSync(
      file,
      JSON.stringify({
        schema: EXTENSION_RELEASE_GATE_SCHEMA,
        manifest,
        records: [...invalid, validReminder, validEscalation, terminal],
      }),
      'utf8',
    );
    const kept = store.read(manifest);
    assert.deepEqual(kept, [validReminder, validEscalation, terminal]);
    assert.notEqual(kept[0]?.reminderDeadLetter, validReminder.reminderDeadLetter);
    assert.notEqual(kept[1]?.escalationDeadLetters, validEscalation.escalationDeadLetters);
    assert.deepEqual(kept[2]?.escalationDeadLetters, terminal.escalationDeadLetters);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('effective release policy aggregates static, rule and managed freeze window sources', () => {
  const now = Date.UTC(2026, 0, 5, 10, 0);
  const policy = parseExtensionReleaseGatePolicy({
    actions: ['updated'],
    slots: ['ai'],
    quorum: 2,
    ttlMs: 60_000,
    remindBeforeMs: 10_000,
    escalations: [{ beforeMs: 20_000 }],
    freezeWindows: [{ startAt: now - 1_000, endAt: now + 1_000, slots: ['ai'] }],
    rules: [
      {
        actions: ['updated'],
        minMajorDelta: 1,
        entryPatterns: ['/srv/*/index.js'],
        fromEntryPatterns: ['/srv/*/old.js'],
        condition: 'majorDelta >= 1',
        quorum: 3,
        ttlMs: 30_000,
        freezeWindows: [{ startAt: now - 500, endAt: now + 5_000 }],
      },
      { actions: ['updated'], slots: ['ai'] },
    ],
  });
  const managed = [
    { enabled: true, window: { startAt: now - 1_000, endAt: now + 3_000 } },
    { enabled: false, window: { startAt: now - 1_000, endAt: now + 9_000 } },
    { enabled: true, window: { startAt: now + 10_000, endAt: now + 20_000 } },
  ];
  const effective = summarizeExtensionReleaseGateEffectivePolicy(policy, managed, 4, now);
  assert.equal(effective.quorum, 2);
  assert.equal(effective.ttlMs, 60_000);
  assert.equal(effective.remindBeforeMs, 10_000);
  assert.deepEqual(effective.actions, ['updated']);
  assert.deepEqual(effective.slots, ['ai']);
  assert.deepEqual(effective.escalations, [{ beforeMs: 20_000 }]);
  assert.deepEqual(effective.freezeWindows, [
    { startAt: now - 1_000, endAt: now + 1_000, slots: ['ai'] },
    { startAt: now - 1_000, endAt: now +3_000 },
    { startAt: now + 10_000, endAt: now + 20_000 },
  ]);
  assert.equal(effective.frozenUntil, now + 3_000);
  assert.deepEqual(effective.sources, {
    policyWindows: 1,
    ruleWindows: 1,
    managedWindows: 3,
    enabledManagedWindows: 2,
    archivedWindows: 4,
    rules: 2,
  });
  assert.equal(effective.rules.length, 2);
  assert.deepEqual(effective.rules[0], {
    actions: ['updated'],
    slots: [],
    minMajorDelta: 1,
    entryPatterns: ['/srv/*/index.js'],
    fromEntryPatterns: ['/srv/*/old.js'],
    condition: 'majorDelta >= 1',
    quorum: 3,
    ttlMs: 30_000,
    freezeWindows: [{ startAt: now - 500, endAt: now + 5_000 }],
  });
  assert.deepEqual(effective.rules[1], {
    actions: ['updated'],
    slots: ['ai'],
    quorum: 1,
  });
  assert.notEqual(effective.freezeWindows[1], managed[0]!.window);
  assert.notEqual(effective.freezeWindows[1], effective.freezeWindows[2]);
  assert.notEqual(effective.rules[0]?.freezeWindows?.[0], policy.rules[0]?.freezeWindows?.[0]);

  const disabledOnly = applyExtensionReleaseGateManagedWindows(policy, [managed[1]!]);
  assert.equal(disabledOnly, policy);
  const merged = applyExtensionReleaseGateManagedWindows(policy, managed);
  assert.equal(merged.freezeWindows.length, 3);
  assert.equal(policy.freezeWindows.length, 1);
  assert.notEqual(merged.freezeWindows[1], managed[0]!.window);
  assert.deepEqual(merged.freezeWindows[1], managed[0]!.window);

  const defaultSummary = summarizeExtensionReleaseGateRule({
    actions: ['added'],
    slots: [],
    quorum: 1,
  });
  assert.deepEqual(defaultSummary, { actions: ['added'], slots: [], quorum: 1 });
  for (const key of ['minMajorDelta', 'toMajorAtLeast', 'entryPatterns', 'fromEntryPatterns', 'condition', 'ttlMs', 'freezeWindows']) {
    assert.equal(key in defaultSummary, false);
  }

  const defaults = summarizeExtensionReleaseGateEffectivePolicy(
    parseExtensionReleaseGatePolicy({}),
    [],
    0,
    now,
  );
  assert.equal(defaults.ttlMs, null);
  assert.equal(defaults.remindBeforeMs, null);
  assert.equal(defaults.frozenUntil, null);
  assert.equal(defaults.quorum, 1);
  assert.deepEqual(defaults.actions, ['added', 'removed', 'updated']);
  assert.deepEqual(defaults.sources, {
    policyWindows: 0,
    ruleWindows: 0,
    managedWindows: 0,
    enabledManagedWindows: 0,
    archivedWindows: 0,
    rules: 0,
  });
});

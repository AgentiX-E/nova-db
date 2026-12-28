import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ExtensionReleaseManifestError,
  ExtensionUpgradeError,
} from '@agentix-e/db-node/extension';
import { parseUserConfig } from '../src/config.ts';
import { ConfigError, NovaError, isNovaErrorCode } from '../src/errors.ts';
import {
  EXTENSION_UPGRADE_LEASE_FILE,
  EXTENSION_RELEASE_HISTORY_FILE,
  ExtensionUpgradeSurface,
  parseExtensionReleaseOptions,
  parseExtensionReleaseRefreshBody,
  releaseChangeOf,
  translateExtensionReleaseError,
  translateExtensionUpgradeError,
  type ExtensionReleaseOptions,
  type ExtensionUpgradePorts,
} from '../src/http/extension-upgrades.ts';
import {
  EXTENSION_LEDGER_QUORUM_SUFFIX,
  readExtensionLedgerQuorum,
} from '../src/http/extension-ledger-quorum.ts';
import {
  EXTENSION_RELEASE_GATE_FILE,
  EXTENSION_RELEASE_GATE_SCHEMA,
  MAX_EXTENSION_RELEASE_GATE_RECORDS,
  parseExtensionReleaseGatePolicy,
  parseExtensionReleaseGateQuorumDecisionBody,
  parseExtensionReleaseGateQuorumProposalPayload,
  parseExtensionReleaseGateQuorumVoteBody,
  signExtensionReleaseGateWebhook,
  verifyExtensionReleaseGateWebhookSignature,
} from '../src/http/release-gate.ts';
import {
  EXTENSION_RELEASE_FREEZE_WINDOWS_FILE,
  EXTENSION_RELEASE_FREEZE_WINDOWS_SCHEMA,
  MAX_EXTENSION_RELEASE_FREEZE_WINDOWS,
  type ExtensionReleaseFreezeWindowRecord,
} from '../src/http/release-freeze-windows.ts';
import {
  EXTENSION_RELEASE_SIGNING_REVOCATIONS_FILE,
  EXTENSION_RELEASE_SIGNING_REVOCATIONS_SCHEMA,
  MAX_EXTENSION_RELEASE_SIGNING_REVOCATIONS,
} from '../src/http/release-signing-keys.ts';
import {
  EXTENSION_RELEASE_HISTORY_SCHEMA,
  ExtensionReleaseHistoryStore,
  MAX_EXTENSION_RELEASE_HISTORY,
} from '../src/http/release-history.ts';
import { EXTENSION_LEDGER_LEASE_SUFFIX } from '../src/http/extension-ledger-lease.ts';
import {
  createNovaServer,
  type NovaServer,
  type NovaServerOptions,
} from '../src/http/server.ts';

interface HttpResult {
  status: number;
  json: Record<string, unknown> | null;
  text: string;
}

interface TestServer {
  base: string;
  server: NovaServer;
  dir: string;
  close(): Promise<void>;
}

interface Gate {
  readonly promise: Promise<void>;
  release(): void;
}

interface LoadRecord {
  readonly slotId: string;
  readonly version: string;
  readonly entry?: string;
}

interface PortHarness {
  readonly configured: Map<string, string>;
  readonly live: Set<string>;
  readonly loads: LoadRecord[];
  readonly fails: Set<string>;
  readonly sleeps: number[];
  readonly control: { gate: Gate | null };
  readonly ports: ExtensionUpgradePorts;
}

interface OutcomeRecord {
  readonly slotId: string;
  readonly version: string;
  readonly entry: string;
  readonly action: string;
  readonly phase?: string;
  readonly reason?: string;
  readonly stats?: {
    readonly slotId: string;
    readonly fromVersion?: string;
    readonly toVersion: string;
    readonly phase: string;
    readonly loaded: boolean;
    readonly retired: boolean;
    readonly pendingVersion?: string;
    readonly reason?: string;
  };
}

interface ApplyRecord {
  readonly path: string;
  readonly changed: boolean;
  readonly outcomes: readonly OutcomeRecord[];
}

interface ReleaseEventRecord {
  readonly type: string;
  readonly slotId?: string;
  readonly version?: string;
  readonly details: Readonly<Record<string, unknown>>;
}

interface ReleaseDeclarationRecord {
  readonly slotId: string;
  readonly version: string;
  readonly entry: string;
}

interface ReleaseUpdatedRecord {
  readonly slotId: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly fromEntry: string;
  readonly toEntry: string;
  readonly versionChanged: boolean;
  readonly entryChanged: boolean;
}

interface ReleaseDiffRecord {
  readonly manifest: string;
  readonly acceptedAt: number;
  readonly changed: boolean;
  readonly added: readonly ReleaseDeclarationRecord[];
  readonly removed: readonly ReleaseDeclarationRecord[];
  readonly updated: readonly ReleaseUpdatedRecord[];
  readonly unchanged: number;
}

interface ReleaseHistoryRecord {
  readonly acceptedAt: number;
  readonly slots: readonly ReleaseDeclarationRecord[];
}

interface ReleaseGateSignoffRecord {
  readonly decidedBy?: string;
  readonly decidedAt: number;
  readonly reason?: string;
}

interface ReleaseGateDeliveryRetryRecord {
  readonly attempts: number;
  readonly nextAttemptAt?: number;
}

interface ReleaseGateEscalationRetryRecord {
  readonly level: number;
  readonly attempts: number;
  readonly nextAttemptAt?: number;
}

interface ReleaseGateWebhookDeliveryRecord {
  readonly recipient: number;
  readonly attempts: number;
  readonly nextAttemptAt?: number;
  readonly deliveredAt?: number;
}

interface ReleaseGateApprovalRecord {
  readonly id: string;
  readonly slotId: string;
  readonly action: string;
  readonly fromVersion: string | null;
  readonly fromEntry: string | null;
  readonly toVersion: string;
  readonly toEntry: string;
  readonly requestedAt: number;
  readonly state: string;
  readonly quorum: number;
  readonly expiresAt?: number;
  readonly remindedAt?: number;
  readonly escalatedLevel?: number;
  readonly escalatedAt?: number;
  readonly webhookAt?: number;
  readonly reminderRetry?: ReleaseGateDeliveryRetryRecord;
  readonly reminderRedrives?: number;
  readonly reminderDeadLetter?: {
    readonly attempts: number;
    readonly failedAt: number;
    readonly nextRedriveAt?: number;
  };
  readonly escalationRetry?: ReleaseGateEscalationRetryRecord;
  readonly escalationRedrives?: number;
  readonly escalationDeadLetters?: readonly {
    readonly level: number;
    readonly attempts: number;
    readonly failedAt: number;
    readonly nextRedriveAt?: number;
  }[];
  readonly webhookDeliveries?: readonly ReleaseGateWebhookDeliveryRecord[];
  readonly webhookDeadLetters?: readonly {
    readonly recipient: number;
    readonly attempts: number;
    readonly failedAt: number;
  }[];
  readonly callbackReceipts?: readonly {
    readonly callbackId: string;
    readonly decision: string;
    readonly receivedAt: number;
    readonly decidedBy?: string;
    readonly reason?: string;
  }[];
  readonly signoffs: readonly ReleaseGateSignoffRecord[];
  readonly decidedAt?: number;
  readonly decidedBy?: string;
  readonly reason?: string;
  readonly error?: string;
}

interface ReleaseGateRuleRecord {
  readonly actions: readonly string[];
  readonly slots: readonly string[];
  readonly minMajorDelta?: number;
  readonly toMajorAtLeast?: number;
  readonly quorum: number;
  readonly ttlMs?: number;
}

interface ReleaseGateEscalationStepRecord {
  readonly beforeMs: number;
}

interface ReleaseGateRecord {
  readonly actions: readonly string[];
  readonly slots: readonly string[];
  readonly quorum: number;
  readonly ttlMs: number | null;
  readonly remindBeforeMs: number | null;
  readonly escalations: readonly ReleaseGateEscalationStepRecord[];
  readonly retry: { readonly maxAttempts: number; readonly backoffMs: number };
  readonly webhookSigning: {
    readonly activeKeyId: string | null;
    readonly keyIds: readonly string[];
  };
  readonly signingKeys: readonly {
    readonly id: string;
    readonly status: string;
    readonly expiresAt: number | null;
  }[];
  readonly signingRevocations: readonly {
    readonly keyId: string;
    readonly revokedAt: number;
    readonly reason?: string;
  }[];
  readonly signatureToleranceMs: number;
  readonly deadLetterRedrive: {
    readonly delayMs: number;
    readonly maxRedrives: number;
    readonly backoffMultiplier: number;
    readonly maxDelayMs: number;
  } | null;
  readonly webhooks: readonly {
    readonly id: string;
    readonly when?: string;
    readonly template?: string;
  }[];
  readonly lease: {
    readonly localHolderId: string;
    readonly leaseMs: number;
    readonly holderId: string | null;
    readonly token: number;
    readonly expiresAt: number | null;
    readonly remainingMs: number;
    readonly expired: boolean;
    readonly held: boolean;
  } | null;
  readonly notify: {
    readonly transport: string;
    readonly target: string;
  } | null;
  readonly quorumLedger: {
    readonly localWriterId: string;
    readonly quorum: number;
    readonly writers: readonly string[] | null;
    readonly ttlMs: number;
    readonly revision: number;
    readonly pending: number;
    readonly committed: number;
    readonly rejected: number;
    readonly expired: number;
    readonly stale: number;
    readonly proposals: readonly {
      readonly id: string;
      readonly kind: string;
      readonly state: string;
      readonly proposer: string;
      readonly baseRevision: number;
      readonly createdAt: number;
      readonly expiresAt: number;
      readonly approvals: number;
      readonly rejections: number;
      readonly votes: readonly {
        readonly writerId: string;
        readonly decision: string;
        readonly at: number;
      }[];
      readonly decidedAt: number | null;
      readonly commitRevision: number | null;
    }[];
  } | null;
  readonly managedFreezeWindows: readonly ExtensionReleaseFreezeWindowRecord[];
  readonly archivedFreezeWindows: readonly (ExtensionReleaseFreezeWindowRecord & {
    readonly archivedAt: number;
    readonly archivedBy?: string;
    readonly reason?: string;
  })[];
  readonly effectivePolicy: {
    readonly actions: readonly string[];
    readonly slots: readonly string[];
    readonly quorum: number;
    readonly ttlMs: number | null;
    readonly remindBeforeMs: number | null;
    readonly escalations: readonly { readonly beforeMs: number }[];
    readonly freezeWindows: readonly unknown[];
    readonly rules: readonly ReleaseGateRuleRecord[];
    readonly sources: {
      readonly policyWindows: number;
      readonly ruleWindows: number;
      readonly managedWindows: number;
      readonly enabledManagedWindows: number;
      readonly archivedWindows: number;
      readonly rules: number;
    };
    readonly frozenUntil: number | null;
  };
  readonly rules: readonly ReleaseGateRuleRecord[];
  readonly approvals: readonly ReleaseGateApprovalRecord[];
}

interface ReleaseStatusRecord {
  readonly manifest: string;
  readonly running: boolean;
  readonly events: readonly ReleaseEventRecord[];
  readonly diff: ReleaseDiffRecord | null;
  readonly history: readonly ReleaseHistoryRecord[];
  readonly gate: ReleaseGateRecord | null;
}

interface AuditEntryRecord {
  readonly seq: number;
  readonly action: string;
  readonly slotId: string;
  readonly ok: boolean;
  readonly outcome: Readonly<Record<string, unknown>>;
  readonly error?: { readonly code: string; readonly message: string };
}

function createGate(): Gate {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function createPorts(options: { readonly timeoutMs?: number } = {}): PortHarness {
  const configured = new Map<string, string>();
  const live = new Set<string>();
  const loads: LoadRecord[] = [];
  const fails = new Set<string>();
  const sleeps: number[] = [];
  const control: { gate: Gate | null } = { gate: null };
  const ports: ExtensionUpgradePorts = {
    configuredVersion: (slotId) => configured.get(slotId),
    load: async (slotId, version, loadOptions) => {
      loads.push({
        slotId,
        version,
        ...(loadOptions?.entry === undefined ? {} : { entry: loadOptions.entry }),
      });
      const gate = control.gate;
      if (gate !== null) {
        await gate.promise;
        control.gate = null;
      }
      if (fails.has(`${slotId}@${version}`)) {
        throw new Error(`artifact ${version} is unreadable`);
      }
    },
    inUse: (slotId, version) => live.has(`${slotId}@${version}`),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    ...(options.timeoutMs === undefined ? {} : { retireTimeoutMs: options.timeoutMs }),
  };
  return { configured, live, loads, fails, sleeps, control, ports };
}

function serverConfig(dir: string): ReturnType<typeof parseUserConfig> {
  return parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
}

async function start(options: {
  readonly ports?: ExtensionUpgradePorts;
  readonly dir?: string;
  readonly releases?: ExtensionReleaseOptions;
} = {}): Promise<TestServer> {
  const owned = options.dir === undefined;
  const baseDir = options.dir ?? mkdtempSync(join(tmpdir(), 'novadb-extrel-'));
  const serverOptions: NovaServerOptions = {
    ...(options.ports === undefined ? {} : { extensionUpgrades: options.ports }),
    ...(options.releases === undefined ? {} : { extensionReleases: options.releases }),
  };
  const server = createNovaServer(serverConfig(baseDir), serverOptions);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    dir: baseDir,
    async close(): Promise<void> {
      await server.close();
      if (owned) rmSync(baseDir, { recursive: true, force: true });
    },
  };
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Readonly<Record<string, string>> = {},
): Promise<HttpResult> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  if (text.length > 0) json = JSON.parse(text) as Record<string, unknown>;
  return { status: response.status, json, text };
}

function assertProblem(result: HttpResult, status: number, code: string): Record<string, unknown> {
  assert.equal(result.status, status, result.text);
  const body = result.json;
  assert.ok(body !== null);
  assert.equal(body['code'], code);
  assert.equal(body['status'], status);
  return body;
}

function resultsOf(result: HttpResult): Record<string, unknown> {
  assert.equal(result.status, 200, result.text);
  const results = result.json?.['results'];
  assert.ok(typeof results === 'object' && results !== null);
  return results as Record<string, unknown>;
}

function releaseOf(result: HttpResult): ApplyRecord {
  const results = resultsOf(result);
  const release = results['release'];
  assert.ok(typeof release === 'object' && release !== null);
  return release as ApplyRecord;
}

function statusOf(result: HttpResult): ReleaseStatusRecord {
  const results = resultsOf(result);
  const releases = results['releases'];
  assert.ok(typeof releases === 'object' && releases !== null);
  return releases as ReleaseStatusRecord;
}

function approvalsOf(result: HttpResult): readonly ReleaseGateApprovalRecord[] {
  const results = resultsOf(result);
  const approvals = results['approvals'];
  assert.ok(Array.isArray(approvals));
  return approvals as readonly ReleaseGateApprovalRecord[];
}

function approvalOf(result: HttpResult): ReleaseGateApprovalRecord {
  const results = resultsOf(result);
  const approval = results['approval'];
  assert.ok(typeof approval === 'object' && approval !== null);
  return approval as ReleaseGateApprovalRecord;
}

function auditOf(result: HttpResult): readonly AuditEntryRecord[] {
  const results = resultsOf(result);
  const audit = results['audit'] as Record<string, unknown>;
  assert.ok(Array.isArray(audit['entries']));
  return audit['entries'] as readonly AuditEntryRecord[];
}

function leaseOf(result: HttpResult): Record<string, unknown> {
  const results = resultsOf(result);
  const lease = results['lease'];
  assert.ok(typeof lease === 'object' && lease !== null);
  return lease as Record<string, unknown>;
}

function writeManifest(
  path: string,
  slots: Readonly<Record<string, { readonly version: string; readonly entry: string }>>,
): void {
  writeFileSync(path, JSON.stringify({ slots }));
}

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('condition was not met before timeout');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('release option and body parsers validate their closed shapes', () => {
  assert.equal(parseExtensionReleaseOptions(undefined), null);
  const parsed = parseExtensionReleaseOptions({ manifest: '/var/lib/novadb/releases.json', pollMs: 250 });
  assert.ok(parsed !== null);
  assert.deepEqual(parsed, { manifest: '/var/lib/novadb/releases.json', pollMs: 250 });
  assert.equal(Object.isFrozen(parsed), true);
  const withoutPoll = parseExtensionReleaseOptions({ manifest: 'releases.json' });
  assert.deepEqual(withoutPoll, { manifest: 'releases.json' });

  const releaseErrors: readonly unknown[] = [
    null,
    [],
    'releases.json',
    { extra: 1 },
    { manifest: '' },
    { manifest: 5 },
    { manifest: '/m.json', pollMs: 0 },
    { manifest: '/m.json', pollMs: 60001 },
    { manifest: '/m.json', pollMs: 1.5 },
    { manifest: '/m.json', pollMs: '250' },
  ];
  for (const bad of releaseErrors) {
    assert.throws(
      () => parseExtensionReleaseOptions(bad),
      (error: unknown) => error instanceof ConfigError,
    );
  }
  assert.throws(
    () => parseExtensionReleaseOptions({ manifest: '/m.json', extra: 1 }),
    /extensionReleases.extra: is not a supported field/,
  );
  const gated = parseExtensionReleaseOptions({
    manifest: '/m.json',
    gate: { actions: ['updated'], slots: ['ai'], quorum: 2 },
  });
  assert.deepEqual(gated, {
    manifest: '/m.json',
    gate: { actions: ['updated'], slots: ['ai'], quorum: 2 },
  });
  assert.equal(Object.isFrozen(gated?.gate), true);
  assert.deepEqual(parseExtensionReleaseOptions({ manifest: '/m.json', gate: { quorum: 3 } }), {
    manifest: '/m.json',
    gate: { quorum: 3 },
  });
  assert.deepEqual(
    parseExtensionReleaseOptions({
      manifest: '/m.json',
      gate: {
        rules: [
          {
            actions: ['updated'],
            slots: ['ai'],
            minMajorDelta: 1,
            toMajorAtLeast: 2,
            quorum: 2,
          },
        ],
      },
    }),
    {
      manifest: '/m.json',
      gate: {
        rules: [
          {
            actions: ['updated'],
            slots: ['ai'],
            minMajorDelta: 1,
            toMajorAtLeast: 2,
            quorum: 2,
          },
        ],
      },
    },
  );
  const conditioned = parseExtensionReleaseOptions({
    manifest: '/m.json',
    gate: {
      rules: [{ condition: 'slot == "ai" && majorDelta >= 1', quorum: 2 }],
    },
  });
  assert.deepEqual(conditioned, {
    manifest: '/m.json',
    gate: {
      rules: [
        {
          actions: ['added', 'removed', 'updated'],
          slots: [],
          condition: 'slot == "ai" && majorDelta >= 1',
          quorum: 2,
        },
      ],
    },
  });
  assert.equal(
    parseExtensionReleaseGatePolicy(conditioned?.gate, 'extensionUpgrades.releaseGate').rules[0]
      ?.condition?.source,
    'slot == "ai" && majorDelta >= 1',
  );
  assert.deepEqual(
    parseExtensionReleaseOptions({
      manifest: '/m.json',
      gate: { ttlMs: 5000, rules: [{ slots: ['ai'], ttlMs: 2000 }] },
    }),
    {
      manifest: '/m.json',
      gate: {
        ttlMs: 5000,
        rules: [
          {
            actions: ['added', 'removed', 'updated'],
            slots: ['ai'],
            quorum: 1,
            ttlMs: 2000,
          },
        ],
      },
    },
  );
  for (const gate of [
    null,
    'all',
    [],
    { actions: [] },
    { slots: [''] },
    { quorum: 0 },
    { quorum: 11 },
    { quorum: '2' },
    { ttlMs: 999 },
    { ttlMs: 604_800_001 },
    { ttlMs: '5000' },
    { rules: [] },
    { rules: [{ quorum: 1 }] },
    { rules: [{ slots: ['ai'], ttlMs: 0 }] },
    { extra: 1 },
  ]) {
    assert.throws(
      () => parseExtensionReleaseOptions({ manifest: '/m.json', gate }),
      (error: unknown) =>
        error instanceof ConfigError && error.path.startsWith('extensionReleases.gate'),
    );
  }

  assert.deepEqual(parseExtensionReleaseRefreshBody(undefined), { force: false });
  assert.deepEqual(parseExtensionReleaseRefreshBody({}), { force: false });
  assert.deepEqual(parseExtensionReleaseRefreshBody({ force: false }), { force: false });
  assert.deepEqual(parseExtensionReleaseRefreshBody({ force: true }), { force: true });
  for (const bad of [null, [], 'force', { force: 'yes' }, { force: 1 }, { extra: true }]) {
    assert.throws(
      () => parseExtensionReleaseRefreshBody(bad),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );
  }
  assert.throws(
    () => parseExtensionReleaseRefreshBody({ extra: true }),
    /body.extra is not a supported field/,
  );
  assert.throws(() => parseExtensionReleaseRefreshBody({ force: 'yes' }), /body.force must be a boolean/);
});

test('release error translation keeps catalogue codes and passes foreign errors through', () => {
  const manifestError = new ExtensionReleaseManifestError(
    'E_EXTENSION_MANIFEST_INVALID',
    '/srv/releases.json',
    'is not valid JSON',
  );
  const translated = translateExtensionReleaseError(manifestError);
  assert.ok(translated instanceof NovaError);
  assert.equal(translated.code, 'E_EXTENSION_MANIFEST_INVALID');
  assert.equal(translated.status, 400);
  assert.equal(translated.retryable, false);
  assert.deepEqual(translated.context, {
    path: '/srv/releases.json',
    manifestError: 'E_EXTENSION_MANIFEST_INVALID',
  });
  const plain = new Error('plain');
  assert.equal(translateExtensionReleaseError(plain), plain);
  assert.equal(isNovaErrorCode('E_EXTENSION_MANIFEST_INVALID'), true);

  const busy = translateExtensionUpgradeError(
    new ExtensionUpgradeError('E_EXTENSION_UPGRADE_IN_PROGRESS', 'ai', '2.0.0', 'already running'),
  );
  assert.ok(busy instanceof NovaError);
  assert.equal(busy.code, 'E_UPGRADE_IN_PROGRESS');
  assert.equal(busy.status, 409);
  assert.deepEqual(busy.context, { slotId: 'ai', version: '2.0.0' });
});

test('surface release options are validated before any lease or watcher exists', async () => {
  const harness = createPorts();
  for (const releaseManifest of ['', 7, true]) {
    assert.throws(
      () =>
        new ExtensionUpgradeSurface(harness.ports, {
          releaseManifest: releaseManifest as unknown as string,
        }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionUpgrades.releaseManifest',
    );
  }
  for (const releasePollMs of [0, 60001, 1.5, -1, '10']) {
    assert.throws(
      () =>
        new ExtensionUpgradeSurface(harness.ports, {
          releaseManifest: '/tmp/releases.json',
          releasePollMs: releasePollMs as unknown as number,
        }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionUpgrades.releasePollMs',
    );
  }
  for (const releaseHistoryFile of ['', 9, false]) {
    assert.throws(
      () =>
        new ExtensionUpgradeSurface(harness.ports, {
          releaseManifest: '/tmp/releases.json',
          releaseHistoryFile: releaseHistoryFile as unknown as string,
        }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionUpgrades.releaseHistoryFile',
    );
  }
  for (const releaseGateFile of ['', 9, false]) {
    assert.throws(
      () =>
        new ExtensionUpgradeSurface(harness.ports, {
          releaseManifest: '/tmp/releases.json',
          releaseGateFile: releaseGateFile as unknown as string,
        }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionUpgrades.releaseGateFile',
    );
  }
  for (const releaseGate of [
    'all',
    [],
    { actions: [] },
    { slots: [''] },
    { quorum: 0 },
    { quorum: 11 },
    { extra: 1 },
  ]) {
    assert.throws(
      () =>
        new ExtensionUpgradeSurface(harness.ports, {
          releaseManifest: '/tmp/releases.json',
          releaseGate: releaseGate as unknown as never,
        }),
      (error: unknown) =>
        error instanceof ConfigError && error.path.startsWith('extensionUpgrades.releaseGate'),
    );
  }
  const memoryGate = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: '/tmp/releases.json',
    releaseGate: { actions: ['updated'] },
  });
  assert.deepEqual(memoryGate.releases()?.gate, {
    actions: ['updated'],
    slots: [],
    quorum: 1,
    ttlMs: null,
    remindBeforeMs: null,
    escalations: [],
    retry: { maxAttempts: 3, backoffMs: 1000 },
    webhookSigning: { activeKeyId: null, keyIds: [] },
    signingKeys: [],
    signingRevocations: [],
    signatureToleranceMs: 300_000,
    deadLetterRedrive: null,
    webhooks: [],
    lease: null,
    notify: null,
    quorumLedger: null,
    freezeWindows: [],
    managedFreezeWindows: [],
    archivedFreezeWindows: [],
    effectivePolicy: {
      actions: ['updated'],
      slots: [],
      quorum: 1,
      ttlMs: null,
      remindBeforeMs: null,
      escalations: [],
      freezeWindows: [],
      rules: [],
      sources: {
        policyWindows: 0,
        ruleWindows: 0,
        managedWindows: 0,
        enabledManagedWindows: 0,
        archivedWindows: 0,
        rules: 0,
      },
      frozenUntil: null,
    },
    rules: [],
    approvals: [],
  });
  const quorumGate = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: '/tmp/releases.json',
    releaseGate: { quorum: 3 },
  });
  assert.deepEqual(quorumGate.releases()?.gate, {
    actions: ['added', 'removed', 'updated'],
    slots: [],
    quorum: 3,
    ttlMs: null,
    remindBeforeMs: null,
    escalations: [],
    retry: { maxAttempts: 3, backoffMs: 1000 },
    webhookSigning: { activeKeyId: null, keyIds: [] },
    signingKeys: [],
    signingRevocations: [],
    signatureToleranceMs: 300_000,
    deadLetterRedrive: null,
    webhooks: [],
    lease: null,
    notify: null,
    quorumLedger: null,
    freezeWindows: [],
    managedFreezeWindows: [],
    archivedFreezeWindows: [],
    effectivePolicy: {
      actions: ['added', 'removed', 'updated'],
      slots: [],
      quorum: 3,
      ttlMs: null,
      remindBeforeMs: null,
      escalations: [],
      freezeWindows: [],
      rules: [],
      sources: {
        policyWindows: 0,
        ruleWindows: 0,
        managedWindows: 0,
        enabledManagedWindows: 0,
        archivedWindows: 0,
        rules: 0,
      },
      frozenUntil: null,
    },
    rules: [],
    approvals: [],
  });
  quorumGate.close();
  memoryGate.close();
  const disabledGate = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: null,
    releaseGate: {},
  });
  assert.equal(disabledGate.releases(), null);
  disabledGate.close();
  const policyDefaults = parseExtensionReleaseGatePolicy({});
  assert.deepEqual(policyDefaults, {
    actions: ['added', 'removed', 'updated'],
    slots: [],
    quorum: 1,
    escalations: [],
    freezeWindows: [],
    rules: [],
  });
  const disabled = new ExtensionUpgradeSurface(harness.ports, { releaseManifest: null });
  assert.equal(disabled.releases(), null);
  assert.equal(await disabled.refreshReleases(), null);
  assert.equal(await disabled.startReleases(), null);
  assert.doesNotThrow(() => disabled.stopReleases());
  assert.doesNotThrow(() => disabled.close());
});

test('server routes refuse release calls without ports or a manifest and validate queries', async () => {
  const bare = await start();
  try {
    for (const [method, path] of [
      ['GET', '/control/extensions/releases'],
      ['POST', '/control/extensions/releases/refresh'],
      ['POST', '/control/extensions/releases/start'],
      ['POST', '/control/extensions/releases/stop'],
      ['GET', '/control/extensions/releases/approvals'],
      ['POST', '/control/extensions/releases/approvals/x/approve'],
      ['POST', '/control/extensions/releases/approvals/x/reject'],
      ['GET', '/control/extensions/releases/freeze-windows'],
      ['POST', '/control/extensions/releases/freeze-windows'],
      ['PATCH', '/control/extensions/releases/freeze-windows/x'],
      ['DELETE', '/control/extensions/releases/freeze-windows/x'],
      ['POST', '/control/extensions/releases/approvals/x/dead-letters/replay'],
    ] as const) {
      const body = method === 'POST' && path.endsWith('/refresh') ? {} : undefined;
      const result = await call(bare.base, method, path, body);
      assertProblem(result, 503, 'E_UPGRADE_UNAVAILABLE');
    }
  } finally {
    await bare.close();
  }

  const harness = createPorts();
  const portsOnly = await start({ ports: harness.ports });
  try {
    for (const [method, path] of [
      ['GET', '/control/extensions/releases'],
      ['POST', '/control/extensions/releases/refresh'],
      ['POST', '/control/extensions/releases/start'],
      ['POST', '/control/extensions/releases/stop'],
      ['GET', '/control/extensions/releases/approvals'],
      ['POST', '/control/extensions/releases/approvals/x/approve'],
      ['POST', '/control/extensions/releases/approvals/x/reject'],
      ['GET', '/control/extensions/releases/freeze-windows'],
      ['POST', '/control/extensions/releases/freeze-windows'],
      ['PATCH', '/control/extensions/releases/freeze-windows/x'],
      ['DELETE', '/control/extensions/releases/freeze-windows/x'],
      ['POST', '/control/extensions/releases/approvals/x/dead-letters/replay'],
    ] as const) {
      const result = await call(portsOnly.base, method, path, method === 'POST' ? {} : undefined);
      const problem = assertProblem(result, 404, 'E_NOT_FOUND');
      assert.equal(problem['detail'], 'extension release manifest is not configured');
    }
  } finally {
    await portsOnly.close();
  }
});

test('manifest refresh applies, skips, fails per slot and journals the outcome', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  harness.configured.set('mqs', '4.0.0');
  harness.configured.set('gcp', '5.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-'));
  const manifest = join(dir, 'releases.json');
  const ts = await start({ ports: harness.ports, dir, releases: { manifest } });
  try {
    writeManifest(manifest, {
      ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' },
      gcp: { version: '5.0.0', entry: '/srv/gcp/5.0.0/index.js' },
    });
    const first = await call(ts.base, 'POST', '/control/extensions/releases/refresh');
    const applied = releaseOf(first);
    assert.equal(applied.changed, true);
    assert.equal(applied.path, manifest);
    const outcomes = applied.outcomes;
    assert.equal(outcomes.length, 2);
    const aiOutcome = outcomes[0]!;
    assert.equal(aiOutcome.slotId, 'ai');
    assert.equal(aiOutcome.version, '2.0.0');
    assert.equal(aiOutcome.entry, join(dir, 'ai/2.0.0/index.js'));
    assert.equal(aiOutcome.action, 'upgraded');
    assert.equal(aiOutcome.phase, 'completed');
    assert.equal(aiOutcome.stats?.fromVersion, '1.0.0');
    assert.equal(aiOutcome.stats?.toVersion, '2.0.0');
    assert.equal(aiOutcome.stats?.retired, true);
    const gcpOutcome = outcomes[1]!;
    assert.equal(gcpOutcome.slotId, 'gcp');
    assert.equal(gcpOutcome.action, 'upgraded');
    assert.equal(gcpOutcome.entry, '/srv/gcp/5.0.0/index.js');
    assert.equal(gcpOutcome.stats?.fromVersion, undefined);
    assert.equal(gcpOutcome.stats?.retired, false);
    assert.deepEqual(
      harness.loads.map((load) => [load.slotId, load.version, load.entry]),
      [
        ['ai', '2.0.0', join(dir, 'ai/2.0.0/index.js')],
        ['gcp', '5.0.0', '/srv/gcp/5.0.0/index.js'],
      ],
    );
    const status = statusOf(first);
    assert.equal(status.manifest, manifest);
    assert.equal(status.running, false);
    assert.deepEqual(
      status.events.map((event) => event.type),
      ['manifest_applied', 'slot_upgraded', 'slot_upgraded'],
    );
    assert.equal(status.events[1]?.slotId, 'ai');
    assert.equal(status.events[2]?.slotId, 'gcp');

    const lease = leaseOf(await call(ts.base, 'GET', '/control/extensions/ai/lease'));
    assert.equal(lease['active'], '2.0.0');
    assert.equal(lease['retiring'], null);
    const checkpointPath = join(dir, EXTENSION_UPGRADE_LEASE_FILE);
    assert.equal(existsSync(checkpointPath), true);
    const checkpoint = JSON.parse(readFileSync(checkpointPath, 'utf8')) as {
      readonly slots: Record<string, { active: string }>;
    };
    assert.equal(checkpoint.slots['ai']?.active, '2.0.0');
    assert.equal(checkpoint.slots['gcp']?.active, '5.0.0');

    const audit = auditOf(await call(ts.base, 'GET', '/control/extensions/ai/audit?limit=10'));
    assert.equal(audit.length, 1);
    assert.equal(audit[0]?.action, 'upgrade');
    assert.equal(audit[0]?.ok, true);
    assert.equal(audit[0]?.outcome['fromVersion'], '1.0.0');
    assert.equal(audit[0]?.outcome['toVersion'], '2.0.0');
    assert.equal(audit[0]?.outcome['phase'], 'completed');
    assert.equal(audit[0]?.outcome['retired'], true);

    const unchanged = await call(ts.base, 'POST', '/control/extensions/releases/refresh', {});
    assert.deepEqual(releaseOf(unchanged), { path: manifest, changed: false, outcomes: [] });
    assert.equal(harness.loads.length, 2);

    const forced = await call(ts.base, 'POST', '/control/extensions/releases/refresh', {
      force: true,
    });
    const forcedOutcomes = releaseOf(forced).outcomes;
    assert.equal(forcedOutcomes.length, 2);
    for (const outcome of forcedOutcomes) {
      assert.equal(outcome.action, 'skipped');
      assert.equal(outcome.reason, 'already-active');
    }
    assert.equal(harness.loads.length, 2);
    assert.equal(
      statusOf(forced).events.filter((event) => event.type === 'slot_skipped').length,
      2,
    );

    harness.fails.add('ai@3.0.0');
    writeManifest(manifest, { ai: { version: '3.0.0', entry: '/srv/ai/3.0.0/index.js' } });
    const failed = await call(ts.base, 'POST', '/control/extensions/releases/refresh');
    const failedOutcome = releaseOf(failed).outcomes[0]!;
    assert.equal(failedOutcome.action, 'failed');
    assert.match(failedOutcome.reason ?? '', /artifact 3\.0\.0 is unreadable/);
    assert.equal(
      leaseOf(await call(ts.base, 'GET', '/control/extensions/ai/lease'))['active'],
      '2.0.0',
    );
    const failedAudit = auditOf(await call(ts.base, 'GET', '/control/extensions/ai/audit?limit=10'));
    assert.equal(failedAudit.length, 2);
    assert.equal(failedAudit[1]?.ok, false);
    assert.equal(failedAudit[1]?.error?.code, 'E_EXTENSION_LOAD_FAILED');
    assert.match(failedAudit[1]?.error?.message ?? '', /artifact 3\.0\.0 is unreadable/);

    writeManifest(manifest, { billing: { version: '1.0.0', entry: '/srv/billing/index.js' } });
    const unknown = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(unknown.outcomes[0]?.action, 'failed');
    assert.match(unknown.outcomes[0]?.reason ?? '', /billing is not a known slot/);

    writeManifest(manifest, { ai: { version: 'v 4', entry: '/srv/ai/v4/index.js' } });
    const badVersion = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(badVersion.outcomes[0]?.action, 'failed');
    assert.match(badVersion.outcomes[0]?.reason ?? '', /must match/);

    writeManifest(manifest, { monitor: { version: '1.0.0', entry: '/srv/monitor/index.js' } });
    const unconfigured = releaseOf(
      await call(ts.base, 'POST', '/control/extensions/releases/refresh'),
    );
    assert.equal(unconfigured.outcomes[0]?.action, 'failed');
    assert.match(unconfigured.outcomes[0]?.reason ?? '', /monitor is not configured/);

    harness.fails.delete('ai@3.0.0');
    harness.live.add('ai@2.0.0');
    writeManifest(manifest, { ai: { version: '3.0.0', entry: '/srv/ai/3.0.0/index.js' } });
    const retiring = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    const retiringOutcome = retiring.outcomes[0]!;
    assert.equal(retiringOutcome.action, 'upgraded');
    assert.equal(retiringOutcome.phase, 'retiring');
    assert.equal(retiringOutcome.stats?.pendingVersion, '2.0.0');
    assert.equal(retiringOutcome.stats?.reason, 'E_EXTENSION_RETIRE_TIMEOUT');
    const retiringLease = leaseOf(await call(ts.base, 'GET', '/control/extensions/ai/lease'));
    assert.equal(retiringLease['active'], '3.0.0');
    assert.equal(retiringLease['retiring'], '2.0.0');
    const retiringAudit = auditOf(
      await call(ts.base, 'GET', '/control/extensions/ai/audit?limit=10'),
    );
    const latestAudit = retiringAudit[retiringAudit.length - 1]!;
    assert.equal(latestAudit.ok, true);
    assert.equal(latestAudit.outcome['phase'], 'retiring');
    assert.equal(latestAudit.outcome['pendingVersion'], '2.0.0');
    assert.equal(latestAudit.outcome['reason'], 'E_EXTENSION_RETIRE_TIMEOUT');
  } finally {
    await ts.close();
  }
});

test('manifest manifest errors and invalid refresh bodies answer catalogue problems', async () => {
  const harness = createPorts();
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-'));
  const manifest = join(dir, 'missing-releases.json');
  const ts = await start({
    ports: harness.ports,
    dir,
    releases: { manifest, pollMs: 25 },
  });
  try {
    const status = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.deepEqual(status, {
      manifest,
      running: false,
      events: [],
      diff: null,
      history: [],
      gate: null,
    });

    const missing = await call(ts.base, 'POST', '/control/extensions/releases/refresh');
    const missingProblem = assertProblem(missing, 400, 'E_EXTENSION_MANIFEST_INVALID');
    assert.deepEqual(missingProblem['context'], {
      path: manifest,
      manifestError: 'E_EXTENSION_MANIFEST_UNREADABLE',
    });
    const afterMissing = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.equal(afterMissing.events.length, 1);
    assert.equal(afterMissing.events[0]?.type, 'manifest_rejected');

    const startMissing = await call(ts.base, 'POST', '/control/extensions/releases/start');
    assertProblem(startMissing, 400, 'E_EXTENSION_MANIFEST_INVALID');
    const afterStart = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.equal(afterStart.running, false);
    assert.equal(afterStart.events.length, 2);

    writeFileSync(manifest, '{ not json');
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/releases/refresh'),
      400,
      'E_EXTENSION_MANIFEST_INVALID',
    );
    writeManifest(manifest, { ai: { version: '2.0.0', entry: '' } });
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/releases/refresh'),
      400,
      'E_EXTENSION_MANIFEST_INVALID',
    );
    writeFileSync(manifest, JSON.stringify({ slots: {} }));
    const ok = await call(ts.base, 'POST', '/control/extensions/releases/refresh');
    assert.deepEqual(releaseOf(ok), { path: manifest, changed: true, outcomes: [] });
    assert.equal(statusOf(ok).events[statusOf(ok).events.length - 1]?.type, 'manifest_applied');

    for (const badBody of [{ force: 'yes' }, { extra: true }, [1], 'force']) {
      assertProblem(
        await call(ts.base, 'POST', '/control/extensions/releases/refresh', badBody),
        400,
        'E_VALIDATION_FAILED',
      );
    }
    for (const [method, path] of [
      ['GET', '/control/extensions/releases?extra=1'],
      ['POST', '/control/extensions/releases/refresh?extra=1'],
      ['POST', '/control/extensions/releases/start?extra=1'],
      ['POST', '/control/extensions/releases/stop?extra=1'],
    ] as const) {
      const body = path.includes('refresh?') ? {} : undefined;
      assertProblem(await call(ts.base, method, path, body), 400, 'E_VALIDATION_FAILED');
    }
    const stop = await call(ts.base, 'POST', '/control/extensions/releases/stop');
    assert.equal(statusOf(stop).running, false);
  } finally {
    await ts.close();
  }
});

test('release watcher polls, applies file edits and stops cleanly on close', async () => {
  const harness = createPorts();
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-'));
  const manifest = join(dir, 'releases.json');
  writeManifest(manifest, { ai: { version: '2.0.0', entry: '/srv/ai/2.0.0/index.js' } });
  const ts = await start({
    ports: harness.ports,
    dir,
    releases: { manifest, pollMs: 5 },
  });
  try {
    const started = await call(ts.base, 'POST', '/control/extensions/releases/start');
    const startedRelease = releaseOf(started);
    assert.equal(startedRelease.changed, true);
    assert.equal(startedRelease.outcomes[0]?.action, 'upgraded');
    const startedStatus = statusOf(started);
    assert.equal(startedStatus.running, true);

    const again = await call(ts.base, 'POST', '/control/extensions/releases/start');
    assert.equal(releaseOf(again).changed, false);
    assert.equal(statusOf(again).running, true);

    writeManifest(manifest, { ai: { version: '3.0.0', entry: '/srv/ai/3.0.0/index.js' } });
    await waitFor(async () => {
      const current = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
      return current.events.some(
        (event) => event.type === 'slot_upgraded' && event.version === '3.0.0',
      );
    });
    assert.equal(
      leaseOf(await call(ts.base, 'GET', '/control/extensions/ai/lease'))['active'],
      '3.0.0',
    );

    const stopped = await call(ts.base, 'POST', '/control/extensions/releases/stop');
    assert.equal(statusOf(stopped).running, false);
    await sleep(40);
    const baseline = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    writeManifest(manifest, { ai: { version: '4.0.0', entry: '/srv/ai/4.0.0/index.js' } });
    await sleep(80);
    const after = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.equal(after.events.length, baseline.events.length);
    assert.equal(
      leaseOf(await call(ts.base, 'GET', '/control/extensions/ai/lease'))['active'],
      '3.0.0',
    );

    await call(ts.base, 'POST', '/control/extensions/releases/start');
    assert.equal(
      statusOf(await call(ts.base, 'GET', '/control/extensions/releases')).running,
      true,
    );
  } finally {
    await ts.close();
  }
});

test('release and HTTP upgrades exclude each other per slot and stop polling in the surface', async () => {
  const harness = createPorts();
  harness.configured.set('ai', '1.0.0');
  harness.configured.set('mqs', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-'));
  const manifest = join(dir, 'releases.json');
  writeManifest(manifest, {});
  const ts = await start({ ports: harness.ports, dir, releases: { manifest } });
  try {
    const gateA = createGate();
    harness.control.gate = gateA;
    const httpUpgrade = call(ts.base, 'POST', '/control/extensions/ai/upgrade', {
      version: '2.0.0',
    });
    await waitFor(() => harness.loads.some((load) => load.slotId === 'ai'));
    writeManifest(manifest, { ai: { version: '3.0.0', entry: '/srv/ai/3.0.0/index.js' } });
    const blocked = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(blocked.outcomes[0]?.action, 'failed');
    assert.match(blocked.outcomes[0]?.reason ?? '', /already has an upgrade in flight/);
    gateA.release();
    const httpResult = await httpUpgrade;
    assert.equal(httpResult.status, 200, httpResult.text);
    const httpLease = leaseOf(await call(ts.base, 'GET', '/control/extensions/ai/lease'));
    assert.equal(httpLease['active'], '2.0.0');
    const auditAfterBlock = auditOf(
      await call(ts.base, 'GET', '/control/extensions/ai/audit?limit=10'),
    );
    assert.equal(auditAfterBlock.length, 1);

    const gateB = createGate();
    harness.control.gate = gateB;
    writeManifest(manifest, { mqs: { version: '2.0.0', entry: '/srv/mqs/2.0.0/index.js' } });
    const refreshPromise = call(ts.base, 'POST', '/control/extensions/releases/refresh');
    await waitFor(() => harness.loads.some((load) => load.slotId === 'mqs'));
    const conflict = await call(ts.base, 'POST', '/control/extensions/mqs/upgrade', {
      version: '3.0.0',
    });
    assertProblem(conflict, 409, 'E_UPGRADE_IN_PROGRESS');
    gateB.release();
    const refreshed = await refreshPromise;
    assert.equal(refreshed.status, 200, refreshed.text);
    assert.equal(releaseOf(refreshed).outcomes[0]?.action, 'upgraded');
    const mqsLease = leaseOf(await call(ts.base, 'GET', '/control/extensions/mqs/lease'));
    assert.equal(mqsLease['active'], '2.0.0');
    assert.equal(harness.loads.filter((load) => load.slotId === 'mqs').length, 1);

    const surface = new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: manifest,
      releasePollMs: 20,
    });
    assert.equal(surface.releases()?.running, false);
    await surface.startReleases();
    assert.equal(surface.releases()?.running, true);
    surface.stopReleases();
    assert.equal(surface.releases()?.running, false);
    await surface.startReleases();
    assert.equal(surface.releases()?.running, true);
    surface.close();
    assert.equal(surface.releases()?.running, false);
  } finally {
    await ts.close();
  }
});

test('release status diffs the last two accepted manifest declarations', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  for (const slotId of ['ai', 'monitor', 'mqs', 'aws', 'gcp', 'workbench']) {
    harness.configured.set(slotId, '1.0.0');
  }
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-diff-'));
  const manifest = join(dir, 'releases.json');
  const ts = await start({ ports: harness.ports, dir, releases: { manifest } });
  try {
    const before = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.equal(before.diff, null);

    writeManifest(manifest, {
      ai: { version: '1.0.0', entry: 'ai/index.js' },
      monitor: { version: '1.0.0', entry: 'monitor/index.js' },
      mqs: { version: '1.0.0', entry: 'mqs/index.js' },
      aws: { version: '1.0.0', entry: 'aws/index.js' },
      workbench: { version: '1.0.0', entry: 'workbench/index.js' },
    });
    const acceptedAtFloor = Date.now();
    const first = statusOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    const firstDiff = first.diff;
    assert.ok(firstDiff !== null);
    assert.equal(firstDiff.manifest, manifest);
    assert.ok(firstDiff.acceptedAt >= acceptedAtFloor && firstDiff.acceptedAt <= Date.now());
    assert.equal(firstDiff.changed, true);
    assert.deepEqual(firstDiff.added, [
      { slotId: 'ai', version: '1.0.0', entry: join(dir, 'ai/index.js') },
      { slotId: 'aws', version: '1.0.0', entry: join(dir, 'aws/index.js') },
      { slotId: 'monitor', version: '1.0.0', entry: join(dir, 'monitor/index.js') },
      { slotId: 'mqs', version: '1.0.0', entry: join(dir, 'mqs/index.js') },
      { slotId: 'workbench', version: '1.0.0', entry: join(dir, 'workbench/index.js') },
    ]);
    assert.deepEqual(firstDiff.removed, []);
    assert.deepEqual(firstDiff.updated, []);
    assert.equal(firstDiff.unchanged, 0);

    // Second manifest: version-only, entry-only and combined updates, one
    // added slot, one removed slot and one unchanged slot.
    writeManifest(manifest, {
      ai: { version: '2.0.0', entry: 'ai/index.js' },
      monitor: { version: '1.0.0', entry: 'monitor/v2.js' },
      mqs: { version: '2.0.0', entry: 'mqs/v2.js' },
      gcp: { version: '1.0.0', entry: '/srv/gcp/index.js' },
      workbench: { version: '1.0.0', entry: 'workbench/index.js' },
    });
    const second = statusOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    const secondDiff = second.diff;
    assert.ok(secondDiff !== null);
    assert.equal(secondDiff.changed, true);
    assert.ok(secondDiff.acceptedAt >= firstDiff.acceptedAt);
    assert.deepEqual(secondDiff.added, [
      { slotId: 'gcp', version: '1.0.0', entry: '/srv/gcp/index.js' },
    ]);
    assert.deepEqual(secondDiff.removed, [
      { slotId: 'aws', version: '1.0.0', entry: join(dir, 'aws/index.js') },
    ]);
    assert.deepEqual(secondDiff.updated, [
      {
        slotId: 'ai',
        fromVersion: '1.0.0',
        toVersion: '2.0.0',
        fromEntry: join(dir, 'ai/index.js'),
        toEntry: join(dir, 'ai/index.js'),
        versionChanged: true,
        entryChanged: false,
      },
      {
        slotId: 'monitor',
        fromVersion: '1.0.0',
        toVersion: '1.0.0',
        fromEntry: join(dir, 'monitor/index.js'),
        toEntry: join(dir, 'monitor/v2.js'),
        versionChanged: false,
        entryChanged: true,
      },
      {
        slotId: 'mqs',
        fromVersion: '1.0.0',
        toVersion: '2.0.0',
        fromEntry: join(dir, 'mqs/index.js'),
        toEntry: join(dir, 'mqs/v2.js'),
        versionChanged: true,
        entryChanged: true,
      },
    ]);
    assert.equal(secondDiff.unchanged, 1);

    const unchanged = statusOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh', {}));
    assert.deepEqual(unchanged.diff, secondDiff);

    // A rejected manifest leaves the accepted declaration untouched.
    writeFileSync(manifest, '{"slots":');
    await call(ts.base, 'POST', '/control/extensions/releases/refresh');
    const rejected = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.deepEqual(rejected.diff, secondDiff);

    // A semantically identical rewrite (whitespace and key order only) is a
    // newer accepted declaration that reports no slot changes.
    writeFileSync(
      manifest,
      JSON.stringify(
        {
          slots: {
            workbench: { version: '1.0.0', entry: 'workbench/index.js' },
            gcp: { version: '1.0.0', entry: '/srv/gcp/index.js' },
            mqs: { version: '2.0.0', entry: 'mqs/v2.js' },
            monitor: { version: '1.0.0', entry: 'monitor/v2.js' },
            ai: { version: '2.0.0', entry: 'ai/index.js' },
          },
        },
        null,
        2,
      ),
    );
    const equivalent = statusOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    const equivalentDiff = equivalent.diff;
    assert.ok(equivalentDiff !== null);
    assert.equal(equivalentDiff.changed, false);
    assert.deepEqual(equivalentDiff.added, []);
    assert.deepEqual(equivalentDiff.removed, []);
    assert.deepEqual(equivalentDiff.updated, []);
    assert.equal(equivalentDiff.unchanged, 5);
    assert.ok(equivalentDiff.acceptedAt >= secondDiff.acceptedAt);

    // Forced replay of the same text does not create a new accepted declaration.
    const forced = statusOf(
      await call(ts.base, 'POST', '/control/extensions/releases/refresh', { force: true }),
    );
    assert.deepEqual(forced.diff, equivalentDiff);
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('server options validate extensionReleases before opening the engine', async () => {
  const harness = createPorts();
  harness.configured.set('ai', '1.0.0');
  const invalid: readonly unknown[] = [
    null,
    'releases.json',
    {},
    { manifest: '' },
    { manifest: 5 },
    { manifest: '/m.json', extra: 1 },
    { manifest: '/m.json', pollMs: 0 },
    { manifest: '/m.json', pollMs: 60001 },
  ];
  for (const extensionReleases of invalid) {
    const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-opt-'));
    try {
      assert.throws(
        () =>
          createNovaServer(serverConfig(dir), {
            extensionUpgrades: harness.ports,
            extensionReleases: extensionReleases as unknown as ExtensionReleaseOptions,
          }),
        (error: unknown) => error instanceof ConfigError,
      );
      assert.deepEqual(readdirSync(dir), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const noPortsDir = mkdtempSync(join(tmpdir(), 'novadb-extrel-opt-'));
  try {
    assert.throws(
      () =>
        createNovaServer(serverConfig(noPortsDir), {
          extensionReleases: { manifest: '/tmp/releases.json' },
        }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionReleases' && error.message.includes('requires extensionUpgrades ports'),
    );
    assert.deepEqual(readdirSync(noPortsDir), []);
  } finally {
    rmSync(noPortsDir, { recursive: true, force: true });
  }

  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-opt-'));
  const manifest = join(dir, 'releases.json');
  writeManifest(manifest, { ai: { version: '2.0.0', entry: '/srv/ai/2.0.0/index.js' } });
  const ts = await start({
    ports: harness.ports,
    dir,
    releases: { manifest, pollMs: 10 },
  });
  try {
    const refresh = await call(ts.base, 'POST', '/control/extensions/releases/refresh');
    assert.equal(releaseOf(refresh).outcomes[0]?.action, 'upgraded');
    assert.equal(existsSync(join(dir, EXTENSION_UPGRADE_LEASE_FILE)), true);
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release declaration history persists across restarts and resumes the accepted baseline', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  for (const slotId of ['ai', 'monitor', 'workbench', 'gcp']) {
    harness.configured.set(slotId, '1.0.0');
  }
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-history-'));
  const manifest = join(dir, 'releases.json');
  let ts = await start({ ports: harness.ports, dir, releases: { manifest } });
  try {
    const initial = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.deepEqual(initial.history, []);

    const startedAt = Date.now();
    writeManifest(manifest, {
      ai: { version: '2.0.0', entry: 'ai/index.js' },
      monitor: { version: '1.0.0', entry: 'monitor/index.js' },
    });
    const first = statusOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(first.history.length, 1);
    const firstEntry = first.history[0]!;
    assert.ok(firstEntry.acceptedAt >= startedAt && firstEntry.acceptedAt <= Date.now());
    assert.deepEqual(firstEntry.slots, [
      { slotId: 'ai', version: '2.0.0', entry: join(dir, 'ai/index.js') },
      { slotId: 'monitor', version: '1.0.0', entry: join(dir, 'monitor/index.js') },
    ]);

    writeManifest(manifest, {
      ai: { version: '2.1.0', entry: 'ai/index.js' },
      monitor: { version: '1.0.0', entry: 'monitor/index.js' },
      workbench: { version: '1.0.0', entry: 'workbench/index.js' },
    });
    const second = statusOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(second.history.length, 2);
    assert.equal(second.history[1]!.acceptedAt, firstEntry.acceptedAt);
    assert.deepEqual(second.history[1]!.slots, firstEntry.slots);
    assert.ok(second.history[0]!.acceptedAt >= second.history[1]!.acceptedAt);
    const acceptedDiff = second.diff;
    const acceptedHistory = second.history;

    const historyFile = join(dir, EXTENSION_RELEASE_HISTORY_FILE);
    assert.equal(existsSync(historyFile), true);
    const document = JSON.parse(readFileSync(historyFile, 'utf8')) as {
      readonly schema: number;
      readonly manifest: string;
      readonly declarations: readonly { readonly acceptedAt: number }[];
    };
    assert.equal(document.schema, EXTENSION_RELEASE_HISTORY_SCHEMA);
    assert.equal(document.manifest, manifest);
    assert.deepEqual(
      document.declarations.map((entry) => entry.acceptedAt),
      [...acceptedHistory].reverse().map((entry) => entry.acceptedAt),
    );

    await ts.close();
    ts = await start({ ports: harness.ports, dir, releases: { manifest } });
    const restored = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.deepEqual(restored.history, acceptedHistory);
    assert.deepEqual(restored.diff, acceptedDiff);
    assert.deepEqual(restored.events, []);
    assert.equal(restored.running, false);

    // The first refresh after a restart re-reads the persisted declaration; it
    // must not duplicate history or move the accepted timestamp.
    const reread = statusOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.deepEqual(reread.history, acceptedHistory);
    assert.deepEqual(reread.diff, acceptedDiff);

    writeManifest(manifest, {
      ai: { version: '2.2.0', entry: 'ai/index.js' },
      workbench: { version: '1.0.0', entry: 'workbench/index.js' },
      gcp: { version: '1.0.0', entry: '/srv/gcp/index.js' },
    });
    const third = statusOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(third.history.length, 3);
    assert.deepEqual(third.history.slice(1), acceptedHistory);
    assert.deepEqual(third.history[0]!.slots, [
      { slotId: 'ai', version: '2.2.0', entry: join(dir, 'ai/index.js') },
      { slotId: 'gcp', version: '1.0.0', entry: '/srv/gcp/index.js' },
      { slotId: 'workbench', version: '1.0.0', entry: join(dir, 'workbench/index.js') },
    ]);
    assert.ok(third.diff !== null);
    assert.equal(third.diff.changed, true);
    assert.deepEqual(third.diff.added, [
      { slotId: 'gcp', version: '1.0.0', entry: '/srv/gcp/index.js' },
    ]);
    assert.deepEqual(third.diff.removed, [
      { slotId: 'monitor', version: '1.0.0', entry: join(dir, 'monitor/index.js') },
    ]);
    assert.equal(third.diff.updated.length, 1);
    assert.equal(third.diff.updated[0]!.slotId, 'ai');
    assert.equal(third.diff.unchanged, 1);

    await ts.close();
    ts = await start({ ports: harness.ports, dir, releases: { manifest } });
    const persisted = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.deepEqual(persisted.history, third.history);
    assert.deepEqual(persisted.diff, third.diff);
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release declaration history store validates checkpoints and the surface bounds history', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-histstore-'));
  try {
    assert.throws(
      () => new ExtensionReleaseHistoryStore(null as unknown as { file: string }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionUpgrades.releaseHistoryFile',
    );
    assert.throws(
      () => new ExtensionReleaseHistoryStore({ file: '' }),
      (error: unknown) =>
        error instanceof ConfigError && error.path === 'extensionUpgrades.releaseHistoryFile',
    );
    const file = join(dir, 'history.json');
    const store = new ExtensionReleaseHistoryStore({ file });
    assert.deepEqual(store.read('/etc/nova/releases.json'), []);

    const declarations = [
      { acceptedAt: 10, slots: [{ slotId: 'ai', version: '1.0.0', entry: '/srv/ai.js' }] },
      { acceptedAt: 20, slots: [{ slotId: 'monitor', version: '1.0.0', entry: '/srv/mon.js' }] },
    ];
    assert.equal(store.write('/etc/nova/releases.json', declarations), true);
    assert.deepEqual(store.read('/etc/nova/releases.json'), declarations);
    assert.deepEqual(store.read('/etc/nova/other.json'), []);

    const many = Array.from({ length: MAX_EXTENSION_RELEASE_HISTORY + 5 }, (_, index) => ({
      acceptedAt: index + 1,
      slots: [{ slotId: 'ai', version: `1.0.${index + 1}`, entry: '/srv/ai.js' }],
    }));
    assert.equal(store.write('/etc/nova/releases.json', many), true);
    const bounded = store.read('/etc/nova/releases.json');
    assert.equal(bounded.length, MAX_EXTENSION_RELEASE_HISTORY);
    assert.equal(bounded[0]!.acceptedAt, 6);
    assert.equal(bounded[bounded.length - 1]!.acceptedAt, MAX_EXTENSION_RELEASE_HISTORY + 5);

    // Malformed files answer an empty history instead of failing startup.
    const damaged: readonly string[] = [
      '{',
      '[]',
      JSON.stringify({ schema: 2, manifest: '/m.json', declarations: [] }),
      JSON.stringify({ schema: 1, manifest: '/m.json', declarations: {} }),
    ];
    for (const content of damaged) {
      writeFileSync(file, content);
      assert.deepEqual(store.read('/m.json'), []);
    }

    // Malformed entries are skipped while valid entries survive.
    writeFileSync(
      file,
      JSON.stringify({
        schema: 1,
        manifest: '/m.json',
        declarations: [
          null,
          { acceptedAt: -1, slots: [] },
          { acceptedAt: 1, slots: [] },
          { acceptedAt: 1.5, slots: [] },
          { acceptedAt: 1, slots: 'none' },
          { acceptedAt: 1, slots: [{ slotId: '', version: '1', entry: 'e' }] },
          { acceptedAt: 1, slots: [{ slotId: 'x'.repeat(65), version: '1', entry: 'e' }] },
          { acceptedAt: 1, slots: [{ slotId: 'ai', version: '', entry: 'e' }] },
          { acceptedAt: 1, slots: [{ slotId: 'ai', version: '1', entry: '' }] },
          { acceptedAt: 1, slots: ['ai'] },
          {
            acceptedAt: 1,
            slots: [
              { slotId: 'ai', version: '1', entry: 'e' },
              { slotId: 'ai', version: '2', entry: 'e' },
            ],
          },
          { acceptedAt: 5, slots: [{ slotId: 'ai', version: '1', entry: 'e' }] },
        ],
      }),
    );
    assert.deepEqual(store.read('/m.json'), [
      { acceptedAt: 5, slots: [{ slotId: 'ai', version: '1', entry: 'e' }] },
    ]);

    // A write that cannot replace its destination reports false without throwing.
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'x');
    assert.equal(
      new ExtensionReleaseHistoryStore({ file: join(blocker, 'history.json') }).write(
        '/m.json',
        declarations,
      ),
      false,
    );
    const asDirectory = join(dir, 'as-directory');
    mkdirSync(asDirectory);
    assert.equal(
      new ExtensionReleaseHistoryStore({ file: asDirectory }).write('/m.json', declarations),
      false,
    );

    // A surface keeps at most MAX_EXTENSION_RELEASE_HISTORY accepted declarations.
    const harness = createPorts({ timeoutMs: 0 });
    const manifest = join(dir, 'releases.json');
    let tick = 0;
    const surface = new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: manifest,
      releaseHistoryFile: file,
      now: () => {
        tick += 1;
        return tick;
      },
    });
    try {
      for (let index = 1; index <= MAX_EXTENSION_RELEASE_HISTORY + 1; index += 1) {
        writeManifest(manifest, {
          ai: { version: `1.0.${index}`, entry: 'ai/index.js' },
        });
        await surface.refreshReleases();
      }
      const status = surface.releases();
      assert.ok(status !== null);
      assert.equal(status.history.length, MAX_EXTENSION_RELEASE_HISTORY);
      assert.equal(status.history[0]!.acceptedAt, MAX_EXTENSION_RELEASE_HISTORY + 1);
      assert.equal(status.history[status.history.length - 1]!.acceptedAt, 2);
      assert.ok(status.diff !== null);
      assert.equal(status.diff.changed, true);
      assert.equal(status.diff.updated[0]?.fromVersion, `1.0.${MAX_EXTENSION_RELEASE_HISTORY}`);
      assert.equal(status.diff.updated[0]?.toVersion, `1.0.${MAX_EXTENSION_RELEASE_HISTORY + 1}`);
    } finally {
      surface.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release declaration history reconciles a restored baseline with a moved manifest', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-histresume-'));
  const manifest = join(dir, 'releases.json');
  const historyFile = join(dir, 'history.json');
  const harness = createPorts({ timeoutMs: 0 });
  const store = new ExtensionReleaseHistoryStore({ file: historyFile });
  const baseline = {
    acceptedAt: 7,
    slots: [{ slotId: 'ai', version: '1.0.0', entry: '/srv/ai/index.js' }],
  };
  try {
    const scenarios: readonly {
      readonly slots: Readonly<Record<string, { readonly version: string; readonly entry: string }>>;
      readonly expected: readonly ReleaseDeclarationRecord[];
      readonly added: readonly string[];
      readonly removed: readonly string[];
      readonly updated: readonly string[];
      readonly unchanged: number;
    }[] = [
      {
        // Slot set changed: the reconciled manifest adds a slot.
        slots: {
          ai: { version: '1.0.0', entry: '/srv/ai/index.js' },
          monitor: { version: '1.0.0', entry: '/srv/monitor.js' },
        },
        expected: [
          { slotId: 'ai', version: '1.0.0', entry: '/srv/ai/index.js' },
          { slotId: 'monitor', version: '1.0.0', entry: '/srv/monitor.js' },
        ],
        added: ['monitor'],
        removed: [],
        updated: [],
        unchanged: 1,
      },
      {
        // Same slot id, changed version.
        slots: { ai: { version: '2.0.0', entry: '/srv/ai/index.js' } },
        expected: [{ slotId: 'ai', version: '2.0.0', entry: '/srv/ai/index.js' }],
        added: [],
        removed: [],
        updated: ['ai'],
        unchanged: 0,
      },
      {
        // Same slot id and version, changed entry.
        slots: { ai: { version: '1.0.0', entry: '/srv/ai/other.js' } },
        expected: [{ slotId: 'ai', version: '1.0.0', entry: '/srv/ai/other.js' }],
        added: [],
        removed: [],
        updated: ['ai'],
        unchanged: 0,
      },
      {
        // Same slot count, different slot id.
        slots: { monitor: { version: '1.0.0', entry: '/srv/monitor.js' } },
        expected: [{ slotId: 'monitor', version: '1.0.0', entry: '/srv/monitor.js' }],
        added: ['monitor'],
        removed: ['ai'],
        updated: [],
        unchanged: 0,
      },
    ];
    for (const scenario of scenarios) {
      assert.equal(store.write(manifest, [baseline]), true);
      writeManifest(manifest, scenario.slots);
      let tick = 0;
      const surface = new ExtensionUpgradeSurface(harness.ports, {
        releaseManifest: manifest,
        releaseHistoryFile: historyFile,
        now: () => {
          tick += 1;
          return tick;
        },
      });
      try {
        await surface.refreshReleases();
        const status = surface.releases();
        assert.ok(status !== null);
        assert.equal(status.history.length, 2);
        assert.deepEqual(status.history[1], baseline);
        assert.equal(status.history[0]!.acceptedAt, 1);
        assert.deepEqual(status.history[0]!.slots, scenario.expected);
        assert.ok(status.diff !== null);
        assert.equal(status.diff.changed, true);
        assert.deepEqual(status.diff.added.map((entry) => entry.slotId), scenario.added);
        assert.deepEqual(status.diff.removed.map((entry) => entry.slotId), scenario.removed);
        assert.deepEqual(status.diff.updated.map((entry) => entry.slotId), scenario.updated);
        assert.equal(status.diff.unchanged, scenario.unchanged);
      } finally {
        surface.close();
      }
    }

    // Without a history file the journal still records accepted declarations in memory.
    writeManifest(manifest, { ai: { version: '3.0.0', entry: 'ai/index.js' } });
    const inMemory = new ExtensionUpgradeSurface(harness.ports, { releaseManifest: manifest });
    try {
      await inMemory.refreshReleases();
      const status = inMemory.releases();
      assert.ok(status !== null);
      assert.equal(status.history.length, 1);
      assert.deepEqual(status.history[0]!.slots, [
        { slotId: 'ai', version: '3.0.0', entry: join(dir, 'ai/index.js') },
      ]);
      assert.equal(status.diff?.changed, true);
    } finally {
      inMemory.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release change classification derives added and updated kinds from a diff', () => {
  assert.equal(releaseChangeOf(null, 'ai'), null);
  const diff: ReleaseDiffRecord = {
    manifest: '/tmp/releases.json',
    acceptedAt: 10,
    changed: true,
    added: [{ slotId: 'monitor', version: '1.0.0', entry: '/tmp/monitor.js' }],
    removed: [{ slotId: 'aws', version: '0.9.0', entry: '/tmp/aws.js' }],
    updated: [
      {
        slotId: 'ai',
        fromVersion: '1.0.0',
        toVersion: '2.0.0',
        fromEntry: '/tmp/ai-1.js',
        toEntry: '/tmp/ai-2.js',
        versionChanged: true,
        entryChanged: false,
      },
    ],
    unchanged: 1,
  };
  assert.deepEqual(releaseChangeOf(diff, 'monitor'), {
    action: 'added',
    fromVersion: null,
    fromEntry: null,
  });
  assert.deepEqual(releaseChangeOf(diff, 'ai'), {
    action: 'updated',
    fromVersion: '1.0.0',
    fromEntry: '/tmp/ai-1.js',
  });
  assert.equal(releaseChangeOf(diff, 'aws'), null);
  assert.equal(releaseChangeOf(diff, 'gcp'), null);
});

test('release gate holds gated manifest changes until an approval applies them', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  harness.configured.set('mqs', '4.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-'));
  const manifest = join(dir, 'releases.json');
  const ts = await start({
    ports: harness.ports,
    dir,
    releases: { manifest, gate: { actions: ['updated'], slots: ['ai'] } },
  });
  try {
    writeManifest(manifest, {
      ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' },
      mqs: { version: '5.0.0', entry: 'mqs/5.0.0/index.js' },
    });
    const initial = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.deepEqual(
      initial.outcomes.map((outcome) => [outcome.slotId, outcome.action]),
      [
        ['ai', 'upgraded'],
        ['mqs', 'upgraded'],
      ],
    );
    const initialStatus = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.deepEqual(initialStatus.gate, {
      actions: ['updated'],
      slots: ['ai'],
      quorum: 1,
      ttlMs: null,
      remindBeforeMs: null,
      escalations: [],
      retry: { maxAttempts: 3, backoffMs: 1000 },
      webhookSigning: { activeKeyId: null, keyIds: [] },
      signingKeys: [],
      signingRevocations: [],
      signatureToleranceMs: 300_000,
      deadLetterRedrive: null,
      webhooks: [],
      lease: null,
      notify: null,
      quorumLedger: null,
      freezeWindows: [],
      managedFreezeWindows: [],
    archivedFreezeWindows: [],
    effectivePolicy: {
      actions: ['updated'],
      slots: ['ai'],
      quorum: 1,
      ttlMs: null,
      remindBeforeMs: null,
      escalations: [],
      freezeWindows: [],
      rules: [],
      sources: {
        policyWindows: 0,
        ruleWindows: 0,
        managedWindows: 0,
        enabledManagedWindows: 0,
        archivedWindows: 0,
        rules: 0,
      },
      frozenUntil: null,
    },
      rules: [],
      approvals: [],
    });
    assert.deepEqual(approvalsOf(await call(ts.base, 'GET', '/control/extensions/releases/approvals')), []);

    writeManifest(manifest, {
      ai: { version: '3.0.0', entry: 'ai/3.0.0/index.js' },
      mqs: { version: '6.0.0', entry: 'mqs/6.0.0/index.js' },
    });
    const held = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(held.outcomes[0]?.slotId, 'ai');
    assert.equal(held.outcomes[0]?.action, 'failed');
    assert.match(held.outcomes[0]?.reason ?? '', /requires approval/);
    assert.equal(held.outcomes[1]?.slotId, 'mqs');
    assert.equal(held.outcomes[1]?.action, 'upgraded');
    const gatedStatus = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    const gate = gatedStatus.gate;
    assert.ok(gate !== null);
    assert.deepEqual(gate.actions, ['updated']);
    assert.deepEqual(gate.slots, ['ai']);
    assert.equal(gate.approvals.length, 1);
    const pending = gate.approvals[0]!;
    assert.equal(typeof pending.id, 'string');
    assert.ok(pending.id.length > 0);
    assert.equal(pending.slotId, 'ai');
    assert.equal(pending.action, 'updated');
    assert.equal(pending.fromVersion, '2.0.0');
    assert.equal(pending.fromEntry, join(dir, 'ai/2.0.0/index.js'));
    assert.equal(pending.toVersion, '3.0.0');
    assert.equal(pending.toEntry, join(dir, 'ai/3.0.0/index.js'));
    assert.equal(pending.state, 'pending');
    assert.ok(typeof pending.requestedAt === 'number' && pending.requestedAt > 0);
    assert.deepEqual(
      harness.loads.map((load) => [load.slotId, load.version, load.entry]),
      [
        ['ai', '2.0.0', join(dir, 'ai/2.0.0/index.js')],
        ['mqs', '5.0.0', join(dir, 'mqs/5.0.0/index.js')],
        ['mqs', '6.0.0', join(dir, 'mqs/6.0.0/index.js')],
      ],
    );
    assert.equal(
      leaseOf(await call(ts.base, 'GET', '/control/extensions/ai/lease'))['active'],
      '2.0.0',
    );
    const checkpoint = JSON.parse(readFileSync(join(dir, EXTENSION_RELEASE_GATE_FILE), 'utf8')) as {
      readonly schema: number;
      readonly manifest: string;
      readonly records: readonly ReleaseGateApprovalRecord[];
    };
    assert.equal(checkpoint.schema, EXTENSION_RELEASE_GATE_SCHEMA);
    assert.equal(checkpoint.manifest, manifest);
    assert.deepEqual(checkpoint.records, [pending]);
    assert.deepEqual(
      approvalsOf(await call(ts.base, 'GET', '/control/extensions/releases/approvals')),
      [pending],
    );

    const replayed = releaseOf(
      await call(ts.base, 'POST', '/control/extensions/releases/refresh', { force: true }),
    );
    assert.equal(replayed.outcomes[0]?.action, 'failed');
    assert.match(replayed.outcomes[0]?.reason ?? '', /awaits approval/);
    assert.equal(replayed.outcomes[1]?.action, 'skipped');
    assert.deepEqual(
      approvalsOf(await call(ts.base, 'GET', '/control/extensions/releases/approvals')),
      [pending],
    );

    const badBody = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${pending.id}/approve`,
      { decidedBy: '' },
    );
    assertProblem(badBody, 400, 'E_VALIDATION_FAILED');
    const unknownApprove = await call(
      ts.base,
      'POST',
      '/control/extensions/releases/approvals/missing-id/approve',
      {},
    );
    assertProblem(unknownApprove, 404, 'E_NOT_FOUND');
    const unknownReject = await call(
      ts.base,
      'POST',
      '/control/extensions/releases/approvals/missing-id/reject',
      {},
    );
    assertProblem(unknownReject, 404, 'E_NOT_FOUND');

    const approvedResponse = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${pending.id}/approve`,
      { decidedBy: 'ops', reason: 'window' },
    );
    const approved = approvalOf(approvedResponse);
    assert.equal(approved.id, pending.id);
    assert.equal(approved.state, 'applied');
    assert.equal(approved.decidedBy, 'ops');
    assert.equal(approved.reason, 'window');
    assert.ok(typeof approved.decidedAt === 'number');
    const afterApproval = resultsOf(approvedResponse)['releases'] as ReleaseStatusRecord;
    assert.equal(afterApproval.gate?.approvals[0]?.state, 'applied');
    assert.equal(
      leaseOf(await call(ts.base, 'GET', '/control/extensions/ai/lease'))['active'],
      '3.0.0',
    );
    assert.deepEqual(
      harness.loads[harness.loads.length - 1],
      { slotId: 'ai', version: '3.0.0', entry: join(dir, 'ai/3.0.0/index.js') },
    );
    const audit = auditOf(await call(ts.base, 'GET', '/control/extensions/ai/audit?limit=10'));
    const appliedAudit = audit[audit.length - 1]!;
    assert.equal(appliedAudit.ok, true);
    assert.equal(appliedAudit.outcome['toVersion'], '3.0.0');
    const storedCheckpoint = JSON.parse(
      readFileSync(join(dir, EXTENSION_RELEASE_GATE_FILE), 'utf8'),
    ) as { readonly records: readonly ReleaseGateApprovalRecord[] };
    assert.equal(storedCheckpoint.records[0]?.state, 'applied');

    const approveAgain = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${pending.id}/approve`,
      {},
    );
    assertProblem(approveAgain, 409, 'E_EXTENSION_APPROVAL_STATE');
    const rejectApplied = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${pending.id}/reject`,
      {},
    );
    assertProblem(rejectApplied, 409, 'E_EXTENSION_APPROVAL_STATE');
    const settled = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.deepEqual(settled, { path: manifest, changed: false, outcomes: [] });
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate rejections hold the active version and new targets open new approvals', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  harness.configured.set('mqs', '4.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-reject-'));
  const manifest = join(dir, 'releases.json');
  const ts = await start({
    ports: harness.ports,
    dir,
    releases: { manifest, gate: { slots: ['ai'] } },
  });
  try {
    writeManifest(manifest, {
      ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' },
      mqs: { version: '5.0.0', entry: 'mqs/5.0.0/index.js' },
    });
    const held = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(held.outcomes[0]?.action, 'failed');
    assert.match(held.outcomes[0]?.reason ?? '', /requires approval/);
    assert.equal(held.outcomes[1]?.action, 'upgraded');
    const first = approvalsOf(await call(ts.base, 'GET', '/control/extensions/releases/approvals'));
    assert.equal(first.length, 1);
    const pendingAdded = first[0]!;
    assert.equal(pendingAdded.action, 'added');
    assert.equal(pendingAdded.fromVersion, null);
    assert.equal(pendingAdded.fromEntry, null);
    assert.equal(pendingAdded.toVersion, '2.0.0');
    assert.equal(pendingAdded.state, 'pending');

    const rejectedResponse = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${pendingAdded.id}/reject`,
      { decidedBy: 'ops', reason: 'not now' },
    );
    const rejected = approvalOf(rejectedResponse);
    assert.equal(rejected.state, 'rejected');
    assert.equal(rejected.decidedBy, 'ops');
    assert.equal(rejected.reason, 'not now');
    assert.ok(typeof rejected.decidedAt === 'number');
    assert.equal(
      leaseOf(await call(ts.base, 'GET', '/control/extensions/ai/lease'))['active'],
      null,
    );
    const replayed = releaseOf(
      await call(ts.base, 'POST', '/control/extensions/releases/refresh', { force: true }),
    );
    assert.equal(replayed.outcomes[0]?.action, 'failed');
    assert.match(replayed.outcomes[0]?.reason ?? '', /was rejected/);
    assert.equal(replayed.outcomes[1]?.action, 'skipped');
    assert.deepEqual(
      approvalsOf(await call(ts.base, 'GET', '/control/extensions/releases/approvals')),
      [rejected],
    );

    writeManifest(manifest, {
      ai: { version: '3.0.0', entry: 'ai/3.0.0/index.js' },
      mqs: { version: '5.0.0', entry: 'mqs/5.0.0/index.js' },
    });
    const next = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(next.outcomes[0]?.action, 'failed');
    assert.match(next.outcomes[0]?.reason ?? '', /requires approval/);
    assert.equal(next.outcomes[1]?.action, 'skipped');
    const records = approvalsOf(await call(ts.base, 'GET', '/control/extensions/releases/approvals'));
    assert.equal(records.length, 2);
    assert.deepEqual(records[0], rejected);
    const pendingUpdate = records[1]!;
    assert.equal(pendingUpdate.slotId, 'ai');
    assert.equal(pendingUpdate.action, 'updated');
    assert.equal(pendingUpdate.fromVersion, '2.0.0');
    assert.equal(pendingUpdate.fromEntry, join(dir, 'ai/2.0.0/index.js'));
    assert.equal(pendingUpdate.toVersion, '3.0.0');
    assert.equal(pendingUpdate.toEntry, join(dir, 'ai/3.0.0/index.js'));
    assert.equal(pendingUpdate.state, 'pending');

    const approved = approvalOf(
      await call(ts.base, 'POST', `/control/extensions/releases/approvals/${pendingUpdate.id}/approve`, {}),
    );
    assert.equal(approved.state, 'applied');
    assert.equal(approved.decidedBy, undefined);
    assert.equal(approved.reason, undefined);
    assert.ok(typeof approved.decidedAt === 'number');
    assert.equal(
      leaseOf(await call(ts.base, 'GET', '/control/extensions/ai/lease'))['active'],
      '3.0.0',
    );
    const stillRejected = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${rejected.id}/reject`,
      {},
    );
    assertProblem(stillRejected, 409, 'E_EXTENSION_APPROVAL_STATE');
    const finalRecords = approvalsOf(
      await call(ts.base, 'GET', '/control/extensions/releases/approvals'),
    );
    assert.deepEqual(finalRecords, [rejected, approved]);
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate failures persist, survive restart and can be retried', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-restart-'));
  const manifest = join(dir, 'releases.json');
  const releases: ExtensionReleaseOptions = { manifest, gate: { actions: ['updated'] } };
  let ts = await start({ ports: harness.ports, dir, releases });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    const baseline = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(baseline.outcomes[0]?.action, 'upgraded');
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    const held = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(held.outcomes[0]?.action, 'failed');
    const pending = approvalsOf(await call(ts.base, 'GET', '/control/extensions/releases/approvals'))[0]!;
    assert.equal(pending.state, 'pending');
    assert.equal(pending.toVersion, '2.0.0');
    assert.equal(
      harness.loads.filter((load) => load.version === '2.0.0').length,
      0,
    );

    await ts.close();
    ts = await start({ ports: harness.ports, dir, releases });
    assert.deepEqual(
      approvalsOf(await call(ts.base, 'GET', '/control/extensions/releases/approvals')),
      [pending],
    );
    const replayAfterRestart = releaseOf(
      await call(ts.base, 'POST', '/control/extensions/releases/refresh'),
    );
    assert.equal(replayAfterRestart.outcomes[0]?.action, 'failed');
    assert.match(replayAfterRestart.outcomes[0]?.reason ?? '', /awaits approval/);
    assert.deepEqual(
      approvalsOf(await call(ts.base, 'GET', '/control/extensions/releases/approvals')),
      [pending],
    );

    harness.fails.add('ai@2.0.0');
    const failedApproval = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${pending.id}/approve`,
      {},
    );
    assertProblem(failedApproval, 500, 'E_EXTENSION_LOAD_FAILED');
    const failed = approvalsOf(await call(ts.base, 'GET', '/control/extensions/releases/approvals'))[0]!;
    assert.equal(failed.id, pending.id);
    assert.equal(failed.state, 'failed');
    assert.match(failed.error ?? '', /artifact 2\.0\.0 is unreadable/);
    assert.equal(
      leaseOf(await call(ts.base, 'GET', '/control/extensions/ai/lease'))['active'],
      '1.0.0',
    );
    const failedCheckpoint = JSON.parse(
      readFileSync(join(dir, EXTENSION_RELEASE_GATE_FILE), 'utf8'),
    ) as { readonly records: readonly ReleaseGateApprovalRecord[] };
    assert.equal(failedCheckpoint.records[0]?.state, 'failed');

    harness.fails.delete('ai@2.0.0');
    const retried = releaseOf(
      await call(ts.base, 'POST', '/control/extensions/releases/refresh', { force: true }),
    );
    assert.equal(retried.outcomes[0]?.action, 'upgraded');
    const applied = approvalsOf(await call(ts.base, 'GET', '/control/extensions/releases/approvals'))[0]!;
    assert.equal(applied.state, 'applied');
    assert.equal('error' in applied, false);
    assert.equal(
      leaseOf(await call(ts.base, 'GET', '/control/extensions/ai/lease'))['active'],
      '2.0.0',
    );

    await ts.close();
    ts = await start({ ports: harness.ports, dir, releases });
    assert.deepEqual(
      approvalsOf(await call(ts.base, 'GET', '/control/extensions/releases/approvals')),
      [applied],
    );

    writeManifest(manifest, { ai: { version: '3.0.0', entry: 'ai/3.0.0/index.js' } });
    const third = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(third.outcomes[0]?.action, 'failed');
    const pendingThird = approvalsOf(
      await call(ts.base, 'GET', '/control/extensions/releases/approvals'),
    )[1]!;
    assert.equal(pendingThird.state, 'pending');
    const rejected = approvalOf(
      await call(ts.base, 'POST', `/control/extensions/releases/approvals/${pendingThird.id}/reject`),
    );
    assert.equal(rejected.state, 'rejected');
    assert.equal(rejected.decidedBy, undefined);
    assert.equal(rejected.reason, undefined);
    assert.ok(typeof rejected.decidedAt === 'number');
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release approval routes answer empty and refused decisions without a gate', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-off-'));
  const ts = await start({
    ports: harness.ports,
    dir,
    releases: { manifest: join(dir, 'releases.json') },
  });
  try {
    assert.deepEqual(
      approvalsOf(await call(ts.base, 'GET', '/control/extensions/releases/approvals')),
      [],
    );
    for (const action of ['approve', 'reject'] as const) {
      const result = await call(
        ts.base,
        'POST',
        `/control/extensions/releases/approvals/missing/${action}`,
        {},
      );
      const problem = assertProblem(result, 404, 'E_NOT_FOUND');
      assert.equal(problem['detail'], 'extension release approval gate is not configured');
    }
    const extraQuery = await call(
      ts.base,
      'GET',
      '/control/extensions/releases/approvals?limit=1',
    );
    assertProblem(extraQuery, 400, 'E_VALIDATION_FAILED');
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('surface release gate keeps approvals in memory without a checkpoint file', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-memory-'));
  const manifest = join(dir, 'releases.json');
  let tick = 0;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'] },
    now: () => {
      tick += 1;
      return tick;
    },
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    const held = await surface.refreshReleases();
    assert.equal(held?.outcomes[0]?.action, 'failed');
    const openedAt = tick;
    const gated = surface.releases();
    assert.ok(gated?.gate !== null);
    assert.equal(gated?.gate?.approvals.length, 1);
    const pending = gated!.gate!.approvals[0]!;
    assert.equal(pending.state, 'pending');
    assert.equal(pending.requestedAt, openedAt);
    assert.equal(existsSync(join(dir, EXTENSION_RELEASE_GATE_FILE)), false);
    const applied = await surface.approveReleaseGate(pending.id, { decidedBy: 'ops' });
    assert.equal(applied.state, 'applied');
    assert.equal(applied.decidedBy, 'ops');
    assert.equal(surface.releases()?.gate?.approvals[0]?.state, 'applied');
    assert.equal(
      harness.loads[harness.loads.length - 1]?.version,
      '2.0.0',
    );
    assert.equal(MAX_EXTENSION_RELEASE_GATE_RECORDS > 0, true);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate quorum requires distinct sign-offs and resumes after a restart', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-quorum-'));
  const manifest = join(dir, 'releases.json');
  const releases: ExtensionReleaseOptions = {
    manifest,
    gate: { actions: ['updated'], quorum: 2 },
  };
  let ts = await start({ ports: harness.ports, dir, releases });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    const baseline = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(baseline.outcomes[0]?.action, 'upgraded');
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    const held = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(held.outcomes[0]?.action, 'failed');
    assert.match(held.outcomes[0]?.reason ?? '', /requires approval/);
    const gateStatus = statusOf(await call(ts.base, 'GET', '/control/extensions/releases')).gate;
    assert.equal(gateStatus?.quorum, 2);
    const pending = approvalsOf(
      await call(ts.base, 'GET', '/control/extensions/releases/approvals'),
    )[0]!;
    assert.equal(pending.state, 'pending');
    assert.equal(pending.quorum, 2);
    assert.deepEqual(pending.signoffs, []);

    const firstSignoff = approvalOf(
      await call(ts.base, 'POST', `/control/extensions/releases/approvals/${pending.id}/approve`, {
        decidedBy: 'sre',
        reason: 'checked',
      }),
    );
    assert.equal(firstSignoff.state, 'pending');
    assert.equal(firstSignoff.decidedBy, undefined);
    assert.equal(firstSignoff.reason, undefined);
    assert.equal(firstSignoff.decidedAt, undefined);
    assert.equal(firstSignoff.signoffs.length, 1);
    assert.equal(firstSignoff.signoffs[0]?.decidedBy, 'sre');
    assert.equal(firstSignoff.signoffs[0]?.reason, 'checked');
    assert.ok(typeof firstSignoff.signoffs[0]?.decidedAt === 'number');
    assert.equal(
      leaseOf(await call(ts.base, 'GET', '/control/extensions/ai/lease'))['active'],
      '1.0.0',
    );
    assert.equal(harness.loads.filter((load) => load.version === '2.0.0').length, 0);

    const replayed = releaseOf(
      await call(ts.base, 'POST', '/control/extensions/releases/refresh', { force: true }),
    );
    assert.equal(replayed.outcomes[0]?.action, 'failed');
    assert.match(replayed.outcomes[0]?.reason ?? '', /awaits approval/);
    const duplicate = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${pending.id}/approve`,
      { decidedBy: 'sre', reason: 'again' },
    );
    const duplicateProblem = assertProblem(duplicate, 409, 'E_EXTENSION_APPROVAL_DUPLICATE');
    assert.equal(duplicateProblem['detail'], `extension release approval ${pending.id} was already signed by sre`);
    assert.deepEqual(
      approvalsOf(await call(ts.base, 'GET', '/control/extensions/releases/approvals')),
      [firstSignoff],
    );

    await ts.close();
    ts = await start({ ports: harness.ports, dir, releases });
    const resumed = approvalsOf(
      await call(ts.base, 'GET', '/control/extensions/releases/approvals'),
    )[0]!;
    assert.equal(resumed.state, 'pending');
    assert.equal(resumed.quorum, 2);
    assert.deepEqual(resumed.signoffs, firstSignoff.signoffs);
    assert.deepEqual(
      approvalsOf(await call(ts.base, 'GET', '/control/extensions/releases/approvals')),
      [firstSignoff],
    );

    const completed = approvalOf(
      await call(ts.base, 'POST', `/control/extensions/releases/approvals/${pending.id}/approve`, {
        decidedBy: 'ops',
        reason: 'window',
      }),
    );
    assert.equal(completed.toVersion, '2.0.0');
    assert.equal(completed.decidedBy, 'ops');
    assert.equal(completed.reason, 'window');
    assert.ok(typeof completed.decidedAt === 'number');
    assert.equal(completed.signoffs.length, 2);
    assert.deepEqual(
      completed.signoffs.map((signoff) => signoff.decidedBy),
      ['sre', 'ops'],
    );
    const statusAfterQuorum = statusOf(
      await call(ts.base, 'GET', '/control/extensions/releases'),
    );
    assert.equal(statusAfterQuorum.gate?.approvals[0]?.state, 'applied');
    assert.equal(statusAfterQuorum.gate?.approvals[0]?.signoffs.length, 2);
    assert.equal(
      leaseOf(await call(ts.base, 'GET', '/control/extensions/ai/lease'))['active'],
      '2.0.0',
    );
    assert.deepEqual(harness.loads[harness.loads.length - 1], {
      slotId: 'ai',
      version: '2.0.0',
      entry: join(dir, 'ai/2.0.0/index.js'),
    });
    const settled = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(settled.outcomes[0]?.action, 'skipped');
    assert.equal(settled.outcomes[0]?.reason, 'already-active');
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate quorum counts an anonymous operator once and keeps partial sign-offs through rejections', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-quorum-reject-'));
  const manifest = join(dir, 'releases.json');
  const ts = await start({
    ports: harness.ports,
    dir,
    releases: { manifest, gate: { actions: ['updated'], quorum: 2 } },
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await call(ts.base, 'POST', '/control/extensions/releases/refresh');
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    const held = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(held.outcomes[0]?.action, 'failed');
    const pending = approvalsOf(
      await call(ts.base, 'GET', '/control/extensions/releases/approvals'),
    )[0]!;

    const anonymous = approvalOf(
      await call(ts.base, 'POST', `/control/extensions/releases/approvals/${pending.id}/approve`),
    );
    assert.equal(anonymous.state, 'pending');
    assert.equal(anonymous.signoffs.length, 1);
    assert.equal('decidedBy' in anonymous.signoffs[0]!, false);
    const secondAnonymous = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${pending.id}/approve`,
      {},
    );
    const secondProblem = assertProblem(secondAnonymous, 409, 'E_EXTENSION_APPROVAL_DUPLICATE');
    assert.equal(
      secondProblem['detail'],
      `extension release approval ${pending.id} was already signed by the anonymous operator`,
    );

    const rejected = approvalOf(
      await call(ts.base, 'POST', `/control/extensions/releases/approvals/${pending.id}/reject`, {
        decidedBy: 'lead',
        reason: 'not now',
      }),
    );
    assert.equal(rejected.state, 'rejected');
    assert.equal(rejected.decidedBy, 'lead');
    assert.equal(rejected.reason, 'not now');
    assert.deepEqual(rejected.signoffs, anonymous.signoffs);
    assert.equal(
      leaseOf(await call(ts.base, 'GET', '/control/extensions/ai/lease'))['active'],
      '1.0.0',
    );
    const replayed = releaseOf(
      await call(ts.base, 'POST', '/control/extensions/releases/refresh', { force: true }),
    );
    assert.equal(replayed.outcomes[0]?.action, 'failed');
    assert.match(replayed.outcomes[0]?.reason ?? '', /was rejected/);
    const afterReject = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${pending.id}/approve`,
      { decidedBy: 'ops' },
    );
    assertProblem(afterReject, 409, 'E_EXTENSION_APPROVAL_STATE');
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate quorum keeps sign-offs when the completing application fails', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-quorum-fail-'));
  const manifest = join(dir, 'releases.json');
  const ts = await start({
    ports: harness.ports,
    dir,
    releases: { manifest, gate: { actions: ['updated'], quorum: 2 } },
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await call(ts.base, 'POST', '/control/extensions/releases/refresh');
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await call(ts.base, 'POST', '/control/extensions/releases/refresh');
    const pending = approvalsOf(
      await call(ts.base, 'GET', '/control/extensions/releases/approvals'),
    )[0]!;
    await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${pending.id}/approve`,
      { decidedBy: 'sre' },
    );
    harness.fails.add('ai@2.0.0');
    const failedApproval = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${pending.id}/approve`,
      { decidedBy: 'ops' },
    );
    assertProblem(failedApproval, 500, 'E_EXTENSION_LOAD_FAILED');
    const failed = approvalsOf(
      await call(ts.base, 'GET', '/control/extensions/releases/approvals'),
    )[0]!;
    assert.equal(failed.state, 'failed');
    assert.match(failed.error ?? '', /artifact 2\.0\.0 is unreadable/);
    assert.deepEqual(
      failed.signoffs.map((signoff) => signoff.decidedBy),
      ['sre', 'ops'],
    );
    assert.equal(
      leaseOf(await call(ts.base, 'GET', '/control/extensions/ai/lease'))['active'],
      '1.0.0',
    );

    harness.fails.delete('ai@2.0.0');
    const retried = releaseOf(
      await call(ts.base, 'POST', '/control/extensions/releases/refresh', { force: true }),
    );
    assert.equal(retried.outcomes[0]?.action, 'upgraded');
    const applied = approvalsOf(
      await call(ts.base, 'GET', '/control/extensions/releases/approvals'),
    )[0]!;
    assert.equal(applied.state, 'applied');
    assert.equal('error' in applied, false);
    assert.deepEqual(
      applied.signoffs.map((signoff) => signoff.decidedBy),
      ['sre', 'ops'],
    );
    assert.equal(
      leaseOf(await call(ts.base, 'GET', '/control/extensions/ai/lease'))['active'],
      '2.0.0',
    );
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate conditional rules raise quorum by major jump and widen gating per slot', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  harness.configured.set('monitor', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-rules-'));
  const manifest = join(dir, 'releases.json');
  const rules = [
    { actions: ['updated'], slots: ['ai'], minMajorDelta: 1, quorum: 2 },
    { actions: ['updated'], slots: ['monitor'], toMajorAtLeast: 2, quorum: 3 },
  ] as const;
  const ts = await start({
    ports: harness.ports,
    dir,
    releases: { manifest, gate: { actions: ['removed'], rules } },
  });
  try {
    writeManifest(manifest, {
      ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' },
      monitor: { version: '1.0.0', entry: 'monitor/1.0.0/index.js' },
    });
    const baseline = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.deepEqual(
      baseline.outcomes.map((outcome) => [outcome.slotId, outcome.action]),
      [
        ['ai', 'upgraded'],
        ['monitor', 'upgraded'],
      ],
    );
    writeManifest(manifest, {
      ai: { version: '1.9.0', entry: 'ai/1.9.0/index.js' },
      monitor: { version: '1.5.0', entry: 'monitor/1.5.0/index.js' },
    });
    const minor = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.deepEqual(
      minor.outcomes.map((outcome) => [outcome.slotId, outcome.action]),
      [
        ['ai', 'upgraded'],
        ['monitor', 'upgraded'],
      ],
    );
    writeManifest(manifest, {
      ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' },
      monitor: { version: '2.0.0', entry: 'monitor/2.0.0/index.js' },
    });
    const held = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.deepEqual(
      held.outcomes.map((outcome) => [outcome.slotId, outcome.action]),
      [
        ['ai', 'failed'],
        ['monitor', 'failed'],
      ],
    );
    for (const outcome of held.outcomes) {
      assert.match(outcome.reason ?? '', /requires approval/);
    }
    const status = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.deepEqual(status.gate?.rules, [
      { actions: ['updated'], slots: ['ai'], minMajorDelta: 1, quorum: 2 },
      { actions: ['updated'], slots: ['monitor'], toMajorAtLeast: 2, quorum: 3 },
    ]);
    const pending = approvalsOf(await call(ts.base, 'GET', '/control/extensions/releases/approvals'));
    assert.deepEqual(
      pending.map((approval) => [approval.slotId, approval.state, approval.quorum]),
      [
        ['ai', 'pending', 2],
        ['monitor', 'pending', 3],
      ],
    );
    const aiApproval = pending.find((approval) => approval.slotId === 'ai')!;
    const monitorApproval = pending.find((approval) => approval.slotId === 'monitor')!;

    const aiFirst = approvalOf(
      await call(ts.base, 'POST', `/control/extensions/releases/approvals/${aiApproval.id}/approve`, {
        decidedBy: 'sre',
      }),
    );
    assert.equal(aiFirst.state, 'pending');
    assert.equal(aiFirst.signoffs.length, 1);
    const aiSecond = approvalOf(
      await call(ts.base, 'POST', `/control/extensions/releases/approvals/${aiApproval.id}/approve`, {
        decidedBy: 'ops',
      }),
    );
    assert.equal(aiSecond.state, 'applied');
    assert.equal(aiSecond.signoffs.length, 2);

    for (const decidedBy of ['sre', 'ops', 'lead']) {
      const signed = approvalOf(
        await call(
          ts.base,
          'POST',
          `/control/extensions/releases/approvals/${monitorApproval.id}/approve`,
          { decidedBy },
        ),
      );
      assert.equal(signed.state, decidedBy === 'lead' ? 'applied' : 'pending');
      assert.equal(signed.quorum, 3);
    }
    const settled = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.deepEqual(
      settled.gate?.approvals.map((approval) => [approval.slotId, approval.state, approval.quorum]),
      [
        ['ai', 'applied', 2],
        ['monitor', 'applied', 3],
      ],
    );
    assert.equal(
      leaseOf(await call(ts.base, 'GET', '/control/extensions/ai/lease'))['active'],
      '2.0.0',
    );
    assert.equal(
      leaseOf(await call(ts.base, 'GET', '/control/extensions/monitor/lease'))['active'],
      '2.0.0',
    );
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate ttl expires pending approvals, keeps partial sign-offs and reopens', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-ttl-'));
  const manifest = join(dir, 'releases.json');
  let clock = 1000;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: {
      actions: ['updated'],
      quorum: 2,
      ttlMs: 30_000,
      rules: [{ actions: ['updated'], slots: ['ai'], minMajorDelta: 1, ttlMs: 10_000 }],
    },
    releaseGateFile: join(dir, EXTENSION_RELEASE_GATE_FILE),
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    const held = await surface.refreshReleases();
    assert.equal(held?.outcomes[0]?.action, 'failed');
    const gate = surface.releases()!.gate!;
    assert.equal(gate.ttlMs, 30_000);
    assert.equal(gate.rules[0]?.ttlMs, 10_000);
    const first = gate.approvals[0]!;
    assert.equal(first.expiresAt, 11_000);
    const partial = await surface.approveReleaseGate(first.id, { decidedBy: 'sre' });
    assert.equal(partial.state, 'pending');
    assert.equal(partial.signoffs.length, 1);

    clock = 11_000;
    const expiredRefresh = await surface.refreshReleases(true);
    assert.equal(expiredRefresh?.outcomes[0]?.action, 'failed');
    assert.match(expiredRefresh?.outcomes[0]?.reason ?? '', /expired/);
    let approvals = surface.releases()!.gate!.approvals;
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.state, 'expired');
    assert.equal(approvals[0]?.expiresAt, 11_000);
    assert.equal(approvals[0]?.signoffs.length, 1);
    await assert.rejects(
      () => surface.approveReleaseGate(first.id, { decidedBy: 'ops' }),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_APPROVAL_STATE' &&
        /already expired/.test(error.message),
    );

    const reopened = await surface.refreshReleases(true);
    assert.equal(reopened?.outcomes[0]?.action, 'failed');
    assert.match(reopened?.outcomes[0]?.reason ?? '', /requires approval/);
    approvals = surface.releases()!.gate!.approvals;
    assert.equal(approvals.length, 2);
    const second = approvals[1]!;
    assert.notEqual(second.id, first.id);
    assert.equal(second.state, 'pending');
    assert.equal(second.requestedAt, 11_000);
    assert.equal(second.expiresAt, 21_000);
    assert.deepEqual(second.signoffs, []);

    clock = 21_000;
    await assert.rejects(
      () => surface.approveReleaseGate(second.id, { decidedBy: 'ops' }),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_EXTENSION_RELEASE_APPROVAL_EXPIRED',
    );
    approvals = surface.releases()!.gate!.approvals;
    assert.equal(approvals[1]?.state, 'expired');
    assert.equal(surface.releases()!.gate!.approvals[1]?.signoffs.length, 0);

    clock = 22_000;
    await surface.refreshReleases(true);
    const third = surface.releases()!.gate!.approvals[2]!;
    assert.equal(third.state, 'pending');
    assert.equal(third.expiresAt, 32_000);
    const signed = await surface.approveReleaseGate(third.id, { decidedBy: 'sre' });
    assert.equal(signed.state, 'pending');
    const applied = await surface.approveReleaseGate(third.id, { decidedBy: 'ops' });
    assert.equal(applied.state, 'applied');
    assert.equal(applied.expiresAt, 32_000);
    assert.equal(
      harness.loads[harness.loads.length - 1]?.version,
      '2.0.0',
    );
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate rejection refuses an expired pending approval and reopens afterwards', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('monitor', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-ttl-reject-'));
  const manifest = join(dir, 'releases.json');
  let clock = 5000;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 4000 },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { monitor: { version: '1.0.0', entry: 'monitor/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { monitor: { version: '2.0.0', entry: 'monitor/2.0.0/index.js' } });
    await surface.refreshReleases();
    const pending = surface.releases()!.gate!.approvals[0]!;
    assert.equal(pending.expiresAt, 9000);
    clock = 9001;
    assert.throws(
      () => surface.rejectReleaseGate(pending.id, { decidedBy: 'ops' }),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_EXTENSION_RELEASE_APPROVAL_EXPIRED',
    );
    const rejectedSurface = surface.releases()!.gate!.approvals;
    assert.equal(rejectedSurface[0]?.state, 'expired');
    const reopened = await surface.refreshReleases(true);
    assert.equal(reopened?.outcomes[0]?.action, 'failed');
    const fresh = surface.releases()!.gate!.approvals[1]!;
    assert.equal(fresh.state, 'pending');
    assert.equal(fresh.expiresAt, 13_001);
    const applied = await surface.approveReleaseGate(fresh.id, {});
    assert.equal(applied.state, 'applied');
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate ttl is exposed over HTTP and expired approvals answer 409', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-ttl-http-'));
  const manifest = join(dir, 'releases.json');
  const ts = await start({
    ports: harness.ports,
    dir,
    releases: { manifest, gate: { actions: ['updated'], ttlMs: 1500 } },
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await call(ts.base, 'POST', '/control/extensions/releases/refresh');
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    const held = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(held.outcomes[0]?.action, 'failed');
    const status = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.equal(status.gate?.ttlMs, 1500);
    const pending = approvalsOf(
      await call(ts.base, 'GET', '/control/extensions/releases/approvals'),
    )[0]!;
    assert.equal(pending.state, 'pending');
    assert.equal(pending.expiresAt, pending.requestedAt + 1500);

    await new Promise((resolve) => setTimeout(resolve, 1600));
    const expired = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${pending.id}/approve`,
      { decidedBy: 'ops' },
    );
    const problem = assertProblem(expired, 409, 'E_EXTENSION_RELEASE_APPROVAL_EXPIRED');
    assert.equal(
      problem['detail'],
      `extension release approval ${pending.id} expired at ${pending.expiresAt}`,
    );
    const expiredRecords = approvalsOf(
      await call(ts.base, 'GET', '/control/extensions/releases/approvals'),
    );
    assert.equal(expiredRecords.length, 1);
    assert.equal(expiredRecords[0]?.state, 'expired');

    const reopened = releaseOf(
      await call(ts.base, 'POST', '/control/extensions/releases/refresh', { force: true }),
    );
    assert.equal(reopened.outcomes[0]?.action, 'failed');
    const approvals = approvalsOf(
      await call(ts.base, 'GET', '/control/extensions/releases/approvals'),
    );
    assert.equal(approvals.length, 2);
    const fresh = approvals[1]!;
    assert.notEqual(fresh.id, pending.id);
    assert.equal(fresh.state, 'pending');
    assert.equal(fresh.expiresAt, fresh.requestedAt + 1500);
    const applied = approvalOf(
      await call(ts.base, 'POST', `/control/extensions/releases/approvals/${fresh.id}/approve`, {
        decidedBy: 'ops',
      }),
    );
    assert.equal(applied.state, 'applied');
    assert.equal(leaseOf(await call(ts.base, 'GET', '/control/extensions/ai/lease'))['active'], '2.0.0');
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate deadline sweep expires pending approvals while the watcher polls', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-ttl-sweep-'));
  const manifest = join(dir, 'releases.json');
  let clock = 100;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 1000 },
    releasePollMs: 5,
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    const pending = surface.releases()!.gate!.approvals[0]!;
    assert.equal(pending.state, 'pending');
    assert.equal(pending.expiresAt, 1100);
    await surface.startReleases();
    await surface.startReleases();
    assert.equal(surface.releases()?.running, true);
    await sleep(20);
    assert.equal(surface.releases()!.gate!.approvals[0]?.state, 'pending');
    clock = 1100;
    await waitFor(() => surface.releases()?.gate?.approvals[0]?.state === 'expired', 1000);
    surface.stopReleases();
    assert.equal(surface.releases()?.running, false);
    const reopened = await surface.refreshReleases(true);
    assert.equal(reopened?.outcomes[0]?.action, 'failed');
    assert.match(reopened?.outcomes[0]?.reason ?? '', /requires approval/);
    const fresh = surface.releases()!.gate!.approvals[1]!;
    assert.equal(fresh.state, 'pending');
    assert.equal(fresh.expiresAt, 2100);
    clock = 2100;
    await sleep(40);
    assert.equal(surface.releases()!.gate!.approvals[1]?.state, 'pending');
    await surface.startReleases();
    await waitFor(() => surface.releases()?.gate?.approvals[1]?.state === 'expired', 1000);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate expiry sweep covers rule-level ttl and skips gates without a ttl', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-ttl-rule-only-'));
  const manifest = join(dir, 'releases.json');
  let clock = 1000;
  const withoutTtl = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'] },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await withoutTtl.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await withoutTtl.refreshReleases();
    await withoutTtl.startReleases();
    await sleep(20);
    assert.equal(withoutTtl.releases()?.running, true);
    assert.equal(withoutTtl.releases()!.gate!.approvals[0]?.state, 'pending');
    withoutTtl.stopReleases();
    clock += 1_000_000;
    await sleep(20);
    assert.equal(withoutTtl.releases()!.gate!.approvals[0]?.state, 'pending');
  } finally {
    withoutTtl.close();
  }

  let ruleClock = 5000;
  const ruleOnly = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: {
      actions: ['updated'],
      rules: [{ actions: ['updated'], slots: ['ai'] }, { actions: ['updated'], ttlMs: 1000 }],
    },
    now: () => ruleClock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await ruleOnly.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await ruleOnly.refreshReleases();
    const pending = ruleOnly.releases()!.gate!.approvals[0]!;
    assert.equal(pending.state, 'pending');
    assert.equal(pending.expiresAt, 6000);
    await ruleOnly.startReleases();
    ruleClock = 6000;
    await waitFor(() => ruleOnly.releases()?.gate?.approvals[0]?.state === 'expired', 2000);
    ruleOnly.stopReleases();
  } finally {
    ruleOnly.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate freeze windows defer approved applications until the window ends', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-freeze-'));
  const manifest = join(dir, 'releases.json');
  let clock = Date.UTC(2026, 0, 4, 1, 0);
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: {
      actions: ['updated'],
      quorum: 2,
      freezeWindows: [{ days: [0], startMinute: 0, endMinute: 720 }],
    },
    releaseGateFile: join(dir, EXTENSION_RELEASE_GATE_FILE),
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    const held = await surface.refreshReleases();
    assert.equal(held?.outcomes[0]?.action, 'failed');
    assert.match(held?.outcomes[0]?.reason ?? '', /requires approval/);
    const gate = surface.releases()!.gate!;
    assert.deepEqual(gate.freezeWindows, [{ days: [0], startMinute: 0, endMinute: 720 }]);
    const pending = gate.approvals[0]!;
    assert.equal(pending.state, 'pending');

    const loadsBefore = harness.loads.length;
    const signed = await surface.approveReleaseGate(pending.id, { decidedBy: 'sre' });
    assert.equal(signed.state, 'pending');
    const approved = await surface.approveReleaseGate(pending.id, { decidedBy: 'ops' });
    assert.equal(approved.state, 'approved');
    assert.equal(harness.loads.length, loadsBefore);

    const stillFrozen = await surface.refreshReleases(true);
    assert.equal(stillFrozen?.outcomes[0]?.action, 'failed');
    assert.match(
      stillFrozen?.outcomes[0]?.reason ?? '',
      /frozen until 2026-01-04T12:00:00\.000Z/,
    );
    assert.equal(surface.releases()!.gate!.approvals[0]?.state, 'approved');

    clock = Date.UTC(2026, 0, 4, 12, 0);
    const applied = await surface.refreshReleases(true);
    assert.equal(applied?.outcomes[0]?.action, 'upgraded');
    assert.equal(surface.releases()!.gate!.approvals[0]?.state, 'applied');
    assert.equal(harness.loads[harness.loads.length - 1]?.version, '2.0.0');
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate freeze windows hold back ungated upgrades and validate options', async () => {
  const parsed = parseExtensionReleaseOptions({
    manifest: '/etc/nova/releases.json',
    gate: { freezeWindows: [{ days: [6], startMinute: 60, endMinute: 120 }] },
  });
  assert.deepEqual(parsed?.gate?.freezeWindows, [
    { days: [6], startMinute: 60, endMinute: 120 },
  ]);
  assert.throws(
    () =>
      parseExtensionReleaseOptions({
        manifest: '/etc/nova/releases.json',
        gate: { freezeWindows: [{ days: [6], startMinute: 120, endMinute: 60 }] },
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'extensionReleases.gate.freezeWindows[0].endMinute',
  );

  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  harness.configured.set('monitor', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-freeze-ungated-'));
  const manifest = join(dir, 'releases.json');
  let clock = Date.UTC(2026, 0, 4, 1, 0);
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: {
      actions: ['updated'],
      freezeWindows: [{ days: [0], startMinute: 0, endMinute: 720 }],
    },
    releaseGateFile: join(dir, EXTENSION_RELEASE_GATE_FILE),
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, {
      ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' },
      monitor: { version: '1.0.0', entry: 'monitor/1.0.0/index.js' },
    });
    const frozen = await surface.refreshReleases();
    assert.equal(frozen?.outcomes[0]?.action, 'failed');
    assert.match(frozen?.outcomes[0]?.reason ?? '', /frozen until 2026-01-04T12:00:00\.000Z/);
    assert.equal(surface.releases()!.gate!.approvals.length, 0);

    clock = Date.UTC(2026, 0, 4, 12, 0);
    const applied = await surface.refreshReleases(true);
    assert.equal(applied?.outcomes[0]?.action, 'upgraded');
    assert.equal(harness.loads[harness.loads.length - 1]?.version, '1.0.0');
    assert.equal(surface.releases()!.gate!.approvals.length, 0);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate dated, slot-scoped and rule-scoped freeze windows gate matching changes', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  harness.configured.set('monitor', '1.0.0');
  const start = Date.UTC(2026, 0, 4, 1, 0);
  const end = Date.UTC(2026, 0, 4, 3, 0);
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-freeze-dated-'));
  const manifest = join(dir, 'releases.json');
  let clock = start - 60_000;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: {
      actions: ['removed'],
      freezeWindows: [
        { startAt: start, endAt: end, slots: ['ai'] },
        { startAt: Date.UTC(2026, 0, 10), endAt: Date.UTC(2026, 0, 11) },
        { days: [3], startMinute: 0, endMinute: 60, slots: ['monitor'] },
      ],
    },
    releaseGateFile: join(dir, EXTENSION_RELEASE_GATE_FILE),
    now: () => clock,
  });
  try {
    writeManifest(manifest, {
      ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' },
      monitor: { version: '1.0.0', entry: 'monitor/1.0.0/index.js' },
    });
    await surface.refreshReleases();
    writeManifest(manifest, {
      ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' },
      monitor: { version: '2.0.0', entry: 'monitor/2.0.0/index.js' },
    });
    clock = start + 60_000;
    const blocked = await surface.refreshReleases();
    assert.equal(blocked?.outcomes[0]?.slotId, 'ai');
    assert.equal(blocked?.outcomes[0]?.action, 'failed');
    assert.match(
      blocked?.outcomes[0]?.reason ?? '',
      /frozen until 2026-01-04T03:00:00\.000Z/,
    );
    assert.equal(blocked?.outcomes[1]?.slotId, 'monitor');
    assert.equal(blocked?.outcomes[1]?.action, 'upgraded');
    assert.deepEqual(surface.releases()!.gate!.freezeWindows, [
      { startAt: start, endAt: end, slots: ['ai'] },
      { startAt: Date.UTC(2026, 0, 10), endAt: Date.UTC(2026, 0, 11) },
      { days: [3], startMinute: 0, endMinute: 60, slots: ['monitor'] },
    ]);
    clock = end;
    const applied = await surface.refreshReleases(true);
    assert.equal(applied?.outcomes[0]?.slotId, 'ai');
    assert.equal(applied?.outcomes[0]?.action, 'upgraded');
    assert.equal(applied?.outcomes[1]?.action, 'skipped');
    assert.equal(harness.loads[harness.loads.length - 1]?.version, '2.0.0');
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }

  const ruleDir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-freeze-rule-'));
  const ruleManifest = join(ruleDir, 'releases.json');
  clock = start;
  const ruleSurface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: ruleManifest,
    releaseGate: {
      actions: ['updated'],
      quorum: 1,
      rules: [
        {
          actions: ['updated'],
          slots: ['ai'],
          freezeWindows: [
            { startAt: start, endAt: end, slots: ['ai'] },
            { startAt: 0, endAt: 1 },
          ],
        },
        {
          actions: ['removed'],
          slots: ['monitor'],
          freezeWindows: [
            { days: [3], startMinute: 0, endMinute: 60, slots: ['monitor'] },
            { days: [4], startMinute: 0, endMinute: 60 },
          ],
        },
      ],
    },
    releaseGateFile: join(ruleDir, EXTENSION_RELEASE_GATE_FILE),
    now: () => clock,
  });
  try {
    writeManifest(ruleManifest, {
      ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' },
      monitor: { version: '1.0.0', entry: 'monitor/1.0.0/index.js' },
    });
    await ruleSurface.refreshReleases();
    writeManifest(ruleManifest, {
      ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' },
      monitor: { version: '2.0.0', entry: 'monitor/2.0.0/index.js' },
    });
    await ruleSurface.refreshReleases();
    const gate = ruleSurface.releases()!.gate!;
    assert.deepEqual(
      gate.rules.map((rule) => rule.freezeWindows),
      [
        [{ startAt: start, endAt: end, slots: ['ai'] }, { startAt: 0, endAt: 1 }],
        [
          { days: [3], startMinute: 0, endMinute: 60, slots: ['monitor'] },
          { days: [4], startMinute: 0, endMinute: 60 },
        ],
      ],
    );
    const pendingAi = gate.approvals.find((entry) => entry.slotId === 'ai')!;
    const pendingMonitor = gate.approvals.find((entry) => entry.slotId === 'monitor')!;
    const approvedAi = await ruleSurface.approveReleaseGate(pendingAi.id, { decidedBy: 'ops' });
    assert.equal(approvedAi.state, 'approved');
    assert.equal(
      ruleSurface.releases()!.gate!.approvals.find((entry) => entry.id === pendingAi.id)?.state,
      'approved',
    );
    const approvedMonitor = await ruleSurface.approveReleaseGate(pendingMonitor.id, {
      decidedBy: 'ops',
    });
    assert.equal(approvedMonitor.state, 'applied');
    const held = await ruleSurface.refreshReleases(true);
    assert.equal(held?.outcomes[0]?.slotId, 'ai');
    assert.equal(held?.outcomes[0]?.action, 'failed');
    assert.match(held?.outcomes[0]?.reason ?? '', /frozen until 2026-01-04T03:00:00\.000Z/);
    assert.equal(
      ruleSurface.releases()!.gate!.approvals.find((entry) => entry.id === pendingAi.id)?.state,
      'approved',
    );
    clock = end;
    const released = await ruleSurface.refreshReleases(true);
    assert.equal(released?.outcomes[0]?.slotId, 'ai');
    assert.equal(released?.outcomes[0]?.action, 'upgraded');
    assert.equal(
      ruleSurface.releases()!.gate!.approvals.find((entry) => entry.id === pendingAi.id)?.state,
      'applied',
    );
    assert.equal(harness.loads[harness.loads.length - 1]?.version, '2.0.0');
  } finally {
    ruleSurface.close();
    rmSync(ruleDir, { recursive: true, force: true });
  }
});

test('release gate weekly freeze windows evaluate in named IANA time zones end to end', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  harness.configured.set('monitor', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-freeze-zone-'));
  const manifest = join(dir, 'releases.json');
  const mondayOpen = Date.UTC(2026, 0, 5, 14, 30); // 09:30 EST in New York
  const mondayClose = Date.UTC(2026, 0, 5, 22, 0); // 17:00 EST in New York
  let clock = mondayOpen;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: {
      actions: ['removed'],
      freezeWindows: [
        {
          days: [1],
          startMinute: 540,
          endMinute: 1020,
          timezone: 'America/New_York',
          slots: ['ai'],
        },
      ],
      rules: [
        {
          actions: ['removed'],
          slots: ['monitor'],
          freezeWindows: [
            { days: [1], startMinute: 0, endMinute: 60, timezone: 'Asia/Tokyo' },
          ],
        },
      ],
    },
    releaseGateFile: join(dir, EXTENSION_RELEASE_GATE_FILE),
    now: () => clock,
  });
  try {
    writeManifest(manifest, {
      ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' },
      monitor: { version: '1.0.0', entry: 'monitor/1.0.0/index.js' },
    });
    await surface.refreshReleases();
    writeManifest(manifest, {
      ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' },
      monitor: { version: '2.0.0', entry: 'monitor/2.0.0/index.js' },
    });
    const blocked = await surface.refreshReleases();
    assert.equal(blocked?.outcomes[0]?.slotId, 'ai');
    assert.equal(blocked?.outcomes[0]?.action, 'failed');
    assert.match(
      blocked?.outcomes[0]?.reason ?? '',
      /frozen until 2026-01-05T22:00:00\.000Z/,
    );
    assert.equal(blocked?.outcomes[1]?.slotId, 'monitor');
    assert.equal(blocked?.outcomes[1]?.action, 'upgraded');
    const gate = surface.releases()!.gate!;
    assert.deepEqual(gate.freezeWindows, [
      {
        days: [1],
        startMinute: 540,
        endMinute: 1020,
        timezone: 'America/New_York',
        slots: ['ai'],
      },
    ]);
    assert.deepEqual(gate.rules[0]?.freezeWindows, [
      { days: [1], startMinute: 0, endMinute: 60, timezone: 'Asia/Tokyo' },
    ]);
    clock = mondayClose;
    const applied = await surface.refreshReleases(true);
    assert.equal(applied?.outcomes[0]?.slotId, 'ai');
    assert.equal(applied?.outcomes[0]?.action, 'upgraded');
    assert.equal(applied?.outcomes[1]?.action, 'skipped');
    assert.equal(harness.loads[harness.loads.length - 1]?.version, '2.0.0');
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate reminders fire once per pending approval and survive restarts', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-remind-'));
  const manifest = join(dir, 'releases.json');
  const reminders: Array<Record<string, unknown>> = [];
  let clock = 1_000;
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  const makeSurface = (): ExtensionUpgradeSurface =>
    new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: manifest,
      releaseGate: { actions: ['updated'], ttlMs: 60_000, remindBeforeMs: 10_000 },
      releaseGateFile: gateFile,
      releaseGateReminder: (reminder) => {
        reminders.push({ ...reminder });
      },
      now: () => clock,
    });
  const surface = makeSurface();
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    const gate = surface.releases()!.gate!;
    assert.equal(gate.remindBeforeMs, 10_000);
    const pending = gate.approvals[0]!;
    assert.equal(pending.requestedAt, 1_000);
    assert.equal(pending.expiresAt, 61_000);
    assert.equal(pending.remindedAt, undefined);

    clock = 500;
    assert.equal(await surface.remindReleaseGate(), 0);
    clock = 50_999;
    assert.equal(await surface.remindReleaseGate(), 0);
    assert.equal(reminders.length, 0);
    assert.equal(surface.releases()!.gate!.approvals[0]?.remindedAt, undefined);

    clock = 51_000;
    assert.equal(await surface.remindReleaseGate(), 1);
    assert.deepEqual(reminders, [
      {
        approvalId: pending.id,
        slotId: 'ai',
        action: 'updated',
        toVersion: '2.0.0',
        requestedAt: 1_000,
        expiresAt: 61_000,
        remindAt: 51_000,
        quorum: 1,
        signoffs: 0,
      },
    ]);
    assert.equal(surface.releases()!.gate!.approvals[0]?.remindedAt, 51_000);
    assert.equal(await surface.remindReleaseGate(), 0);
    assert.equal(reminders.length, 1);

    const persisted = JSON.parse(readFileSync(gateFile, 'utf8')) as {
      records: Array<{ remindedAt?: number }>;
    };
    assert.equal(persisted.records[0]?.remindedAt, 51_000);

    clock = 61_000;
    assert.equal(await surface.remindReleaseGate(), 0);
    const expired = await surface.refreshReleases(true);
    assert.equal(expired?.outcomes[0]?.action, 'failed');
    assert.equal(surface.releases()!.gate!.approvals[0]?.state, 'expired');
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate reminders retry failed deliveries and skip decisions made by the callback', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  harness.configured.set('monitor', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-remind-retry-'));
  const manifest = join(dir, 'releases.json');
  const reminders: Array<{ readonly slotId: string }> = [];
  let attempts = 0;
  let clock = 1_000;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000, remindBeforeMs: 10_000 },
    releaseGateFile: join(dir, EXTENSION_RELEASE_GATE_FILE),
    releaseGateReminder: (reminder) => {
      attempts += 1;
      if (attempts === 1) throw new Error('reminder endpoint unavailable');
      reminders.push({ slotId: reminder.slotId });
    },
    now: () => clock,
  });
  try {
    writeManifest(manifest, {
      ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' },
      monitor: { version: '1.0.0', entry: 'monitor/1.0.0/index.js' },
    });
    await surface.refreshReleases();
    writeManifest(manifest, {
      ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' },
      monitor: { version: '2.0.0', entry: 'monitor/2.0.0/index.js' },
    });
    await surface.refreshReleases();
    assert.equal(surface.releases()!.gate!.approvals.length, 2);

    clock = 51_000;
    assert.equal(await surface.remindReleaseGate(), 1);
    assert.deepEqual(reminders, [{ slotId: 'monitor' }]);
    let approvals = surface.releases()!.gate!.approvals;
    assert.equal(approvals[0]?.remindedAt, undefined);
    assert.equal(approvals[1]?.remindedAt, 51_000);

    clock = 52_000;
    assert.equal(await surface.remindReleaseGate(), 1);
    assert.deepEqual(reminders, [{ slotId: 'monitor' }, { slotId: 'ai' }]);
    approvals = surface.releases()!.gate!.approvals;
    assert.equal(approvals[0]?.remindedAt, 52_000);
    assert.equal(await surface.remindReleaseGate(), 0);
    assert.equal(attempts, 3);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }

  const secondHarness = createPorts({ timeoutMs: 0 });
  secondHarness.configured.set('ai', '1.0.0');
  const secondDir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-remind-reject-'));
  const secondManifest = join(secondDir, 'releases.json');
  let secondClock = 1_000;
  let surfaceRef: ExtensionUpgradeSurface | null = null;
  const rejectedByCallback: string[] = [];
  const second = new ExtensionUpgradeSurface(secondHarness.ports, {
    releaseManifest: secondManifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000, remindBeforeMs: 10_000 },
    releaseGateReminder: (reminder) => {
      rejectedByCallback.push(reminder.approvalId);
      surfaceRef!.rejectReleaseGate(reminder.approvalId, { decidedBy: 'ops' });
    },
    now: () => secondClock,
  });
  surfaceRef = second;
  try {
    writeManifest(secondManifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await second.refreshReleases();
    writeManifest(secondManifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await second.refreshReleases();
    const pending = second.releases()!.gate!.approvals[0]!;
    secondClock = 51_000;
    assert.equal(await second.remindReleaseGate(), 0);
    assert.deepEqual(rejectedByCallback, [pending.id]);
    assert.equal(second.releases()!.gate!.approvals[0]?.state, 'rejected');
    assert.equal(second.releases()!.gate!.approvals[0]?.remindedAt, undefined);
    assert.equal(await second.remindReleaseGate(), 0);
    assert.deepEqual(rejectedByCallback, [pending.id]);
  } finally {
    second.close();
    rmSync(secondDir, { recursive: true, force: true });
  }
});

test('release gate reminders require a deadline, a lead time and a callback', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-remind-requires-'));
  const manifest = join(dir, 'releases.json');
  let clock = 1_000;
  let deliveries = 0;
  const reminder = (): void => {
    deliveries += 1;
  };
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });

    const withoutCallback = new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: manifest,
      releaseGate: { actions: ['updated'], ttlMs: 60_000, remindBeforeMs: 10_000 },
      now: () => clock,
    });
    try {
      await withoutCallback.refreshReleases();
      writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
      await withoutCallback.refreshReleases();
      clock = 51_000;
      assert.equal(await withoutCallback.remindReleaseGate(), 0);
      assert.equal(withoutCallback.releases()!.gate!.approvals[0]?.remindedAt, undefined);
    } finally {
      withoutCallback.close();
    }

    const withoutLeadTime = new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: manifest,
      releaseGate: { actions: ['updated'], ttlMs: 60_000 },
      releaseGateReminder: reminder,
      now: () => clock,
    });
    try {
      await withoutLeadTime.refreshReleases();
      assert.equal(await withoutLeadTime.remindReleaseGate(), 0);
      assert.equal(withoutLeadTime.releases()!.gate!.remindBeforeMs, null);
    } finally {
      withoutLeadTime.close();
    }

    const withoutDeadline = new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: manifest,
      releaseGate: { actions: ['updated'], remindBeforeMs: 10_000 },
      releaseGateReminder: reminder,
      now: () => clock,
    });
    try {
      writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
      await withoutDeadline.refreshReleases();
      writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
      await withoutDeadline.refreshReleases();
      const pending = withoutDeadline.releases()!.gate!.approvals[0]!;
      assert.equal(pending.state, 'pending');
      assert.equal(pending.expiresAt, undefined);
      clock = 10_000_000;
      assert.equal(await withoutDeadline.remindReleaseGate(), 0);
      assert.equal(withoutDeadline.releases()!.gate!.approvals[0]?.remindedAt, undefined);
    } finally {
      withoutDeadline.close();
    }

    const withoutGate = new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: manifest,
      releaseGateReminder: reminder,
      now: () => clock,
    });
    try {
      assert.equal(await withoutGate.remindReleaseGate(), 0);
    } finally {
      withoutGate.close();
    }
    assert.equal(deliveries, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate reminder options are validated and wired through the server', async () => {
  const reminder = (): void => {};
  const parsed = parseExtensionReleaseOptions({
    manifest: '/var/lib/novadb/releases.json',
    gate: { remindBeforeMs: 20_000 },
    reminder,
  });
  assert.equal(parsed?.gate?.remindBeforeMs, 20_000);
  assert.equal(parsed?.reminder, reminder);
  assert.equal(parseExtensionReleaseOptions({ manifest: 'releases.json', reminder: null })?.reminder, undefined);
  assert.throws(
    () => parseExtensionReleaseOptions({ manifest: 'releases.json', reminder: 'nope' }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'extensionReleases.reminder',
  );
  const harness = createPorts();
  assert.throws(
    () =>
      new ExtensionUpgradeSurface(harness.ports, {
        releaseGateReminder: 'nope' as unknown as () => void,
      }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'extensionUpgrades.releaseGateReminder',
  );
  const inert = new ExtensionUpgradeSurface(harness.ports, { releaseGateReminder: null });
  try {
    assert.equal(await inert.remindReleaseGate(), 0);
  } finally {
    inert.close();
  }

  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-remind-http-'));
  const manifest = join(dir, 'releases.json');
  const delivered: Array<{ readonly slotId: string }> = [];
  const ts = await start({
    ports: harness.ports,
    dir,
    releases: {
      manifest,
      pollMs: 5,
      gate: { actions: ['updated'], ttlMs: 1_000, remindBeforeMs: 1_000 },
      reminder: (event) => {
        delivered.push({ slotId: event.slotId });
      },
    },
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await call(ts.base, 'POST', '/control/extensions/releases/refresh');
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    const held = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(held.outcomes[0]?.action, 'failed');
    const status = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.equal(status.gate?.remindBeforeMs, 1_000);
    await call(ts.base, 'POST', '/control/extensions/releases/start');
    await waitFor(() => delivered.length === 1, 2000);
    const approvals = approvalsOf(await call(ts.base, 'GET', '/control/extensions/releases/approvals'));
    assert.equal(typeof approvals[0]?.remindedAt, 'number');
    assert.equal(delivered[0]?.slotId, 'ai');
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release watcher polling delivers due release reminders automatically', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-remind-timer-'));
  const manifest = join(dir, 'releases.json');
  const reminders: Array<{ readonly approvalId: string }> = [];
  let clock = 1_000;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000, remindBeforeMs: 10_000 },
    releasePollMs: 5,
    releaseGateReminder: (reminder) => {
      reminders.push({ approvalId: reminder.approvalId });
    },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    assert.equal(reminders.length, 0);
    clock = 51_000;
    await surface.startReleases();
    await waitFor(() => reminders.length === 1, 2000);
    surface.stopReleases();
    assert.equal(surface.releases()?.running, false);
    assert.equal(surface.releases()!.gate!.approvals[0]?.remindedAt, 51_000);
    assert.equal(reminders.length, 1);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent release reminder sweeps share a single delivery', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-remind-concurrent-'));
  const manifest = join(dir, 'releases.json');
  const reminders: Array<{ readonly approvalId: string }> = [];
  const nested: number[] = [];
  let clock = 1_000;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000, remindBeforeMs: 10_000 },
    releaseGateReminder: async (reminder) => {
      nested.push(await surface.remindReleaseGate());
      await sleep(20);
      reminders.push({ approvalId: reminder.approvalId });
    },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    clock = 51_000;
    const [first, second] = await Promise.all([
      surface.remindReleaseGate(),
      surface.remindReleaseGate(),
    ]);
    assert.equal(first, 1);
    assert.equal(second, 1);
    assert.equal(reminders.length, 1);
    assert.deepEqual(nested, [0]);
    assert.equal(await surface.remindReleaseGate(), 0);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate escalations climb configured levels once and survive restarts', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-escalate-'));
  const manifest = join(dir, 'releases.json');
  const escalations: Array<Record<string, unknown>> = [];
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  let clock = 1_000;
  const makeSurface = (): ExtensionUpgradeSurface =>
    new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: manifest,
      releaseGate: {
        actions: ['updated'],
        ttlMs: 60_000,
        escalations: [{ beforeMs: 5_000 }, { beforeMs: 20_000 }],
      },
      releaseGateFile: gateFile,
      releaseGateEscalation: (escalation) => {
        escalations.push({ ...escalation });
      },
      now: () => clock,
    });
  let surface = makeSurface();
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    const gate = surface.releases()!.gate!;
    assert.deepEqual(gate.escalations, [{ beforeMs: 20_000 }, { beforeMs: 5_000 }]);
    const pending = gate.approvals[0]!;
    assert.equal(pending.requestedAt, 1_000);
    assert.equal(pending.expiresAt, 61_000);
    assert.equal(pending.escalatedLevel, undefined);
    assert.equal(pending.escalatedAt, undefined);

    clock = 40_999;
    assert.equal(await surface.escalateReleaseGate(), 0);
    clock = 41_000;
    assert.equal(await surface.escalateReleaseGate(), 1);
    assert.deepEqual(escalations, [
      {
        approvalId: pending.id,
        slotId: 'ai',
        action: 'updated',
        toVersion: '2.0.0',
        requestedAt: 1_000,
        expiresAt: 61_000,
        quorum: 1,
        signoffs: 0,
        level: 1,
        escalateAt: 41_000,
        totalLevels: 2,
      },
    ]);
    assert.equal(surface.releases()!.gate!.approvals[0]?.escalatedLevel, 1);
    assert.equal(surface.releases()!.gate!.approvals[0]?.escalatedAt, 41_000);
    assert.equal(await surface.escalateReleaseGate(), 0);
    assert.equal(escalations.length, 1);

    clock = 56_000;
    assert.equal(await surface.escalateReleaseGate(), 1);
    assert.equal(escalations.length, 2);
    assert.equal(escalations[1]?.level, 2);
    assert.equal(escalations[1]?.escalateAt, 56_000);
    assert.equal(surface.releases()!.gate!.approvals[0]?.escalatedLevel, 2);
    assert.equal(surface.releases()!.gate!.approvals[0]?.escalatedAt, 56_000);
    assert.equal(await surface.escalateReleaseGate(), 0);

    const persisted = JSON.parse(readFileSync(gateFile, 'utf8')) as {
      records: Array<{ escalatedLevel?: number; escalatedAt?: number }>;
    };
    assert.equal(persisted.records[0]?.escalatedLevel, 2);
    assert.equal(persisted.records[0]?.escalatedAt, 56_000);

    surface.close();
    surface = makeSurface();
    clock = 56_000;
    assert.equal(await surface.escalateReleaseGate(), 0);
    assert.equal(surface.releases()!.gate!.approvals[0]?.escalatedLevel, 2);
    assert.equal(surface.releases()!.gate!.approvals[0]?.escalatedAt, 56_000);
    clock = 61_000;
    assert.equal(await surface.escalateReleaseGate(), 0);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate escalations skip missed levels, retry failures and honor callback decisions', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-escalate-skip-'));
  const manifest = join(dir, 'releases.json');
  const events: Array<Record<string, unknown>> = [];
  let clock = 1_000;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: {
      actions: ['updated'],
      ttlMs: 60_000,
      escalations: [{ beforeMs: 20_000 }, { beforeMs: 5_000 }],
    },
    releaseGateFile: join(dir, EXTENSION_RELEASE_GATE_FILE),
    releaseGateEscalation: (event) => {
      events.push({ ...event });
    },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    const pending = surface.releases()!.gate!.approvals[0]!;
    clock = 60_999;
    assert.equal(await surface.escalateReleaseGate(), 1);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.level, 2);
    assert.equal(events[0]?.escalateAt, 56_000);
    assert.equal(events[0]?.approvalId, pending.id);
    assert.equal(surface.releases()!.gate!.approvals[0]?.escalatedLevel, 2);
    assert.equal(surface.releases()!.gate!.approvals[0]?.escalatedAt, 60_999);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }

  const retryHarness = createPorts({ timeoutMs: 0 });
  retryHarness.configured.set('ai', '1.0.0');
  retryHarness.configured.set('monitor', '1.0.0');
  const retryDir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-escalate-retry-'));
  const retryManifest = join(retryDir, 'releases.json');
  const delivered: Array<{ readonly slotId: string }> = [];
  let retryClock = 1_000;
  let aiAttempts = 0;
  const retrySurface = new ExtensionUpgradeSurface(retryHarness.ports, {
    releaseManifest: retryManifest,
    releaseGate: {
      actions: ['updated'],
      ttlMs: 60_000,
      escalations: [{ beforeMs: 20_000 }],
    },
    releaseGateFile: join(retryDir, EXTENSION_RELEASE_GATE_FILE),
    releaseGateEscalation: (event) => {
      if (event.slotId === 'ai' && aiAttempts === 0) {
        aiAttempts += 1;
        throw new Error('escalation endpoint unavailable');
      }
      delivered.push({ slotId: event.slotId });
    },
    now: () => retryClock,
  });
  try {
    writeManifest(retryManifest, {
      ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' },
      monitor: { version: '1.0.0', entry: 'monitor/1.0.0/index.js' },
    });
    await retrySurface.refreshReleases();
    writeManifest(retryManifest, {
      ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' },
      monitor: { version: '2.0.0', entry: 'monitor/2.0.0/index.js' },
    });
    await retrySurface.refreshReleases();
    assert.equal(retrySurface.releases()!.gate!.approvals.length, 2);
    retryClock = 41_000;
    assert.equal(await retrySurface.escalateReleaseGate(), 1);
    assert.deepEqual(delivered, [{ slotId: 'monitor' }]);
    let approvals = retrySurface.releases()!.gate!.approvals;
    assert.equal(approvals[0]?.escalatedLevel, undefined);
    assert.equal(approvals[1]?.escalatedLevel, 1);
    retryClock = 42_000;
    assert.equal(await retrySurface.escalateReleaseGate(), 1);
    assert.deepEqual(delivered, [{ slotId: 'monitor' }, { slotId: 'ai' }]);
    approvals = retrySurface.releases()!.gate!.approvals;
    assert.equal(approvals[0]?.escalatedLevel, 1);
    assert.equal(approvals[0]?.escalatedAt, 42_000);
    assert.equal(await retrySurface.escalateReleaseGate(), 0);
    assert.equal(aiAttempts, 1);
  } finally {
    retrySurface.close();
    rmSync(retryDir, { recursive: true, force: true });
  }

  const rejectHarness = createPorts({ timeoutMs: 0 });
  rejectHarness.configured.set('ai', '1.0.0');
  const rejectDir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-escalate-reject-'));
  const rejectManifest = join(rejectDir, 'releases.json');
  let rejectClock = 1_000;
  let rejectSurface: ExtensionUpgradeSurface | null = null;
  const rejected: string[] = [];
  rejectSurface = new ExtensionUpgradeSurface(rejectHarness.ports, {
    releaseManifest: rejectManifest,
    releaseGate: {
      actions: ['updated'],
      ttlMs: 60_000,
      escalations: [{ beforeMs: 20_000 }],
    },
    releaseGateEscalation: (event) => {
      rejected.push(event.approvalId);
      rejectSurface!.rejectReleaseGate(event.approvalId, { decidedBy: 'ops' });
    },
    now: () => rejectClock,
  });
  try {
    writeManifest(rejectManifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await rejectSurface.refreshReleases();
    writeManifest(rejectManifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await rejectSurface.refreshReleases();
    const pending = rejectSurface.releases()!.gate!.approvals[0]!;
    rejectClock = 41_000;
    assert.equal(await rejectSurface.escalateReleaseGate(), 0);
    assert.deepEqual(rejected, [pending.id]);
    assert.equal(rejectSurface.releases()!.gate!.approvals[0]?.state, 'rejected');
    assert.equal(rejectSurface.releases()!.gate!.approvals[0]?.escalatedLevel, undefined);
    assert.equal(await rejectSurface.escalateReleaseGate(), 0);
    assert.deepEqual(rejected, [pending.id]);
  } finally {
    rejectSurface.close();
    rmSync(rejectDir, { recursive: true, force: true });
  }
});

test('release gate escalations require a deadline, configured steps and a callback', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-escalate-requires-'));
  const manifest = join(dir, 'releases.json');
  let clock = 1_000;
  let deliveries = 0;
  const escalation = (): void => {
    deliveries += 1;
  };
  try {
    const withoutCallback = new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: manifest,
      releaseGate: {
        actions: ['updated'],
        ttlMs: 60_000,
        escalations: [{ beforeMs: 20_000 }],
      },
      now: () => clock,
    });
    try {
      writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
      await withoutCallback.refreshReleases();
      writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
      await withoutCallback.refreshReleases();
      clock = 41_000;
      assert.equal(await withoutCallback.escalateReleaseGate(), 0);
      assert.equal(withoutCallback.releases()!.gate!.approvals[0]?.escalatedLevel, undefined);
    } finally {
      withoutCallback.close();
    }

    const withoutSteps = new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: manifest,
      releaseGate: { actions: ['updated'], ttlMs: 60_000 },
      releaseGateEscalation: escalation,
      now: () => clock,
    });
    try {
      await withoutSteps.refreshReleases();
      assert.equal(await withoutSteps.escalateReleaseGate(), 0);
      assert.deepEqual(withoutSteps.releases()!.gate!.escalations, []);
    } finally {
      withoutSteps.close();
    }

    const withoutDeadline = new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: manifest,
      releaseGate: {
        actions: ['updated'],
        escalations: [{ beforeMs: 20_000 }],
      },
      releaseGateEscalation: escalation,
      now: () => clock,
    });
    try {
      writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
      await withoutDeadline.refreshReleases();
      writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
      await withoutDeadline.refreshReleases();
      const pending = withoutDeadline.releases()!.gate!.approvals[0]!;
      assert.equal(pending.state, 'pending');
      assert.equal(pending.expiresAt, undefined);
      clock = 10_000_000;
      assert.equal(await withoutDeadline.escalateReleaseGate(), 0);
      assert.equal(withoutDeadline.releases()!.gate!.approvals[0]?.escalatedLevel, undefined);
    } finally {
      withoutDeadline.close();
    }

    const withoutGate = new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: manifest,
      releaseGateEscalation: escalation,
      now: () => clock,
    });
    try {
      assert.equal(await withoutGate.escalateReleaseGate(), 0);
    } finally {
      withoutGate.close();
    }
    assert.equal(deliveries, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate escalation options are validated and wired through the server', async () => {
  const escalation = (): void => {};
  const parsed = parseExtensionReleaseOptions({
    manifest: '/var/lib/novadb/releases.json',
    gate: { escalations: [{ beforeMs: 20_000 }] },
    escalation,
  });
  assert.deepEqual(parsed?.gate?.escalations, [{ beforeMs: 20_000 }]);
  assert.equal(parsed?.escalation, escalation);
  assert.equal(
    parseExtensionReleaseOptions({ manifest: 'releases.json', escalation: null })?.escalation,
    undefined,
  );
  assert.throws(
    () => parseExtensionReleaseOptions({ manifest: 'releases.json', escalation: 'nope' }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'extensionReleases.escalation',
  );
  const harness = createPorts();
  assert.throws(
    () =>
      new ExtensionUpgradeSurface(harness.ports, {
        releaseGateEscalation: 'nope' as unknown as () => void,
      }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'extensionUpgrades.releaseGateEscalation',
  );
  const inert = new ExtensionUpgradeSurface(harness.ports, { releaseGateEscalation: null });
  try {
    assert.equal(await inert.escalateReleaseGate(), 0);
  } finally {
    inert.close();
  }

  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-escalate-http-'));
  const manifest = join(dir, 'releases.json');
  const delivered: Array<{ readonly level: number; readonly slotId: string }> = [];
  const ts = await start({
    ports: harness.ports,
    dir,
    releases: {
      manifest,
      pollMs: 5,
      gate: {
        actions: ['updated'],
        ttlMs: 60_000,
        escalations: [{ beforeMs: 60_000 }],
      },
      escalation: (event) => {
        delivered.push({ level: event.level, slotId: event.slotId });
      },
    },
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await call(ts.base, 'POST', '/control/extensions/releases/refresh');
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    const held = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(held.outcomes[0]?.action, 'failed');
    const status = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.deepEqual(status.gate?.escalations, [{ beforeMs: 60_000 }]);
    await call(ts.base, 'POST', '/control/extensions/releases/start');
    await waitFor(() => delivered.length === 1, 2000);
    const approvals = approvalsOf(
      await call(ts.base, 'GET', '/control/extensions/releases/approvals'),
    );
    assert.equal(approvals[0]?.escalatedLevel, 1);
    assert.equal(typeof approvals[0]?.escalatedAt, 'number');
    assert.deepEqual(delivered, [{ level: 1, slotId: 'ai' }]);
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release watcher polling delivers due release escalations automatically', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-escalate-timer-'));
  const manifest = join(dir, 'releases.json');
  const escalations: Array<{ readonly approvalId: string }> = [];
  let clock = 1_000;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: {
      actions: ['updated'],
      ttlMs: 60_000,
      escalations: [{ beforeMs: 20_000 }],
    },
    releasePollMs: 5,
    releaseGateEscalation: (escalation) => {
      escalations.push({ approvalId: escalation.approvalId });
    },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    assert.equal(escalations.length, 0);
    clock = 41_000;
    await surface.startReleases();
    await waitFor(() => escalations.length === 1, 2000);
    surface.stopReleases();
    assert.equal(surface.releases()?.running, false);
    assert.equal(surface.releases()!.gate!.approvals[0]?.escalatedLevel, 1);
    assert.equal(surface.releases()!.gate!.approvals[0]?.escalatedAt, 41_000);
    assert.equal(escalations.length, 1);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent release escalation sweeps share a single delivery', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-escalate-concurrent-'));
  const manifest = join(dir, 'releases.json');
  const escalations: Array<{ readonly approvalId: string }> = [];
  const nested: number[] = [];
  let clock = 1_000;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: {
      actions: ['updated'],
      ttlMs: 60_000,
      escalations: [{ beforeMs: 20_000 }],
    },
    releaseGateEscalation: async (escalation) => {
      nested.push(await surface.escalateReleaseGate());
      await sleep(20);
      escalations.push({ approvalId: escalation.approvalId });
    },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    clock = 41_000;
    const [first, second] = await Promise.all([
      surface.escalateReleaseGate(),
      surface.escalateReleaseGate(),
    ]);
    assert.equal(first, 1);
    assert.equal(second, 1);
    assert.equal(escalations.length, 1);
    assert.deepEqual(nested, [0]);
    assert.equal(await surface.escalateReleaseGate(), 0);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate reminders and escalations retry asynchronous callback rejections', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-async-reject-'));
  const manifest = join(dir, 'releases.json');
  let clock = 1_000;
  let reminderAttempts = 0;
  let escalationAttempts = 0;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: {
      actions: ['updated'],
      ttlMs: 60_000,
      remindBeforeMs: 10_000,
      escalations: [{ beforeMs: 20_000 }],
    },
    releaseGateReminder: async () => {
      reminderAttempts += 1;
      if (reminderAttempts === 1) throw new Error('async reminder failure');
    },
    releaseGateEscalation: async () => {
      escalationAttempts += 1;
      if (escalationAttempts === 1) throw new Error('async escalation failure');
    },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    clock = 41_000;
    assert.equal(await surface.escalateReleaseGate(), 0);
    assert.equal(surface.releases()!.gate!.approvals[0]?.escalatedLevel, undefined);
    clock = 42_000;
    assert.equal(await surface.escalateReleaseGate(), 1);
    assert.equal(surface.releases()!.gate!.approvals[0]?.escalatedLevel, 1);
    assert.equal(escalationAttempts, 2);
    clock = 51_000;
    assert.equal(await surface.remindReleaseGate(), 0);
    assert.equal(surface.releases()!.gate!.approvals[0]?.remindedAt, undefined);
    clock = 52_000;
    assert.equal(await surface.remindReleaseGate(), 1);
    assert.equal(surface.releases()!.gate!.approvals[0]?.remindedAt, 52_000);
    assert.equal(reminderAttempts, 2);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate webhooks deliver once per pending approval and retry failures', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  harness.configured.set('monitor', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-webhook-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  const events: Array<Record<string, unknown>> = [];
  const nested: number[] = [];
  const attempts = new Map<string, number>();
  let clock = 1_000;
  let surface: ExtensionUpgradeSurface;
  const makeSurface = (): ExtensionUpgradeSurface =>
    new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: manifest,
      releaseGate: { actions: ['updated'], ttlMs: 60_000 },
      releaseGateFile: gateFile,
      releaseGateWebhook: (event) => {
        const attempt = (attempts.get(event.slotId) ?? 0) + 1;
        attempts.set(event.slotId, attempt);
        if (attempt === 1) {
          if (event.slotId === 'ai') return Promise.reject(new Error('async webhook failure'));
          throw new Error('sync webhook failure');
        }
        return (async () => {
          if (event.slotId === 'ai') nested.push(await surface.dispatchReleaseGateWebhooks());
          events.push({ ...event });
        })();
      },
      now: () => clock,
    });
  surface = makeSurface();
  try {
    writeManifest(manifest, {
      ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' },
      monitor: { version: '1.0.0', entry: 'monitor/1.0.0/index.js' },
    });
    await surface.refreshReleases();
    writeManifest(manifest, {
      ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' },
      monitor: { version: '2.0.0', entry: 'monitor/2.0.0/index.js' },
    });
    await surface.refreshReleases();
    const pending = surface.releases()!.gate!.approvals;
    assert.equal(pending.length, 2);
    assert.equal(pending.every((entry) => entry.webhookAt === undefined), true);
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    assert.deepEqual(events, []);
    clock = 2_000;
    const [first, second] = await Promise.all([
      surface.dispatchReleaseGateWebhooks(),
      surface.dispatchReleaseGateWebhooks(),
    ]);
    assert.equal(first, 2);
    assert.equal(second, 2);
    assert.deepEqual(nested, [0]);
    assert.deepEqual(events, [
      {
        approvalId: pending[0]!.id,
        slotId: 'ai',
        action: 'updated',
        fromVersion: '1.0.0',
        fromEntry: join(dir, 'ai/1.0.0/index.js'),
        toVersion: '2.0.0',
        toEntry: join(dir, 'ai/2.0.0/index.js'),
        requestedAt: 1_000,
        expiresAt: 61_000,
        quorum: 1,
        signoffs: 0,
      },
      {
        approvalId: pending[1]!.id,
        slotId: 'monitor',
        action: 'updated',
        fromVersion: '1.0.0',
        fromEntry: join(dir, 'monitor/1.0.0/index.js'),
        toVersion: '2.0.0',
        toEntry: join(dir, 'monitor/2.0.0/index.js'),
        requestedAt: 1_000,
        expiresAt: 61_000,
        quorum: 1,
        signoffs: 0,
      },
    ]);
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    const stored = JSON.parse(readFileSync(gateFile, 'utf8')) as {
      records: Array<{ webhookAt?: number }>;
    };
    assert.deepEqual(stored.records.map((record) => record.webhookAt), [2_000, 2_000]);
    surface.close();
    surface = makeSurface();
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    assert.equal(surface.releases()!.gate!.approvals[0]?.webhookAt, 2_000);
    assert.equal(events.length, 2);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate webhooks skip approvals decided inside the callback and need a configured gate', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-webhook-skip-'));
  const manifest = join(dir, 'releases.json');
  let clock = 1_000;
  const events: string[] = [];
  let surface: ExtensionUpgradeSurface | null = null;
  surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000 },
    releaseGateFile: join(dir, EXTENSION_RELEASE_GATE_FILE),
    releaseGateWebhook: (event) => {
      events.push(event.approvalId);
      surface!.rejectReleaseGate(event.approvalId, { decidedBy: 'ops' });
    },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    assert.equal(events.length, 1);
    const record = surface.releases()!.gate!.approvals[0]!;
    assert.equal(record.state, 'rejected');
    assert.equal(record.webhookAt, undefined);
    const plain = new ExtensionUpgradeSurface(harness.ports, { releaseManifest: manifest });
    try {
      assert.equal(await plain.dispatchReleaseGateWebhooks(), 0);
    } finally {
      plain.close();
    }
    const withoutWebhook = new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: manifest,
      releaseGate: { actions: ['updated'] },
    });
    try {
      assert.equal(await withoutWebhook.dispatchReleaseGateWebhooks(), 0);
    } finally {
      withoutWebhook.close();
    }
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate webhooks skip approvals outside their request window and report open deadlines as null', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  harness.configured.set('monitor', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-webhook-window-'));
  const manifest = join(dir, 'releases.json');
  const events: Array<{ slotId: string; expiresAt: number | null }> = [];
  let clock = 1_000;
  const open = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'] },
    releaseGateFile: join(dir, EXTENSION_RELEASE_GATE_FILE),
    releaseGateWebhook: (event) => {
      events.push({ slotId: event.slotId, expiresAt: event.expiresAt });
    },
    now: () => clock,
  });
  try {
    writeManifest(manifest, {
      ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' },
      monitor: { version: '1.0.0', entry: 'monitor/1.0.0/index.js' },
    });
    await open.refreshReleases();
    writeManifest(manifest, {
      ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' },
      monitor: { version: '2.0.0', entry: 'monitor/2.0.0/index.js' },
    });
    await open.refreshReleases();
    clock = 500;
    assert.equal(await open.dispatchReleaseGateWebhooks(), 0);
    clock = 1_000;
    assert.equal(await open.dispatchReleaseGateWebhooks(), 2);
    assert.deepEqual(events, [
      { slotId: 'ai', expiresAt: null },
      { slotId: 'monitor', expiresAt: null },
    ]);
  } finally {
    open.close();
    rmSync(dir, { recursive: true, force: true });
  }
  const ttlDir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-webhook-ttl-'));
  const ttlManifest = join(ttlDir, 'releases.json');
  const ttlEvents: string[] = [];
  const ttl = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: ttlManifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000 },
    releaseGateFile: join(ttlDir, EXTENSION_RELEASE_GATE_FILE),
    releaseGateWebhook: (event) => {
      ttlEvents.push(event.approvalId);
    },
    now: () => clock,
  });
  try {
    writeManifest(ttlManifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await ttl.refreshReleases();
    writeManifest(ttlManifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await ttl.refreshReleases();
    clock = 60_999;
    assert.equal(await ttl.dispatchReleaseGateWebhooks(), 1);
    assert.equal(ttlEvents.length, 1);
    assert.equal(ttl.releases()!.gate!.approvals[0]?.webhookAt, 60_999);
  } finally {
    ttl.close();
    rmSync(ttlDir, { recursive: true, force: true });
  }
  const expiredDir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-webhook-expired-'));
  const expiredManifest = join(expiredDir, 'releases.json');
  const expiredEvents: string[] = [];
  clock = 1_000;
  const expired = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: expiredManifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000 },
    releaseGateFile: join(expiredDir, EXTENSION_RELEASE_GATE_FILE),
    releaseGateWebhook: (event) => {
      expiredEvents.push(event.approvalId);
    },
    now: () => clock,
  });
  try {
    writeManifest(expiredManifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await expired.refreshReleases();
    writeManifest(expiredManifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await expired.refreshReleases();
    clock = 61_000;
    assert.equal(await expired.dispatchReleaseGateWebhooks(), 0);
    assert.deepEqual(expiredEvents, []);
    assert.equal(expired.releases()!.gate!.approvals[0]?.webhookAt, undefined);
  } finally {
    expired.close();
    rmSync(expiredDir, { recursive: true, force: true });
  }
});

test('release gate callbacks deduplicate concurrent deliveries of one callback id', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-callback-dedupe-'));
  const manifest = join(dir, 'releases.json');
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000 },
    releaseGateFile: join(dir, EXTENSION_RELEASE_GATE_FILE),
    releaseGateCallbackToken: 'dedupe-secret',
    now: () => 1_000,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    const pending = surface.releases()!.gate!.approvals[0]!;
    const body = { callbackId: 'cb-dup', decision: 'approve', decidedBy: 'ext@corp' };
    const [first, second] = await Promise.all([
      surface.callbackReleaseGate(pending.id, body, 'dedupe-secret'),
      surface.callbackReleaseGate(pending.id, body, 'dedupe-secret'),
    ]);
    assert.equal(first.replayed, false);
    assert.equal(second.replayed, true);
    assert.deepEqual(second.receipt, first.receipt);
    assert.equal(first.approval.signoffs.length, 1);
    assert.equal(first.approval.callbackReceipts?.length, 1);
    assert.equal(second.approval.callbackReceipts?.length, 1);
    assert.equal(first.approval.state, 'applied');
    const stored = JSON.parse(readFileSync(join(dir, EXTENSION_RELEASE_GATE_FILE), 'utf8')) as {
      records: Array<{ callbackReceipts?: Array<{ callbackId: string }> }>;
    };
    assert.deepEqual(
      stored.records[0]?.callbackReceipts?.map((receipt) => receipt.callbackId),
      ['cb-dup'],
    );
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate callbacks authenticate, apply decisions and answer receipt replays', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  harness.configured.set('monitor', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-callback-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  const clock = 1_000;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000 },
    releaseGateFile: gateFile,
    releaseGateCallbackToken: 'gate-secret',
    now: () => clock,
  });
  try {
    writeManifest(manifest, {
      ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' },
      monitor: { version: '1.0.0', entry: 'monitor/1.0.0/index.js' },
    });
    await surface.refreshReleases();
    writeManifest(manifest, {
      ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' },
      monitor: { version: '2.0.0', entry: 'monitor/2.0.0/index.js' },
    });
    await surface.refreshReleases();
    const [aiPending, monitorPending] = surface.releases()!.gate!.approvals;
    const expectNovaError = (code: string) => (error: unknown) =>
      error instanceof NovaError && error.code === code;
    await assert.rejects(
      surface.callbackReleaseGate(
        aiPending!.id,
        { callbackId: 'cb-1', decision: 'approve' },
        null,
      ),
      expectNovaError('E_UNAUTHORIZED'),
    );
    await assert.rejects(
      surface.callbackReleaseGate(
        aiPending!.id,
        { callbackId: 'cb-1', decision: 'approve' },
        '',
      ),
      expectNovaError('E_UNAUTHORIZED'),
    );
    await assert.rejects(
      surface.callbackReleaseGate(
        aiPending!.id,
        { callbackId: 'cb-1', decision: 'approve' },
        'wrong-secret',
      ),
      expectNovaError('E_UNAUTHORIZED'),
    );
    await assert.rejects(
      surface.callbackReleaseGate(
        aiPending!.id,
        { callbackId: 'cb-1', decision: 'allow' },
        'gate-secret',
      ),
      expectNovaError('E_VALIDATION_FAILED'),
    );
    await assert.rejects(
      surface.callbackReleaseGate(
        'missing-approval',
        { callbackId: 'cb-1', decision: 'approve' },
        'gate-secret',
      ),
      expectNovaError('E_NOT_FOUND'),
    );
    const approved = await surface.callbackReleaseGate(
      aiPending!.id,
      { callbackId: 'cb-ai', decision: 'approve', decidedBy: 'ext@corp', reason: 'external ok' },
      'gate-secret',
    );
    assert.equal(approved.replayed, false);
    assert.deepEqual(approved.receipt, {
      callbackId: 'cb-ai',
      decision: 'approve',
      receivedAt: 1_000,
      decidedBy: 'ext@corp',
      reason: 'external ok',
    });
    assert.equal(approved.approval.state, 'applied');
    assert.deepEqual(approved.approval.callbackReceipts, [approved.receipt]);
    const replay = await surface.callbackReleaseGate(
      aiPending!.id,
      { callbackId: 'cb-ai', decision: 'approve', decidedBy: 'ext@corp', reason: 'external ok' },
      'gate-secret',
    );
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.receipt, approved.receipt);
    assert.equal(replay.approval.signoffs.length, 1);
    assert.equal(replay.approval.state, 'applied');
    await assert.rejects(
      surface.callbackReleaseGate(
        aiPending!.id,
        { callbackId: 'cb-other', decision: 'reject' },
        'gate-secret',
      ),
      expectNovaError('E_EXTENSION_APPROVAL_STATE'),
    );
    const rejected = await surface.callbackReleaseGate(
      monitorPending!.id,
      { callbackId: 'cb-mon', decision: 'reject', reason: 'no' },
      'gate-secret',
    );
    assert.equal(rejected.replayed, false);
    assert.equal(rejected.approval.state, 'rejected');
    assert.deepEqual(rejected.approval.callbackReceipts, [
      { callbackId: 'cb-mon', decision: 'reject', receivedAt: 1_000, reason: 'no' },
    ]);
    const rejectedReplay = await surface.callbackReleaseGate(
      monitorPending!.id,
      { callbackId: 'cb-mon', decision: 'reject' },
      'gate-secret',
    );
    assert.equal(rejectedReplay.replayed, true);
    assert.deepEqual(rejectedReplay.receipt, rejected.receipt);
    const stored = JSON.parse(readFileSync(gateFile, 'utf8')) as {
      records: readonly ReleaseGateApprovalRecord[];
    };
    assert.deepEqual(stored.records[0]?.callbackReceipts, [approved.receipt]);
    assert.deepEqual(stored.records[1]?.callbackReceipts, rejected.approval.callbackReceipts);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
  const noTokenDir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-callback-nokey-'));
  const noTokenSurface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: join(noTokenDir, 'releases.json'),
    releaseGate: { actions: ['updated'] },
  });
  try {
    await assert.rejects(
      noTokenSurface.callbackReleaseGate(
        'any-id',
        { callbackId: 'cb', decision: 'approve' },
        'token',
      ),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_RELEASE_CALLBACK_UNAVAILABLE',
    );
  } finally {
    noTokenSurface.close();
    rmSync(noTokenDir, { recursive: true, force: true });
  }
});

test('release gate callbacks keep partial quorum receipts and refuse expired approvals', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-callback-quorum-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  let clock = 1_000;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000, quorum: 2 },
    releaseGateFile: gateFile,
    releaseGateCallbackToken: 'quorum-secret',
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    const pending = surface.releases()!.gate!.approvals[0]!;
    const first = await surface.callbackReleaseGate(
      pending.id,
      { callbackId: 'cb-alice', decision: 'approve', decidedBy: 'alice' },
      'quorum-secret',
    );
    assert.equal(first.replayed, false);
    assert.equal(first.approval.state, 'pending');
    assert.equal(first.approval.signoffs.length, 1);
    assert.equal(first.approval.callbackReceipts?.length, 1);
    const firstReplay = await surface.callbackReleaseGate(
      pending.id,
      { callbackId: 'cb-alice', decision: 'approve', decidedBy: 'alice' },
      'quorum-secret',
    );
    assert.equal(firstReplay.replayed, true);
    assert.equal(firstReplay.approval.signoffs.length, 1);
    assert.equal(firstReplay.approval.callbackReceipts?.length, 1);
    const second = await surface.callbackReleaseGate(
      pending.id,
      { callbackId: 'cb-bob', decision: 'approve', decidedBy: 'bob' },
      'quorum-secret',
    );
    assert.equal(second.replayed, false);
    assert.equal(second.approval.state, 'applied');
    assert.equal(second.approval.signoffs.length, 2);
    assert.deepEqual(
      second.approval.callbackReceipts?.map((receipt) => receipt.callbackId),
      ['cb-alice', 'cb-bob'],
    );
    writeManifest(manifest, { ai: { version: '3.0.0', entry: 'ai/3.0.0/index.js' } });
    clock = 61_000;
    await surface.refreshReleases();
    clock = 121_000;
    const expiredId = surface.releases()!.gate!.approvals[1]!.id;
    await assert.rejects(
      surface.callbackReleaseGate(
        expiredId,
        { callbackId: 'cb-expired', decision: 'approve', decidedBy: 'carol' },
        'quorum-secret',
      ),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_EXTENSION_RELEASE_APPROVAL_EXPIRED',
    );
    const expired = surface.releases()!.gate!.approvals[1]!;
    assert.equal(expired.state, 'expired');
    assert.equal(expired.callbackReceipts, undefined);
    await assert.rejects(
      surface.callbackReleaseGate(
        expiredId,
        { callbackId: 'cb-expired', decision: 'approve', decidedBy: 'carol' },
        'quorum-secret',
      ),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_EXTENSION_APPROVAL_STATE',
    );
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate webhook and callback options validate and wire through the server', async () => {
  const webhook = (): void => {};
  const parsed = parseExtensionReleaseOptions({
    manifest: '/var/lib/novadb/releases.json',
    webhook,
    callbackToken: 'http-secret',
  });
  assert.equal(parsed?.webhook, webhook);
  assert.equal(parsed?.callbackToken, 'http-secret');
  assert.equal(
    parseExtensionReleaseOptions({ manifest: 'releases.json', webhook: null })?.webhook,
    undefined,
  );
  assert.equal(
    parseExtensionReleaseOptions({ manifest: 'releases.json', callbackToken: null })?.callbackToken,
    undefined,
  );
  assert.throws(
    () => parseExtensionReleaseOptions({ manifest: 'releases.json', webhook: 'nope' }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'extensionReleases.webhook',
  );
  assert.throws(
    () => parseExtensionReleaseOptions({ manifest: 'releases.json', callbackToken: '' }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'extensionReleases.callbackToken',
  );
  assert.throws(
    () => parseExtensionReleaseOptions({ manifest: 'releases.json', callbackToken: 5 }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'extensionReleases.callbackToken',
  );
  assert.throws(
    () =>
      parseExtensionReleaseOptions({
        manifest: 'releases.json',
        callbackToken: 'x'.repeat(257),
      }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'extensionReleases.callbackToken',
  );
  const harness = createPorts();
  assert.throws(
    () =>
      new ExtensionUpgradeSurface(harness.ports, {
        releaseGateWebhook: 'nope' as unknown as () => void,
      }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'extensionUpgrades.releaseGateWebhook',
  );
  assert.throws(
    () =>
      new ExtensionUpgradeSurface(harness.ports, {
        releaseGateCallbackToken: '',
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'extensionUpgrades.releaseGateCallbackToken',
  );
  const inert = new ExtensionUpgradeSurface(harness.ports, {
    releaseGateWebhook: null,
    releaseGateCallbackToken: null,
  });
  try {
    assert.equal(await inert.dispatchReleaseGateWebhooks(), 0);
  } finally {
    inert.close();
  }

  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-webhook-http-'));
  const manifest = join(dir, 'releases.json');
  const delivered: Array<{ readonly slotId: string }> = [];
  const ts = await start({
    ports: harness.ports,
    dir,
    releases: {
      manifest,
      pollMs: 5,
      gate: { actions: ['updated'], ttlMs: 60_000 },
      webhook: (event) => {
        delivered.push({ slotId: event.slotId });
      },
      callbackToken: 'http-secret',
    },
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await call(ts.base, 'POST', '/control/extensions/releases/refresh');
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    const held = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(held.outcomes[0]?.action, 'failed');
    await call(ts.base, 'POST', '/control/extensions/releases/start');
    await waitFor(() => delivered.length === 1, 2000);
    const approvals = approvalsOf(
      await call(ts.base, 'GET', '/control/extensions/releases/approvals'),
    );
    const pending = approvals[0]!;
    assert.equal(typeof pending.webhookAt, 'number');
    assert.equal(pending.callbackReceipts, undefined);
    const missingToken = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${pending.id}/callback`,
      { callbackId: 'http-cb-1', decision: 'approve' },
    );
    assertProblem(missingToken, 401, 'E_UNAUTHORIZED');
    const wrongToken = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${pending.id}/callback`,
      { callbackId: 'http-cb-1', decision: 'approve' },
      { 'x-novadb-callback-token': 'wrong' },
    );
    assertProblem(wrongToken, 401, 'E_UNAUTHORIZED');
    const badBody = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${pending.id}/callback`,
      { callbackId: '', decision: 'approve' },
      { 'x-novadb-callback-token': 'http-secret' },
    );
    assertProblem(badBody, 400, 'E_VALIDATION_FAILED');
    const unknown = await call(
      ts.base,
      'POST',
      '/control/extensions/releases/approvals/missing-id/callback',
      { callbackId: 'http-cb-missing', decision: 'approve' },
      { 'x-novadb-callback-token': 'http-secret' },
    );
    assertProblem(unknown, 404, 'E_NOT_FOUND');
    const callbackBody = {
      callbackId: 'http-cb-1',
      decision: 'approve',
      decidedBy: 'external-ops',
      reason: 'ticket CHG-1',
    };
    const approved = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${pending.id}/callback`,
      callbackBody,
      { 'x-novadb-callback-token': 'http-secret' },
    );
    const results = resultsOf(approved);
    assert.equal(results['replayed'], false);
    const receipt = results['receipt'] as Record<string, unknown>;
    assert.equal(receipt['callbackId'], 'http-cb-1');
    assert.equal(receipt['decision'], 'approve');
    assert.equal(receipt['decidedBy'], 'external-ops');
    assert.equal(receipt['reason'], 'ticket CHG-1');
    assert.equal(typeof receipt['receivedAt'], 'number');
    assert.equal(approvalOf(approved).state, 'applied');
    const replayed = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${pending.id}/callback`,
      callbackBody,
      { 'x-novadb-callback-token': 'http-secret' },
    );
    assert.equal(resultsOf(replayed)['replayed'], true);
    const conflicting = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${pending.id}/callback`,
      { callbackId: 'http-cb-2', decision: 'reject' },
      { 'x-novadb-callback-token': 'http-secret' },
    );
    assertProblem(conflicting, 409, 'E_EXTENSION_APPROVAL_STATE');
    await call(ts.base, 'POST', '/control/extensions/releases/stop');
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }

  const noTokenDir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-callback-http-nokey-'));
  const noTokenTs = await start({
    ports: harness.ports,
    dir: noTokenDir,
    releases: {
      manifest: join(noTokenDir, 'releases.json'),
      gate: { actions: ['updated'] },
    },
  });
  try {
    const unavailable = await call(
      noTokenTs.base,
      'POST',
      '/control/extensions/releases/approvals/any-id/callback',
      { callbackId: 'http-cb', decision: 'approve' },
    );
    assertProblem(unavailable, 503, 'E_EXTENSION_RELEASE_CALLBACK_UNAVAILABLE');
  } finally {
    await noTokenTs.close();
    rmSync(noTokenDir, { recursive: true, force: true });
  }
});

test('release gate entry path rules scope approval by target and previous entry', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  harness.configured.set('monitor', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-paths-'));
  const manifest = join(dir, 'releases.json');
  const ts = await start({
    ports: harness.ports,
    dir,
    releases: {
      manifest,
      gate: {
        actions: ['removed'],
        rules: [
          { entryPatterns: ['**/ai/2.*/index.js'], quorum: 2 },
          { fromEntryPatterns: ['**/legacy/**'], quorum: 3 },
        ],
      },
    },
  });
  try {
    writeManifest(manifest, {
      ai: { version: '1.0.0', entry: 'legacy/ai/1.0.0/index.js' },
      monitor: { version: '1.0.0', entry: 'monitor/1.0.0/index.js' },
    });
    const baseline = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.deepEqual(
      baseline.outcomes.map((outcome) => [outcome.slotId, outcome.action]),
      [
        ['ai', 'upgraded'],
        ['monitor', 'upgraded'],
      ],
    );
    writeManifest(manifest, {
      ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' },
      monitor: { version: '2.0.0', entry: 'monitor/2.0.0/index.js' },
    });
    const held = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.deepEqual(
      held.outcomes.map((outcome) => [outcome.slotId, outcome.action]),
      [
        ['ai', 'failed'],
        ['monitor', 'upgraded'],
      ],
    );
    assert.match(held.outcomes[0]?.reason ?? '', /requires approval/);
    const status = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.deepEqual(status.gate?.rules, [
      {
        actions: ['added', 'removed', 'updated'],
        slots: [],
        entryPatterns: ['**/ai/2.*/index.js'],
        quorum: 2,
      },
      {
        actions: ['added', 'removed', 'updated'],
        slots: [],
        fromEntryPatterns: ['**/legacy/**'],
        quorum: 3,
      },
    ]);
    const pending = approvalsOf(await call(ts.base, 'GET', '/control/extensions/releases/approvals'));
    assert.deepEqual(
      pending.map((approval) => [
        approval.slotId,
        approval.state,
        approval.quorum,
        approval.fromEntry,
        approval.toEntry,
      ]),
      [
        [
          'ai',
          'pending',
          3,
          join(dir, 'legacy/ai/1.0.0/index.js'),
          join(dir, 'ai/2.0.0/index.js'),
        ],
      ],
    );
    for (const decidedBy of ['sre', 'ops']) {
      const signed = approvalOf(
        await call(ts.base, 'POST', `/control/extensions/releases/approvals/${pending[0]!.id}/approve`, {
          decidedBy,
        }),
      );
      assert.equal(signed.state, 'pending');
      assert.equal(signed.quorum, 3);
    }
    const applied = approvalOf(
      await call(ts.base, 'POST', `/control/extensions/releases/approvals/${pending[0]!.id}/approve`, {
        decidedBy: 'lead',
      }),
    );
    assert.equal(applied.state, 'applied');
    assert.equal(leaseOf(await call(ts.base, 'GET', '/control/extensions/ai/lease'))['active'], '2.0.0');
    assert.equal(
      leaseOf(await call(ts.base, 'GET', '/control/extensions/monitor/lease'))['active'],
      '2.0.0',
    );

    writeManifest(manifest, {
      ai: { version: '3.0.0', entry: 'ai/3.0.0/index.js' },
      monitor: { version: '3.0.0', entry: 'monitor/3.0.0/index.js' },
    });
    const ungated = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.deepEqual(
      ungated.outcomes.map((outcome) => [outcome.slotId, outcome.action]),
      [
        ['ai', 'upgraded'],
        ['monitor', 'upgraded'],
      ],
    );
    assert.equal(
      approvalsOf(await call(ts.base, 'GET', '/control/extensions/releases/approvals')).length,
      1,
    );
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate condition rules gate only matching changes end to end', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  harness.configured.set('monitor', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-condition-'));
  const manifest = join(dir, 'releases.json');
  const ts = await start({
    ports: harness.ports,
    dir,
    releases: {
      manifest,
      gate: {
        actions: ['removed'],
        rules: [
          {
            condition: 'slot == "ai" && majorDelta >= 1 && fromEntry.contains("/legacy/")',
            quorum: 2,
          },
        ],
      },
    },
  });
  try {
    writeManifest(manifest, {
      ai: { version: '1.0.0', entry: 'legacy/ai/1.0.0/index.js' },
      monitor: { version: '1.0.0', entry: 'monitor/1.0.0/index.js' },
    });
    const baseline = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.deepEqual(
      baseline.outcomes.map((outcome) => [outcome.slotId, outcome.action]),
      [
        ['ai', 'upgraded'],
        ['monitor', 'upgraded'],
      ],
    );
    writeManifest(manifest, {
      ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' },
      monitor: { version: '2.0.0', entry: 'monitor/2.0.0/index.js' },
    });
    const held = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.deepEqual(
      held.outcomes.map((outcome) => [outcome.slotId, outcome.action]),
      [
        ['ai', 'failed'],
        ['monitor', 'upgraded'],
      ],
    );
    assert.match(held.outcomes[0]?.reason ?? '', /requires approval/);
    const status = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.deepEqual(status.gate?.rules, [
      {
        actions: ['added', 'removed', 'updated'],
        slots: [],
        condition: 'slot == "ai" && majorDelta >= 1 && fromEntry.contains("/legacy/")',
        quorum: 2,
      },
    ]);
    const pending = approvalsOf(await call(ts.base, 'GET', '/control/extensions/releases/approvals'));
    assert.deepEqual(
      pending.map((approval) => [approval.slotId, approval.state, approval.quorum]),
      [['ai', 'pending', 2]],
    );
    const first = approvalOf(
      await call(ts.base, 'POST', `/control/extensions/releases/approvals/${pending[0]!.id}/approve`, {
        decidedBy: 'sre',
      }),
    );
    assert.equal(first.state, 'pending');
    const applied = approvalOf(
      await call(ts.base, 'POST', `/control/extensions/releases/approvals/${pending[0]!.id}/approve`, {
        decidedBy: 'ops',
      }),
    );
    assert.equal(applied.state, 'applied');
    assert.equal(leaseOf(await call(ts.base, 'GET', '/control/extensions/ai/lease'))['active'], '2.0.0');
    assert.equal(
      leaseOf(await call(ts.base, 'GET', '/control/extensions/monitor/lease'))['active'],
      '2.0.0',
    );

    writeManifest(manifest, {
      ai: { version: '3.0.0', entry: 'ai/3.0.0/index.js' },
      monitor: { version: '3.0.0', entry: 'monitor/3.0.0/index.js' },
    });
    const ungated = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.deepEqual(
      ungated.outcomes.map((outcome) => [outcome.slotId, outcome.action]),
      [
        ['ai', 'upgraded'],
        ['monitor', 'upgraded'],
      ],
    );
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release history store update shares checkpoints under a lock and validates digests', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-histupdate-'));
  try {
    const file = join(dir, 'history.json');
    for (const options of [
      { file, lockTimeoutMs: 0 },
      { file, lockTimeoutMs: 60_001 },
      { file, lockStaleMs: 0 },
      { file, lockStaleMs: 600_001 },
      { file, lockStaleMs: '10' },
    ]) {
      assert.throws(
        () => new ExtensionReleaseHistoryStore(options as unknown as { file: string }),
        (error: unknown) => error instanceof ConfigError,
      );
    }
    const store = new ExtensionReleaseHistoryStore({ file, lockTimeoutMs: 20, lockStaleMs: 1_000 });
    const slots = [{ slotId: 'ai', version: '1.0.0', entry: '/srv/ai.js' }];
    const digest = 'a'.repeat(64);
    assert.equal(
      store.update('/m.json', () => ({ declarations: null, result: 'skip' })),
      'skip',
    );
    assert.equal(
      store.update('/m.json', (entries) => ({
        declarations: entries.length === 0 ? [{ acceptedAt: 10, slots, textDigest: digest }] : entries,
        result: entries.length,
      })),
      0,
    );
    const stored = store.read('/m.json');
    assert.deepEqual(stored, [{ acceptedAt: 10, slots, textDigest: digest }]);
    assert.equal(
      store.update('/m.json', (entries) => ({
        declarations: [...entries, { acceptedAt: 20, slots }],
        result: entries.length,
      })),
      1,
    );
    assert.deepEqual(store.read('/m.json').map((entry) => entry.acceptedAt), [10, 20]);
    assert.equal(existsSync(`${file}.lock`), false);

    for (const textDigest of ['', 5, 'x'.repeat(65)]) {
      writeFileSync(
        file,
        JSON.stringify({
          schema: EXTENSION_RELEASE_HISTORY_SCHEMA,
          manifest: '/m.json',
          declarations: [
            { acceptedAt: 1, slots, textDigest },
            { acceptedAt: 2, slots, textDigest: 'b'.repeat(64) },
          ],
        }),
        'utf8',
      );
      assert.deepEqual(store.read('/m.json'), [
        { acceptedAt: 2, slots, textDigest: 'b'.repeat(64) },
      ]);
    }

    writeFileSync(`${file}.lock`, '123\n', { mode: 0o600 });
    assert.throws(
      () => store.update('/m.json', (entries) => ({ declarations: entries, result: null })),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_EXTENSION_RELEASE_STORE_FAILED',
    );
    rmSync(`${file}.lock`, { force: true });

    const targetDirectory = join(dir, 'target-dir');
    mkdirSync(targetDirectory);
    const unwritable = new ExtensionReleaseHistoryStore({ file: targetDirectory });
    assert.throws(
      () =>
        unwritable.update('/m.json', (entries) => ({
          declarations: [...entries, { acceptedAt: 30, slots }],
          result: null,
        })),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_EXTENSION_RELEASE_STORE_FAILED',
    );
    assert.equal(existsSync(`${targetDirectory}.lock`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('two nodes share release approvals and declaration history through one checkpoint pair', async () => {
  const harnessA = createPorts({ timeoutMs: 0 });
  const harnessB = createPorts({ timeoutMs: 0 });
  for (const harness of [harnessA, harnessB]) {
    harness.configured.set('ai', '1.0.0');
  }
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-shared-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  const historyFile = join(dir, EXTENSION_RELEASE_HISTORY_FILE);
  let clock = 1_000;
  const make = (ports: ExtensionUpgradePorts): ExtensionUpgradeSurface =>
    new ExtensionUpgradeSurface(ports, {
      releaseManifest: manifest,
      releaseGate: { actions: ['updated'], quorum: 2 },
      releaseGateFile: gateFile,
      releaseHistoryFile: historyFile,
      now: () => clock,
    });
  const nodeA = make(harnessA.ports);
  const nodeB = make(harnessB.ports);
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await nodeA.refreshReleases();
    const first = nodeA.releases()!;
    assert.equal(first.history.length, 1);
    assert.equal(first.history[0]!.acceptedAt, 1_000);

    // Node B sees the accepted declaration through the shared history before
    // it reads the manifest itself, then reuses the entry when it refreshes.
    const syncedB = nodeB.releases()!;
    assert.equal(syncedB.history.length, 1);
    assert.equal(syncedB.history[0]!.acceptedAt, 1_000);
    await nodeB.refreshReleases();
    const shared = nodeB.releases()!;
    assert.equal(shared.history.length, 1);
    assert.equal(shared.history[0]!.acceptedAt, 1_000);

    // A later declaration accepted on node A opens a pending approval that
    // node B sees through the shared gate ledger and declaration history.
    clock = 2_000;
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    const held = await nodeA.refreshReleases();
    assert.equal(held?.outcomes[0]?.action, 'failed');
    const observedB = nodeB.releases()!;
    assert.equal(observedB.history.length, 2);
    assert.equal(observedB.history[0]!.acceptedAt, 2_000);
    assert.equal(observedB.diff?.changed, true);
    assert.deepEqual(observedB.diff?.updated.map((entry) => entry.toVersion), ['2.0.0']);
    const pending = observedB.gate!.approvals[0]!;
    assert.equal(pending.state, 'pending');
    assert.equal(pending.quorum, 2);

    // Each node contributes one sign-off; the quorum applies the upgrade once
    // and the other node observes the applied record.
    clock = 2_500;
    const firstSign = await nodeB.approveReleaseGate(pending.id, { decidedBy: 'sre' });
    assert.equal(firstSign.state, 'pending');
    assert.equal(firstSign.signoffs.length, 1);
    const secondSign = await nodeA.approveReleaseGate(pending.id, { decidedBy: 'ops' });
    assert.equal(secondSign.state, 'applied');
    assert.equal(secondSign.signoffs.length, 2);
    assert.equal(harnessA.loads.at(-1)?.version, '2.0.0');
    assert.equal(nodeB.releases()!.gate!.approvals.at(-1)!.state, 'applied');
    // Replaying the same actor on the other node is refused against the
    // shared record.
    await assert.rejects(
      () => nodeB.approveReleaseGate(pending.id, { decidedBy: 'sre' }),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_EXTENSION_APPROVAL_STATE',
    );

    // A declaration accepted on node B updates node A's status and diff.
    clock = 3_000;
    writeManifest(manifest, { ai: { version: '3.0.0', entry: 'ai/3.0.0/index.js' } });
    await nodeB.refreshReleases();
    const observedA = nodeA.releases()!;
    assert.equal(observedA.history[0]!.acceptedAt, 3_000);
    assert.deepEqual(observedA.diff?.updated.map((entry) => entry.toVersion), ['3.0.0']);
    const third = observedA.gate!.approvals.at(-1)!;
    assert.equal(third.state, 'pending');
    const rejected = nodeA.rejectReleaseGate(third.id, { decidedBy: 'ops', reason: 'hold' });
    assert.equal(rejected.state, 'rejected');
    assert.equal(nodeB.releases()!.gate!.approvals.at(-1)!.state, 'rejected');

    // Legacy checkpoints without a text digest are reconciled only on a fresh
    // observation; rewriting the manifest afterwards records a new declaration.
    writeFileSync(
      historyFile,
      JSON.stringify({
        schema: EXTENSION_RELEASE_HISTORY_SCHEMA,
        manifest,
        declarations: [
          {
            acceptedAt: 4_000,
            slots: [{ slotId: 'ai', version: '4.0.0', entry: join(dir, 'ai/4.0.0/index.js') }],
          },
        ],
      }),
      'utf8',
    );
    const legacyHarness = createPorts({ timeoutMs: 0 });
    legacyHarness.configured.set('ai', '1.0.0');
    const legacy = new ExtensionUpgradeSurface(legacyHarness.ports, {
      releaseManifest: manifest,
      releaseGate: { actions: ['updated'], quorum: 2 },
      releaseGateFile: join(dir, 'legacy-gate.json'),
      releaseHistoryFile: historyFile,
      now: () => 4_500,
    });
    try {
      writeManifest(manifest, { ai: { version: '4.0.0', entry: 'ai/4.0.0/index.js' } });
      await legacy.refreshReleases();
      const reconciled = legacy.releases()!;
      assert.equal(reconciled.diff?.acceptedAt, 4_000);
      assert.equal(reconciled.diff?.changed, true);
      assert.deepEqual(
        reconciled.diff?.added.map((entry) => entry.version),
        ['4.0.0'],
      );
      assert.equal(reconciled.history.length, 1);
      writeFileSync(
        manifest,
        JSON.stringify(
          { slots: { ai: { version: '4.0.0', entry: 'ai/4.0.0/index.js' } } },
          null,
          2,
        ),
      );
      await legacy.refreshReleases();
      const rewritten = legacy.releases()!;
      assert.ok(rewritten.history.length >= 2);
      assert.equal(rewritten.diff?.changed, false);
      assert.equal(rewritten.diff?.unchanged, 1);
    } finally {
      legacy.close();
    }
  } finally {
    nodeA.close();
    nodeB.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


test('release gate completion tolerates a shared record pruned during apply', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-pruned-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  const ports: ExtensionUpgradePorts = {
    ...harness.ports,
    load: async (slotId, version, loadOptions) => {
      await harness.ports.load(slotId, version, loadOptions);
      if (version === '2.0.0') {
        writeFileSync(
          gateFile,
          JSON.stringify({ schema: EXTENSION_RELEASE_GATE_SCHEMA, manifest, records: [] }),
          { mode: 0o600 },
        );
      }
    },
  };
  const surface = new ExtensionUpgradeSurface(ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], quorum: 1 },
    releaseGateFile: gateFile,
    now: () => 1_000,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    const pending = surface.releases()!.gate!.approvals[0]!;
    assert.equal(pending.state, 'pending');
    const approved = await surface.approveReleaseGate(pending.id, { decidedBy: 'ops' });
    // Another node pruned the record while the upgrade ran: completion keeps
    // the approved view instead of failing on the missing row.
    assert.equal(approved.state, 'approved');
    assert.equal(harness.loads.at(-1)?.version, '2.0.0');
    assert.deepEqual(surface.releases()!.gate!.approvals, []);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


test('release option parser round-trips rule-scoped freeze windows', () => {
  const parsed = parseExtensionReleaseOptions({
    manifest: '/m.json',
    gate: {
      rules: [
        {
          actions: ['updated'],
          slots: ['ai'],
          freezeWindows: [
            { days: [1, 3], startMinute: 30, endMinute: 90, slots: ['ai'], timezone: 'Europe/Berlin' },
            { startAt: 10, endAt: 20, slots: ['ai'] },
            { startAt: 5, endAt: 7 },
          ],
        },
      ],
    },
  });
  assert.deepEqual(parsed?.gate?.rules, [
    {
      actions: ['updated'],
      slots: ['ai'],
      freezeWindows: [
        { days: [1, 3], startMinute: 30, endMinute: 90, slots: ['ai'], timezone: 'Europe/Berlin' },
        { startAt: 10, endAt: 20, slots: ['ai'] },
        { startAt: 5, endAt: 7 },
      ],
      quorum: 1,
    },
  ]);
});

test('release sweeps skip records pruned by another node during the callback', async () => {
  for (const kind of ['reminder', 'escalation', 'webhook'] as const) {
    const harness = createPorts({ timeoutMs: 0 });
    harness.configured.set('ai', '1.0.0');
    const dir = mkdtempSync(join(tmpdir(), `novadb-extrel-prune-${kind}-`));
    const manifest = join(dir, 'releases.json');
    const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
    let clock = 1_000;
    const prune = (): void => {
      writeFileSync(
        gateFile,
        JSON.stringify({ schema: EXTENSION_RELEASE_GATE_SCHEMA, manifest, records: [] }),
        { mode: 0o600 },
      );
    };
    const surface = new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: manifest,
      releaseGate: {
        actions: ['updated'],
        ttlMs: 30_000,
        remindBeforeMs: 10_000,
        escalations: [{ beforeMs: 15_000 }],
      },
      releaseGateFile: gateFile,
      ...(kind === 'reminder' ? { releaseGateReminder: prune } : {}),
      ...(kind === 'escalation' ? { releaseGateEscalation: prune } : {}),
      ...(kind === 'webhook' ? { releaseGateWebhook: prune } : {}),
      now: () => clock,
    });
    try {
      writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
      await surface.refreshReleases();
      writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
      await surface.refreshReleases();
      assert.equal(surface.releases()!.gate!.approvals[0]!.state, 'pending');
      clock = 25_000;
      const delivered =
        kind === 'reminder'
          ? await surface.remindReleaseGate()
          : kind === 'escalation'
            ? await surface.escalateReleaseGate()
            : await surface.dispatchReleaseGateWebhooks();
      assert.equal(delivered, 0);
      assert.deepEqual(surface.releases()!.gate!.approvals, []);
    } finally {
      surface.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('in-memory release declaration history keeps only the newest entries', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-memorybound-'));
  const manifest = join(dir, 'releases.json');
  const surface = new ExtensionUpgradeSurface(harness.ports, { releaseManifest: manifest });
  try {
    for (let index = 0; index <= MAX_EXTENSION_RELEASE_HISTORY; index += 1) {
      writeManifest(manifest, {
        ai: { version: `1.0.${index}`, entry: `ai/1.0.${index}/index.js` },
      });
      await surface.refreshReleases();
    }
    const history = surface.releases()!.history;
    assert.equal(history.length, MAX_EXTENSION_RELEASE_HISTORY);
    assert.equal(history[0]!.slots[0]!.version, `1.0.${MAX_EXTENSION_RELEASE_HISTORY}`);
    assert.equal(history.at(-1)!.slots[0]!.version, '1.0.1');
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate broadcast, token rotation and retry options validate closed shapes', () => {
  const first = (): void => {};
  const second = (): void => {};
  const parsed = parseExtensionReleaseOptions({
    manifest: '/m.json',
    webhook: [first, second],
    callbackToken: ['old-secret', 'new-secret'],
    retry: { maxAttempts: 4, backoffMs: 250 },
    webhookSigning: [
      { id: 'k2', secret: 'new-signing-secret' },
      { id: 'k1', secret: 'old-signing-secret' },
    ],
    deadLetterRedrive: {
      delayMs: 750,
      maxRedrives: 2,
      backoffMultiplier: 2,
      maxDelayMs: 3_600_000,
    },
  });
  assert.deepEqual(parsed?.webhook, [first, second]);
  assert.deepEqual(parsed?.deadLetterRedrive, {
    delayMs: 750,
    maxRedrives: 2,
    backoffMultiplier: 2,
    maxDelayMs: 3_600_000,
  });
  assert.deepEqual(parsed?.callbackToken, ['old-secret', 'new-secret']);
  assert.deepEqual(parsed?.retry, { maxAttempts: 4, backoffMs: 250 });
  assert.deepEqual(parsed?.webhookSigning, [
    { id: 'k2', secret: 'new-signing-secret' },
    { id: 'k1', secret: 'old-signing-secret' },
  ]);
  assert.deepEqual(
    parseExtensionReleaseOptions({ manifest: '/m.json', webhookSigning: 'bare' })?.webhookSigning,
    [{ id: 'default', secret: 'bare' }],
  );
  assert.equal(
    parseExtensionReleaseOptions({ manifest: '/m.json', webhookSigning: null })?.webhookSigning,
    undefined,
  );
  assert.equal(parseExtensionReleaseOptions({ manifest: '/m.json', retry: null })?.retry, undefined);
  assert.equal(
    parseExtensionReleaseOptions({ manifest: '/m.json', deadLetterRedrive: null })
      ?.deadLetterRedrive,
    undefined,
  );
  assert.deepEqual(
    parseExtensionReleaseOptions({ manifest: '/m.json', deadLetterRedrive: {} })?.deadLetterRedrive,
    { delayMs: 60_000, maxRedrives: 3, backoffMultiplier: 2, maxDelayMs: 3_600_000 },
  );
  assert.equal(parseExtensionReleaseOptions({ manifest: '/m.json', webhook: null })?.webhook, undefined);

  const expectReleaseError = (input: Record<string, unknown>, path: string): void => {
    assert.throws(
      () => parseExtensionReleaseOptions(input),
      (error: unknown) => error instanceof ConfigError && error.path === path,
    );
  };
  expectReleaseError({ manifest: '/m.json', webhook: [] }, 'extensionReleases.webhook');
  expectReleaseError(
    { manifest: '/m.json', webhook: [first, 'bad'] },
    'extensionReleases.webhook[1]',
  );
  expectReleaseError(
    { manifest: '/m.json', webhook: Array.from({ length: 9 }, () => first) },
    'extensionReleases.webhook',
  );
  expectReleaseError({ manifest: '/m.json', callbackToken: [] }, 'extensionReleases.callbackToken');
  expectReleaseError(
    { manifest: '/m.json', callbackToken: [''] },
    'extensionReleases.callbackToken[0]',
  );
  expectReleaseError(
    { manifest: '/m.json', callbackToken: ['valid', 5] },
    'extensionReleases.callbackToken[1]',
  );
  expectReleaseError(
    { manifest: '/m.json', callbackToken: ['a', 'a'] },
    'extensionReleases.callbackToken[1]',
  );
  expectReleaseError(
    { manifest: '/m.json', callbackToken: Array.from({ length: 9 }, (_, index) => `t${index}`) },
    'extensionReleases.callbackToken',
  );
  expectReleaseError(
    { manifest: '/m.json', callbackToken: { token: 'a' } },
    'extensionReleases.callbackToken',
  );
  expectReleaseError({ manifest: '/m.json', retry: 'fast' }, 'extensionReleases.retry');
  expectReleaseError(
    { manifest: '/m.json', retry: { maxAttempts: 0 } },
    'extensionReleases.retry.maxAttempts',
  );
  expectReleaseError(
    { manifest: '/m.json', retry: { extra: 1 } },
    'extensionReleases.retry.extra',
  );
  expectReleaseError({ manifest: '/m.json', webhookSigning: '' }, 'extensionReleases.webhookSigning');
  expectReleaseError(
    { manifest: '/m.json', webhookSigning: [{ secret: 's', extra: 1 }] },
    'extensionReleases.webhookSigning[0].extra',
  );
  expectReleaseError(
    { manifest: '/m.json', webhookSigning: [{ id: 'x' }] },
    'extensionReleases.webhookSigning[0].secret',
  );
  expectReleaseError(
    { manifest: '/m.json', webhookSigning: [{ id: 'a', secret: 'a' }, { id: 'a', secret: 'b' }] },
    'extensionReleases.webhookSigning[1].id',
  );
  expectReleaseError(
    { manifest: '/m.json', deadLetterRedrive: 'always' },
    'extensionReleases.deadLetterRedrive',
  );
  expectReleaseError(
    { manifest: '/m.json', deadLetterRedrive: { delayMs: -1 } },
    'extensionReleases.deadLetterRedrive.delayMs',
  );
  expectReleaseError(
    { manifest: '/m.json', deadLetterRedrive: { maxRedrives: 0 } },
    'extensionReleases.deadLetterRedrive.maxRedrives',
  );
  expectReleaseError(
    { manifest: '/m.json', deadLetterRedrive: { extra: 1 } },
    'extensionReleases.deadLetterRedrive.extra',
  );

  const harness = createPorts();
  for (const releaseFreezeWindowsFile of ['', 5, false]) {
    assert.throws(
      () =>
        new ExtensionUpgradeSurface(harness.ports, {
          releaseFreezeWindowsFile: releaseFreezeWindowsFile as unknown as string,
        }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.path === 'extensionUpgrades.releaseFreezeWindowsFile',
    );
  }
  assert.throws(
    () => new ExtensionUpgradeSurface(harness.ports, { releaseGateWebhook: [] }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'extensionUpgrades.releaseGateWebhook',
  );
  assert.throws(
    () =>
      new ExtensionUpgradeSurface(harness.ports, {
        releaseGateWebhook: [first, 'bad'] as unknown as readonly (() => void)[],
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'extensionUpgrades.releaseGateWebhook[1]',
  );
  assert.throws(
    () =>
      new ExtensionUpgradeSurface(harness.ports, {
        releaseGateWebhook: Array.from({ length: 9 }, () => first),
      }),
    (error: unknown) =>
      error instanceof ConfigError && error.path === 'extensionUpgrades.releaseGateWebhook',
  );
  assert.throws(
    () => new ExtensionUpgradeSurface(harness.ports, { releaseGateWebhookSigning: '' }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'extensionUpgrades.releaseGateWebhookSigning',
  );
  assert.throws(
    () => new ExtensionUpgradeSurface(harness.ports, { releaseGateCallbackToken: [] }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'extensionUpgrades.releaseGateCallbackToken',
  );
  assert.throws(
    () =>
      new ExtensionUpgradeSurface(harness.ports, {
        releaseGateCallbackToken: ['a', 'a'],
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'extensionUpgrades.releaseGateCallbackToken[1]',
  );
  assert.throws(
    () =>
      new ExtensionUpgradeSurface(harness.ports, {
        releaseGateCallbackToken: [5] as unknown as readonly string[],
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'extensionUpgrades.releaseGateCallbackToken[0]',
  );
  assert.throws(
    () =>
      new ExtensionUpgradeSurface(harness.ports, {
        releaseGateCallbackToken: Array.from({ length: 9 }, (_, index) => `t${index}`),
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'extensionUpgrades.releaseGateCallbackToken',
  );
  assert.throws(
    () =>
      new ExtensionUpgradeSurface(harness.ports, {
        releaseGateRetry: { maxAttempts: 0 },
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'extensionUpgrades.releaseGateRetry.maxAttempts',
  );
  assert.throws(
    () =>
      new ExtensionUpgradeSurface(harness.ports, {
        releaseGateDeadLetterRedrive: { delayMs: 3_600_001 },
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'extensionUpgrades.releaseGateDeadLetterRedrive.delayMs',
  );
  assert.throws(
    () =>
      new ExtensionUpgradeSurface(harness.ports, {
        releaseGateDeadLetterRedrive: { maxRedrives: 11 },
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'extensionUpgrades.releaseGateDeadLetterRedrive.maxRedrives',
  );
  const valid = new ExtensionUpgradeSurface(harness.ports, {
    releaseGateWebhook: [first, second],
    releaseGateCallbackToken: ['old', 'new'],
    releaseGateRetry: { maxAttempts: 2 },
    releaseGateDeadLetterRedrive: { delayMs: 250, maxRedrives: 2 },
    releaseFreezeWindowsFile: null,
  });
  valid.close();
});

test('release gate managed freeze windows stay bounded in memory and require a configured gate', () => {
  const harness = createPorts();
  const withoutGate = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: '/tmp/no-gate.json',
  });
  try {
    assert.deepEqual(withoutGate.managedReleaseFreezeWindows(), []);
    assert.deepEqual(withoutGate.archivedReleaseFreezeWindows(), []);
    assert.equal(withoutGate.releasePolicy(), null);
    assert.throws(
      () =>
        withoutGate.createReleaseFreezeWindow({
          id: 'x',
          window: { startAt: 1, endAt: 2 },
        }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_NOT_FOUND',
    );
  } finally {
    withoutGate.close();
  }
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: '/tmp/in-memory.json',
    releaseGate: { actions: ['updated'] },
    releaseFreezeWindowsFile: null,
    now: () => 5_000,
  });
  try {
    for (let index = 0; index < MAX_EXTENSION_RELEASE_FREEZE_WINDOWS; index += 1) {
      const created = surface.createReleaseFreezeWindow({
        id: `w${index}`,
        window: { startAt: index * 10, endAt: index * 10 + 5 },
      });
      assert.equal(created.enabled, true);
      assert.equal(created.createdAt, 5_000);
    }
    assert.equal(
      surface.managedReleaseFreezeWindows().length,
      MAX_EXTENSION_RELEASE_FREEZE_WINDOWS,
    );
    assert.throws(
      () =>
        surface.createReleaseFreezeWindow({
          id: 'overflow',
          window: { startAt: 1, endAt: 2 },
        }),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_VALIDATION_FAILED' &&
        /at most 64/.test(error.message),
    );
    const disabled = surface.setReleaseFreezeWindowEnabled('w0', { enabled: false });
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.updatedAt, 5_000);
    assert.equal('updatedBy' in disabled, false);
    assert.throws(
      () => surface.setReleaseFreezeWindowEnabled('missing', { enabled: true }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_NOT_FOUND',
    );
    assert.throws(
      () => surface.deleteReleaseFreezeWindow('missing'),
      (error: unknown) => error instanceof NovaError && error.code === 'E_NOT_FOUND',
    );
    assert.throws(
      () => surface.deleteReleaseFreezeWindow('w1', { archivedBy: '' }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );
    const removed = surface.deleteReleaseFreezeWindow('w0', {
      archivedBy: 'sre',
      reason: 'cleanup',
    });
    assert.equal(removed.id, 'w0');
    assert.equal(removed.enabled, false);
    assert.equal(
      surface.managedReleaseFreezeWindows().length,
      MAX_EXTENSION_RELEASE_FREEZE_WINDOWS - 1,
    );
    assert.equal(
      surface.managedReleaseFreezeWindows().some((entry) => entry.id === 'w0'),
      false,
    );
    const archived = surface.archivedReleaseFreezeWindows();
    assert.equal(archived.length, 1);
    assert.deepEqual(archived[0], {
      ...removed,
      archivedAt: 5_000,
      archivedBy: 'sre',
      reason: 'cleanup',
    });
    const plainRemoved = surface.deleteReleaseFreezeWindow('w1');
    assert.equal(plainRemoved.id, 'w1');
    assert.equal('archivedBy' in surface.archivedReleaseFreezeWindows()[1]!, false);
    assert.equal('reason' in surface.archivedReleaseFreezeWindows()[1]!, false);
    const policy = surface.releasePolicy();
    assert.ok(policy !== null);
    assert.deepEqual(policy.sources, {
      policyWindows: 0,
      ruleWindows: 0,
      managedWindows: MAX_EXTENSION_RELEASE_FREEZE_WINDOWS - 2,
      enabledManagedWindows: MAX_EXTENSION_RELEASE_FREEZE_WINDOWS - 2,
      archivedWindows: 2,
      rules: 0,
    });
    assert.equal(policy.freezeWindows.length, MAX_EXTENSION_RELEASE_FREEZE_WINDOWS - 2);
    assert.equal(policy.frozenUntil, null);
  } finally {
    surface.close();
  }
});

test('release gate managed freeze windows persist, share across nodes and defer applications', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-managed-freeze-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  const freezeFile = join(dir, EXTENSION_RELEASE_FREEZE_WINDOWS_FILE);
  let clock = Date.UTC(2026, 0, 4, 1, 0);
  const makeSurface = (): ExtensionUpgradeSurface =>
    new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: manifest,
      releaseGate: { actions: ['updated'], quorum: 2 },
      releaseGateFile: gateFile,
      releaseFreezeWindowsFile: freezeFile,
      now: () => clock,
    });
  const surface = makeSurface();
  try {
    assert.deepEqual(surface.managedReleaseFreezeWindows(), []);
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    const created = surface.createReleaseFreezeWindow({
      id: 'year-end',
      label: 'Year end',
      createdBy: 'ops',
      window: { startAt: clock - 1_000, endAt: clock + 86_400_000, slots: ['ai'] },
    });
    assert.deepEqual(created, {
      id: 'year-end',
      label: 'Year end',
      createdBy: 'ops',
      window: { startAt: clock - 1_000, endAt: clock + 86_400_000, slots: ['ai'] },
      enabled: true,
      createdAt: clock,
    });
    assert.throws(
      () =>
        surface.createReleaseFreezeWindow({
          id: 'year-end',
          window: { startAt: 1, endAt: 2 },
        }),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_EXTENSION_RELEASE_FREEZE_WINDOW_EXISTS' &&
        error.status === 409 &&
        error.context?.['windowId'] === 'year-end',
    );
    const summary = surface.releases()!.gate!;
    assert.deepEqual(summary.retry, { maxAttempts: 3, backoffMs: 1_000 });
    assert.deepEqual(summary.managedFreezeWindows, [created]);
    const onDisk = JSON.parse(readFileSync(freezeFile, 'utf8')) as {
      schema: number;
      manifest: string;
      windows: readonly ExtensionReleaseFreezeWindowRecord[];
    };
    assert.equal(onDisk.schema, EXTENSION_RELEASE_FREEZE_WINDOWS_SCHEMA);
    assert.equal(onDisk.manifest, manifest);
    assert.deepEqual(onDisk.windows, [created]);

    const other = makeSurface();
    try {
      assert.deepEqual(other.managedReleaseFreezeWindows(), [created]);
      writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
      const held = await surface.refreshReleases();
      assert.equal(held?.outcomes[0]?.action, 'failed');
      assert.match(held?.outcomes[0]?.reason ?? '', /requires approval/);
      const pending = surface.releases()!.gate!.approvals[0]!;
      assert.equal(pending.state, 'pending');
      const loadsBefore = harness.loads.length;
      const signed = await surface.approveReleaseGate(pending.id, { decidedBy: 'sre' });
      assert.equal(signed.state, 'pending');
      const approved = await surface.approveReleaseGate(pending.id, { decidedBy: 'ops' });
      assert.equal(approved.state, 'approved');
      assert.equal(harness.loads.length, loadsBefore);
      const stillFrozen = await surface.refreshReleases(true);
      assert.equal(stillFrozen?.outcomes[0]?.action, 'failed');
      assert.match(stillFrozen?.outcomes[0]?.reason ?? '', /frozen until/);
      assert.equal(surface.releases()!.gate!.approvals[0]?.state, 'approved');

      const toggled = other.setReleaseFreezeWindowEnabled('year-end', {
        enabled: false,
        updatedBy: 'sre',
      });
      assert.equal(toggled.enabled, false);
      assert.equal(toggled.updatedAt, clock);
      assert.equal(toggled.updatedBy, 'sre');
      assert.equal(toggled.createdAt, clock);
      assert.equal(toggled.label, 'Year end');
      const applied = await surface.refreshReleases(true);
      assert.equal(applied?.outcomes[0]?.action, 'upgraded');
      assert.equal(surface.releases()!.gate!.approvals[0]?.state, 'applied');
      assert.equal(harness.loads[harness.loads.length - 1]?.version, '2.0.0');

      const removed = other.deleteReleaseFreezeWindow('year-end');
      assert.deepEqual(removed, toggled);
      assert.deepEqual(other.managedReleaseFreezeWindows(), []);
      assert.deepEqual(surface.managedReleaseFreezeWindows(), []);
      const archived = other.archivedReleaseFreezeWindows();
      assert.equal(archived.length, 1);
      assert.deepEqual(archived[0], { ...toggled, archivedAt: clock });
      assert.deepEqual(surface.archivedReleaseFreezeWindows().map((entry) => entry.id), ['year-end']);
      assert.equal(surface.releases()!.gate!.effectivePolicy.sources.archivedWindows, 1);
      assert.equal(surface.releases()!.gate!.archivedFreezeWindows.length, 1);
    } finally {
      other.close();
    }
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('freeze window routes create, toggle and delete managed windows over HTTP', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-managed-freeze-http-'));
  const manifest = join(dir, 'releases.json');
  const ts = await start({
    ports: harness.ports,
    dir,
    releases: { manifest, gate: { actions: ['updated'] } },
  });
  try {
    assert.deepEqual(
      resultsOf(await call(ts.base, 'GET', '/control/extensions/releases/freeze-windows'))[
        'freezeWindows'
      ],
      [],
    );
    assertProblem(
      await call(ts.base, 'GET', '/control/extensions/releases/freeze-windows?limit=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/releases/freeze-windows', {
        id: 'bad id',
        window: { startAt: 1, endAt: 2 },
      }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/releases/freeze-windows', {
        id: 'bad-window',
        window: { days: [1], startMinute: 0, endMinute: 0 },
      }),
      400,
      'E_VALIDATION_FAILED',
    );
    const createdResult = await call(
      ts.base,
      'POST',
      '/control/extensions/releases/freeze-windows',
      {
        id: 'month-end',
        label: 'Month end',
        createdBy: 'ops',
        window: { startAt: 1_000, endAt: 2_000, slots: ['ai'] },
      },
    );
    const createdResults = resultsOf(createdResult);
    const freezeWindow = createdResults['freezeWindow'] as Record<string, unknown>;
    assert.equal(freezeWindow['id'], 'month-end');
    assert.equal(freezeWindow['label'], 'Month end');
    assert.equal(freezeWindow['createdBy'], 'ops');
    assert.equal(freezeWindow['enabled'], true);
    assert.equal(typeof freezeWindow['createdAt'], 'number');
    assert.deepEqual(freezeWindow['window'], { startAt: 1_000, endAt: 2_000, slots: ['ai'] });
    assert.deepEqual(
      (createdResults['releases'] as { gate: { managedFreezeWindows: unknown } }).gate
        .managedFreezeWindows,
      [freezeWindow],
    );
    assert.deepEqual(
      resultsOf(await call(ts.base, 'GET', '/control/extensions/releases/freeze-windows'))[
        'freezeWindows'
      ],
      [freezeWindow],
    );
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/releases/freeze-windows', {
        id: 'month-end',
        window: { startAt: 1, endAt: 2 },
      }),
      409,
      'E_EXTENSION_RELEASE_FREEZE_WINDOW_EXISTS',
    );
    const onDisk = JSON.parse(
      readFileSync(join(dir, EXTENSION_RELEASE_FREEZE_WINDOWS_FILE), 'utf8'),
    ) as {
      schema: number;
      manifest: string;
      windows: readonly unknown[];
    };
    assert.equal(onDisk.schema, EXTENSION_RELEASE_FREEZE_WINDOWS_SCHEMA);
    assert.equal(onDisk.manifest, manifest);
    assert.deepEqual(onDisk.windows, [freezeWindow]);

    assertProblem(
      await call(
        ts.base,
        'PATCH',
        '/control/extensions/releases/freeze-windows/month-end',
        { enabled: 'off' },
      ),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(
        ts.base,
        'PATCH',
        '/control/extensions/releases/freeze-windows/missing',
        { enabled: false },
      ),
      404,
      'E_NOT_FOUND',
    );
    const toggledResult = await call(
      ts.base,
      'PATCH',
      '/control/extensions/releases/freeze-windows/month-end',
      { enabled: false, updatedBy: 'sre' },
    );
    const toggled = resultsOf(toggledResult)['freezeWindow'] as Record<string, unknown>;
    assert.equal(toggled['enabled'], false);
    assert.equal(toggled['updatedBy'], 'sre');
    assert.equal(typeof toggled['updatedAt'], 'number');
    assert.equal(toggled['createdAt'], freezeWindow['createdAt']);
    assert.deepEqual(
      (resultsOf(toggledResult)['releases'] as { gate: { managedFreezeWindows: unknown } }).gate
        .managedFreezeWindows,
      [toggled],
    );
    assertProblem(
      await call(ts.base, 'DELETE', '/control/extensions/releases/freeze-windows/missing'),
      404,
      'E_NOT_FOUND',
    );
    const deletedResult = await call(
      ts.base,
      'DELETE',
      '/control/extensions/releases/freeze-windows/month-end',
    );
    assert.deepEqual(resultsOf(deletedResult)['freezeWindow'], toggled);
    assert.deepEqual(
      (resultsOf(deletedResult)['releases'] as { gate: { managedFreezeWindows: unknown } }).gate
        .managedFreezeWindows,
      [],
    );
    assert.deepEqual(
      resultsOf(await call(ts.base, 'GET', '/control/extensions/releases/freeze-windows'))[
        'freezeWindows'
      ],
      [],
    );
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate reminder and escalation retries exhaust their configured budgets', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-retry-budget-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  let clock = 1_000;
  let reminderAttempts = 0;
  let escalationAttempts = 0;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: {
      actions: ['updated'],
      ttlMs: 60_000,
      remindBeforeMs: 10_000,
      escalations: [{ beforeMs: 20_000 }],
    },
    releaseGateFile: gateFile,
    releaseGateReminder: () => {
      reminderAttempts += 1;
      throw new Error('reminder unavailable');
    },
    releaseGateEscalation: () => {
      escalationAttempts += 1;
      throw new Error('escalation unavailable');
    },
    releaseGateRetry: { maxAttempts: 2, backoffMs: 1_000 },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    const pending = surface.releases()!.gate!.approvals[0]!;
    assert.equal(pending.state, 'pending');

    clock = 41_000;
    assert.equal(await surface.escalateReleaseGate(), 0);
    assert.equal(escalationAttempts, 1);
    let approval = surface.releases()!.gate!.approvals[0]!;
    assert.equal(approval.escalatedLevel, undefined);
    assert.deepEqual(approval.escalationRetry, {
      level: 1,
      attempts: 1,
      nextAttemptAt: 42_000,
    });
    clock = 41_999;
    assert.equal(await surface.escalateReleaseGate(), 0);
    assert.equal(escalationAttempts, 1);
    clock = 42_000;
    assert.equal(await surface.escalateReleaseGate(), 0);
    assert.equal(escalationAttempts, 2);
    approval = surface.releases()!.gate!.approvals[0]!;
    assert.deepEqual(approval.escalationRetry, { level: 1, attempts: 2 });
    clock = 43_000;
    assert.equal(await surface.escalateReleaseGate(), 0);
    assert.equal(escalationAttempts, 2);

    clock = 51_000;
    assert.equal(await surface.remindReleaseGate(), 0);
    assert.equal(reminderAttempts, 1);
    approval = surface.releases()!.gate!.approvals[0]!;
    assert.equal(approval.remindedAt, undefined);
    assert.deepEqual(approval.reminderRetry, { attempts: 1, nextAttemptAt: 52_000 });
    clock = 51_999;
    assert.equal(await surface.remindReleaseGate(), 0);
    assert.equal(reminderAttempts, 1);
    clock = 52_000;
    assert.equal(await surface.remindReleaseGate(), 0);
    assert.equal(reminderAttempts, 2);
    approval = surface.releases()!.gate!.approvals[0]!;
    assert.deepEqual(approval.reminderRetry, { attempts: 2 });
    clock = 53_000;
    assert.equal(await surface.remindReleaseGate(), 0);
    assert.equal(reminderAttempts, 2);
    const stored = JSON.parse(readFileSync(gateFile, 'utf8')) as {
      records: readonly ReleaseGateApprovalRecord[];
    };
    assert.deepEqual(stored.records[0]?.reminderRetry, { attempts: 2 });
    assert.deepEqual(stored.records[0]?.escalationRetry, { level: 1, attempts: 2 });
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate escalation retries reset attempts when a higher level is reached', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-escalate-level-retry-'));
  const manifest = join(dir, 'releases.json');
  let clock = 1_000;
  let attempts = 0;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: {
      actions: ['updated'],
      ttlMs: 60_000,
      escalations: [{ beforeMs: 20_000 }, { beforeMs: 10_000 }],
    },
    releaseGateEscalation: () => {
      attempts += 1;
      if (attempts <= 3) throw new Error('escalation unavailable');
    },
    releaseGateRetry: { maxAttempts: 2, backoffMs: 1_000 },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    clock = 41_000;
    assert.equal(await surface.escalateReleaseGate(), 0);
    assert.deepEqual(surface.releases()!.gate!.approvals[0]?.escalationRetry, {
      level: 1,
      attempts: 1,
      nextAttemptAt: 42_000,
    });
    clock = 42_000;
    assert.equal(await surface.escalateReleaseGate(), 0);
    assert.deepEqual(surface.releases()!.gate!.approvals[0]?.escalationRetry, {
      level: 1,
      attempts: 2,
    });
    clock = 51_000;
    assert.equal(await surface.escalateReleaseGate(), 0);
    assert.deepEqual(surface.releases()!.gate!.approvals[0]?.escalationRetry, {
      level: 2,
      attempts: 1,
      nextAttemptAt: 52_000,
    });
    clock = 51_500;
    assert.equal(await surface.escalateReleaseGate(), 0);
    assert.equal(attempts, 3);
    clock = 52_000;
    assert.equal(await surface.escalateReleaseGate(), 1);
    const approval = surface.releases()!.gate!.approvals[0]!;
    assert.equal(approval.escalatedLevel, 2);
    assert.equal(approval.escalatedAt, 52_000);
    assert.equal(approval.escalationRetry, undefined);
    assert.equal(attempts, 4);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate webhooks broadcast to multiple recipients with independent retry progress', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-webhook-broadcast-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  let clock = 1_000;
  const payloads: Array<{ readonly recipient: number; readonly slotId: string }> = [];
  const primaryAttempts = new Map<string, number>();
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000 },
    releaseGateFile: gateFile,
    releaseGateWebhook: [
      (event) => {
        payloads.push({ recipient: 0, slotId: event.slotId });
        const attempt = (primaryAttempts.get(event.slotId) ?? 0) + 1;
        primaryAttempts.set(event.slotId, attempt);
        if (attempt === 1) throw new Error('primary unavailable');
      },
      (event) => {
        payloads.push({ recipient: 1, slotId: event.slotId });
      },
    ],
    releaseGateRetry: { maxAttempts: 2, backoffMs: 1_000 },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 1);
    assert.equal(surface.releases()!.gate!.approvals[0]?.webhookAt, undefined);
    assert.deepEqual(surface.releases()!.gate!.approvals[0]?.webhookDeliveries, [
      { recipient: 0, attempts: 1, nextAttemptAt: 2_000 },
      { recipient: 1, attempts: 0, deliveredAt: 1_000 },
    ]);
    assert.deepEqual(payloads, [
      { recipient: 0, slotId: 'ai' },
      { recipient: 1, slotId: 'ai' },
    ]);
    clock = 1_500;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    assert.equal(payloads.length, 2);
    assert.deepEqual(surface.releases()!.gate!.approvals[0]?.webhookDeliveries, [
      { recipient: 0, attempts: 1, nextAttemptAt: 2_000 },
      { recipient: 1, attempts: 0, deliveredAt: 1_000 },
    ]);
    clock = 2_000;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 1);
    const delivered = surface.releases()!.gate!.approvals[0]!;
    assert.equal(delivered.webhookAt, 2_000);
    assert.deepEqual(delivered.webhookDeliveries, [
      { recipient: 0, attempts: 1, deliveredAt: 2_000 },
      { recipient: 1, attempts: 0, deliveredAt: 1_000 },
    ]);
    assert.equal(payloads.length, 3);
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    assert.equal(payloads.length, 3);
    const stored = JSON.parse(readFileSync(gateFile, 'utf8')) as {
      records: readonly ReleaseGateApprovalRecord[];
    };
    assert.deepEqual(stored.records[0]?.webhookDeliveries, delivered.webhookDeliveries);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate webhook recipients stop retrying after their attempt budget', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-webhook-exhaust-'));
  const manifest = join(dir, 'releases.json');
  let clock = 1_000;
  let attempts = 0;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000 },
    releaseGateWebhook: [
      () => {
        attempts += 1;
        throw new Error('recipient unavailable');
      },
    ],
    releaseGateRetry: { maxAttempts: 2, backoffMs: 500 },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    assert.equal(attempts, 1);
    let approval = surface.releases()!.gate!.approvals[0]!;
    assert.equal(approval.webhookAt, undefined);
    assert.deepEqual(approval.webhookDeliveries, [
      { recipient: 0, attempts: 1, nextAttemptAt: 1_500 },
    ]);
    clock = 1_500;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    assert.equal(attempts, 2);
    approval = surface.releases()!.gate!.approvals[0]!;
    assert.deepEqual(approval.webhookDeliveries, [{ recipient: 0, attempts: 2 }]);
    clock = 3_000;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    assert.equal(attempts, 2);
    assert.deepEqual(surface.releases()!.gate!.approvals[0]?.webhookDeliveries, [
      { recipient: 0, attempts: 2 },
    ]);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate callback tokens accept a rotation list and reject unknown secrets', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  harness.configured.set('monitor', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-callback-rotation-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  const clock = 1_000;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000 },
    releaseGateFile: gateFile,
    releaseGateCallbackToken: ['old-secret', 'new-secret'],
    now: () => clock,
  });
  try {
    writeManifest(manifest, {
      ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' },
      monitor: { version: '1.0.0', entry: 'monitor/1.0.0/index.js' },
    });
    await surface.refreshReleases();
    writeManifest(manifest, {
      ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' },
      monitor: { version: '2.0.0', entry: 'monitor/2.0.0/index.js' },
    });
    await surface.refreshReleases();
    const [aiPending, monitorPending] = surface.releases()!.gate!.approvals;
    await assert.rejects(
      surface.callbackReleaseGate(
        aiPending!.id,
        { callbackId: 'cb-1', decision: 'approve' },
        'stale-secret',
      ),
      (error: unknown) => error instanceof NovaError && error.code === 'E_UNAUTHORIZED',
    );
    const approved = await surface.callbackReleaseGate(
      aiPending!.id,
      { callbackId: 'cb-old', decision: 'approve', decidedBy: 'ext' },
      'old-secret',
    );
    assert.equal(approved.replayed, false);
    assert.equal(approved.approval.state, 'applied');
    assert.deepEqual(approved.approval.callbackReceipts, [
      { callbackId: 'cb-old', decision: 'approve', receivedAt: 1_000, decidedBy: 'ext' },
    ]);
    const rejected = await surface.callbackReleaseGate(
      monitorPending!.id,
      { callbackId: 'cb-new', decision: 'reject', reason: 'rotated' },
      'new-secret',
    );
    assert.equal(rejected.replayed, false);
    assert.equal(rejected.approval.state, 'rejected');
    assert.deepEqual(rejected.approval.callbackReceipts, [
      { callbackId: 'cb-new', decision: 'reject', receivedAt: 1_000, reason: 'rotated' },
    ]);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate webhooks run on the polling timer without a deadline policy', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-webhook-timer-'));
  const manifest = join(dir, 'releases.json');
  const clock = 1_000;
  const delivered: number[] = [];
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releasePollMs: 5,
    releaseGate: { actions: ['updated'] },
    releaseGateWebhook: [
      () => {
        delivered.push(0);
      },
      () => {
        delivered.push(1);
      },
    ],
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.startReleases();
    await waitFor(
      () => surface.releases()!.gate!.approvals[0]?.webhookAt !== undefined,
      4_000,
    );
    surface.stopReleases();
    assert.deepEqual(delivered, [0, 1]);
    const approval = surface.releases()!.gate!.approvals[0]!;
    assert.equal(approval.webhookAt, 1_000);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate delivery failures ignore records pruned by another node', async () => {
  for (const kind of ['reminder', 'escalation', 'webhook'] as const) {
    const harness = createPorts({ timeoutMs: 0 });
    harness.configured.set('ai', '1.0.0');
    const dir = mkdtempSync(join(tmpdir(), `novadb-extrel-prune-fail-${kind}-`));
    const manifest = join(dir, 'releases.json');
    const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
    let clock = 1_000;
    const pruneAndFail = (): void => {
      writeFileSync(
        gateFile,
        JSON.stringify({ schema: EXTENSION_RELEASE_GATE_SCHEMA, manifest, records: [] }),
        { mode: 0o600 },
      );
      throw new Error('delivery failed after prune');
    };
    const surface = new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: manifest,
      releaseGate: {
        actions: ['updated'],
        ttlMs: 30_000,
        remindBeforeMs: 10_000,
        escalations: [{ beforeMs: 15_000 }],
      },
      releaseGateFile: gateFile,
      ...(kind === 'reminder' ? { releaseGateReminder: pruneAndFail } : {}),
      ...(kind === 'escalation' ? { releaseGateEscalation: pruneAndFail } : {}),
      ...(kind === 'webhook' ? { releaseGateWebhook: pruneAndFail } : {}),
      now: () => clock,
    });
    try {
      writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
      await surface.refreshReleases();
      writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
      await surface.refreshReleases();
      assert.equal(surface.releases()!.gate!.approvals[0]?.state, 'pending');
      clock = 25_000;
      const delivered =
        kind === 'reminder'
          ? await surface.remindReleaseGate()
          : kind === 'escalation'
            ? await surface.escalateReleaseGate()
            : await surface.dispatchReleaseGateWebhooks();
      assert.equal(delivered, 0);
      assert.deepEqual(surface.releases()!.gate!.approvals, []);
    } finally {
      surface.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('release gate webhook dispatch tolerates concurrent delivery progress', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-webhook-race-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  let clock = 1_000;
  const rewriteRecord = (
    update: (record: ReleaseGateApprovalRecord) => ReleaseGateApprovalRecord,
  ): void => {
    const document = JSON.parse(readFileSync(gateFile, 'utf8')) as {
      schema: number;
      manifest: string;
      records: ReleaseGateApprovalRecord[];
    };
    writeFileSync(
      gateFile,
      JSON.stringify({
        schema: document.schema,
        manifest: document.manifest,
        records: document.records.map(update),
      }),
      { mode: 0o600 },
    );
  };

  const success = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000 },
    releaseGateFile: gateFile,
    releaseGateWebhook: () => {
      rewriteRecord((record) => ({
        ...record,
        webhookDeliveries: [{ recipient: 0, attempts: 1, deliveredAt: 1_000 }],
      }));
    },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await success.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await success.refreshReleases();
    assert.equal(await success.dispatchReleaseGateWebhooks(), 0);
    const approval = success.releases()!.gate!.approvals[0]!;
    assert.equal(approval.webhookAt, undefined);
    assert.deepEqual(approval.webhookDeliveries, [
      { recipient: 0, attempts: 1, deliveredAt: 1_000 },
    ]);
  } finally {
    success.close();
    rmSync(dir, { recursive: true, force: true });
  }

  const failureDir = mkdtempSync(join(tmpdir(), 'novadb-extrel-webhook-fail-race-'));
  const failureManifest = join(failureDir, 'releases.json');
  const failureGateFile = join(failureDir, EXTENSION_RELEASE_GATE_FILE);
  const rewriteFailureRecord = (): void => {
    const document = JSON.parse(readFileSync(failureGateFile, 'utf8')) as {
      schema: number;
      manifest: string;
      records: ReleaseGateApprovalRecord[];
    };
    writeFileSync(
      failureGateFile,
      JSON.stringify({
        schema: document.schema,
        manifest: document.manifest,
        records: document.records.map((record) => ({
          ...record,
          webhookDeliveries: [{ recipient: 0, attempts: 2, deliveredAt: 1_000 }],
        })),
      }),
      { mode: 0o600 },
    );
  };
  let attempts = 0;
  const failure = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: failureManifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000 },
    releaseGateFile: failureGateFile,
    releaseGateWebhook: () => {
      attempts += 1;
      rewriteFailureRecord();
      throw new Error('concurrent loss');
    },
    now: () => clock,
  });
  try {
    writeManifest(failureManifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await failure.refreshReleases();
    writeManifest(failureManifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await failure.refreshReleases();
    assert.equal(await failure.dispatchReleaseGateWebhooks(), 0);
    assert.equal(attempts, 1);
    const approval = failure.releases()!.gate!.approvals[0]!;
    assert.equal(approval.webhookAt, undefined);
    assert.deepEqual(approval.webhookDeliveries, [
      { recipient: 0, attempts: 2, deliveredAt: 1_000 },
    ]);
  } finally {
    failure.close();
    rmSync(failureDir, { recursive: true, force: true });
  }
});


test('release gate webhooks sign deliveries with the active key across retry attempts', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-webhook-signing-'));
  const manifest = join(dir, 'releases.json');
  let clock = 1_000;
  let failFirst = true;
  const payloads: Array<Record<string, unknown>> = [];
  const contexts: Array<{
    readonly recipient: number;
    readonly attempt: number;
    readonly signature?: {
      readonly algorithm: string;
      readonly keyId: string;
      readonly timestamp: number;
      readonly signature: string;
    };
  }> = [];
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000 },
    releaseGateWebhook: (webhook, delivery) => {
      payloads.push(webhook as unknown as Record<string, unknown>);
      contexts.push(delivery);
      if (failFirst) {
        failFirst = false;
        throw new Error('first attempt fails');
      }
    },
    releaseGateWebhookSigning: [
      { id: 'k2', secret: 'new-signing-secret' },
      { id: 'k1', secret: 'old-signing-secret' },
    ],
    releaseGateRetry: { maxAttempts: 2, backoffMs: 500 },
    now: () => clock,
  });
  try {
    assert.deepEqual(surface.releases()?.gate?.webhookSigning, {
      activeKeyId: 'k2',
      keyIds: ['k2', 'k1'],
    });
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    assert.equal(contexts.length, 1);
    assert.equal(contexts[0]?.recipient, 0);
    assert.equal(contexts[0]?.attempt, 1);
    assert.equal(contexts[0]?.signature?.algorithm, 'hmac-sha256');
    assert.equal(contexts[0]?.signature?.keyId, 'k2');
    assert.equal(contexts[0]?.signature?.timestamp, 1_000);
    assert.equal(
      contexts[0]?.signature?.signature,
      signExtensionReleaseGateWebhook('new-signing-secret', 1_000, payloads[0]!),
    );
    assert.equal(
      verifyExtensionReleaseGateWebhookSignature(
        'new-signing-secret',
        1_000,
        payloads[0]!,
        contexts[0]!.signature!.signature,
      ),
      true,
    );
    assert.equal(
      verifyExtensionReleaseGateWebhookSignature(
        'old-signing-secret',
        1_000,
        payloads[0]!,
        contexts[0]!.signature!.signature,
      ),
      false,
    );
    clock = 1_500;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 1);
    assert.equal(contexts.length, 2);
    assert.equal(contexts[1]?.attempt, 2);
    assert.equal(contexts[1]?.signature?.timestamp, 1_500);
    assert.equal(
      verifyExtensionReleaseGateWebhookSignature(
        'new-signing-secret',
        1_500,
        payloads[1]!,
        contexts[1]!.signature!.signature,
      ),
      true,
    );
    const approval = surface.releases()!.gate!.approvals[0]!;
    assert.equal(approval.webhookAt, 1_500);
    assert.deepEqual(surface.releases()?.gate?.webhookSigning, {
      activeKeyId: 'k2',
      keyIds: ['k2', 'k1'],
    });
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate webhook signing defaults bare secrets and omits signatures when off', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  for (const variant of ['bare', 'none'] as const) {
    const dir = mkdtempSync(join(tmpdir(), `novadb-extrel-webhook-signing-${variant}-`));
    const manifest = join(dir, 'releases.json');
    const clock = 1_000;
    const payloads: Array<Record<string, unknown>> = [];
    const contexts: Array<{
      readonly recipient: number;
      readonly attempt: number;
      readonly signature?: {
        readonly algorithm: string;
        readonly keyId: string;
        readonly timestamp: number;
        readonly signature: string;
      };
    }> = [];
    const surface = new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: manifest,
      releaseGate: { actions: ['updated'], ttlMs: 60_000 },
      releaseGateWebhook: (webhook, delivery) => {
        payloads.push(webhook as unknown as Record<string, unknown>);
        contexts.push(delivery);
      },
      ...(variant === 'bare' ? { releaseGateWebhookSigning: 'bare-secret' } : {}),
      now: () => clock,
    });
    try {
      writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
      await surface.refreshReleases();
      writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
      await surface.refreshReleases();
      assert.equal(await surface.dispatchReleaseGateWebhooks(), 1);
      if (variant === 'bare') {
        assert.deepEqual(surface.releases()?.gate?.webhookSigning, {
          activeKeyId: 'default',
          keyIds: ['default'],
        });
        assert.equal(contexts[0]?.signature?.keyId, 'default');
        assert.equal(
          contexts[0]?.signature?.signature,
          signExtensionReleaseGateWebhook('bare-secret', clock, payloads[0]!),
        );
      } else {
        assert.deepEqual(surface.releases()?.gate?.webhookSigning, {
          activeKeyId: null,
          keyIds: [],
        });
        assert.equal('signature' in (contexts[0] ?? {}), false);
        assert.deepEqual(contexts[0], {
          recipient: 0,
          recipientId: 'recipient-0',
          attempt: 1,
        });
      }
    } finally {
      surface.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('release gate webhook dead letters park exhausted recipients and replay resets them', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-dead-letters-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  let clock = 1_000;
  let failFirst = true;
  let failSecond = true;
  const calls: number[] = [];
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000 },
    releaseGateFile: gateFile,
    releaseGateWebhook: [
      () => {
        calls.push(0);
        if (failFirst) throw new Error('first recipient down');
      },
      () => {
        calls.push(1);
        if (failSecond) throw new Error('second recipient down');
      },
    ],
    releaseGateRetry: { maxAttempts: 2, backoffMs: 500 },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    let approval = surface.releases()!.gate!.approvals[0]!;
    assert.equal(approval.webhookDeadLetters, undefined);
    assert.deepEqual(approval.webhookDeliveries, [
      { recipient: 0, attempts: 1, nextAttemptAt: 1_500 },
      { recipient: 1, attempts: 1, nextAttemptAt: 1_500 },
    ]);
    clock = 1_500;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    approval = surface.releases()!.gate!.approvals[0]!;
    assert.equal(approval.webhookAt, undefined);
    assert.deepEqual(approval.webhookDeliveries, [
      { recipient: 0, attempts: 2 },
      { recipient: 1, attempts: 2 },
    ]);
    assert.deepEqual(approval.webhookDeadLetters, [
      { recipient: 0, attempts: 2, failedAt: 1_500 },
      { recipient: 1, attempts: 2, failedAt: 1_500 },
    ]);
    const stored = JSON.parse(readFileSync(gateFile, 'utf8')) as {
      records: readonly ReleaseGateApprovalRecord[];
    };
    assert.deepEqual(stored.records[0]?.webhookDeadLetters, approval.webhookDeadLetters);
    clock = 2_500;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    assert.equal(calls.length, 4);

    failFirst = false;
    const firstReplay = await surface.replayReleaseGateDeadLetter(approval.id, { recipient: 0 });
    assert.equal(firstReplay.delivered, 1);
    assert.equal(firstReplay.approval.webhookAt, undefined);
    assert.deepEqual(firstReplay.approval.webhookDeliveries, [
      { recipient: 0, attempts: 0, deliveredAt: 2_500 },
      { recipient: 1, attempts: 2 },
    ]);
    assert.deepEqual(firstReplay.approval.webhookDeadLetters, [
      { recipient: 1, attempts: 2, failedAt: 1_500 },
    ]);
    assert.equal(calls.length, 5);

    failSecond = false;
    const secondReplay = await surface.replayReleaseGateDeadLetter(approval.id, { recipient: 1 });
    assert.equal(secondReplay.delivered, 1);
    assert.equal(secondReplay.approval.webhookAt, 2_500);
    assert.deepEqual(secondReplay.approval.webhookDeliveries, [
      { recipient: 0, attempts: 0, deliveredAt: 2_500 },
      { recipient: 1, attempts: 0, deliveredAt: 2_500 },
    ]);
    assert.deepEqual(secondReplay.approval.webhookDeadLetters, []);
    assert.equal(calls.length, 6);
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    const persisted = JSON.parse(readFileSync(gateFile, 'utf8')) as {
      records: readonly ReleaseGateApprovalRecord[];
    };
    assert.deepEqual(persisted.records[0]?.webhookDeadLetters, []);
    assert.equal(persisted.records[0]?.webhookAt, 2_500);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate dead-letter replay validates bodies and rejects missing or non-pending records', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  harness.configured.set('monitor', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-dead-letter-errors-'));
  const manifest = join(dir, 'releases.json');
  const clock = 1_000;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000 },
    releaseGateWebhook: () => {
      throw new Error('recipient unavailable');
    },
    releaseGateRetry: { maxAttempts: 1, backoffMs: 100 },
    now: () => clock,
  });
  try {
    writeManifest(manifest, {
      ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' },
      monitor: { version: '1.0.0', entry: 'monitor/1.0.0/index.js' },
    });
    await surface.refreshReleases();
    writeManifest(manifest, {
      ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' },
      monitor: { version: '2.0.0', entry: 'monitor/2.0.0/index.js' },
    });
    await surface.refreshReleases();
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    const [aiPending, monitorPending] = surface.releases()!.gate!.approvals;
    assert.deepEqual(aiPending?.webhookDeadLetters, [
      { recipient: 0, attempts: 1, failedAt: 1_000 },
    ]);
    for (const bad of [
      undefined,
      'replay',
      {},
      { recipient: 8 },
      { recipient: '0' },
      { recipient: 0, extra: 1 },
    ]) {
      await assert.rejects(
        surface.replayReleaseGateDeadLetter(aiPending!.id, bad),
        (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
      );
    }
    await assert.rejects(
      surface.replayReleaseGateDeadLetter('missing-approval', { recipient: 0 }),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_NOT_FOUND' &&
        error.context?.['approvalId'] === 'missing-approval',
    );
    await assert.rejects(
      surface.replayReleaseGateDeadLetter(aiPending!.id, { recipient: 1 }),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_NOT_FOUND' &&
        error.context?.['recipient'] === 1,
    );
    surface.rejectReleaseGate(monitorPending!.id, { decidedBy: 'ops', reason: 'nope' });
    await assert.rejects(
      surface.replayReleaseGateDeadLetter(monitorPending!.id, { recipient: 0 }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_NOT_FOUND',
    );
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate dead-letter replay reports records pruned during immediate dispatch', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-dead-letter-prune-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  const clock = 1_000;
  let pruneOnSuccess = false;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000 },
    releaseGateFile: gateFile,
    releaseGateWebhook: () => {
      if (!pruneOnSuccess) throw new Error('recipient unavailable');
      writeFileSync(
        gateFile,
        JSON.stringify({ schema: EXTENSION_RELEASE_GATE_SCHEMA, manifest, records: [] }),
        { mode: 0o600 },
      );
    },
    releaseGateRetry: { maxAttempts: 1, backoffMs: 100 },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    const pending = surface.releases()!.gate!.approvals[0]!;
    pruneOnSuccess = true;
    await assert.rejects(
      surface.replayReleaseGateDeadLetter(pending.id, { recipient: 0 }),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_NOT_FOUND' &&
        error.context?.['approvalId'] === pending.id,
    );
    assert.deepEqual(surface.releases()!.gate!.approvals, []);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate dead-letter replay route dispatches signed webhooks and reports updated state', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-dead-letter-http-'));
  const manifest = join(dir, 'releases.json');
  let shouldFail = true;
  const payloads: Array<Record<string, unknown>> = [];
  const contexts: Array<{
    readonly recipient: number;
    readonly attempt: number;
    readonly signature?: {
      readonly algorithm: string;
      readonly keyId: string;
      readonly timestamp: number;
      readonly signature: string;
    };
  }> = [];
  const ts = await start({
    dir,
    ports: harness.ports,
    releases: {
      manifest,
      pollMs: 5,
      gate: { actions: ['updated'], ttlMs: 60_000 },
      webhook: (webhook, delivery) => {
        payloads.push(webhook as unknown as Record<string, unknown>);
        contexts.push(delivery);
        if (shouldFail) throw new Error('external approval system unavailable');
      },
      webhookSigning: [{ id: 'k1', secret: 'server-signing-secret' }],
      deadLetterRedrive: { delayMs: 60_000, maxRedrives: 2 },
      retry: { maxAttempts: 1, backoffMs: 0 },
    },
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await call(ts.base, 'POST', '/control/extensions/releases/refresh');
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    const refreshed = await call(ts.base, 'POST', '/control/extensions/releases/refresh');
    assert.equal(refreshed.status, 200);
    assert.equal(
      (
        resultsOf(refreshed)['releases'] as {
          gate: { webhookSigning: unknown };
        }
      ).gate.webhookSigning !== undefined,
      true,
    );
    await call(ts.base, 'POST', '/control/extensions/releases/start');
    let approvalId = '';
    await waitFor(async () => {
      const listing = await call(ts.base, 'GET', '/control/extensions/releases');
      if (listing.status !== 200) return false;
      const gate = (resultsOf(listing)['releases'] as {
        gate: {
          approvals: Array<{
            id: string;
            webhookDeadLetters?: readonly unknown[];
          }>;
        };
      }).gate;
      const approval = gate.approvals[0];
      if (approval === undefined) return false;
      if ((approval.webhookDeadLetters ?? []).length === 0) return false;
      approvalId = approval.id;
      return true;
    });
    const stopped = await call(ts.base, 'POST', '/control/extensions/releases/stop');
    assert.equal(stopped.status, 200);
    const summary = resultsOf(await call(ts.base, 'GET', '/control/extensions/releases'))[
      'releases'
    ] as { gate: { webhookSigning: unknown; deadLetterRedrive: unknown } };
    assert.deepEqual(summary.gate.webhookSigning, {
      activeKeyId: 'k1',
      keyIds: ['k1'],
    });
    assert.deepEqual(summary.gate.deadLetterRedrive, {
      delayMs: 60_000,
      maxRedrives: 2,
      backoffMultiplier: 2,
      maxDelayMs: 3_600_000,
    });
    assert.ok(approvalId.length > 0);
    const invalid = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${approvalId}/dead-letters/replay`,
      { recipient: 7 },
    );
    assertProblem(invalid, 404, 'E_NOT_FOUND');
    const invalidBody = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${approvalId}/dead-letters/replay`,
      {},
    );
    assertProblem(invalidBody, 400, 'E_VALIDATION_FAILED');
    shouldFail = false;
    const replayed = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${approvalId}/dead-letters/replay`,
      { recipient: 0 },
    );
    assert.equal(replayed.status, 200);
    const results = resultsOf(replayed);
    assert.equal(results['delivered'], 1);
    const approval = results['approval'] as {
      webhookAt: number | null;
      webhookDeadLetters: readonly unknown[];
      webhookDeliveries: readonly unknown[];
    };
    assert.equal(typeof approval.webhookAt, 'number');
    assert.deepEqual(approval.webhookDeadLetters, []);
    assert.deepEqual(approval.webhookDeliveries, [
      { recipient: 0, attempts: 0, deliveredAt: approval.webhookAt },
    ]);
    const lastContext = contexts[contexts.length - 1]!;
    assert.equal(lastContext.attempt, 1);
    assert.equal(lastContext.signature?.keyId, 'k1');
    assert.equal(
      verifyExtensionReleaseGateWebhookSignature(
        'server-signing-secret',
        lastContext.signature!.timestamp,
        payloads[payloads.length - 1]!,
        lastContext.signature!.signature,
      ),
      true,
    );
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


test('release gate webhook dead letters redrive automatically up to the bounded budget', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-redrive-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  let clock = 1_000;
  let failing = true;
  const attempts: number[] = [];
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000 },
    releaseGateFile: gateFile,
    releaseGateWebhook: (_payload, delivery) => {
      attempts.push(delivery.attempt);
      if (failing) throw new Error('recipient unavailable');
    },
    releaseGateRetry: { maxAttempts: 1, backoffMs: 100 },
    releaseGateDeadLetterRedrive: { delayMs: 100, maxRedrives: 2 },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    let approval = surface.releases()!.gate!.approvals[0]!;
    assert.deepEqual(approval.webhookDeliveries, [{ recipient: 0, attempts: 1 }]);
    assert.deepEqual(approval.webhookDeadLetters, [
      { recipient: 0, attempts: 1, failedAt: 1_000, nextRedriveAt: 1_100 },
    ]);
    clock = 1_099;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    assert.equal(attempts.length, 1);

    clock = 1_100;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    approval = surface.releases()!.gate!.approvals[0]!;
    assert.deepEqual(approval.webhookDeliveries, [
      { recipient: 0, attempts: 1, redrives: 1 },
    ]);
    assert.deepEqual(approval.webhookDeadLetters, [
      { recipient: 0, attempts: 1, failedAt: 1_100, nextRedriveAt: 1_300 },
    ]);
    assert.deepEqual(attempts, [1, 1]);

    failing = false;
    clock = 1_299;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    assert.deepEqual(attempts, [1, 1]);
    clock = 1_300;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 1);
    approval = surface.releases()!.gate!.approvals[0]!;
    assert.equal(approval.webhookAt, 1_300);
    assert.deepEqual(approval.webhookDeliveries, [
      { recipient: 0, attempts: 0, deliveredAt: 1_300, redrives: 2 },
    ]);
    assert.deepEqual(approval.webhookDeadLetters, []);
    assert.deepEqual(attempts, [1, 1, 1]);
    clock = 1_400;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    assert.equal(attempts.length, 3);
    const stored = JSON.parse(readFileSync(gateFile, 'utf8')) as {
      records: readonly ReleaseGateApprovalRecord[];
    };
    assert.deepEqual(stored.records[0]?.webhookDeliveries, approval.webhookDeliveries);
    assert.equal(stored.records[0]?.webhookAt, 1_300);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate dead-letter redrive stops at its budget and manual replay resets it', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-redrive-budget-'));
  const manifest = join(dir, 'releases.json');
  let clock = 1_000;
  let failing = true;
  const attempts: number[] = [];
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000 },
    releaseGateWebhook: (_payload, delivery) => {
      attempts.push(delivery.attempt);
      if (failing) throw new Error('recipient unavailable');
    },
    releaseGateRetry: { maxAttempts: 1, backoffMs: 0 },
    releaseGateDeadLetterRedrive: { delayMs: 100, maxRedrives: 1 },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    clock = 1_100;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    let approval = surface.releases()!.gate!.approvals[0]!;
    assert.deepEqual(approval.webhookDeliveries, [
      { recipient: 0, attempts: 1, redrives: 1 },
    ]);
    assert.deepEqual(approval.webhookDeadLetters, [
      { recipient: 0, attempts: 1, failedAt: 1_100 },
    ]);
    clock = 5_000;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    assert.equal(attempts.length, 2);
    assert.deepEqual(surface.releases()!.gate!.approvals[0]!.webhookDeadLetters, [
      { recipient: 0, attempts: 1, failedAt: 1_100 },
    ]);

    failing = false;
    const replayed = await surface.replayReleaseGateDeadLetter(approval.id, { recipient: 0 });
    assert.equal(replayed.delivered, 1);
    assert.equal(replayed.approval.webhookAt, 5_000);
    assert.deepEqual(replayed.approval.webhookDeliveries, [
      { recipient: 0, attempts: 0, deliveredAt: 5_000 },
    ]);
    assert.equal(Object.hasOwn(replayed.approval.webhookDeliveries![0]!, 'redrives'), false);
    assert.deepEqual(replayed.approval.webhookDeadLetters, []);
    assert.deepEqual(attempts, [1, 1, 1]);
    approval = replayed.approval;
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate dead-letter redrive respects the approval deadline', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-redrive-expiry-'));
  const manifest = join(dir, 'releases.json');
  let clock = 1_000;
  const calls: number[] = [];
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 1_000 },
    releaseGateWebhook: () => {
      calls.push(clock);
      throw new Error('recipient unavailable');
    },
    releaseGateRetry: { maxAttempts: 1, backoffMs: 0 },
    releaseGateDeadLetterRedrive: { delayMs: 1_200, maxRedrives: 3 },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    const approval = surface.releases()!.gate!.approvals[0]!;
    assert.equal(approval.expiresAt, 2_000);
    assert.deepEqual(approval.webhookDeadLetters, [
      { recipient: 0, attempts: 1, failedAt: 1_000 },
    ]);
    clock = 2_001;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    assert.equal(calls.length, 1);
    assert.deepEqual(surface.releases()!.gate!.approvals[0]!.webhookDeadLetters, [
      { recipient: 0, attempts: 1, failedAt: 1_000 },
    ]);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate dead-letter redrive leaves already delivered recipients untouched', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-redrive-siblings-'));
  const manifest = join(dir, 'releases.json');
  let clock = 1_000;
  let failingFirst = true;
  const deliveredTo: number[] = [];
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000 },
    releaseGateWebhook: [
      (_payload, delivery) => {
        if (failingFirst) throw new Error('first recipient unavailable');
        deliveredTo.push(delivery.recipient);
      },
      (_payload, delivery) => {
        deliveredTo.push(delivery.recipient);
      },
    ],
    releaseGateRetry: { maxAttempts: 1, backoffMs: 0 },
    releaseGateDeadLetterRedrive: { delayMs: 100, maxRedrives: 1 },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 1);
    let approval = surface.releases()!.gate!.approvals[0]!;
    assert.deepEqual(approval.webhookDeliveries, [
      { recipient: 0, attempts: 1 },
      { recipient: 1, attempts: 0, deliveredAt: 1_000 },
    ]);
    assert.deepEqual(approval.webhookDeadLetters, [
      { recipient: 0, attempts: 1, failedAt: 1_000, nextRedriveAt: 1_100 },
    ]);
    failingFirst = false;
    clock = 1_100;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 1);
    approval = surface.releases()!.gate!.approvals[0]!;
    assert.equal(approval.webhookAt, 1_100);
    assert.deepEqual(approval.webhookDeliveries, [
      { recipient: 0, attempts: 0, deliveredAt: 1_100, redrives: 1 },
      { recipient: 1, attempts: 0, deliveredAt: 1_000 },
    ]);
    assert.deepEqual(approval.webhookDeadLetters, []);
    assert.deepEqual(deliveredTo, [1, 0]);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate signing keys expire, fall back and report lifecycle status', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-signing-expiry-'));
  const manifest = join(dir, 'releases.json');
  let clock = 1_000;
  const payloads: Array<Record<string, unknown>> = [];
  const contexts: Array<{
    readonly recipient: number;
    readonly attempt: number;
    readonly signature?: {
      readonly algorithm: string;
      readonly keyId: string;
      readonly timestamp: number;
      readonly signature: string;
    };
  }> = [];
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'] },
    releaseGateWebhook: (webhook, delivery) => {
      payloads.push(webhook as unknown as Record<string, unknown>);
      contexts.push(delivery);
    },
    releaseGateWebhookSigning: [
      { id: 'k1', secret: 's1', expiresAt: 2_000 },
      { id: 'k2', secret: 's2' },
    ],
    releaseGateSignatureTolerance: { toleranceMs: 120_000 },
    releaseSigningRevocationsFile: join(dir, 'revocations.json'),
    now: () => clock,
  });
  try {
    assert.deepEqual(surface.releaseSigningKeys(), {
      toleranceMs: 120_000,
      keys: [
        { id: 'k1', status: 'active', expiresAt: 2_000 },
        { id: 'k2', status: 'standby', expiresAt: null },
      ],
      revocations: [],
    });
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    const gate = surface.releases()!.gate!;
    assert.equal(gate.signatureToleranceMs, 120_000);
    assert.deepEqual(gate.signingKeys, [
      { id: 'k1', status: 'active', expiresAt: 2_000 },
      { id: 'k2', status: 'standby', expiresAt: null },
    ]);
    assert.deepEqual(gate.signingRevocations, []);
    assert.deepEqual(gate.webhookSigning, { activeKeyId: 'k1', keyIds: ['k1', 'k2'] });

    clock = 2_000;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 1);
    assert.equal(contexts.length, 1);
    assert.equal(contexts[0]?.signature?.keyId, 'k2');
    assert.equal(contexts[0]?.signature?.timestamp, 2_000);
    assert.equal(
      contexts[0]?.signature?.signature,
      signExtensionReleaseGateWebhook('s2', 2_000, payloads[0]!),
    );
    assert.equal(
      verifyExtensionReleaseGateWebhookSignature(
        's2',
        2_000,
        payloads[0]!,
        contexts[0]!.signature!.signature,
      ),
      true,
    );
    assert.deepEqual(surface.releaseSigningKeys().keys, [
      { id: 'k1', status: 'expired', expiresAt: 2_000 },
      { id: 'k2', status: 'active', expiresAt: null },
    ]);
  } finally {
    surface.close();
  }

  const expiredHarness = createPorts({ timeoutMs: 0 });
  expiredHarness.configured.set('ai', '1.0.0');
  const expiredDir = mkdtempSync(join(tmpdir(), 'novadb-extrel-signing-expired-'));
  const expiredManifest = join(expiredDir, 'releases.json');
  const expiredContexts: unknown[] = [];
  const expired = new ExtensionUpgradeSurface(expiredHarness.ports, {
    releaseManifest: expiredManifest,
    releaseGate: { actions: ['updated'] },
    releaseGateWebhook: (_webhook, delivery) => {
      expiredContexts.push(delivery);
    },
    releaseGateWebhookSigning: [{ id: 'k1', secret: 's1', expiresAt: 4_000 }],
    now: () => 5_000,
  });
  try {
    assert.deepEqual(expired.releaseSigningKeys(), {
      toleranceMs: 300_000,
      keys: [{ id: 'k1', status: 'expired', expiresAt: 4_000 }],
      revocations: [],
    });
    writeManifest(expiredManifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await expired.refreshReleases();
    writeManifest(expiredManifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await expired.refreshReleases();
    assert.equal(await expired.dispatchReleaseGateWebhooks(), 0);
    assert.equal(expiredContexts.length, 0);
    const approval = expired.releases()!.gate!.approvals[0]!;
    assert.equal(approval.state, 'pending');
    assert.equal(approval.webhookAt, undefined);
  } finally {
    expired.close();
    rmSync(expiredDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }

  const offHarness = createPorts({ timeoutMs: 0 });
  const offSurface = new ExtensionUpgradeSurface(offHarness.ports, {
    releaseManifest: '/tmp/novadb-signing-off-releases.json',
    releaseGate: { actions: ['updated'] },
  });
  try {
    assert.deepEqual(offSurface.releaseSigningKeys(), {
      toleranceMs: 300_000,
      keys: [],
      revocations: [],
    });
  } finally {
    offSurface.close();
  }
});

test('release gate signing revocations persist, share across nodes and fall back to standby keys', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-signing-revoke-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  const revocationsFile = join(dir, EXTENSION_RELEASE_SIGNING_REVOCATIONS_FILE);
  let clock = 1_000;
  const build = (
    label: string,
  ): {
    readonly surface: ExtensionUpgradeSurface;
    readonly contexts: Array<{
      readonly recipient: number;
      readonly attempt: number;
      readonly signature?: {
        readonly algorithm: string;
        readonly keyId: string;
        readonly timestamp: number;
        readonly signature: string;
      };
    }>;
    readonly payloads: Array<Record<string, unknown>>;
  } => {
    const harness = createPorts({ timeoutMs: 0 });
    harness.configured.set('ai', '1.0.0');
    const contexts: Array<{
      readonly recipient: number;
      readonly attempt: number;
      readonly signature?: {
        readonly algorithm: string;
        readonly keyId: string;
        readonly timestamp: number;
        readonly signature: string;
      };
    }> = [];
    const payloads: Array<Record<string, unknown>> = [];
    const surface = new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: manifest,
      releaseGate: { actions: ['updated'] },
      releaseGateFile: gateFile,
      releaseSigningRevocationsFile: revocationsFile,
      releaseGateWebhook: (webhook, delivery) => {
        payloads.push(webhook as unknown as Record<string, unknown>);
        contexts.push(delivery);
      },
      releaseGateWebhookSigning: [
        { id: 'k1', secret: 's1' },
        { id: 'k2', secret: 's2' },
      ],
      now: () => clock,
    });
    void label;
    return { surface, contexts, payloads };
  };
  const a = build('a');
  const b = build('b');
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await a.surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await a.surface.refreshReleases();
    assert.equal(a.surface.releases()!.gate!.approvals[0]?.state, 'pending');

    const revoked = b.surface.revokeReleaseSigningKey({ keyId: 'k1', reason: 'leaked secret' });
    assert.deepEqual(revoked, { keyId: 'k1', revokedAt: 1_000, reason: 'leaked secret' });
    const repeated = b.surface.revokeReleaseSigningKey({ keyId: 'k1', reason: 'ignored' });
    assert.deepEqual(repeated, revoked);
    assert.equal(b.surface.releaseSigningKeys().revocations.length, 1);
    const onDisk = JSON.parse(readFileSync(revocationsFile, 'utf8')) as {
      schema: number;
      manifest: string;
      revocations: readonly unknown[];
    };
    assert.equal(onDisk.schema, EXTENSION_RELEASE_SIGNING_REVOCATIONS_SCHEMA);
    assert.equal(onDisk.manifest, manifest);
    assert.deepEqual(onDisk.revocations, [revoked]);

    const audit = a.surface.releaseSigningKeys();
    assert.deepEqual(audit.revocations, [revoked]);
    assert.deepEqual(audit.keys, [
      { id: 'k1', status: 'revoked', expiresAt: null },
      { id: 'k2', status: 'active', expiresAt: null },
    ]);
    assert.equal(await a.surface.dispatchReleaseGateWebhooks(), 1);
    assert.equal(a.contexts.length, 1);
    assert.equal(a.contexts[0]?.signature?.keyId, 'k2');
    assert.equal(
      a.contexts[0]?.signature?.signature,
      signExtensionReleaseGateWebhook('s2', 1_000, a.payloads[0]!),
    );
    assert.equal(
      verifyExtensionReleaseGateWebhookSignature(
        's2',
        1_000,
        a.payloads[0]!,
        a.contexts[0]!.signature!.signature,
      ),
      true,
    );
    assert.equal(a.surface.releases()!.gate!.approvals[0]?.webhookAt, 1_000);

    assert.throws(
      () => a.surface.revokeReleaseSigningKey({ keyId: 'missing' }),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_NOT_FOUND' &&
        /not configured/.test(error.message),
    );
    assert.throws(
      () => a.surface.revokeReleaseSigningKey({ keyId: 'bad id' }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );
    assert.throws(
      () => a.surface.revokeReleaseSigningKey(null),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );
  } finally {
    a.surface.close();
    b.surface.close();
  }

  const sharedHarness = createPorts({ timeoutMs: 0 });
  sharedHarness.configured.set('ai', '1.0.0');
  const sharedDir = mkdtempSync(join(tmpdir(), 'novadb-extrel-signing-revoke-shared-'));
  const sharedManifest = join(sharedDir, 'releases.json');
  const sharedGateFile = join(sharedDir, EXTENSION_RELEASE_GATE_FILE);
  const sharedRevocations = join(sharedDir, EXTENSION_RELEASE_SIGNING_REVOCATIONS_FILE);
  const contexts: unknown[] = [];
  const shared = new ExtensionUpgradeSurface(sharedHarness.ports, {
    releaseManifest: sharedManifest,
    releaseGate: { actions: ['updated'] },
    releaseGateFile: sharedGateFile,
    releaseSigningRevocationsFile: sharedRevocations,
    releaseGateWebhook: (_webhook, delivery) => {
      contexts.push(delivery);
    },
    releaseGateWebhookSigning: [
      { id: 'k1', secret: 's1' },
      { id: 'k2', secret: 's2' },
    ],
    now: () => clock,
  });
  try {
    shared.revokeReleaseSigningKey({ keyId: 'k1', reason: 'leaked' });
    const second = shared.revokeReleaseSigningKey({ keyId: 'k2' });
    assert.deepEqual(second, { keyId: 'k2', revokedAt: 1_000 });
    assert.equal(Object.hasOwn(second, 'reason'), false);
    assert.deepEqual(shared.releaseSigningKeys().keys, [
      { id: 'k1', status: 'revoked', expiresAt: null },
      { id: 'k2', status: 'revoked', expiresAt: null },
    ]);
    writeManifest(sharedManifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await shared.refreshReleases();
    writeManifest(sharedManifest, { ai: { version: '3.0.0', entry: 'ai/3.0.0/index.js' } });
    await shared.refreshReleases();
    assert.equal(await shared.dispatchReleaseGateWebhooks(), 0);
    assert.equal(contexts.length, 0);
    assert.equal(shared.releases()!.gate!.approvals[0]?.webhookAt, undefined);
  } finally {
    shared.close();
    rmSync(sharedDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }

  const unsigned = new ExtensionUpgradeSurface(createPorts().ports, {
    releaseManifest: '/tmp/novadb-signing-unsigned-releases.json',
    releaseGate: { actions: ['updated'] },
  });
  assert.throws(
    () => unsigned.revokeReleaseSigningKey({ keyId: 'k1' }),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_NOT_FOUND' &&
      /webhook signing is not configured/.test(error.message),
  );
  unsigned.close();
  const gateless = new ExtensionUpgradeSurface(createPorts().ports, {
    releaseManifest: '/tmp/novadb-signing-gateless-releases.json',
  });
  assert.throws(
    () => gateless.revokeReleaseSigningKey({ keyId: 'k1' }),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_NOT_FOUND' &&
      /approval gate is not configured/.test(error.message),
  );
  gateless.close();

  const capDir = mkdtempSync(join(tmpdir(), 'novadb-extrel-signing-revoke-cap-'));
  const capRevocations = join(capDir, 'revocations.json');
  writeFileSync(
    capRevocations,
    JSON.stringify({
      schema: EXTENSION_RELEASE_SIGNING_REVOCATIONS_SCHEMA,
      manifest: join(capDir, 'releases.json'),
      revocations: Array.from({ length: MAX_EXTENSION_RELEASE_SIGNING_REVOCATIONS }, (_, index) => ({
        keyId: `old${index}`,
        revokedAt: index + 1,
      })),
    }),
    'utf8',
  );
  const cap = new ExtensionUpgradeSurface(createPorts().ports, {
    releaseManifest: join(capDir, 'releases.json'),
    releaseGate: { actions: ['updated'] },
    releaseSigningRevocationsFile: capRevocations,
    releaseGateWebhookSigning: [{ id: 'k1', secret: 's1' }],
  });
  try {
    assert.throws(
      () => cap.revokeReleaseSigningKey({ keyId: 'k1' }),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_VALIDATION_FAILED' &&
        /at most 32 signing key revocations are retained/.test(error.message),
    );
    assert.equal(cap.releaseSigningKeys().revocations.length, MAX_EXTENSION_RELEASE_SIGNING_REVOCATIONS);
  } finally {
    cap.close();
    rmSync(capDir, { recursive: true, force: true });
  }
});

test('release gate signing tolerance and revocation options validate closed shapes', () => {
  assert.equal(
    parseExtensionReleaseOptions({ manifest: '/m.json', signatureTolerance: 1_500 })
      ?.signatureTolerance,
    1_500,
  );
  assert.equal(
    parseExtensionReleaseOptions({
      manifest: '/m.json',
      signatureTolerance: { toleranceMs: 250 },
    })?.signatureTolerance,
    250,
  );
  assert.equal(
    parseExtensionReleaseOptions({ manifest: '/m.json', signatureTolerance: null })
      ?.signatureTolerance,
    300_000,
  );
  assert.deepEqual(
    parseExtensionReleaseOptions({
      manifest: '/m.json',
      webhookSigning: [{ id: 'k', secret: 's', expiresAt: 50 }],
    })?.webhookSigning,
    [{ id: 'k', secret: 's', expiresAt: 50 }],
  );
  for (const [signatureTolerance, path] of [
    ['always', 'extensionReleases.signatureTolerance'],
    [-1, 'extensionReleases.signatureTolerance'],
    [{ toleranceMs: -1 }, 'extensionReleases.signatureTolerance.toleranceMs'],
    [{ extra: 1 }, 'extensionReleases.signatureTolerance.extra'],
  ] as const) {
    assert.throws(
      () => parseExtensionReleaseOptions({ manifest: '/m.json', signatureTolerance }),
      (error: unknown) => error instanceof ConfigError && error.path === path,
    );
  }

  const harness = createPorts();
  for (const releaseSigningRevocationsFile of ['', 5, false]) {
    assert.throws(
      () =>
        new ExtensionUpgradeSurface(harness.ports, {
          releaseManifest: '/tmp/releases.json',
          releaseSigningRevocationsFile: releaseSigningRevocationsFile as unknown as string,
        }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.path === 'extensionUpgrades.releaseSigningRevocationsFile',
    );
  }
  for (const releaseGateSignatureTolerance of ['x', -1, { toleranceMs: 4_000_000 }, { extra: 1 }]) {
    assert.throws(
      () =>
        new ExtensionUpgradeSurface(harness.ports, {
          releaseManifest: '/tmp/releases.json',
          releaseGateSignatureTolerance: releaseGateSignatureTolerance as never,
        }),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.path.startsWith('extensionUpgrades.releaseGateSignatureTolerance'),
    );
  }
  const accepted = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: '/tmp/releases.json',
    releaseGate: { actions: ['updated'] },
    releaseSigningRevocationsFile: join(tmpdir(), 'novadb-signing-accepted-revocations.json'),
    releaseGateSignatureTolerance: 0,
  });
  assert.equal(accepted.releaseSigningKeys().toleranceMs, 0);
  assert.equal(accepted.releaseSigningKeys().revocations.length, 0);
  accepted.close();
  const gateless = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: '/tmp/releases.json',
  });
  assert.deepEqual(gateless.releaseSigningKeys(), {
    toleranceMs: 300_000,
    keys: [],
    revocations: [],
  });
  gateless.close();
  const memoryRevocations = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: '/tmp/releases.json',
    releaseGate: { actions: ['updated'] },
    releaseGateWebhookSigning: [{ id: 'k1', secret: 's1' }],
  });
  const firstRevocation = memoryRevocations.revokeReleaseSigningKey({ keyId: 'k1' });
  assert.equal(firstRevocation.keyId, 'k1');
  assert.equal(typeof firstRevocation.revokedAt, 'number');
  assert.deepEqual(memoryRevocations.revokeReleaseSigningKey({ keyId: 'k1' }), firstRevocation);
  assert.deepEqual(memoryRevocations.releaseSigningKeys(), {
    toleranceMs: 300_000,
    keys: [{ id: 'k1', status: 'revoked', expiresAt: null }],
    revocations: [firstRevocation],
  });
  memoryRevocations.close();
});

test('signing key routes report statuses and revoke keys over HTTP', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-signing-http-'));
  const manifest = join(dir, 'releases.json');
  const expiresAt = Date.now() + 3_600_000;
  const ts = await start({
    ports: harness.ports,
    dir,
    releases: {
      manifest,
      gate: { actions: ['updated'] },
      webhook: () => undefined,
      webhookSigning: [
        { id: 'k1', secret: 's1', expiresAt },
        { id: 'k2', secret: 's2' },
      ],
      signatureTolerance: 90_000,
    },
  });
  try {
    assert.deepEqual(
      resultsOf(await call(ts.base, 'GET', '/control/extensions/releases/signing-keys'))[
        'signingKeys'
      ],
      {
        toleranceMs: 90_000,
        keys: [
          { id: 'k1', status: 'active', expiresAt },
          { id: 'k2', status: 'standby', expiresAt: null },
        ],
        revocations: [],
      },
    );
    assertProblem(
      await call(ts.base, 'GET', '/control/extensions/releases/signing-keys?limit=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/releases/signing-keys/revoke?x=1', {
        keyId: 'k1',
      }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/releases/signing-keys/revoke', {
        keyId: 'bad id',
      }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/releases/signing-keys/revoke', {
        keyId: 'missing',
      }),
      404,
      'E_NOT_FOUND',
    );
    const revokedResult = await call(
      ts.base,
      'POST',
      '/control/extensions/releases/signing-keys/revoke',
      { keyId: 'k1', reason: 'rotated' },
    );
    const revokedResults = resultsOf(revokedResult);
    const revocation = revokedResults['revocation'] as Record<string, unknown>;
    assert.equal(revocation['keyId'], 'k1');
    assert.equal(revocation['reason'], 'rotated');
    assert.equal(typeof revocation['revokedAt'], 'number');
    const releases = revokedResults['releases'] as {
      gate: { signingKeys: unknown; signingRevocations: unknown };
    };
    assert.deepEqual(releases.gate.signingKeys, [
      { id: 'k1', status: 'revoked', expiresAt },
      { id: 'k2', status: 'active', expiresAt: null },
    ]);
    assert.deepEqual(releases.gate.signingRevocations, [revocation]);
    const onDisk = JSON.parse(
      readFileSync(join(dir, EXTENSION_RELEASE_SIGNING_REVOCATIONS_FILE), 'utf8'),
    ) as { schema: number; manifest: string; revocations: readonly unknown[] };
    assert.equal(onDisk.schema, EXTENSION_RELEASE_SIGNING_REVOCATIONS_SCHEMA);
    assert.equal(onDisk.manifest, manifest);
    assert.deepEqual(onDisk.revocations, [revocation]);
    assert.deepEqual(
      resultsOf(await call(ts.base, 'GET', '/control/extensions/releases/signing-keys'))[
        'signingKeys'
      ],
      {
        toleranceMs: 90_000,
        keys: releases.gate.signingKeys,
        revocations: [revocation],
      },
    );
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }

  const unsignedDir = mkdtempSync(join(tmpdir(), 'novadb-extrel-signing-http-off-'));
  const unsignedManifest = join(unsignedDir, 'releases.json');
  const unsigned = await start({
    ports: createPorts().ports,
    dir: unsignedDir,
    releases: { manifest: unsignedManifest, gate: { actions: ['updated'] } },
  });
  try {
    assert.deepEqual(
      resultsOf(await call(unsigned.base, 'GET', '/control/extensions/releases/signing-keys'))[
        'signingKeys'
      ],
      { toleranceMs: 300_000, keys: [], revocations: [] },
    );
    assertProblem(
      await call(unsigned.base, 'POST', '/control/extensions/releases/signing-keys/revoke', {
        keyId: 'k1',
      }),
      404,
      'E_NOT_FOUND',
    );
  } finally {
    await unsigned.close();
    rmSync(unsignedDir, { recursive: true, force: true });
  }
});

test('release gate webhook redrive backs off exponentially with a ceiling and reports configuration', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-redrive-backoff-'));
  const manifest = join(dir, 'releases.json');
  let clock = 1_000;
  let failing = true;
  const contexts: Array<{
    readonly recipient: number;
    readonly recipientId: string;
    readonly message?: string;
  }> = [];
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000 },
    releaseGateWebhook: [
      {
        id: 'primary',
        template: 'Release {{slotId}} {{action}}',
        callback: (_payload, delivery) => {
          contexts.push({
            recipient: delivery.recipient,
            recipientId: delivery.recipientId,
            ...(delivery.message === undefined ? {} : { message: delivery.message }),
          });
          if (failing) throw new Error('primary unavailable');
        },
      },
      (_payload, delivery) => {
        contexts.push({ recipient: delivery.recipient, recipientId: delivery.recipientId });
      },
    ],
    releaseGateRetry: { maxAttempts: 1, backoffMs: 0 },
    releaseGateDeadLetterRedrive: {
      delayMs: 100,
      maxRedrives: 3,
      backoffMultiplier: 2,
      maxDelayMs: 250,
    },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    const summary = surface.releases()!.gate!;
    assert.deepEqual(summary.deadLetterRedrive, {
      delayMs: 100,
      maxRedrives: 3,
      backoffMultiplier: 2,
      maxDelayMs: 250,
    });
    assert.deepEqual(summary.webhooks, [
      { id: 'primary', template: 'Release {{slotId}} {{action}}' },
      { id: 'recipient-1' },
    ]);
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 1);
    assert.deepEqual(contexts, [
      {
        recipient: 0,
        recipientId: 'primary',
        message: 'Release ai updated',
      },
      { recipient: 1, recipientId: 'recipient-1' },
    ]);
    let approval = surface.releases()!.gate!.approvals[0]!;
    assert.deepEqual(approval.webhookDeadLetters, [
      { recipient: 0, attempts: 1, failedAt: 1_000, nextRedriveAt: 1_100 },
    ]);
    assert.deepEqual(approval.webhookDeliveries, [
      { recipient: 0, attempts: 1 },
      { recipient: 1, attempts: 0, deliveredAt: 1_000 },
    ]);

    clock = 1_100;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    approval = surface.releases()!.gate!.approvals[0]!;
    assert.deepEqual(approval.webhookDeliveries, [
      { recipient: 0, attempts: 1, redrives: 1 },
      { recipient: 1, attempts: 0, deliveredAt: 1_000 },
    ]);
    assert.deepEqual(approval.webhookDeadLetters, [
      { recipient: 0, attempts: 1, failedAt: 1_100, nextRedriveAt: 1_300 },
    ]);

    clock = 1_300;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    approval = surface.releases()!.gate!.approvals[0]!;
    assert.deepEqual(approval.webhookDeadLetters, [
      { recipient: 0, attempts: 1, failedAt: 1_300, nextRedriveAt: 1_550 },
    ]);

    clock = 1_549;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    clock = 1_550;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    approval = surface.releases()!.gate!.approvals[0]!;
    assert.deepEqual(approval.webhookDeliveries, [
      { recipient: 0, attempts: 1, redrives: 3 },
      { recipient: 1, attempts: 0, deliveredAt: 1_000 },
    ]);
    assert.deepEqual(approval.webhookDeadLetters, [
      { recipient: 0, attempts: 1, failedAt: 1_550 },
    ]);
    clock = 9_000;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    assert.equal(contexts.filter((entry) => entry.recipient === 0).length, 4);

    failing = false;
    const replayed = await surface.replayReleaseGateDeadLetter(
      approval.id,
      { recipient: 0 },
    );
    assert.equal(replayed.delivered, 1);
    assert.equal(replayed.approval.webhookAt, 9_000);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate webhook routing filters recipients, renders templates and completes unmatched records', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  harness.configured.set('mqs', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-webhook-routing-'));
  const manifest = join(dir, 'releases.json');
  let clock = 1_000;
  const received: Array<{
    readonly id: string;
    readonly slot: string;
    readonly message?: string | undefined;
  }> = [];
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000 },
    releaseGateWebhook: {
      id: 'ai-updates',
      when: 'slot == "ai" && action == "updated"',
      template:
        '{{slotId}} {{fromVersion}}->{{toVersion}} at {{requestedAt}} until {{expiresAt}} {{quorum}}/{{signoffs}}',
      callback: (_payload, delivery) => {
        received.push({
          id: delivery.recipientId,
          slot: _payload.slotId,
          ...(delivery.message === undefined ? {} : { message: delivery.message }),
        });
      },
    },
    now: () => clock,
  });
  try {
    writeManifest(manifest, {
      ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' },
      mqs: { version: '1.0.0', entry: 'mqs/1.0.0/index.js' },
    });
    await surface.refreshReleases();
    writeManifest(manifest, {
      ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' },
      mqs: { version: '1.0.1', entry: 'mqs/1.0.1/index.js' },
    });
    await surface.refreshReleases();
    const summary = surface.releases()!.gate!;
    assert.deepEqual(summary.webhooks, [
      {
        id: 'ai-updates',
        when: 'slot == "ai" && action == "updated"',
        template:
          '{{slotId}} {{fromVersion}}->{{toVersion}} at {{requestedAt}} until {{expiresAt}} {{quorum}}/{{signoffs}}',
      },
    ]);
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 1);
    assert.deepEqual(received, [
      {
        id: 'ai-updates',
        slot: 'ai',
        message: 'ai 1.0.0->2.0.0 at 1000 until 61000 1/0',
      },
    ]);
    const approvals = surface.releases()!.gate!.approvals;
    const ai = approvals.find((entry) => entry.slotId === 'ai')!;
    const mqs = approvals.find((entry) => entry.slotId === 'mqs')!;
    assert.equal(ai.webhookAt, 1_000);
    assert.deepEqual(ai.webhookDeliveries, [
      { recipient: 0, attempts: 0, deliveredAt: 1_000 },
    ]);
    assert.equal(mqs.webhookAt, 1_000);
    assert.equal(mqs.webhookDeliveries, undefined);
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);

    const multi = new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: join(dir, 'other.json'),
      releaseGate: { actions: ['updated'], ttlMs: 60_000 },
      releaseGateWebhook: [
        {
          id: 'ai-only',
          when: 'slot == "ai"',
          callback: () => {
            received.push({ id: 'ai-only', slot: 'ai', message: '' });
          },
        },
        {
          id: 'major',
          when: 'majorDelta >= 1',
          callback: (_payload) => {
            received.push({ id: 'major', slot: _payload.slotId, message: '' });
          },
        },
      ],
    });
    multi.close();
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate routing skips records pruned while completing unmatched records', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  harness.configured.set('mqs', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-routing-prune-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  let clock = 1_000;
  let prune = false;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 60_000 },
    releaseGateFile: gateFile,
    releaseGateWebhook: {
      id: 'ai-only',
      when: 'slot == "ai"',
      callback: () => {
        if (prune) {
          writeFileSync(
            gateFile,
            JSON.stringify({ schema: EXTENSION_RELEASE_GATE_SCHEMA, manifest, records: [] }),
            { mode: 0o600 },
          );
        }
      },
    },
    now: () => clock,
  });
  try {
    writeManifest(manifest, {
      ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' },
      mqs: { version: '1.0.0', entry: 'mqs/1.0.0/index.js' },
    });
    await surface.refreshReleases();
    writeManifest(manifest, {
      ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' },
      mqs: { version: '1.0.1', entry: 'mqs/1.0.1/index.js' },
    });
    await surface.refreshReleases();
    assert.equal(surface.releases()!.gate!.approvals.length, 2);
    prune = true;
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    assert.deepEqual(surface.releases()!.gate!.approvals, []);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate webhook recipient descriptors validate closed shapes and templates', () => {
  const callback = (): void => {};
  const descriptor = {
    id: 'ops',
    callback,
    when: 'slot == "ai"',
    template: '{{slotId}} {{action}}',
  };
  assert.deepEqual(
    parseExtensionReleaseOptions({ manifest: '/m.json', webhook: descriptor })?.webhook,
    descriptor,
  );
  assert.deepEqual(
    parseExtensionReleaseOptions({ manifest: '/m.json', webhook: [callback, descriptor] })?.webhook,
    [callback, descriptor],
  );
  const expectError = (webhook: unknown, expectedPath: string): void => {
    assert.throws(
      () => parseExtensionReleaseOptions({ manifest: '/m.json', webhook }),
      (error: unknown) => error instanceof ConfigError && error.path === expectedPath,
    );
  };
  expectError('nope', 'extensionReleases.webhook');
  expectError([], 'extensionReleases.webhook');
  expectError(Array.from({ length: 9 }, () => callback), 'extensionReleases.webhook');
  expectError([callback, null], 'extensionReleases.webhook[1]');
  expectError([callback, 7], 'extensionReleases.webhook[1]');
  expectError([callback, { callback, extra: 1 }], 'extensionReleases.webhook[1].extra');
  expectError([callback, { id: 'ops' }], 'extensionReleases.webhook[1].callback');
  expectError([callback, { callback: 'x' }], 'extensionReleases.webhook[1].callback');
  expectError([callback, { id: 5, callback }], 'extensionReleases.webhook[1].id');
  expectError([callback, { id: 'bad id', callback }], 'extensionReleases.webhook[1].id');
  expectError([callback, { id: '', callback }], 'extensionReleases.webhook[1].id');
  expectError(
    [callback, { callback, when: 5 }],
    'extensionReleases.webhook[1].when',
  );
  expectError(
    [callback, { callback, template: 5 }],
    'extensionReleases.webhook[1].template',
  );
  expectError(
    [callback, { callback, template: '{{nope}}' }],
    'extensionReleases.webhook[1].template',
  );
  expectError(
    [callback, { id: 'dup', callback }, { id: 'dup', callback }],
    'extensionReleases.webhook[2]',
  );
  const harness = createPorts({ timeoutMs: 0 });
  assert.throws(
    () =>
      new ExtensionUpgradeSurface(harness.ports, {
        releaseGateWebhook: { callback: 'x' } as never,
      }),
    (error: unknown) =>
      error instanceof ConfigError &&
      error.path === 'extensionUpgrades.releaseGateWebhook.callback',
  );
  const inert = new ExtensionUpgradeSurface(harness.ports, { releaseGateWebhook: null });
  inert.close();
});

test('release gate reminder dead letters park, redrive exponentially and clear on delivery', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-reminder-dead-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  let clock = 1_000;
  let failing = true;
  let attempts = 0;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: {
      actions: ['updated'],
      ttlMs: 60_000,
      remindBeforeMs: 10_000,
    },
    releaseGateFile: gateFile,
    releaseGateReminder: () => {
      attempts += 1;
      if (failing) throw new Error('reminder unavailable');
    },
    releaseGateRetry: { maxAttempts: 2, backoffMs: 0 },
    releaseGateDeadLetterRedrive: {
      delayMs: 100,
      maxRedrives: 3,
      backoffMultiplier: 2,
      maxDelayMs: 150,
    },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    clock = 51_000;
    assert.equal(await surface.remindReleaseGate(), 0);
    let approval = surface.releases()!.gate!.approvals[0]!;
    assert.deepEqual(approval.reminderRetry, { attempts: 1, nextAttemptAt: 51_000 });
    assert.equal(approval.reminderDeadLetter, undefined);
    assert.equal(await surface.remindReleaseGate(), 0);
    approval = surface.releases()!.gate!.approvals[0]!;
    assert.deepEqual(approval.reminderRetry, { attempts: 2 });
    assert.deepEqual(approval.reminderDeadLetter, {
      attempts: 2,
      failedAt: 51_000,
      nextRedriveAt: 51_100,
    });
    assert.equal(attempts, 2);
    clock = 51_099;
    assert.equal(await surface.remindReleaseGate(), 0);
    assert.equal(attempts, 2);

    clock = 51_100;
    assert.equal(await surface.remindReleaseGate(), 0);
    approval = surface.releases()!.gate!.approvals[0]!;
    assert.equal(approval.reminderRedrives, 1);
    assert.deepEqual(approval.reminderRetry, { attempts: 1, nextAttemptAt: 51_100 });
    assert.equal(approval.reminderDeadLetter, undefined);
    assert.equal(await surface.remindReleaseGate(), 0);
    approval = surface.releases()!.gate!.approvals[0]!;
    assert.deepEqual(approval.reminderDeadLetter, {
      attempts: 2,
      failedAt: 51_100,
      nextRedriveAt: 51_250,
    });
    assert.equal(attempts, 4);

    clock = 51_250;
    assert.equal(await surface.remindReleaseGate(), 0);
    assert.equal(await surface.remindReleaseGate(), 0);
    approval = surface.releases()!.gate!.approvals[0]!;
    assert.equal(approval.reminderRedrives, 2);
    assert.deepEqual(approval.reminderDeadLetter, {
      attempts: 2,
      failedAt: 51_250,
      nextRedriveAt: 51_400,
    });
    assert.equal(attempts, 6);

    clock = 51_400;
    assert.equal(await surface.remindReleaseGate(), 0);
    approval = surface.releases()!.gate!.approvals[0]!;
    assert.equal(approval.reminderRedrives, 3);
    assert.deepEqual(approval.reminderRetry, { attempts: 1, nextAttemptAt: 51_400 });
    failing = false;
    assert.equal(await surface.remindReleaseGate(), 1);
    approval = surface.releases()!.gate!.approvals[0]!;
    assert.equal(approval.remindedAt, 51_400);
    assert.equal(approval.reminderRetry, undefined);
    assert.equal(approval.reminderDeadLetter, undefined);
    assert.equal(approval.reminderRedrives, 3);
    assert.equal(attempts, 8);
    const stored = JSON.parse(readFileSync(gateFile, 'utf8')) as {
      records: readonly ReleaseGateApprovalRecord[];
    };
    assert.equal(stored.records[0]?.remindedAt, 51_400);
    assert.equal(stored.records[0]?.reminderRedrives, 3);
    assert.equal(stored.records[0]?.reminderDeadLetter, undefined);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate callback dead letters omit redrive when the delay reaches the deadline', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-callback-deadline-'));
  const manifest = join(dir, 'releases.json');
  let clock = 1_000;
  let attempts = 0;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 15_000, remindBeforeMs: 10_000 },
    releaseGateReminder: () => {
      attempts += 1;
      throw new Error('reminder unavailable');
    },
    releaseGateRetry: { maxAttempts: 1, backoffMs: 0 },
    releaseGateDeadLetterRedrive: { delayMs: 10_000, maxRedrives: 2 },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    clock = 6_000;
    assert.equal(await surface.remindReleaseGate(), 0);
    const approval = surface.releases()!.gate!.approvals[0]!;
    assert.deepEqual(approval.reminderDeadLetter, { attempts: 1, failedAt: 6_000 });
    assert.equal(approval.reminderDeadLetter?.nextRedriveAt, undefined);
    assert.equal(attempts, 1);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate escalation dead letters park, redrive and clear when a higher level delivers', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-escalation-dead-'));
  const manifest = join(dir, 'releases.json');
  let clock = 1_000;
  let failing = true;
  let calls = 0;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: {
      actions: ['updated'],
      ttlMs: 60_000,
      escalations: [{ beforeMs: 30_000 }, { beforeMs: 10_000 }],
    },
    releaseGateEscalation: () => {
      calls += 1;
      if (failing) throw new Error('escalation unavailable');
    },
    releaseGateRetry: { maxAttempts: 1, backoffMs: 0 },
    releaseGateDeadLetterRedrive: {
      delayMs: 100,
      maxRedrives: 2,
      backoffMultiplier: 2,
      maxDelayMs: 300,
    },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    clock = 31_000;
    assert.equal(await surface.escalateReleaseGate(), 0);
    let approval = surface.releases()!.gate!.approvals[0]!;
    assert.deepEqual(approval.escalationRetry, { level: 1, attempts: 1 });
    assert.deepEqual(approval.escalationDeadLetters, [
      { level: 1, attempts: 1, failedAt: 31_000, nextRedriveAt: 31_100 },
    ]);
    clock = 31_099;
    assert.equal(await surface.escalateReleaseGate(), 0);
    assert.equal(calls, 1);

    clock = 31_100;
    assert.equal(await surface.escalateReleaseGate(), 0);
    approval = surface.releases()!.gate!.approvals[0]!;
    assert.equal(approval.escalationRedrives, 1);
    assert.deepEqual(approval.escalationDeadLetters, [
      { level: 1, attempts: 1, failedAt: 31_100, nextRedriveAt: 31_300 },
    ]);
    assert.equal(calls, 2);

    clock = 31_300;
    failing = false;
    assert.equal(await surface.escalateReleaseGate(), 1);
    approval = surface.releases()!.gate!.approvals[0]!;
    assert.equal(approval.escalatedLevel, 1);
    assert.equal(approval.escalatedAt, 31_300);
    assert.equal(approval.escalationRetry, undefined);
    assert.equal(approval.escalationDeadLetters, undefined);
    assert.equal(approval.escalationRedrives, 2);
    assert.equal(calls, 3);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate escalation dead letters clear when a higher level delivers without a redrive', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-escalation-clear-'));
  const manifest = join(dir, 'releases.json');
  let clock = 1_000;
  let failing = true;
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: {
      actions: ['updated'],
      ttlMs: 60_000,
      escalations: [{ beforeMs: 30_000 }, { beforeMs: 10_000 }],
    },
    releaseGateEscalation: () => {
      if (failing) throw new Error('escalation unavailable');
    },
    releaseGateRetry: { maxAttempts: 1, backoffMs: 0 },
    now: () => clock,
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    clock = 31_000;
    assert.equal(await surface.escalateReleaseGate(), 0);
    let approval = surface.releases()!.gate!.approvals[0]!;
    assert.deepEqual(approval.escalationDeadLetters, [
      { level: 1, attempts: 1, failedAt: 31_000 },
    ]);
    failing = false;
    clock = 51_000;
    assert.equal(await surface.escalateReleaseGate(), 1);
    approval = surface.releases()!.gate!.approvals[0]!;
    assert.equal(approval.escalatedLevel, 2);
    assert.equal(approval.escalationDeadLetters, undefined);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate escalation delivery keeps dead letters above the reached level', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-escalation-keep-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  let clock = 45_000;
  let calls = 0;
  writeFileSync(
    gateFile,
    JSON.stringify({
      schema: EXTENSION_RELEASE_GATE_SCHEMA,
      manifest,
      records: [
        {
          id: 'kept-level-three',
          slotId: 'ai',
          action: 'updated',
          fromVersion: '1.0.0',
          fromEntry: 'ai/1.0.0/index.js',
          toVersion: '2.0.0',
          toEntry: 'ai/2.0.0/index.js',
          requestedAt: 1_000,
          state: 'pending',
          quorum: 1,
          expiresAt: 61_000,
          escalatedLevel: 1,
          escalatedAt: 31_000,
          escalationDeadLetters: [{ level: 3, attempts: 1, failedAt: 5_000 }],
          signoffs: [],
        },
      ],
    }),
    'utf8',
  );
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: {
      actions: ['updated'],
      ttlMs: 60_000,
      escalations: [{ beforeMs: 30_000 }, { beforeMs: 20_000 }, { beforeMs: 10_000 }],
    },
    releaseGateFile: gateFile,
    releaseGateEscalation: () => {
      calls += 1;
    },
    now: () => clock,
  });
  try {
    assert.equal(await surface.escalateReleaseGate(), 1);
    assert.equal(calls, 1);
    const approval = surface.releases()!.gate!.approvals[0]!;
    assert.equal(approval.escalatedLevel, 2);
    assert.equal(approval.escalatedAt, 45_000);
    assert.equal(approval.escalationRetry, undefined);
    assert.deepEqual(approval.escalationDeadLetters, [
      { level: 3, attempts: 1, failedAt: 5_000 },
    ]);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate callback dead-letter redrive skips terminal, expired and not-yet-due records', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-callback-redrive-skip-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  let clock = 4_000;
  let reminders = 0;
  const baseRecord = {
    slotId: 'ai',
    action: 'updated',
    fromVersion: '1.0.0',
    fromEntry: 'ai/1.0.0/index.js',
    toVersion: '2.0.0',
    toEntry: 'ai/2.0.0/index.js',
    requestedAt: 100,
    quorum: 1,
    signoffs: [],
  };
  writeFileSync(
    gateFile,
    JSON.stringify({
      schema: EXTENSION_RELEASE_GATE_SCHEMA,
      manifest,
      records: [
        {
          ...baseRecord,
          id: 'rejected-reminder',
          state: 'rejected',
          expiresAt: 9_000,
          reminderRetry: { attempts: 1 },
          reminderDeadLetter: { attempts: 1, failedAt: 1_000, nextRedriveAt: 2_000 },
        },
        {
          ...baseRecord,
          id: 'expired-pending',
          state: 'pending',
          expiresAt: 3_000,
          reminderRetry: { attempts: 1 },
          reminderDeadLetter: { attempts: 1, failedAt: 1_000, nextRedriveAt: 2_000 },
          escalationRetry: { level: 1, attempts: 1 },
          escalationDeadLetters: [
            { level: 1, attempts: 1, failedAt: 1_000, nextRedriveAt: 2_000 },
          ],
        },
        {
          ...baseRecord,
          id: 'due-reminder',
          state: 'pending',
          expiresAt: 9_000,
          reminderRetry: { attempts: 1 },
          reminderDeadLetter: { attempts: 1, failedAt: 1_000, nextRedriveAt: 2_000 },
        },
        {
          ...baseRecord,
          id: 'due-escalation',
          state: 'pending',
          expiresAt: 9_000,
          escalationRetry: { level: 1, attempts: 1 },
          escalationDeadLetters: [
            { level: 1, attempts: 1, failedAt: 1_000, nextRedriveAt: 2_000 },
          ],
        },
        {
          ...baseRecord,
          id: 'future-escalation',
          state: 'pending',
          expiresAt: 20_000,
          escalationRetry: { level: 2, attempts: 1 },
          escalationDeadLetters: [
            { level: 1, attempts: 1, failedAt: 1_000, nextRedriveAt: 2_000 },
            { level: 2, attempts: 1, failedAt: 3_500, nextRedriveAt: 9_000 },
          ],
        },
      ],
    }),
    'utf8',
  );
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: {
      actions: ['updated'],
      ttlMs: 10_000,
      remindBeforeMs: 1_000,
      escalations: [{ beforeMs: 1_000 }],
    },
    releaseGateFile: gateFile,
    releaseGateReminder: () => {
      reminders += 1;
    },
    releaseGateEscalation: () => {
      throw new Error('unexpected escalation');
    },
    releaseGateDeadLetterRedrive: { delayMs: 1_000, maxRedrives: 5 },
    now: () => clock,
  });
  try {
    assert.equal(await surface.remindReleaseGate(), 0);
    assert.equal(reminders, 0);
    let approvals = surface.releases()!.gate!.approvals;
    const byId = (id: string) => approvals.find((entry) => entry.id === id)!;
    assert.deepEqual(byId('rejected-reminder').reminderDeadLetter, {
      attempts: 1,
      failedAt: 1_000,
      nextRedriveAt: 2_000,
    });
    assert.equal(byId('rejected-reminder').reminderRedrives, undefined);
    assert.deepEqual(byId('expired-pending').reminderDeadLetter, {
      attempts: 1,
      failedAt: 1_000,
      nextRedriveAt: 2_000,
    });
    assert.equal(byId('expired-pending').escalationDeadLetters?.[0]?.level, 1);
    assert.equal(byId('due-reminder').reminderDeadLetter, undefined);
    assert.equal(byId('due-reminder').reminderRetry, undefined);
    assert.equal(byId('due-reminder').reminderRedrives, 1);
    assert.equal(byId('due-escalation').escalationDeadLetters, undefined);
    assert.equal(byId('due-escalation').escalationRetry, undefined);
    assert.equal(byId('due-escalation').escalationRedrives, 1);

    const future = byId('future-escalation');
    assert.equal(future.escalationRedrives, 1);
    assert.deepEqual(future.escalationDeadLetters, [
      { level: 2, attempts: 1, failedAt: 3_500, nextRedriveAt: 9_000 },
    ]);
    assert.deepEqual(future.escalationRetry, { level: 2, attempts: 1 });

    assert.equal(await surface.escalateReleaseGate(), 0);
    approvals = surface.releases()!.gate!.approvals;
    assert.equal(byId('future-escalation').escalationRedrives, 1);

    clock = 9_000;
    assert.equal(await surface.escalateReleaseGate(), 0);
    approvals = surface.releases()!.gate!.approvals;
    assert.equal(byId('future-escalation').escalationRedrives, 2);
    assert.equal(byId('future-escalation').escalationDeadLetters, undefined);
    assert.equal(byId('future-escalation').escalationRetry, undefined);
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate lease elects one sweep leader and hands over after expiry', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-lease-leader-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  const leaseFile = join(dir, 'gate-lease.json');
  let clock = 1_000;
  const delivered = { aReminder: 0, bReminder: 0, aEscalation: 0, bEscalation: 0 };
  const options = {
    releaseManifest: manifest,
    releaseGate: {
      actions: ['updated'] as const,
      ttlMs: 60_000,
      remindBeforeMs: 20_000,
      escalations: [{ beforeMs: 10_000 }],
    },
    releaseGateFile: gateFile,
    releaseGateLease: { holderId: '', leaseMs: 5_000, file: leaseFile },
    now: () => clock,
  };
  const surfaceA = new ExtensionUpgradeSurface(harness.ports, {
    ...options,
    releaseGateLease: { holderId: 'node-a', leaseMs: 5_000, file: leaseFile },
    releaseGateReminder: () => {
      delivered.aReminder += 1;
    },
    releaseGateEscalation: () => {
      delivered.aEscalation += 1;
    },
  });
  const surfaceB = new ExtensionUpgradeSurface(harness.ports, {
    ...options,
    releaseGateLease: { holderId: 'node-b', leaseMs: 5_000, file: leaseFile },
    releaseGateReminder: () => {
      delivered.bReminder += 1;
    },
    releaseGateEscalation: () => {
      delivered.bEscalation += 1;
    },
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surfaceA.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surfaceA.refreshReleases();
    assert.equal(surfaceA.releases()!.gate!.lease?.held, false);
    assert.equal(surfaceA.releases()!.gate!.lease?.token, 0);

    clock = 41_000;
    assert.equal(await surfaceB.remindReleaseGate(), 1);
    assert.equal(delivered.bReminder, 1);
    const summaryB = surfaceB.releases()!.gate!.lease!;
    assert.deepEqual(summaryB, {
      localHolderId: 'node-b',
      leaseMs: 5_000,
      holderId: 'node-b',
      token: 1,
      expiresAt: 46_000,
      remainingMs: 5_000,
      expired: false,
      held: true,
    });
    // Node A cannot repeat the reminder that node B already delivered.
    assert.equal(await surfaceA.remindReleaseGate(), 0);
    assert.equal(delivered.aReminder, 0);
    const summaryA = surfaceA.releases()!.gate!.lease!;
    assert.equal(summaryA.localHolderId, 'node-a');
    assert.equal(summaryA.holderId, 'node-b');
    assert.equal(summaryA.held, false);
    assert.equal(summaryA.expired, false);

    // Node B stopped renewing, so its claim lapsed at 46_000 and node A takes
    // over with the next fencing token to deliver the first escalation.
    clock = 52_000;
    assert.equal(await surfaceA.escalateReleaseGate(), 1);
    assert.equal(delivered.aEscalation, 1);
    assert.equal(await surfaceB.escalateReleaseGate(), 0);
    assert.equal(delivered.bEscalation, 0);
    assert.equal(surfaceB.releases()!.gate!.lease?.holderId, 'node-a');
    assert.equal(surfaceB.releases()!.gate!.lease?.token, 2);
    assert.equal(surfaceB.releases()!.gate!.lease?.held, false);
    assert.equal(surfaceB.releases()!.gate!.lease?.remainingMs, 5_000);

    // Halfway through its claim node A renews without advancing the token.
    clock = 55_000;
    assert.equal(await surfaceA.remindReleaseGate(), 0);
    const renewed = surfaceA.releases()!.gate!.lease!;
    assert.equal(renewed.token, 2);
    assert.equal(renewed.held, true);
    assert.equal(renewed.expiresAt, 60_000);
    assert.equal(renewed.remainingMs, 5_000);
    assert.equal(renewed.expired, false);

    // A foreign writer replaces the lease document while node A still believes
    // it holds a live claim; the renewal fails and the sweep is skipped.
    writeFileSync(
      leaseFile,
      JSON.stringify({
        schema: 1,
        token: 3,
        holder: { id: 'node-c', acquiredAt: 58_000, renewedAt: 58_000, expiresAt: 63_000 },
      }),
      'utf8',
    );
    clock = 58_000;
    assert.equal(await surfaceA.remindReleaseGate(), 0);
    const fenced = surfaceA.releases()!.gate!.lease!;
    assert.equal(fenced.held, false);
    assert.equal(fenced.holderId, 'node-c');
    assert.equal(fenced.token, 3);
    assert.equal(fenced.remainingMs, 5_000);

    // Once node C's claim lapses too, node A re-acquires with the next token.
    clock = 70_000;
    assert.equal(await surfaceA.remindReleaseGate(), 0);
    const retaken = surfaceA.releases()!.gate!.lease!;
    assert.equal(retaken.held, true);
    assert.equal(retaken.holderId, 'node-a');
    assert.equal(retaken.token, 4);
    assert.equal(retaken.expiresAt, 75_000);
  } finally {
    surfaceA.close();
    surfaceB.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate lease gates the deadline sweep and webhook dispatch until held', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-lease-sweep-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  const leaseFile = join(dir, 'gate-lease.json');
  let clock = 1_000;
  const notified: string[] = [];
  const surface = new ExtensionUpgradeSurface(harness.ports, {
    releaseManifest: manifest,
    releaseGate: { actions: ['updated'], ttlMs: 5_000 },
    releaseGateFile: gateFile,
    releasePollMs: 5,
    releaseGateLease: { holderId: 'node-a', leaseMs: 5_000, file: leaseFile },
    releaseGateWebhook: () => {
      notified.push('webhook');
    },
    now: () => clock,
  });
  try {
    writeFileSync(
      leaseFile,
      JSON.stringify({
        schema: 1,
        token: 1,
        holder: { id: 'node-b', acquiredAt: 900, renewedAt: 900, expiresAt: 60_000 },
      }),
      'utf8',
    );
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await surface.refreshReleases();
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await surface.refreshReleases();
    const pending = surface.releases()!.gate!.approvals[0]!;
    assert.equal(pending.state, 'pending');
    assert.equal(pending.expiresAt, 6_000);
    const live = surface.releases()!.gate!.lease!;
    assert.equal(live.holderId, 'node-b');
    assert.equal(live.held, false);
    assert.equal(live.expired, false);
    assert.equal(live.remainingMs, 59_000);

    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    assert.deepEqual(notified, []);

    await surface.startReleases();
    clock = 10_000;
    await sleep(40);
    assert.equal(surface.releases()!.gate!.approvals[0]?.state, 'pending');
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    assert.deepEqual(notified, []);
    surface.stopReleases();

    // Past the recorded expiry node B's stored claim reads as expired.
    clock = 61_000;
    const expired = surface.releases()!.gate!.lease!;
    assert.equal(expired.holderId, 'node-b');
    assert.equal(expired.expired, true);
    assert.equal(expired.remainingMs, 0);
    assert.equal(expired.held, false);

    writeFileSync(leaseFile, JSON.stringify({ schema: 1, token: 1, holder: null }), 'utf8');
    const released = surface.releases()!.gate!.lease!;
    assert.deepEqual(released, {
      localHolderId: 'node-a',
      leaseMs: 5_000,
      holderId: null,
      token: 1,
      expiresAt: null,
      remainingMs: 0,
      expired: false,
      held: false,
    });

    // With the lease free, the timer acquires it and sweeps the overdue record.
    await surface.startReleases();
    await waitFor(() => surface.releases()?.gate?.approvals[0]?.state === 'expired', 2000);
    const acquired = surface.releases()!.gate!.lease!;
    assert.equal(acquired.held, true);
    assert.equal(acquired.holderId, 'node-a');
    assert.equal(acquired.token, 2);
    assert.equal(acquired.expiresAt, 66_000);
    assert.equal(acquired.remainingMs, 5_000);
    assert.equal(acquired.expired, false);
    assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
    assert.deepEqual(notified, []);
    surface.stopReleases();
  } finally {
    surface.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate lease options validate closed shapes and derive the lease file', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-lease-config-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  try {
    for (const lease of [
      'node-a',
      { holderId: '' },
      { holderId: 'node-a', leaseMs: 0 },
      { holderId: 'node-a', leaseMs: 600_001 },
      { holderId: 'node-a', file: '' },
      { holderId: 'node-a', file: 5 },
      { holderId: 'node-a', extra: 1 },
    ]) {
      assert.throws(
        () =>
          new ExtensionUpgradeSurface(harness.ports, {
            releaseManifest: manifest,
            releaseGate: { actions: ['updated'] },
            releaseGateFile: gateFile,
            releaseGateLease: lease as never,
          }),
        (error: unknown) =>
          error instanceof ConfigError &&
          error.path.startsWith('extensionUpgrades.releaseGateLease'),
      );
    }
    for (const options of [
      { releaseManifest: manifest, releaseGateLease: { holderId: 'node-a' } },
      {
        releaseManifest: manifest,
        releaseGate: { actions: ['updated'] },
        releaseGateLease: { holderId: 'node-a' },
      },
    ]) {
      assert.throws(
        () => new ExtensionUpgradeSurface(harness.ports, options as never),
        (error: unknown) =>
          error instanceof ConfigError &&
          error.path === 'extensionUpgrades.releaseGateLease' &&
          /requires releaseGate and releaseGateFile/.test(error.message),
      );
    }

    const surface = new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: manifest,
      releaseGate: { actions: ['updated'] },
      releaseGateFile: gateFile,
      releaseGateLease: { holderId: 'node-a' },
      releaseGateWebhook: () => undefined,
      now: () => 1_000,
    });
    try {
      assert.deepEqual(surface.releases()!.gate!.lease, {
        localHolderId: 'node-a',
        leaseMs: 15_000,
        holderId: null,
        token: 0,
        expiresAt: null,
        remainingMs: 0,
        expired: false,
        held: false,
      });
      assert.equal(await surface.dispatchReleaseGateWebhooks(), 0);
      assert.equal(
        existsSync(join(dir, `${EXTENSION_RELEASE_GATE_FILE}${EXTENSION_LEDGER_LEASE_SUFFIX}`)),
        true,
      );
      const acquired = surface.releases()!.gate!.lease!;
      assert.equal(acquired.held, true);
      assert.equal(acquired.token, 1);
      assert.equal(acquired.holderId, 'node-a');
      assert.equal(acquired.expiresAt, 16_000);
      assert.equal(acquired.remainingMs, 15_000);
    } finally {
      surface.close();
    }

    const leaseFile = join(dir, 'custom-lease.json');
    const custom = new ExtensionUpgradeSurface(harness.ports, {
      releaseManifest: manifest,
      releaseGate: { actions: ['updated'] },
      releaseGateFile: gateFile,
      releaseGateLease: { holderId: 'node-b', leaseMs: 2_000, file: leaseFile },
      releaseGateWebhook: () => undefined,
      now: () => 2_000,
    });
    try {
      assert.equal(await custom.dispatchReleaseGateWebhooks(), 0);
      assert.equal(existsSync(leaseFile), true);
      assert.deepEqual(custom.releases()!.gate!.lease, {
        localHolderId: 'node-b',
        leaseMs: 2_000,
        holderId: 'node-b',
        token: 1,
        expiresAt: 4_000,
        remainingMs: 2_000,
        expired: false,
        held: true,
      });
    } finally {
      custom.close();
    }

    const parsed = parseExtensionReleaseOptions({
      manifest,
      lease: { holderId: 'node-a', leaseMs: 5_000 },
    });
    assert.deepEqual(parsed?.lease, { holderId: 'node-a', leaseMs: 5_000 });
    const disabled = parseExtensionReleaseOptions({ manifest, lease: null });
    assert.equal(disabled !== null && 'lease' in disabled, false);
    for (const badLease of [
      'node-a',
      { holderId: '' },
      { holderId: 'node-a', file: 'x.lease' },
      { holderId: 'node-a', leaseMs: 0 },
    ]) {
      assert.throws(
        () => parseExtensionReleaseOptions({ manifest, lease: badLease }),
        (error: unknown) =>
          error instanceof ConfigError && error.path.startsWith('extensionReleases.lease'),
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate lease parsed from server options is exposed over HTTP', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-lease-http-'));
  const manifest = join(dir, 'releases.json');
  const ts = await start({
    ports: harness.ports,
    dir,
    releases: {
      manifest,
      gate: { actions: ['updated'], ttlMs: 60_000 },
      lease: { holderId: 'node-http', leaseMs: 7_000 },
      webhook: () => undefined,
    },
  });
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await call(ts.base, 'POST', '/control/extensions/releases/refresh');
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await call(ts.base, 'POST', '/control/extensions/releases/refresh');
    const initial = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.deepEqual(initial.gate?.lease, {
      localHolderId: 'node-http',
      leaseMs: 7_000,
      holderId: null,
      token: 0,
      expiresAt: null,
      remainingMs: 0,
      expired: false,
      held: false,
    });
    assert.equal((await call(ts.base, 'POST', '/control/extensions/releases/start')).status, 200);
    await waitFor(async () => {
      const status = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
      return status.gate?.lease?.held === true && status.gate.approvals[0]?.webhookAt !== undefined;
    }, 4000);
    const held = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    const lease = held.gate?.lease;
    assert.ok(lease !== null && lease !== undefined);
    assert.equal(lease.localHolderId, 'node-http');
    assert.equal(lease.leaseMs, 7_000);
    assert.equal(lease.holderId, 'node-http');
    assert.equal(lease.token, 1);
    assert.equal(lease.held, true);
    assert.equal(lease.expired, false);
    assert.ok(lease.remainingMs > 0 && lease.remainingMs <= 7_000);
    assert.ok(typeof lease.expiresAt === 'number' && lease.expiresAt > 0);
    assert.equal(
      existsSync(join(dir, `${EXTENSION_RELEASE_GATE_FILE}${EXTENSION_LEDGER_LEASE_SUFFIX}`)),
      true,
    );
    assert.equal((await call(ts.base, 'POST', '/control/extensions/releases/stop')).status, 200);
  } finally {
    await ts.close();
  }
});

test('release gate notify parsed from server options is exposed over HTTP', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-gate-notify-http-'));
  const manifest = join(dir, 'releases.json');
  const ts = await start({
    ports: harness.ports,
    dir,
    releases: {
      manifest,
      gate: { actions: ['updated'], ttlMs: 60_000 },
      notify: { kind: 'http', url: 'http://127.0.0.1:9/hook?token=hidden', token: 'secret-token' },
    },
  });
  try {
    const initial = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.deepEqual(initial.gate?.notify, {
      transport: 'http',
      target: 'http://127.0.0.1:9/hook',
    });
    assert.deepEqual(initial.gate?.webhooks.map((recipient) => recipient.id), ['notify']);
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate quorum ledger options validate shapes and require a durable gate', () => {
  const harness = createPorts({ timeoutMs: 0 });
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-quorum-opts-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  try {
    assert.deepEqual(
      parseExtensionReleaseGateQuorumDecisionBody({
        approvalId: 'rel-1',
        decision: 'approve',
        decidedBy: 'sre',
        reason: 'ok',
      }),
      { approvalId: 'rel-1', decision: 'approve', decidedBy: 'sre', reason: 'ok' },
    );
    assert.deepEqual(parseExtensionReleaseGateQuorumDecisionBody({ approvalId: 'rel-1', decision: 'reject' }), {
      approvalId: 'rel-1',
      decision: 'reject',
    });
    for (const bad of [
      null,
      [],
      {},
      { approvalId: '', decision: 'approve' },
      { approvalId: 'x'.repeat(257), decision: 'approve' },
      { approvalId: 'rel-1', decision: 'maybe' },
      { approvalId: 'rel-1', decision: 'approve', extra: true },
      { approvalId: 'rel-1', decision: 'approve', decidedBy: '' },
      { approvalId: 'rel-1', decision: 'approve', reason: '' },
    ]) {
      assert.throws(
        () => parseExtensionReleaseGateQuorumDecisionBody(bad),
        (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
      );
    }
    assert.deepEqual(parseExtensionReleaseGateQuorumVoteBody({ decision: 'reject' }), {
      decision: 'reject',
    });
    assert.deepEqual(
      parseExtensionReleaseGateQuorumVoteBody({ decision: 'approve', reason: 'checked' }),
      { decision: 'approve', reason: 'checked' },
    );
    for (const bad of [
      null,
      [],
      {},
      { decision: 'maybe' },
      { decision: 'approve', extra: true },
      { decision: 'approve', reason: '' },
    ]) {
      assert.throws(
        () => parseExtensionReleaseGateQuorumVoteBody(bad),
        (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
      );
    }
    assert.deepEqual(
      parseExtensionReleaseGateQuorumProposalPayload(
        JSON.stringify({ approvalId: 'rel-1', decision: 'approve' }),
      ),
      { approvalId: 'rel-1', decision: 'approve' },
    );
    assert.throws(
      () => parseExtensionReleaseGateQuorumProposalPayload('not json'),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );
    assert.throws(
      () => parseExtensionReleaseGateQuorumProposalPayload('{"approvalId":"rel-1","decision":"maybe"}'),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );

    const baseOptions = {
      releaseManifest: manifest,
      releaseGate: { actions: ['updated'] as const },
      releaseGateFile: gateFile,
    };
    for (const bad of [
      'x',
      5,
      [],
      { writerId: 'node-a', quorum: 1 },
      { writerId: 'node-a', writers: ['node-b'] },
      { writerId: 'node-a', extra: true },
      { writerId: 'node-a', file: 5 },
    ]) {
      assert.throws(
        () =>
          new ExtensionUpgradeSurface(harness.ports, {
            ...baseOptions,
            releaseGateQuorum: bad as never,
          }),
        (error: unknown) =>
          error instanceof ConfigError &&
          error.path.startsWith('extensionUpgrades.releaseGateQuorum'),
      );
    }
    for (const options of [
      { releaseManifest: manifest, releaseGateQuorum: { writerId: 'node-a' } },
      { releaseManifest: manifest, releaseGate: { actions: ['updated'] as const }, releaseGateQuorum: { writerId: 'node-a' } },
      { releaseManifest: manifest, releaseGateFile: gateFile, releaseGateQuorum: { writerId: 'node-a' } },
    ]) {
      assert.throws(
        () => new ExtensionUpgradeSurface(harness.ports, options),
        (error: unknown) =>
          error instanceof ConfigError &&
          error.path === 'extensionUpgrades.releaseGateQuorum' &&
          /requires releaseGate and releaseGateFile/.test(error.message),
      );
    }

    const surface = new ExtensionUpgradeSurface(harness.ports, {
      ...baseOptions,
      releaseGateQuorum: {
        writerId: 'node-a',
        quorum: 2,
        writers: ['node-a', 'node-b'],
        ttlMs: 2_000,
      },
    });
    assert.deepEqual(surface.releaseQuorum(), {
      localWriterId: 'node-a',
      quorum: 2,
      writers: ['node-a', 'node-b'],
      ttlMs: 2_000,
      revision: 0,
      pending: 0,
      committed: 0,
      rejected: 0,
      expired: 0,
      stale: 0,
      proposals: [],
    });
    assert.deepEqual(surface.releases()?.gate?.quorumLedger, surface.releaseQuorum());
    surface.close();

    const customFile = join(dir, 'custom-quorum.json');
    const custom = new ExtensionUpgradeSurface(harness.ports, {
      ...baseOptions,
      releaseGateQuorum: {
        writerId: 'node-a',
        quorum: 2,
        writers: ['node-a', 'node-b'],
        file: customFile,
      },
    });
    assert.equal(custom.releaseQuorum()?.quorum, 2);
    custom.close();
    const openRoster = new ExtensionUpgradeSurface(harness.ports, {
      ...baseOptions,
      releaseGateQuorum: { writerId: 'node-a' },
    });
    assert.equal(openRoster.releaseQuorum()?.writers, null);
    openRoster.close();
    const noGate = new ExtensionUpgradeSurface(harness.ports, { releaseManifest: manifest });
    assert.equal(noGate.releaseQuorum(), null);
    noGate.close();

    const parsed = parseExtensionReleaseOptions({
      manifest,
      gate: { actions: ['updated'] },
      quorum: { writerId: 'node-a', quorum: 2, writers: ['node-a', 'node-b'] },
    });
    assert.deepEqual(parsed?.quorum, {
      writerId: 'node-a',
      quorum: 2,
      writers: ['node-a', 'node-b'],
      ttlMs: 300_000,
    });
    assert.equal(parseExtensionReleaseOptions({ manifest, quorum: null })?.quorum, undefined);
    for (const bad of [
      'x',
      [],
      { writerId: 'node-a', quorum: 1 },
      { writerId: 'node-a', file: 'x' },
      { writerId: 'node-a', extra: true },
    ]) {
      assert.throws(
        () =>
          parseExtensionReleaseOptions({
            manifest,
            gate: { actions: ['updated'] },
            quorum: bad as never,
          }),
        (error: unknown) =>
          error instanceof ConfigError && error.path.startsWith('extensionReleases.quorum'),
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate quorum routes require proposals and commit decisions across writers', async () => {
  const harnessA = createPorts({ timeoutMs: 0 });
  const harnessB = createPorts({ timeoutMs: 0 });
  const harnessC = createPorts({ timeoutMs: 0 });
  for (const harness of [harnessA, harnessB, harnessC]) harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-quorum-http-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  const writers = ['node-a', 'node-b', 'node-c'];
  const releases: ExtensionReleaseOptions = {
    manifest,
    gate: { actions: ['updated'] },
    quorum: { writerId: 'node-a', quorum: 2, writers },
  };
  const ts = await start({ ports: harnessA.ports, dir, releases });
  const makeSurface = (writerId: string, ports: ExtensionUpgradePorts): ExtensionUpgradeSurface =>
    new ExtensionUpgradeSurface(ports, {
      releaseManifest: manifest,
      releaseGate: { actions: ['updated'] },
      releaseGateFile: gateFile,
      releaseHistoryFile: join(dir, EXTENSION_RELEASE_HISTORY_FILE),
      releaseGateQuorum: { writerId, quorum: 2, writers },
    });
  const nodeB = makeSurface('node-b', harnessB.ports);
  const nodeC = makeSurface('node-c', harnessC.ports);
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    const baseline = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(baseline.outcomes[0]?.action, 'upgraded');

    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    const held = releaseOf(await call(ts.base, 'POST', '/control/extensions/releases/refresh'));
    assert.equal(held.outcomes[0]?.action, 'failed');
    const pending = approvalsOf(
      await call(ts.base, 'GET', '/control/extensions/releases/approvals'),
    )[0]!;
    assert.equal(pending.state, 'pending');

    const initialStatus = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.equal(initialStatus.gate?.quorumLedger?.localWriterId, 'node-a');
    assert.equal(initialStatus.gate?.quorumLedger?.quorum, 2);
    assert.deepEqual(initialStatus.gate?.quorumLedger?.writers, writers);
    assert.equal(initialStatus.gate?.quorumLedger?.ttlMs, 300_000);
    assert.equal(initialStatus.gate?.quorumLedger?.revision, 0);
    assert.deepEqual(
      resultsOf(await call(ts.base, 'GET', '/control/extensions/releases/quorum'))['quorum'],
      initialStatus.gate?.quorumLedger,
    );

    const directApprove = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${pending.id}/approve`,
      { decidedBy: 'sre' },
    );
    assertProblem(directApprove, 409, 'E_EXTENSION_RELEASE_QUORUM_REQUIRED');
    const directReject = await call(
      ts.base,
      'POST',
      `/control/extensions/releases/approvals/${pending.id}/reject`,
      { decidedBy: 'sre' },
    );
    assertProblem(directReject, 409, 'E_EXTENSION_RELEASE_QUORUM_REQUIRED');

    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/releases/quorum/proposals', {
        approvalId: pending.id,
      }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/releases/quorum/proposals', {
        approvalId: 'missing',
        decision: 'approve',
      }),
      404,
      'E_NOT_FOUND',
    );
    const proposalBody = {
      approvalId: pending.id,
      decision: 'approve',
      decidedBy: 'sre',
      reason: 'checked',
    };
    const proposed = resultsOf(
      await call(ts.base, 'POST', '/control/extensions/releases/quorum/proposals', proposalBody),
    );
    const firstProposal = proposed['proposal'] as {
      id: string;
      state: string;
      votes: readonly { writerId: string; decision: string; at: number }[];
    };
    assert.equal(firstProposal.id, 'q-1');
    assert.equal(firstProposal.state, 'pending');
    assert.deepEqual(
      firstProposal.votes.map((vote) => [vote.writerId, vote.decision]),
      [['node-a', 'approve']],
    );
    assert.equal((proposed['quorum'] as { pending: number }).pending, 1);
    const duplicateProposal = resultsOf(
      await call(ts.base, 'POST', '/control/extensions/releases/quorum/proposals', proposalBody),
    );
    assert.equal((duplicateProposal['proposal'] as { id: string }).id, 'q-1');
    assert.equal((duplicateProposal['quorum'] as { pending: number }).pending, 1);
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/releases/quorum/proposals/q-1/vote', {
        decision: 'approve',
      }),
      409,
      'E_EXTENSION_RELEASE_QUORUM_STATE',
    );
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/releases/quorum/proposals/q-99/vote', {
        decision: 'approve',
      }),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/releases/quorum/proposals/q-1/vote', {
        decision: 'maybe',
      }),
      400,
      'E_VALIDATION_FAILED',
    );

    nodeB.releases();
    const votedB = await nodeB.voteReleaseGateDecision('q-1', {
      decision: 'approve',
      reason: 'ok',
    });
    assert.equal(votedB.outcome, 'committed');
    assert.equal(votedB.proposal.state, 'committed');
    assert.equal(votedB.proposal.commitRevision, 1);
    assert.equal(votedB.approval?.state, 'applied');
    assert.equal(votedB.approval?.signoffs.length, 1);
    assert.equal(harnessB.loads.at(-1)?.version, '2.0.0');
    const appliedStatus = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.equal(appliedStatus.gate?.approvals[0]?.state, 'applied');
    assert.equal(appliedStatus.gate?.quorumLedger?.revision, 1);
    assert.equal(appliedStatus.gate?.quorumLedger?.committed, 1);
    const voteSummary = resultsOf(
      await call(ts.base, 'GET', '/control/extensions/releases/quorum'),
    )['quorum'] as { proposals: readonly { id: string; state: string; commitRevision: number }[] };
    assert.deepEqual(
      voteSummary.proposals.map((proposal) => [proposal.id, proposal.state, proposal.commitRevision]),
      [['q-1', 'committed', 1]],
    );
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/releases/quorum/proposals', {
        approvalId: pending.id,
        decision: 'approve',
      }),
      409,
      'E_EXTENSION_APPROVAL_STATE',
    );

    writeManifest(manifest, { ai: { version: '3.0.0', entry: 'ai/3.0.0/index.js' } });
    await call(ts.base, 'POST', '/control/extensions/releases/refresh');
    const pending2 = approvalsOf(
      await call(ts.base, 'GET', '/control/extensions/releases/approvals'),
    ).at(-1)!;
    assert.equal(pending2.state, 'pending');
    const rejectProposal = resultsOf(
      await call(ts.base, 'POST', '/control/extensions/releases/quorum/proposals', {
        approvalId: pending2.id,
        decision: 'reject',
        decidedBy: 'ops',
        reason: 'hold',
      }),
    )['proposal'] as { id: string };
    assert.equal(rejectProposal.id, 'q-2');
    nodeB.releases();
    nodeC.releases();
    const rejected = await nodeC.voteReleaseGateDecision('q-2', { decision: 'approve' });
    assert.equal(rejected.outcome, 'committed');
    assert.equal(rejected.approval?.state, 'rejected');
    assert.equal(rejected.approval?.decidedBy, 'ops');
    assert.equal(harnessC.loads.some((load) => load.version === '3.0.0'), false);
    const rejectedStatus = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.equal(rejectedStatus.gate?.approvals.at(-1)?.state, 'rejected');

    writeManifest(manifest, { ai: { version: '4.0.0', entry: 'ai/4.0.0/index.js' } });
    await call(ts.base, 'POST', '/control/extensions/releases/refresh');
    const pending3 = approvalsOf(
      await call(ts.base, 'GET', '/control/extensions/releases/approvals'),
    ).at(-1)!;
    assert.equal(pending3.state, 'pending');
    const approveProposal = resultsOf(
      await call(ts.base, 'POST', '/control/extensions/releases/quorum/proposals', {
        approvalId: pending3.id,
        decision: 'approve',
      }),
    )['proposal'] as { id: string };
    assert.equal(approveProposal.id, 'q-3');
    const rejectionVote = await nodeB.voteReleaseGateDecision('q-3', { decision: 'reject' });
    assert.equal(rejectionVote.outcome, 'recorded');
    assert.equal(rejectionVote.approval, null);
    const vetoed = await nodeC.voteReleaseGateDecision('q-3', { decision: 'reject' });
    assert.equal(vetoed.outcome, 'rejected');
    assert.equal(vetoed.approval, null);
    const afterVeto = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.equal(afterVeto.gate?.approvals.at(-1)?.state, 'pending');
    assert.equal(afterVeto.gate?.quorumLedger?.rejected, 1);
    assert.equal(afterVeto.gate?.quorumLedger?.pending, 0);
  } finally {
    nodeB.close();
    nodeC.close();
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate quorum surfaces partial sign-offs, expiry and invalid payloads', async () => {
  const harnessA = createPorts({ timeoutMs: 0 });
  const harnessB = createPorts({ timeoutMs: 0 });
  for (const harness of [harnessA, harnessB]) harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-quorum-surface-'));
  const manifest = join(dir, 'releases.json');
  const gateFile = join(dir, EXTENSION_RELEASE_GATE_FILE);
  const historyFile = join(dir, EXTENSION_RELEASE_HISTORY_FILE);
  const quorumFile = `${gateFile}${EXTENSION_LEDGER_QUORUM_SUFFIX}`;
  let clock = 1_000;
  const writers = ['alpha', 'beta'];
  const make = (ports: ExtensionUpgradePorts, writerId: string): ExtensionUpgradeSurface =>
    new ExtensionUpgradeSurface(ports, {
      releaseManifest: manifest,
      releaseGate: { actions: ['updated'], quorum: 2, ttlMs: 1_000 },
      releaseGateFile: gateFile,
      releaseHistoryFile: historyFile,
      releaseGateQuorum: { writerId, quorum: 2, writers },
      now: () => clock,
    });
  const nodeA = make(harnessA.ports, 'alpha');
  const nodeB = make(harnessB.ports, 'beta');
  try {
    writeManifest(manifest, { ai: { version: '1.0.0', entry: 'ai/1.0.0/index.js' } });
    await nodeA.refreshReleases();
    clock = 2_000;
    writeManifest(manifest, { ai: { version: '2.0.0', entry: 'ai/2.0.0/index.js' } });
    await nodeA.refreshReleases();
    const pending = nodeA.releases()!.gate!.approvals.at(-1)!;
    assert.equal(pending.state, 'pending');
    assert.equal(pending.expiresAt, 3_000);

    await assert.rejects(
      () => nodeA.approveReleaseGate(pending.id, { decidedBy: 'sre' }),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_EXTENSION_RELEASE_QUORUM_REQUIRED',
    );
    assert.throws(
      () => nodeA.proposeReleaseGateDecision({ approvalId: 'missing', decision: 'approve' }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_NOT_FOUND',
    );
    // A proposal for an approval past its deadline still opens, and the vote
    // that would commit it surfaces the expiry error while marking the record
    // expired in the shared gate ledger.
    const expiring = nodeA.proposeReleaseGateDecision({
      approvalId: pending.id,
      decision: 'approve',
      decidedBy: 'sre',
    });
    assert.equal(expiring.id, 'q-1');
    clock = 3_500;
    await assert.rejects(
      () => nodeB.voteReleaseGateDecision('q-1', { decision: 'approve' }),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_EXTENSION_RELEASE_APPROVAL_EXPIRED',
    );
    const afterExpiry = readExtensionLedgerQuorum(quorumFile);
    assert.equal(afterExpiry.revision, 0);
    assert.equal(afterExpiry.proposals[0]?.state, 'pending');
    assert.equal(afterExpiry.proposals[0]?.votes.length, 1);
    const expiredView = nodeA.releases()!.gate!.approvals.at(-1)!;
    assert.equal(expiredView.state, 'expired');

    // Reopen the target at a later clock and collect two distinct gate
    // sign-offs, each carried by its own committed quorum proposal.
    clock = 10_000;
    writeManifest(manifest, { ai: { version: '3.0.0', entry: 'ai/3.0.0/index.js' } });
    await nodeA.refreshReleases();
    const pending2 = nodeA.releases()!.gate!.approvals.at(-1)!;
    assert.equal(pending2.state, 'pending');
    const first = nodeA.proposeReleaseGateDecision({
      approvalId: pending2.id,
      decision: 'approve',
      decidedBy: 'sre',
    });
    assert.equal(first.id, 'q-2');
    nodeB.releases();
    const partial = await nodeB.voteReleaseGateDecision('q-2', { decision: 'approve' });
    assert.equal(partial.outcome, 'committed');
    assert.equal(partial.approval?.state, 'pending');
    assert.equal(partial.approval?.signoffs.length, 1);
    assert.equal(partial.approval?.signoffs[0]?.decidedBy, 'sre');
    assert.equal(harnessB.loads.some((load) => load.version === '3.0.0'), false);
    const second = nodeA.proposeReleaseGateDecision({
      approvalId: pending2.id,
      decision: 'approve',
      decidedBy: 'ops',
      reason: 'checked',
    });
    assert.equal(second.id, 'q-3');
    const completed = await nodeB.voteReleaseGateDecision('q-3', { decision: 'approve' });
    assert.equal(completed.outcome, 'committed');
    assert.equal(completed.approval?.state, 'applied');
    assert.equal(completed.approval?.signoffs.length, 2);
    assert.equal(harnessB.loads.at(-1)?.version, '3.0.0');

    // A tampered proposal payload aborts the commit without marking the
    // proposal committed or recording the vote.
    clock = 20_000;
    writeManifest(manifest, { ai: { version: '4.0.0', entry: 'ai/4.0.0/index.js' } });
    await nodeA.refreshReleases();
    const pending3 = nodeA.releases()!.gate!.approvals.at(-1)!;
    const tampered = nodeA.proposeReleaseGateDecision({
      approvalId: pending3.id,
      decision: 'approve',
    });
    assert.equal(tampered.id, 'q-4');
    const raw = JSON.parse(readFileSync(quorumFile, 'utf8')) as {
      proposals: { payload: string }[];
    };
    raw.proposals.find((proposal) => proposal.payload.includes(pending3.id))!.payload = '{bad';
    writeFileSync(quorumFile, JSON.stringify(raw), 'utf8');
    await assert.rejects(
      () => nodeB.voteReleaseGateDecision('q-4', { decision: 'approve' }),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VALIDATION_FAILED',
    );
    const afterTamper = readExtensionLedgerQuorum(quorumFile);
    assert.equal(afterTamper.revision, 2);
    const stuck = afterTamper.proposals.find((proposal) => proposal.id === 'q-4');
    assert.equal(stuck?.state, 'pending');
    assert.equal(stuck?.votes.length, 1);
    assert.equal(nodeA.releases()!.gate!.approvals.at(-1)!.state, 'pending');
  } finally {
    nodeA.close();
    nodeB.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release gate quorum routes answer 404 and status stays null without a quorum ledger', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-quorum-off-'));
  const manifest = join(dir, 'releases.json');
  const ts = await start({
    ports: harness.ports,
    dir,
    releases: { manifest, gate: { actions: ['updated'] } },
  });
  try {
    const status = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.equal(status.gate?.quorumLedger, null);
    assert.equal(
      resultsOf(await call(ts.base, 'GET', '/control/extensions/releases/quorum'))['quorum'],
      null,
    );
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/releases/quorum/proposals', {
        approvalId: 'x',
        decision: 'approve',
      }),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(ts.base, 'POST', '/control/extensions/releases/quorum/proposals/x/vote', {
        decision: 'approve',
      }),
      404,
      'E_NOT_FOUND',
    );
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});


test('release gate archives deleted managed windows and exposes the aggregated policy over HTTP', async () => {
  const harness = createPorts({ timeoutMs: 0 });
  harness.configured.set('ai', '1.0.0');
  const dir = mkdtempSync(join(tmpdir(), 'novadb-extrel-freeze-archive-http-'));
  const manifest = join(dir, 'releases.json');
  const ts = await start({
    ports: harness.ports,
    dir,
    releases: {
      manifest,
      gate: {
        actions: ['updated'],
        freezeWindows: [{ startAt: 1, endAt: 2 }],
        rules: [
          {
            actions: ['updated'],
            quorum: 2,
            freezeWindows: [{ startAt: 1, endAt: 2 }],
          },
        ],
      },
    },
  });
  try {
    const empty = resultsOf(await call(ts.base, 'GET', '/control/extensions/releases/freeze-windows/archive'))[
      'archive'
    ];
    assert.deepEqual(empty, []);

    const initialPolicy = resultsOf(await call(ts.base, 'GET', '/control/extensions/releases/policy'))[
      'policy'
    ] as Record<string, unknown>;
    assert.deepEqual(initialPolicy, {
      actions: ['updated'],
      slots: [],
      quorum: 1,
      ttlMs: null,
      remindBeforeMs: null,
      escalations: [],
      freezeWindows: [{ startAt: 1, endAt: 2 }],
      rules: [
        {
          actions: ['updated'],
          slots: [],
          quorum: 2,
          freezeWindows: [{ startAt: 1, endAt: 2 }],
        },
      ],
      sources: {
        policyWindows: 1,
        ruleWindows: 1,
        managedWindows: 0,
        enabledManagedWindows: 0,
        archivedWindows: 0,
        rules: 1,
      },
      frozenUntil: null,
    });

    const allDay = {
      days: [0, 1, 2, 3, 4, 5, 6],
      startMinute: 0,
      endMinute: 1440,
    };
    resultsOf(
      await call(ts.base, 'POST', '/control/extensions/releases/freeze-windows', {
        id: 'all-day',
        createdBy: 'ops',
        window: allDay,
      }),
    );
    resultsOf(
      await call(ts.base, 'POST', '/control/extensions/releases/freeze-windows', {
        id: 'off-peak',
        window: { startAt: 1, endAt: 2 },
      }),
    );
    const toggledResult = await call(
      ts.base,
      'PATCH',
      '/control/extensions/releases/freeze-windows/off-peak',
      { enabled: false, updatedBy: 'sre' },
    );
    assert.equal(
      (resultsOf(toggledResult)['freezeWindow'] as Record<string, unknown>)['enabled'],
      false,
    );

    const policy = resultsOf(await call(ts.base, 'GET', '/control/extensions/releases/policy'))[
      'policy'
    ] as Record<string, unknown>;
    assert.equal(policy['quorum'], 1);
    assert.deepEqual(policy['freezeWindows'], [{ startAt: 1, endAt: 2 }, allDay]);
    assert.equal((policy['rules'] as readonly unknown[]).length, 1);
    assert.deepEqual(policy['sources'], {
      policyWindows: 1,
      ruleWindows: 1,
      managedWindows: 2,
      enabledManagedWindows: 1,
      archivedWindows: 0,
      rules: 1,
    });
    assert.equal(typeof policy['frozenUntil'], 'number');
    assert.ok((policy['frozenUntil'] as number) > Date.now());
    const status = statusOf(await call(ts.base, 'GET', '/control/extensions/releases'));
    assert.deepEqual(status.gate?.effectivePolicy, policy);
    assert.deepEqual(status.gate?.archivedFreezeWindows, []);
    assert.equal(status.gate?.managedFreezeWindows.length, 2);

    assertProblem(
      await call(ts.base, 'GET', '/control/extensions/releases/freeze-windows/archive?limit=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'GET', '/control/extensions/releases/policy?verbose=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(
        ts.base,
        'DELETE',
        '/control/extensions/releases/freeze-windows/all-day?limit=1',
      ),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(
        ts.base,
        'DELETE',
        '/control/extensions/releases/freeze-windows/all-day?archivedBy=',
      ),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'DELETE', '/control/extensions/releases/freeze-windows/missing?reason=x'),
      404,
      'E_NOT_FOUND',
    );

    const deleted = resultsOf(
      await call(
        ts.base,
        'DELETE',
        '/control/extensions/releases/freeze-windows/all-day?archivedBy=sre&reason=month%20end',
      ),
    );
    assert.equal((deleted['freezeWindow'] as Record<string, unknown>)['id'], 'all-day');
    const deletedReleases = deleted['releases'] as {
      gate: {
        archivedFreezeWindows: readonly Record<string, unknown>[];
        managedFreezeWindows: readonly Record<string, unknown>[];
      };
    };
    assert.equal(deletedReleases.gate.archivedFreezeWindows.length, 1);
    const archivedAllDay = deletedReleases.gate.archivedFreezeWindows[0]!;
    assert.equal(archivedAllDay['id'], 'all-day');
    assert.equal(archivedAllDay['archivedBy'], 'sre');
    assert.equal(archivedAllDay['reason'], 'month end');
    assert.equal(typeof archivedAllDay['archivedAt'], 'number');
    assert.deepEqual(archivedAllDay['window'], allDay);
    assert.deepEqual(
      deletedReleases.gate.managedFreezeWindows.map((entry) => entry['id']),
      ['off-peak'],
    );
    assert.deepEqual(
      resultsOf(await call(ts.base, 'GET', '/control/extensions/releases/freeze-windows/archive'))[
        'archive'
      ],
      [archivedAllDay],
    );

    const policyAfter = resultsOf(await call(ts.base, 'GET', '/control/extensions/releases/policy'))[
      'policy'
    ] as Record<string, unknown>;
    assert.deepEqual(policyAfter['freezeWindows'], [{ startAt: 1, endAt: 2 }]);
    assert.equal(policyAfter['frozenUntil'], null);
    assert.deepEqual(policyAfter['sources'], {
      policyWindows: 1,
      ruleWindows: 1,
      managedWindows: 1,
      enabledManagedWindows: 0,
      archivedWindows: 1,
      rules: 1,
    });

    resultsOf(await call(ts.base, 'DELETE', '/control/extensions/releases/freeze-windows/off-peak'));
    const archiveAfter = resultsOf(
      await call(ts.base, 'GET', '/control/extensions/releases/freeze-windows/archive'),
    )['archive'] as readonly Record<string, unknown>[];
    assert.equal(archiveAfter.length, 2);
    assert.equal(archiveAfter[1]!['id'], 'off-peak');
    assert.equal('archivedBy' in archiveAfter[1]!, false);
    assert.equal('reason' in archiveAfter[1]!, false);
    const onDisk = JSON.parse(readFileSync(join(dir, EXTENSION_RELEASE_FREEZE_WINDOWS_FILE), 'utf8')) as {
      schema: number;
      manifest: string;
      windows: readonly unknown[];
      archive: readonly unknown[];
    };
    assert.equal(onDisk.schema, EXTENSION_RELEASE_FREEZE_WINDOWS_SCHEMA);
    assert.equal(onDisk.manifest, manifest);
    assert.deepEqual(onDisk.windows, []);
    assert.deepEqual(onDisk.archive, archiveAfter);
  } finally {
    await ts.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

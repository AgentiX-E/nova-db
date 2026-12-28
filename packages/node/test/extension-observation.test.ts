import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_EXTENSION_LIFECYCLE_EVENT_LIMIT,
  type ExtensionLifecycleSurface,
} from '../src/http/extension-lifecycle.ts';
import {
  EXTENSION_OBSERVATION_AUDIT_LIMIT,
  EXTENSION_OBSERVATION_MANIFEST_BODY_LIMIT,
  EXTENSION_OBSERVATION_MANIFEST_PARSE_LIMIT,
  observeExtensionAuditPage,
  observeExtensionLifecycle,
  readExtensionReleaseManifest,
} from '../src/http/extension-observation.ts';
import {
  EXTENSION_SLOT_IDS,
  type ExtensionReleaseStatus,
  type ExtensionUpgradeSurface,
} from '../src/http/extension-upgrades.ts';
import type { ExtensionUpgradeAuditCursorQuery } from '../src/http/upgrade-audit.ts';

function fakeLifecycle(seenLimits: number[] = []): ExtensionLifecycleSurface {
  return {
    status: () => ({
      nodeId: 'node-a',
      slots: [
        {
          slotId: 'ai',
          state: 'active',
          version: '2.0.0',
          activeVersion: '2.0.0',
          standbyVersion: '1.9.0',
          installedVersions: ['1.9.0', '2.0.0'],
          busy: false,
          restored: false,
          resources: [
            { name: 'serving-pool', kind: 'pool', phase: 'serving', registeredAt: 10, version: '2.0.0' },
            { name: 'standby-handle', kind: 'handle', phase: 'standby', registeredAt: 11, version: '1.9.0' },
          ],
        },
        {
          slotId: 'monitor',
          state: 'installed',
          activeVersion: undefined,
          standbyVersion: '1.0.0',
          installedVersions: ['1.0.0'],
          busy: true,
          restored: false,
          resources: [],
        },
      ],
      rollouts: [
        {
          slotId: 'ai',
          version: '2.0.0',
          policy: 'all',
          phase: 'promoted',
          nodes: ['node-a', 'node-b'],
          confirmed: ['node-a', 'node-b'],
          failed: [],
          missing: [],
          ready: true,
        },
        {
          slotId: 'ai',
          version: '1.9.0',
          policy: 'quorum',
          phase: 'failed',
          nodes: ['node-a', 'node-b'],
          confirmed: ['node-a'],
          failed: [
            { nodeId: 'node-b', reason: 'module refused to load' },
            { nodeId: 'node-c' },
          ],
          missing: [],
          ready: false,
          reason: 'one node failed to load',
        },
      ],
    }),
    events: (limit: number) => {
      seenLimits.push(limit);
      return [
        {
          type: 'installed',
          timestamp: 100,
          slotId: 'ai',
          nodeId: 'node-a',
          version: '2.0.0',
          details: { packageName: 'ai-pkg' },
        },
        {
          type: 'started',
          timestamp: 200,
          slotId: 'monitor',
          nodeId: 'node-a',
          version: '1.0.0',
          details: {},
        },
      ];
    },
    approvals: () => [
      {
        id: 'approval-pending',
        slotId: 'ai',
        action: 'install',
        version: '2.0.0',
        nodeId: 'node-a',
        details: { version: '2.0.0' },
        state: 'pending',
        requestedAt: 300,
        requestReason: 'change window',
        requiredApprovals: 1,
        signatures: [],
        reminders: 2,
        lastRemindedAt: 350,
        escalatedAt: 450,
        escalatedTemplate: 'review',
        escalationCount: 1,
      },
      {
        id: 'approval-approved',
        slotId: 'monitor',
        action: 'rollingUpdate',
        version: '1.0.0',
        nodeId: 'node-a',
        details: { version: '1.0.0', nodes: ['node-a'] },
        state: 'approved',
        requestedAt: 400,
        requestedBy: 'requester',
        decidedAt: 410,
        decidedBy: 'operator',
        reason: 'approved for rollout',
        executedAt: 420,
        requiredApprovals: 1,
        signatures: [{ approver: 'operator', decidedAt: 410, reason: 'approved for rollout' }],
      },
      {
        id: 'approval-failed',
        slotId: 'monitor',
        action: 'start',
        version: '1.0.0',
        nodeId: 'node-a',
        details: {},
        state: 'failed',
        requestedAt: 500,
        decidedAt: 510,
        executedAt: 520,
        failureCode: 'E_INTERNAL',
        requiredApprovals: 1,
        signatures: [{ decidedAt: 510 }],
      },
    ],
    approvalDeadline: (approvalId: string) =>
      (
        {
          'approval-pending': 1_300,
          'approval-approved': 1_400,
          'approval-failed': 1_500,
        } as Record<string, number>
      )[approvalId] ?? null,
    approvalMetrics: () => ({
      total: 3,
      pending: 1,
      approved: 1,
      rejected: 0,
      failed: 1,
      expired: 0,
      nearDue: 1,
      nextDeadlineAt: 1_300,
      oldestPendingAt: 300,
      nearDueMs: 60_000,
      nearDueAcknowledged: 0,
      nearDueSnoozed: 0,
      expiredAcknowledged: 0,
      expiredSnoozed: 0,
    }),
    approvalAlarmSubscribers: () => [
      {
        tenant: 'acme',
        name: 'dash',
        cursor: 2,
        types: ['alarm.delivered'],
        createdAt: 700,
        updatedAt: 705,
        lease: { owner: 'worker-a', expiresAt: 900 },
        leaseEpoch: 3,
      },
      {
        tenant: 'beta',
        name: 'audit',
        cursor: 0,
        types: null,
        createdAt: 710,
        updatedAt: 710,
        lease: null,
        leaseEpoch: 0,
      },
    ],
    approvalAlarmSubscriberQuotas: () => [
      {
        tenant: 'acme',
        quota: { subscribers: 32, eventsPerMinute: 600 },
        usage: { subscribers: 1, eventsUsed: 4, windowResetAt: 800 },
      },
      {
        tenant: 'beta',
        quota: { subscribers: 8, eventsPerMinute: 120 },
        usage: { subscribers: 1, eventsUsed: 0, windowResetAt: null },
      },
      {
        tenant: 'gamma',
        quota: { subscribers: 4, eventsPerMinute: 60, burstEvents: 5 },
        usage: { subscribers: 0, eventsUsed: 2, windowResetAt: 900 },
        bucket: { tokens: 3, capacity: 5 },
      },
    ],
    approvalAlarmActivity: () => ({
      activity: [
        {
          sequence: 1,
          activity: 'acknowledged',
          kind: 'near-due',
          approvalId: 'approval-pending',
          slotId: 'ai',
          deadlineAt: 1_300,
          at: 1_100,
          actor: 'ops',
        },
      ],
      metrics: {
        acknowledgements: 1,
        snoozes: 0,
        actors: [{ actor: 'ops', acknowledgements: 1, snoozes: 0, total: 1 }],
      },
    }),
  } as unknown as ExtensionLifecycleSurface;
}

function fakeReleaseDiff(manifest: string): NonNullable<ExtensionReleaseStatus['diff']> {
  return {
    manifest,
    acceptedAt: 650,
    changed: true,
    added: [{ slotId: 'monitor', version: '1.0.0', entry: '/srv/monitor/index.js' }],
    removed: [{ slotId: 'aws', version: '0.9.0', entry: '/srv/aws/index.js' }],
    updated: [
      {
        slotId: 'ai',
        fromVersion: '1.9.0',
        toVersion: '2.0.0',
        fromEntry: '/srv/ai/1.9.0/index.js',
        toEntry: '/srv/ai/2.0.0/index.js',
        versionChanged: true,
        entryChanged: true,
      },
    ],
    unchanged: 2,
  };
}

function fakeReleaseHistory(): NonNullable<ExtensionReleaseStatus['history']> {
  return [
    {
      acceptedAt: 650,
      slots: [
        { slotId: 'ai', version: '2.0.0', entry: '/srv/ai/2.0.0/index.js' },
        { slotId: 'monitor', version: '1.0.0', entry: '/srv/monitor/index.js' },
      ],
    },
    {
      acceptedAt: 640,
      slots: [
        { slotId: 'ai', version: '1.9.0', entry: '/srv/ai/1.9.0/index.js' },
        { slotId: 'aws', version: '0.9.0', entry: '/srv/aws/index.js' },
      ],
    },
  ];
}

function fakeReleaseGate(): NonNullable<ExtensionReleaseStatus['gate']> {
  return {
    actions: ['added', 'updated'],
    slots: ['ai'],
    quorum: 2,
    ttlMs: 30000,
    remindBeforeMs: 3000,
    escalations: [{ beforeMs: 20000 }],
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
    managedFreezeWindows: [],
    archivedFreezeWindows: [],
    effectivePolicy: {
      actions: ['added', 'updated'],
      slots: ['ai'],
      quorum: 2,
      ttlMs: 30000,
      remindBeforeMs: 3000,
      escalations: [{ beforeMs: 20000 }],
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
    freezeWindows: [
      { days: [0, 6], startMinute: 0, endMinute: 1440, slots: ['ai'] },
      { days: [2], startMinute: 0, endMinute: 60, timezone: 'America/New_York' },
      { startAt: 1000, endAt: 2000, slots: ['monitor'] },
      { startAt: 3000, endAt: 4000 },
    ],
    rules: [
      {
        actions: ['added', 'updated'],
        slots: [],
        minMajorDelta: 1,
        entryPatterns: ['/srv/*/index.js'],
        condition: 'majorDelta >= 1 && action != "removed"',
        quorum: 2,
        ttlMs: 15000,
        freezeWindows: [{ startAt: 500, endAt: 900 }],
      },
      {
        actions: ['updated'],
        slots: ['ai'],
        toMajorAtLeast: 2,
        fromEntryPatterns: ['/srv/ai/1.*/index.js'],
        quorum: 3,
      },
    ],
    approvals: [
      {
        id: 'rel-approval-1',
        slotId: 'ai',
        action: 'updated',
        fromVersion: '1.9.0',
        fromEntry: '/srv/ai/1.9.0/index.js',
        toVersion: '2.0.0',
        toEntry: '/srv/ai/2.0.0/index.js',
        requestedAt: 655,
        state: 'applied',
        quorum: 2,
        signoffs: [
          { decidedBy: 'sre', decidedAt: 658, reason: 'checked' },
          { decidedBy: 'ops', decidedAt: 660, reason: 'maintenance window' },
        ],
        decidedAt: 660,
        decidedBy: 'ops',
        reason: 'maintenance window',
        callbackReceipts: [
          {
            callbackId: 'cb-1',
            decision: 'approve',
            receivedAt: 659,
            decidedBy: 'sre',
            reason: 'checked',
          },
          {
            callbackId: 'cb-2',
            decision: 'approve',
            receivedAt: 660,
          },
        ],
      },
      {
        id: 'rel-approval-2',
        slotId: 'monitor',
        action: 'added',
        fromVersion: null,
        fromEntry: null,
        toVersion: '1.0.0',
        toEntry: '/srv/monitor/index.js',
        requestedAt: 665,
        state: 'pending',
        quorum: 2,
        expiresAt: 30665,
        remindedAt: 28000,
        escalatedLevel: 1,
        escalatedAt: 29000,
        webhookAt: 27000,
        webhookDeadLetters: [],
        signoffs: [{ decidedAt: 700 }],
      },
      {
        id: 'rel-approval-3',
        slotId: 'aws',
        action: 'updated',
        fromVersion: '0.9.0',
        fromEntry: '/srv/aws/0.9.0/index.js',
        toVersion: '1.0.0',
        toEntry: '/srv/aws/1.0.0/index.js',
        requestedAt: 666,
        state: 'failed',
        quorum: 1,
        signoffs: [],
        error: 'artifact 1.0.0 is unreadable',
      },
    ],
  };
}

function fakeReleaseGateObservation(): NonNullable<
  NonNullable<ReturnType<typeof observeExtensionLifecycle>>['releases']
>['gate'] {
  return {
    actions: ['added', 'updated'],
    slots: ['ai'],
    quorum: 2,
    ttlMs: 30000,
    remindBeforeMs: 3000,
    escalations: [{ beforeMs: 20000 }],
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
    archivedFreezeWindows: [],
    effectivePolicy: {
      actions: ['added', 'updated'],
      slots: ['ai'],
      quorum: 2,
      ttlMs: 30000,
      remindBeforeMs: 3000,
      escalations: [{ beforeMs: 20000 }],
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
    freezeWindows: [
      {
        days: [0, 6],
        startMinute: 0,
        endMinute: 1440,
        timezone: null,
        startAt: null,
        endAt: null,
        slots: ['ai'],
      },
      {
        days: [2],
        startMinute: 0,
        endMinute: 60,
        timezone: 'America/New_York',
        startAt: null,
        endAt: null,
        slots: [],
      },
      {
        days: null,
        startMinute: null,
        endMinute: null,
        timezone: null,
        startAt: 1000,
        endAt: 2000,
        slots: ['monitor'],
      },
      {
        days: null,
        startMinute: null,
        endMinute: null,
        timezone: null,
        startAt: 3000,
        endAt: 4000,
        slots: [],
      },
    ],
    managedFreezeWindows: [],
    rules: [
      {
        actions: ['added', 'updated'],
        slots: [],
        minMajorDelta: 1,
        toMajorAtLeast: null,
        entryPatterns: ['/srv/*/index.js'],
        fromEntryPatterns: [],
        condition: 'majorDelta >= 1 && action != "removed"',
        quorum: 2,
        ttlMs: 15000,
        freezeWindows: [
          {
            days: null,
            startMinute: null,
            endMinute: null,
            timezone: null,
            startAt: 500,
            endAt: 900,
            slots: [],
          },
        ],
      },
      {
        actions: ['updated'],
        slots: ['ai'],
        minMajorDelta: null,
        toMajorAtLeast: 2,
        entryPatterns: [],
        fromEntryPatterns: ['/srv/ai/1.*/index.js'],
        condition: null,
        quorum: 3,
        ttlMs: null,
        freezeWindows: [],
      },
    ],
    approvals: [
      {
        id: 'rel-approval-1',
        slotId: 'ai',
        action: 'updated',
        fromVersion: '1.9.0',
        fromEntry: '/srv/ai/1.9.0/index.js',
        toVersion: '2.0.0',
        toEntry: '/srv/ai/2.0.0/index.js',
        requestedAt: 655,
        state: 'applied',
        quorum: 2,
        expiresAt: null,
        remindedAt: null,
        escalatedLevel: null,
        escalatedAt: null,
        webhookAt: null,
        webhookDeadLetters: [],
        reminderRedrives: 0,
        escalationRedrives: 0,
        reminderDeadLetter: null,
        escalationDeadLetters: [],
        callbackReceipts: [
          {
            callbackId: 'cb-1',
            decision: 'approve',
            receivedAt: 659,
            decidedBy: 'sre',
            reason: 'checked',
          },
          {
            callbackId: 'cb-2',
            decision: 'approve',
            receivedAt: 660,
            decidedBy: null,
            reason: null,
          },
        ],
        signoffs: [
          { decidedBy: 'sre', decidedAt: 658, reason: 'checked' },
          { decidedBy: 'ops', decidedAt: 660, reason: 'maintenance window' },
        ],
        decidedAt: 660,
        decidedBy: 'ops',
        reason: 'maintenance window',
        error: null,
      },
      {
        id: 'rel-approval-2',
        slotId: 'monitor',
        action: 'added',
        fromVersion: null,
        fromEntry: null,
        toVersion: '1.0.0',
        toEntry: '/srv/monitor/index.js',
        requestedAt: 665,
        state: 'pending',
        quorum: 2,
        expiresAt: 30665,
        remindedAt: 28000,
        escalatedLevel: 1,
        escalatedAt: 29000,
        webhookAt: 27000,
        webhookDeadLetters: [],
        reminderRedrives: 0,
        escalationRedrives: 0,
        reminderDeadLetter: null,
        escalationDeadLetters: [],
        callbackReceipts: [],
        signoffs: [{ decidedBy: null, decidedAt: 700, reason: null }],
        decidedAt: null,
        decidedBy: null,
        reason: null,
        error: null,
      },
      {
        id: 'rel-approval-3',
        slotId: 'aws',
        action: 'updated',
        fromVersion: '0.9.0',
        fromEntry: '/srv/aws/0.9.0/index.js',
        toVersion: '1.0.0',
        toEntry: '/srv/aws/1.0.0/index.js',
        requestedAt: 666,
        state: 'failed',
        quorum: 1,
        expiresAt: null,
        remindedAt: null,
        escalatedLevel: null,
        escalatedAt: null,
        webhookAt: null,
        webhookDeadLetters: [],
        reminderRedrives: 0,
        escalationRedrives: 0,
        reminderDeadLetter: null,
        escalationDeadLetters: [],
        callbackReceipts: [],
        signoffs: [],
        decidedAt: null,
        decidedBy: null,
        reason: null,
        error: 'artifact 1.0.0 is unreadable',
      },
    ],
  };
}

function fakeUpgrades(
  releaseState: 'active' | 'absent',
  seenAuditLimits: number[] = [],
  manifestPath = '/etc/nova/releases.json',
  seenAuditPages: { slotId: string | null; query: ExtensionUpgradeAuditCursorQuery }[] = [],
  releaseDiff: ExtensionReleaseStatus['diff'] = fakeReleaseDiff(manifestPath),
  releaseHistory: ExtensionReleaseStatus['history'] = fakeReleaseHistory(),
  releaseGate: ExtensionReleaseStatus['gate'] = fakeReleaseGate(),
): ExtensionUpgradeSurface {
  const auditEntries = [
    {
      seq: 1,
      action: 'upgrade' as const,
      slotId: 'ai',
      timestamp: 1000,
      ok: true,
      outcome: { activeVersion: '2.0.0' },
      events: [
        { type: 'upgrade_started', timestamp: 990, slotId: 'ai', version: '2.0.0', details: {} },
        { type: 'version_loaded', timestamp: 995, slotId: 'ai', details: {} },
      ],
    },
    {
      seq: 2,
      action: 'retire' as const,
      slotId: 'ai',
      timestamp: 1000,
      ok: true,
      outcome: {},
      events: [],
    },
    {
      seq: 4,
      action: 'rollback' as const,
      slotId: 'monitor',
      timestamp: 1000,
      ok: false,
      outcome: {},
      error: { code: 'E_EXTENSION_UPGRADE_FAILED', message: 'rollback refused' },
      events: [],
    },
  ];
  return {
    lease: (slotId: string) =>
      slotId === 'ai'
        ? {
            slotId,
            active: '2.0.0',
            retiring: '1.9.0',
            revoked: ['1.8.0'],
            activeSince: 111,
            retiringSince: 222,
            history: [{ version: '1.7.0', outcome: 'replaced', since: 50, until: 111 }],
          }
        : {
            slotId,
            active: null,
            retiring: null,
            revoked: [],
            activeSince: null,
            retiringSince: null,
            history: [],
          },
    audit: (slotId: string, limit: number) => {
      seenAuditLimits.push(limit);
      if (slotId === 'ai') {
        return {
          slotId,
          total: 2,
          entries: [
            {
              seq: 2,
              action: 'retire',
              slotId: 'ai',
              timestamp: 1000,
              ok: true,
              outcome: {},
              events: [],
            },
            {
              seq: 1,
              action: 'upgrade',
              slotId: 'ai',
              timestamp: 1000,
              ok: true,
              outcome: { activeVersion: '2.0.0' },
              events: [
                { type: 'upgrade_started', timestamp: 990, slotId: 'ai', version: '2.0.0', details: {} },
                { type: 'version_loaded', timestamp: 995, slotId: 'ai', details: {} },
              ],
            },
          ],
        };
      }
      if (slotId === 'monitor') {
        return {
          slotId,
          total: 1,
          entries: [
            {
              seq: 4,
              action: 'rollback',
              slotId: 'monitor',
              timestamp: 1000,
              ok: false,
              outcome: {},
              error: { code: 'E_EXTENSION_UPGRADE_FAILED', message: 'rollback refused' },
              events: [],
            },
          ],
        };
      }
      return { slotId, total: 0, entries: [] };
    },
    auditPage: (slotId: string | null, query: ExtensionUpgradeAuditCursorQuery) => {
      seenAuditPages.push({ slotId, query });
      const matched = auditEntries.filter((entry) => slotId === null || entry.slotId === slotId);
      const entries = auditEntries.filter((entry) => slotId !== null && entry.slotId === slotId);
      return {
        slotId,
        total: matched.length,
        limit: query.limit ?? 100,
        before: query.before ?? null,
        after: query.after ?? null,
        entries: entries.map((entry) => ({ ...entry, events: [...entry.events] })),
        hasOlder: slotId === 'ai',
        hasNewer: false,
        olderCursor: slotId === 'ai' ? 1 : null,
        newerCursor: null,
      };
    },
    releases: () =>
      releaseState === 'absent'
        ? null
        : {
            manifest: manifestPath,
            running: true,
            events: [
              { type: 'applied', timestamp: 700, slotId: 'ai', version: '2.0.0', details: {} },
              { type: 'watched', timestamp: 701, details: {} },
            ],
            diff: releaseDiff,
            history: releaseHistory,
            gate: releaseGate,
          },
  } as unknown as ExtensionUpgradeSurface;
}

test('observeExtensionLifecycle answers null when the node configures no extension surface', () => {
  assert.equal(observeExtensionLifecycle({ lifecycle: null, upgrades: null }), null);
});

test('observeExtensionLifecycle projects lifecycle state, closed slots, events and approvals', () => {
  const seenLimits: number[] = [];
  const observation = observeExtensionLifecycle({
    lifecycle: fakeLifecycle(seenLimits),
    upgrades: null,
  });
  assert.ok(observation !== null);
  assert.deepEqual(seenLimits, [MAX_EXTENSION_LIFECYCLE_EVENT_LIMIT]);
  assert.equal(observation.nodeId, 'node-a');
  assert.deepEqual(
    observation.slots.map((slot) => slot.slotId),
    [...EXTENSION_SLOT_IDS],
  );
  const ai = observation.slots.find((slot) => slot.slotId === 'ai');
  assert.ok(ai !== undefined);
  assert.equal(ai.state, 'active');
  assert.equal(ai.version, '2.0.0');
  assert.equal(ai.activeVersion, '2.0.0');
  assert.equal(ai.standbyVersion, '1.9.0');
  assert.deepEqual(ai.installedVersions, ['1.9.0', '2.0.0']);
  assert.equal(ai.busy, false);
  assert.deepEqual(ai.resources, [
    { name: 'serving-pool', kind: 'pool', phase: 'serving', version: '2.0.0' },
    { name: 'standby-handle', kind: 'handle', phase: 'standby', version: '1.9.0' },
  ]);
  const monitor = observation.slots.find((slot) => slot.slotId === 'monitor');
  assert.ok(monitor !== undefined);
  assert.equal(monitor.state, 'installed');
  assert.equal(monitor.version, null);
  assert.equal(monitor.activeVersion, null);
  assert.equal(monitor.standbyVersion, '1.0.0');
  assert.equal(monitor.busy, true);
  const workbench = observation.slots.find((slot) => slot.slotId === 'workbench');
  assert.deepEqual(workbench, {
    slotId: 'workbench',
    state: 'absent',
    version: null,
    activeVersion: null,
    standbyVersion: null,
    installedVersions: [],
    busy: false,
    resources: [],
    restored: false,
  });
  assert.equal(observation.slots.length, EXTENSION_SLOT_IDS.length);
  assert.deepEqual(observation.rollouts, [
    {
      slotId: 'ai',
      version: '2.0.0',
      policy: 'all',
      phase: 'promoted',
      nodes: ['node-a', 'node-b'],
      confirmed: ['node-a', 'node-b'],
      failed: [],
      missing: [],
      ready: true,
      reason: null,
    },
    {
      slotId: 'ai',
      version: '1.9.0',
      policy: 'quorum',
      phase: 'failed',
      nodes: ['node-a', 'node-b'],
      confirmed: ['node-a'],
      failed: [
        { nodeId: 'node-b', reason: 'module refused to load' },
        { nodeId: 'node-c', reason: null },
      ],
      missing: [],
      ready: false,
      reason: 'one node failed to load',
    },
  ]);
  assert.deepEqual(observation.events, [
    { type: 'installed', timestamp: 100, slotId: 'ai', nodeId: 'node-a', version: '2.0.0' },
    { type: 'started', timestamp: 200, slotId: 'monitor', nodeId: 'node-a', version: '1.0.0' },
  ]);
  assert.deepEqual(observation.approvals, [
    {
      id: 'approval-pending',
      slotId: 'ai',
      action: 'install',
      version: '2.0.0',
      nodeId: 'node-a',
      state: 'pending',
      requestedAt: 300,
      deadlineAt: 1_300,
      requestReason: 'change window',
      requestedBy: null,
      requiredApprovals: 1,
      signatures: [],
      decidedAt: null,
      decidedBy: null,
      reason: null,
      executedAt: null,
      failureCode: null,
      expiredAt: null,
      reminders: 2,
      lastRemindedAt: 350,
      escalatedAt: 450,
      escalatedTemplate: 'review',
      escalationCount: 1,
      nearDueAlarmDeadlineAt: null,
      expiredAlarmDeadlineAt: null,
      nearDueAlarmAttempts: 0,
      nearDueAlarmRetryAt: null,
      expiredAlarmAttempts: 0,
      expiredAlarmRetryAt: null,
      nearDueAlarmAcknowledgedAt: null,
      nearDueAlarmSnoozedUntil: null,
      expiredAlarmAcknowledgedAt: null,
      expiredAlarmSnoozedUntil: null,
    },
    {
      id: 'approval-approved',
      slotId: 'monitor',
      action: 'rollingUpdate',
      version: '1.0.0',
      nodeId: 'node-a',
      state: 'approved',
      requestedAt: 400,
      deadlineAt: 1_400,
      requestReason: null,
      requestedBy: 'requester',
      requiredApprovals: 1,
      signatures: [{ approver: 'operator', decidedAt: 410, reason: 'approved for rollout' }],
      decidedAt: 410,
      decidedBy: 'operator',
      reason: 'approved for rollout',
      executedAt: 420,
      failureCode: null,
      expiredAt: null,
      reminders: 0,
      lastRemindedAt: null,
      escalatedAt: null,
      escalatedTemplate: null,
      escalationCount: 0,
      nearDueAlarmDeadlineAt: null,
      expiredAlarmDeadlineAt: null,
      nearDueAlarmAttempts: 0,
      nearDueAlarmRetryAt: null,
      expiredAlarmAttempts: 0,
      expiredAlarmRetryAt: null,
      nearDueAlarmAcknowledgedAt: null,
      nearDueAlarmSnoozedUntil: null,
      expiredAlarmAcknowledgedAt: null,
      expiredAlarmSnoozedUntil: null,
    },
    {
      id: 'approval-failed',
      slotId: 'monitor',
      action: 'start',
      version: '1.0.0',
      nodeId: 'node-a',
      state: 'failed',
      requestedAt: 500,
      deadlineAt: 1_500,
      requestReason: null,
      requestedBy: null,
      requiredApprovals: 1,
      signatures: [{ approver: null, decidedAt: 510, reason: null }],
      decidedAt: 510,
      decidedBy: null,
      reason: null,
      executedAt: 520,
      failureCode: 'E_INTERNAL',
      expiredAt: null,
      reminders: 0,
      lastRemindedAt: null,
      escalatedAt: null,
      escalatedTemplate: null,
      escalationCount: 0,
      nearDueAlarmDeadlineAt: null,
      expiredAlarmDeadlineAt: null,
      nearDueAlarmAttempts: 0,
      nearDueAlarmRetryAt: null,
      expiredAlarmAttempts: 0,
      expiredAlarmRetryAt: null,
      nearDueAlarmAcknowledgedAt: null,
      nearDueAlarmSnoozedUntil: null,
      expiredAlarmAcknowledgedAt: null,
      expiredAlarmSnoozedUntil: null,
    },
  ]);
  assert.deepEqual(observation.approvalMetrics, {
    total: 3,
    pending: 1,
    approved: 1,
    rejected: 0,
    failed: 1,
    expired: 0,
    nearDue: 1,
    nextDeadlineAt: 1_300,
    oldestPendingAt: 300,
    nearDueMs: 60_000,
    nearDueAcknowledged: 0,
    nearDueSnoozed: 0,
    expiredAcknowledged: 0,
    expiredSnoozed: 0,
  });
  assert.deepEqual(observation.alarmMetrics, {
    acknowledgements: 1,
    snoozes: 0,
    actors: [{ actor: 'ops', acknowledgements: 1, snoozes: 0, total: 1 }],
  });
  assert.deepEqual(observation.alarmActivity, [
    {
      sequence: 1,
      activity: 'acknowledged',
      kind: 'near-due',
      approvalId: 'approval-pending',
      slotId: 'ai',
      deadlineAt: 1_300,
      at: 1_100,
      actor: 'ops',
      snoozedUntil: null,
    },
  ]);
  assert.deepEqual(observation.alarmSubscribers, [
    {
      tenant: 'acme',
      name: 'dash',
      cursor: 2,
      types: ['alarm.delivered'],
      createdAt: 700,
      updatedAt: 705,
      lease: { owner: 'worker-a', expiresAt: 900 },
      leaseEpoch: 3,
    },
    {
      tenant: 'beta',
      name: 'audit',
      cursor: 0,
      types: null,
      createdAt: 710,
      updatedAt: 710,
      lease: null,
      leaseEpoch: 0,
    },
  ]);
  assert.deepEqual(observation.alarmSubscriberQuotas, [
    {
      tenant: 'acme',
      subscribers: 32,
      eventsPerMinute: 600,
      subscriberCount: 1,
      eventsUsed: 4,
      windowResetAt: 800,
    },
    {
      tenant: 'beta',
      subscribers: 8,
      eventsPerMinute: 120,
      subscriberCount: 1,
      eventsUsed: 0,
      windowResetAt: null,
    },
    {
      tenant: 'gamma',
      subscribers: 4,
      eventsPerMinute: 60,
      subscriberCount: 0,
      eventsUsed: 2,
      windowResetAt: 900,
      burstEvents: 5,
      bucketTokens: 3,
    },
  ]);
  assert.deepEqual(observation.leases, []);
  assert.equal(observation.releases, null);
  assert.deepEqual(observation.audits, []);
});

test('observeExtensionLifecycle projects upgrade leases and release watcher state without a lifecycle', () => {
  const seenAuditLimits: number[] = [];
  const withReleases = observeExtensionLifecycle({
    lifecycle: null,
    upgrades: fakeUpgrades('active', seenAuditLimits),
  });
  assert.ok(withReleases !== null);
  assert.equal(withReleases.nodeId, null);
  assert.equal(withReleases.approvalMetrics, null);
  assert.equal(withReleases.alarmMetrics, null);
  assert.deepEqual(withReleases.alarmActivity, []);
  assert.deepEqual(withReleases.alarmSubscribers, []);
  assert.deepEqual(withReleases.alarmSubscriberQuotas, []);
  assert.deepEqual(withReleases.slots, []);
  assert.deepEqual(withReleases.rollouts, []);
  assert.deepEqual(withReleases.events, []);
  assert.deepEqual(withReleases.approvals, []);
  assert.deepEqual(seenAuditLimits, EXTENSION_SLOT_IDS.map(() => EXTENSION_OBSERVATION_AUDIT_LIMIT));
  assert.equal(EXTENSION_OBSERVATION_AUDIT_LIMIT, 20);
  assert.deepEqual(withReleases.audits, [
    {
      seq: 1,
      slotId: 'ai',
      action: 'upgrade',
      timestamp: 1000,
      ok: true,
      errorCode: null,
      events: [
        { type: 'upgrade_started', timestamp: 990, version: '2.0.0' },
        { type: 'version_loaded', timestamp: 995, version: null },
      ],
    },
    {
      seq: 2,
      slotId: 'ai',
      action: 'retire',
      timestamp: 1000,
      ok: true,
      errorCode: null,
      events: [],
    },
    {
      seq: 4,
      slotId: 'monitor',
      action: 'rollback',
      timestamp: 1000,
      ok: false,
      errorCode: 'E_EXTENSION_UPGRADE_FAILED',
      events: [],
    },
  ]);
  assert.equal(withReleases.leases.length, EXTENSION_SLOT_IDS.length);
  assert.deepEqual(withReleases.leases[0], {
    slotId: 'workbench',
    active: null,
    retiring: null,
    revoked: [],
    activeSince: null,
    retiringSince: null,
    history: [],
  });
  const ai = withReleases.leases.find((lease) => lease.slotId === 'ai');
  assert.deepEqual(ai, {
    slotId: 'ai',
    active: '2.0.0',
    retiring: '1.9.0',
    revoked: ['1.8.0'],
    activeSince: 111,
    retiringSince: 222,
    history: [{ version: '1.7.0', outcome: 'replaced', since: 50, until: 111 }],
  });
  assert.deepEqual(withReleases.releases, {
    manifest: '/etc/nova/releases.json',
    running: true,
    events: [
      { type: 'applied', timestamp: 700, slotId: 'ai', version: '2.0.0' },
      { type: 'watched', timestamp: 701, slotId: null, version: null },
    ],
    manifestBody: null,
    manifestTruncated: false,
    targets: [],
    targetsValid: false,
    diff: fakeReleaseDiff('/etc/nova/releases.json'),
    history: fakeReleaseHistory(),
    gate: fakeReleaseGateObservation(),
  });
  const withoutRelease = observeExtensionLifecycle({
    lifecycle: null,
    upgrades: fakeUpgrades('absent'),
  });
  assert.ok(withoutRelease !== null);
  assert.equal(withoutRelease.releases, null);
  assert.equal(withoutRelease.leases.length, EXTENSION_SLOT_IDS.length);
  assert.equal(withoutRelease.audits.length, 3);
});

test('observeExtensionLifecycle projects a null release diff before the first accepted manifest', () => {
  const observation = observeExtensionLifecycle({
    lifecycle: null,
    upgrades: fakeUpgrades('active', [], '/etc/nova/releases.json', [], null),
  });
  assert.ok(observation !== null);
  assert.equal(observation.releases?.manifest, '/etc/nova/releases.json');
  assert.equal(observation.releases?.diff, null);
});

test('observeExtensionLifecycle projects accepted release declaration history newest first', () => {
  const observation = observeExtensionLifecycle({
    lifecycle: null,
    upgrades: fakeUpgrades('active'),
  });
  assert.ok(observation !== null);
  assert.deepEqual(observation.releases?.history, fakeReleaseHistory());
  assert.equal(observation.releases?.history[0]?.acceptedAt, 650);
});

test('observeExtensionLifecycle projects release gate approvals and a null gate', () => {
  const observation = observeExtensionLifecycle({
    lifecycle: null,
    upgrades: fakeUpgrades('active'),
  });
  assert.ok(observation !== null);
  assert.deepEqual(observation.releases?.gate, fakeReleaseGateObservation());
  const withoutGate = observeExtensionLifecycle({
    lifecycle: null,
    upgrades: fakeUpgrades(
      'active',
      [],
      '/etc/nova/releases.json',
      [],
      fakeReleaseDiff('/etc/nova/releases.json'),
      fakeReleaseHistory(),
      null,
    ),
  });
  assert.ok(withoutGate !== null);
  assert.equal(withoutGate.releases?.gate, null);
});


test('observeExtensionAuditPage projects durable audit cursor pages and bounds', () => {
  assert.equal(observeExtensionAuditPage({ lifecycle: fakeLifecycle(), upgrades: null }, { limit: 5 }), null);
  const queries: { slotId: string | null; query: ExtensionUpgradeAuditCursorQuery }[] = [];
  const inputs = {
    lifecycle: null,
    upgrades: fakeUpgrades('active', [], '/etc/nova/releases.json', queries),
  };
  const page = observeExtensionAuditPage(inputs, {
    limit: 2,
    slotId: 'ai',
    window: { since: 10, until: 20 },
    before: 5,
    after: 1,
  });
  assert.ok(page !== null);
  assert.deepEqual(queries[0], {
    slotId: 'ai',
    query: { limit: 2, before: 5, after: 1, since: 10, until: 20 },
  });
  assert.deepEqual(page, {
    audits: [
      {
        seq: 1,
        slotId: 'ai',
        action: 'upgrade',
        timestamp: 1000,
        ok: true,
        errorCode: null,
        events: [
          { type: 'upgrade_started', timestamp: 990, version: '2.0.0' },
          { type: 'version_loaded', timestamp: 995, version: null },
        ],
      },
      {
        seq: 2,
        slotId: 'ai',
        action: 'retire',
        timestamp: 1000,
        ok: true,
        errorCode: null,
        events: [],
      },
    ],
    limit: 2,
    total: 2,
    before: 5,
    after: 1,
    hasOlder: true,
    hasNewer: false,
    olderCursor: 1,
    newerCursor: null,
  });

  const all = observeExtensionAuditPage(inputs, {
    limit: 5,
    window: { since: 10, until: null },
  });
  assert.ok(all !== null);
  assert.deepEqual(queries[1], { slotId: null, query: { limit: 5, since: 10 } });
  assert.deepEqual(all.audits, []);
  assert.equal(all.total, 3);
  assert.equal(all.before, null);
  assert.equal(all.after, null);

  const unbounded = observeExtensionAuditPage(inputs, {
    limit: 4,
    window: { since: null, until: null },
  });
  assert.ok(unbounded !== null);
  assert.deepEqual(queries[2], { slotId: null, query: { limit: 4 } });
  assert.equal(unbounded.total, 3);

  const unknown = observeExtensionAuditPage(inputs, {
    limit: 3,
    slotId: 'unknown',
    before: 4,
  });
  assert.deepEqual(unknown, {
    audits: [],
    limit: 3,
    total: 0,
    before: 4,
    after: null,
    hasOlder: false,
    hasNewer: false,
    olderCursor: null,
    newerCursor: null,
  });
  assert.equal(queries.length, 3);
});

test('observeExtensionLifecycle projects the release manifest body within its bounded window', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-obs-manifest-'));
  try {
    const manifest = join(dir, 'releases.json');
    const small = JSON.stringify({ slots: { ai: { version: '2.0.0', entry: 'ai/index.js' } } });
    writeFileSync(manifest, small, 'utf8');
    const smallObservation = observeExtensionLifecycle({
      lifecycle: null,
      upgrades: fakeUpgrades('active', [], manifest),
    });
    assert.ok(smallObservation !== null);
    assert.deepEqual(smallObservation.releases, {
      manifest,
      running: true,
      events: [
        { type: 'applied', timestamp: 700, slotId: 'ai', version: '2.0.0' },
        { type: 'watched', timestamp: 701, slotId: null, version: null },
      ],
      manifestBody: small,
      manifestTruncated: false,
      targets: [
        {
          slotId: 'ai',
          version: '2.0.0',
          entry: join(dir, 'ai/index.js'),
          currentVersion: '2.0.0',
        },
      ],
      targetsValid: true,
      diff: fakeReleaseDiff(manifest),
      history: fakeReleaseHistory(),
      gate: fakeReleaseGateObservation(),
    });

    const large = 'x'.repeat(EXTENSION_OBSERVATION_MANIFEST_BODY_LIMIT + 17);
    writeFileSync(manifest, large, 'utf8');
    const largeObservation = observeExtensionLifecycle({
      lifecycle: null,
      upgrades: fakeUpgrades('active', [], manifest),
    });
    assert.ok(largeObservation !== null);
    assert.equal(largeObservation.releases?.manifestBody, large.slice(0, EXTENSION_OBSERVATION_MANIFEST_BODY_LIMIT));
    assert.equal(largeObservation.releases?.manifestBody?.length, EXTENSION_OBSERVATION_MANIFEST_BODY_LIMIT);
    assert.equal(largeObservation.releases?.manifestTruncated, true);
    assert.deepEqual(largeObservation.releases?.targets, []);
    assert.equal(largeObservation.releases?.targetsValid, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('observeExtensionLifecycle projects parsed release targets without a valid manifest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-obs-targets-'));
  try {
    const manifest = join(dir, 'releases.json');
    assert.ok(EXTENSION_OBSERVATION_MANIFEST_PARSE_LIMIT > EXTENSION_OBSERVATION_MANIFEST_BODY_LIMIT);
    assert.deepEqual(readExtensionReleaseManifest(join(dir, 'missing.json')), {
      manifestBody: null,
      manifestTruncated: false,
    });
    const declared = JSON.stringify({
      slots: {
        monitor: { version: '3.0.0', entry: 'monitor/3.0.0/index.js' },
        ai: { version: '2.1.0', entry: 'ai/2.1.0/index.js' },
        billing: { version: '1.0.0', entry: '/srv/billing/index.js' },
      },
    });
    // Padding pushes the body preview past its window while staying parseable.
    const padded = `${declared}${' '.repeat(EXTENSION_OBSERVATION_MANIFEST_BODY_LIMIT)}`;
    writeFileSync(manifest, padded, 'utf8');
    const parsed = observeExtensionLifecycle({
      lifecycle: null,
      upgrades: fakeUpgrades('active', [], manifest),
    });
    assert.ok(parsed !== null);
    assert.equal(parsed.releases?.manifestTruncated, true);
    assert.deepEqual(readExtensionReleaseManifest(manifest), {
      manifestBody: padded.slice(0, EXTENSION_OBSERVATION_MANIFEST_BODY_LIMIT),
      manifestTruncated: true,
    });
    assert.equal(parsed.releases?.targetsValid, true);
    assert.deepEqual(parsed.releases?.targets, [
      { slotId: 'ai', version: '2.1.0', entry: join(dir, 'ai/2.1.0/index.js'), currentVersion: '2.0.0' },
      { slotId: 'billing', version: '1.0.0', entry: '/srv/billing/index.js', currentVersion: null },
      { slotId: 'monitor', version: '3.0.0', entry: join(dir, 'monitor/3.0.0/index.js'), currentVersion: null },
    ]);

    writeFileSync(manifest, JSON.stringify({ slots: {} }), 'utf8');
    const empty = observeExtensionLifecycle({
      lifecycle: null,
      upgrades: fakeUpgrades('active', [], manifest),
    });
    assert.ok(empty !== null);
    assert.equal(empty.releases?.targetsValid, true);
    assert.deepEqual(empty.releases?.targets, []);

    writeFileSync(manifest, '{"slots":', 'utf8');
    const invalid = observeExtensionLifecycle({
      lifecycle: null,
      upgrades: fakeUpgrades('active', [], manifest),
    });
    assert.ok(invalid !== null);
    assert.equal(invalid.releases?.targetsValid, false);
    assert.deepEqual(invalid.releases?.targets, []);
    assert.equal(invalid.releases?.manifestBody, '{"slots":');

    const oversized = `${declared}${' '.repeat(EXTENSION_OBSERVATION_MANIFEST_PARSE_LIMIT)}`;
    writeFileSync(manifest, oversized, 'utf8');
    const tooLarge = observeExtensionLifecycle({
      lifecycle: null,
      upgrades: fakeUpgrades('active', [], manifest),
    });
    assert.ok(tooLarge !== null);
    assert.equal(tooLarge.releases?.targetsValid, false);
    assert.deepEqual(tooLarge.releases?.targets, []);
    assert.equal(tooLarge.releases?.manifestBody?.length, EXTENSION_OBSERVATION_MANIFEST_BODY_LIMIT);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('observeExtensionLifecycle projects retry budgets and managed freeze windows', () => {
  const gate: NonNullable<ExtensionReleaseStatus['gate']> = {
    ...fakeReleaseGate(),
    retry: { maxAttempts: 5, backoffMs: 250 },
    managedFreezeWindows: [
      {
        id: 'year-end',
        label: 'Year end',
        enabled: true,
        createdAt: 10,
        createdBy: 'ops',
        updatedAt: 20,
        updatedBy: 'sre',
        window: { startAt: 100, endAt: 200, slots: ['ai'] },
      },
      {
        id: 'minimal',
        enabled: false,
        createdAt: 5,
        window: { days: [1], startMinute: 0, endMinute: 60 },
      },
    ],
    archivedFreezeWindows: [
      {
        id: 'year-end',
        label: 'Year end',
        enabled: true,
        createdAt: 10,
        createdBy: 'ops',
        updatedAt: 20,
        updatedBy: 'sre',
        window: { startAt: 100, endAt: 200, slots: ['ai'] },
        archivedAt: 300,
        archivedBy: 'sre',
        reason: 'cleanup',
      },
      {
        id: 'minimal',
        enabled: false,
        createdAt: 5,
        window: { days: [1], startMinute: 0, endMinute: 60 },
        archivedAt: 400,
      },
    ],
    effectivePolicy: {
      actions: ['updated'],
      slots: ['ai'],
      quorum: 2,
      ttlMs: 30_000,
      remindBeforeMs: 3_000,
      escalations: [{ beforeMs: 20_000 }],
      freezeWindows: [{ startAt: 100, endAt: 200, slots: ['ai'] }],
      rules: [{ actions: ['updated'], slots: [], quorum: 2 }],
      sources: {
        policyWindows: 1,
        ruleWindows: 0,
        managedWindows: 2,
        enabledManagedWindows: 1,
        archivedWindows: 2,
        rules: 1,
      },
      frozenUntil: 150,
    },
  };
  const observation = observeExtensionLifecycle({
    lifecycle: null,
    upgrades: fakeUpgrades(
      'active',
      [],
      '/etc/nova/releases.json',
      [],
      fakeReleaseDiff('/etc/nova/releases.json'),
      fakeReleaseHistory(),
      gate,
    ),
  });
  assert.ok(observation !== null);
  assert.deepEqual(observation.releases?.gate?.retry, { maxAttempts: 5, backoffMs: 250 });
  assert.deepEqual(observation.releases?.gate?.managedFreezeWindows, [
    {
      id: 'year-end',
      label: 'Year end',
      enabled: true,
      createdAt: 10,
      createdBy: 'ops',
      updatedAt: 20,
      updatedBy: 'sre',
      window: {
        days: null,
        startMinute: null,
        endMinute: null,
        timezone: null,
        startAt: 100,
        endAt: 200,
        slots: ['ai'],
      },
    },
    {
      id: 'minimal',
      label: null,
      enabled: false,
      createdAt: 5,
      createdBy: null,
      updatedAt: null,
      updatedBy: null,
      window: {
        days: [1],
        startMinute: 0,
        endMinute: 60,
        timezone: null,
        startAt: null,
        endAt: null,
        slots: [],
      },
    },
  ]);
  assert.deepEqual(observation.releases?.gate?.archivedFreezeWindows, [
    {
      id: 'year-end',
      label: 'Year end',
      enabled: true,
      createdAt: 10,
      createdBy: 'ops',
      updatedAt: 20,
      updatedBy: 'sre',
      window: {
        days: null,
        startMinute: null,
        endMinute: null,
        timezone: null,
        startAt: 100,
        endAt: 200,
        slots: ['ai'],
      },
      archivedAt: 300,
      archivedBy: 'sre',
      reason: 'cleanup',
    },
    {
      id: 'minimal',
      label: null,
      enabled: false,
      createdAt: 5,
      createdBy: null,
      updatedAt: null,
      updatedBy: null,
      window: {
        days: [1],
        startMinute: 0,
        endMinute: 60,
        timezone: null,
        startAt: null,
        endAt: null,
        slots: [],
      },
      archivedAt: 400,
      archivedBy: null,
      reason: null,
    },
  ]);
  assert.notEqual(
    observation.releases?.gate?.archivedFreezeWindows,
    gate.archivedFreezeWindows,
  );
  assert.notEqual(
    observation.releases?.gate?.archivedFreezeWindows?.[0],
    gate.archivedFreezeWindows[0],
  );
  assert.notEqual(
    observation.releases?.gate?.archivedFreezeWindows?.[0]?.window,
    gate.archivedFreezeWindows[0]?.window,
  );
  assert.deepEqual(observation.releases?.gate?.effectivePolicy, {
    actions: ['updated'],
    slots: ['ai'],
    quorum: 2,
    ttlMs: 30_000,
    remindBeforeMs: 3_000,
    escalations: [{ beforeMs: 20_000 }],
    freezeWindows: [
      {
        days: null,
        startMinute: null,
        endMinute: null,
        timezone: null,
        startAt: 100,
        endAt: 200,
        slots: ['ai'],
      },
    ],
    rules: [
      {
        actions: ['updated'],
        slots: [],
        minMajorDelta: null,
        toMajorAtLeast: null,
        entryPatterns: [],
        fromEntryPatterns: [],
        condition: null,
        quorum: 2,
        ttlMs: null,
        freezeWindows: [],
      },
    ],
    sources: {
      policyWindows: 1,
      ruleWindows: 0,
      managedWindows: 2,
      enabledManagedWindows: 1,
      archivedWindows: 2,
      rules: 1,
    },
    frozenUntil: 150,
  });
  assert.notEqual(observation.releases?.gate?.effectivePolicy, gate.effectivePolicy);
  assert.notEqual(
    observation.releases?.gate?.effectivePolicy?.freezeWindows,
    gate.effectivePolicy.freezeWindows,
  );
  assert.notEqual(
    observation.releases?.gate?.effectivePolicy?.rules,
    gate.effectivePolicy.rules,
  );
});


test('observeExtensionLifecycle projects webhook signing keys and dead-lettered recipients', () => {
  const base = fakeReleaseGate();
  const deadLetters = [{ recipient: 0, attempts: 2, failedAt: 28_000 }];
  const gate: NonNullable<ExtensionReleaseStatus['gate']> = {
    ...base,
    webhookSigning: { activeKeyId: 'k2', keyIds: ['k2', 'k1'] },
    signingKeys: [
      { id: 'k2', status: 'active', expiresAt: null },
      { id: 'k1', status: 'revoked', expiresAt: 5_000 },
    ],
    signingRevocations: [
      { keyId: 'k1', revokedAt: 4_000, reason: 'leaked' },
      { keyId: 'k0', revokedAt: 3_000 },
    ],
    signatureToleranceMs: 90_000,
    deadLetterRedrive: { delayMs: 100, maxRedrives: 2, backoffMultiplier: 3, maxDelayMs: 500, },
    approvals: base.approvals.map((approval, index) =>
      index === 1 ? { ...approval, webhookDeadLetters: deadLetters } : approval,
    ),
  };
  const observation = observeExtensionLifecycle({
    lifecycle: null,
    upgrades: fakeUpgrades(
      'active',
      [],
      '/etc/nova/releases.json',
      [],
      fakeReleaseDiff('/etc/nova/releases.json'),
      fakeReleaseHistory(),
      gate,
    ),
  });
  assert.ok(observation !== null);
  assert.deepEqual(observation.releases?.gate?.webhookSigning, {
    activeKeyId: 'k2',
    keyIds: ['k2', 'k1'],
  });
  assert.deepEqual(observation.releases?.gate?.deadLetterRedrive, {
    delayMs: 100,
    maxRedrives: 2,
    backoffMultiplier: 3,
    maxDelayMs: 500,
  });
  assert.notEqual(
    observation.releases?.gate?.deadLetterRedrive,
    gate.deadLetterRedrive,
  );
  assert.notEqual(
    observation.releases?.gate?.webhookSigning?.keyIds,
    gate.webhookSigning.keyIds,
  );
  assert.deepEqual(
    observation.releases?.gate?.approvals[1]?.webhookDeadLetters,
    deadLetters.map((letter) => ({ ...letter, nextRedriveAt: null })),
  );
  assert.notEqual(observation.releases?.gate?.approvals[1]?.webhookDeadLetters, deadLetters);
  assert.notEqual(
    observation.releases?.gate?.approvals[1]?.webhookDeadLetters?.[0],
    deadLetters[0],
  );
  assert.deepEqual(observation.releases?.gate?.approvals[0]?.webhookDeadLetters, []);
  assert.deepEqual(observation.releases?.gate?.signingKeys, gate.signingKeys);
  assert.notEqual(observation.releases?.gate?.signingKeys, gate.signingKeys);
  assert.notEqual(observation.releases?.gate?.signingKeys?.[0], gate.signingKeys[0]);
  assert.deepEqual(observation.releases?.gate?.signingRevocations, [
    { keyId: 'k1', revokedAt: 4_000, reason: 'leaked' },
    { keyId: 'k0', revokedAt: 3_000, reason: null },
  ]);
  assert.notEqual(
    observation.releases?.gate?.signingRevocations,
    gate.signingRevocations,
  );
  assert.equal(
    observation.releases?.gate?.signingRevocations?.[1] !== gate.signingRevocations[1],
    true,
  );
  assert.equal(observation.releases?.gate?.signatureToleranceMs, 90_000);
});

test('observeExtensionLifecycle projects callback dead letters, redrive backoff and webhook routing', () => {
  const base = fakeReleaseGate();
  const gate: NonNullable<ExtensionReleaseStatus['gate']> = {
    ...base,
    deadLetterRedrive: {
      delayMs: 100,
      maxRedrives: 2,
      backoffMultiplier: 3,
      maxDelayMs: 500,
    },
    webhooks: [
      { id: 'ops', when: 'slot == "ai"', template: '{{slotId}} {{action}}' },
      { id: 'all' },
    ],
    lease: {
      localHolderId: 'node-a',
      leaseMs: 5_000,
      holderId: 'node-b',
      token: 3,
      expiresAt: 9_000,
      remainingMs: 4_000,
      expired: false,
      held: false,
    },
    notify: { transport: 'smtp', target: 'smtp://mail.example.test:587' },
    quorumLedger: {
      localWriterId: 'node-a',
      quorum: 2,
      writers: ['node-a', 'node-b'],
      ttlMs: 300_000,
      revision: 1,
      pending: 1,
      committed: 1,
      rejected: 0,
      expired: 0,
      stale: 0,
      proposals: [
        {
          id: 'q-1',
          kind: 'release-gate-decision',
          state: 'committed',
          proposer: 'node-a',
          baseRevision: 0,
          createdAt: 1_000,
          expiresAt: 301_000,
          approvals: 2,
          rejections: 0,
          votes: [
            { writerId: 'node-a', decision: 'approve', at: 1_000 },
            { writerId: 'node-b', decision: 'approve', at: 1_100 },
          ],
          decidedAt: 1_100,
          commitRevision: 1,
        },
      ],
    },
    approvals: base.approvals.map((approval, index) =>
      index === 1
        ? {
            ...approval,
            reminderRedrives: 1,
            escalationRedrives: 2,
            reminderDeadLetter: { attempts: 2, failedAt: 28_000 },
            escalationDeadLetters: [
              { level: 1, attempts: 2, failedAt: 29_000, nextRedriveAt: 30_000 },
              { level: 2, attempts: 1, failedAt: 29_500 },
            ],
          }
        : approval,
    ),
  };
  const observation = observeExtensionLifecycle({
    lifecycle: null,
    upgrades: fakeUpgrades(
      'active',
      [],
      '/etc/nova/releases.json',
      [],
      fakeReleaseDiff('/etc/nova/releases.json'),
      fakeReleaseHistory(),
      gate,
    ),
  });
  assert.ok(observation !== null);
  assert.deepEqual(observation.releases?.gate?.deadLetterRedrive, {
    delayMs: 100,
    maxRedrives: 2,
    backoffMultiplier: 3,
    maxDelayMs: 500,
  });
  assert.deepEqual(observation.releases?.gate?.webhooks, [
    { id: 'ops', when: 'slot == "ai"', template: '{{slotId}} {{action}}' },
    { id: 'all', when: null, template: null },
  ]);
  assert.deepEqual(observation.releases?.gate?.lease, {
    localHolderId: 'node-a',
    leaseMs: 5_000,
    holderId: 'node-b',
    token: 3,
    expiresAt: 9_000,
    remainingMs: 4_000,
    expired: false,
    held: false,
  });
  assert.deepEqual(observation.releases?.gate?.notify, {
    transport: 'smtp',
    target: 'smtp://mail.example.test:587',
  });
  assert.notEqual(observation.releases?.gate?.notify, gate.notify);
  assert.deepEqual(observation.releases?.gate?.quorumLedger, gate.quorumLedger);
  assert.notEqual(observation.releases?.gate?.quorumLedger, gate.quorumLedger);
  assert.notEqual(
    observation.releases?.gate?.quorumLedger?.writers,
    gate.quorumLedger?.writers,
  );
  assert.notEqual(
    observation.releases?.gate?.quorumLedger?.proposals,
    gate.quorumLedger?.proposals,
  );
  assert.notEqual(
    observation.releases?.gate?.quorumLedger?.proposals[0]?.votes,
    gate.quorumLedger?.proposals[0]?.votes,
  );
  assert.notEqual(observation.releases?.gate?.lease, gate.lease);
  assert.notEqual(
    observation.releases?.gate?.deadLetterRedrive,
    gate.deadLetterRedrive,
  );
  assert.notEqual(observation.releases?.gate?.webhooks, gate.webhooks);
  const plain = observation.releases?.gate?.approvals[0];
  assert.equal(plain?.reminderRedrives, 0);
  assert.equal(plain?.escalationRedrives, 0);
  assert.equal(plain?.reminderDeadLetter, null);
  assert.deepEqual(plain?.escalationDeadLetters, []);
  const parked = observation.releases?.gate?.approvals[1];
  assert.equal(parked?.reminderRedrives, 1);
  assert.equal(parked?.escalationRedrives, 2);
  assert.deepEqual(parked?.reminderDeadLetter, {
    attempts: 2,
    failedAt: 28_000,
    nextRedriveAt: null,
  });
  assert.deepEqual(parked?.escalationDeadLetters, [
    { level: 1, attempts: 2, failedAt: 29_000, nextRedriveAt: 30_000 },
    { level: 2, attempts: 1, failedAt: 29_500, nextRedriveAt: null },
  ]);
});

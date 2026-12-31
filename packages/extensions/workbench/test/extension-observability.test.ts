import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkbenchConfig } from '@agentix-e/novadb-specs';
import {
  DEFAULT_EXTENSION_ALARM_REPLAY_CAPACITY,
  DEFAULT_EXTENSION_HISTOGRAM_BUCKET_MS,
  DEFAULT_EXTENSION_OBSERVATION_LIMIT,
  DEFAULT_EXTENSION_REPLAY_CAPACITY,
  DEFAULT_EXTENSION_STREAM_HEARTBEAT_MS,
  DEFAULT_EXTENSION_STREAM_INTERVAL_MS,
  DEFAULT_EXTENSION_STREAM_MAX_EVENTS,
  DEFAULT_EXTENSION_STREAM_TIMEOUT_MS,
  ExtensionAlarmReplayLog,
  ExtensionObservationReplayLog,
  ExtensionReplayStore,
  EXTENSION_REPLAY_STORE_FILENAME,
  EXTENSION_REPLAY_STORE_SCHEMA,
  MAX_EXTENSION_ALARM_REPLAY_CAPACITY,
  MAX_EXTENSION_APPROVAL_DECIDER_LENGTH,
  MAX_EXTENSION_APPROVAL_REASON_LENGTH,
  MAX_EXTENSION_HISTOGRAM_BUCKET_MS,
  MAX_EXTENSION_HISTOGRAM_BUCKETS,
  MAX_EXTENSION_OBSERVATION_LIMIT,
  MAX_EXTENSION_REPLAY_CAPACITY,
  MAX_EXTENSION_STREAM_HEARTBEAT_MS,
  MAX_EXTENSION_STREAM_INTERVAL_MS,
  MAX_EXTENSION_STREAM_MAX_EVENTS,
  MAX_EXTENSION_STREAM_TIMEOUT_MS,
  MIN_EXTENSION_STREAM_HEARTBEAT_MS,
  MIN_EXTENSION_STREAM_INTERVAL_MS,
  MIN_EXTENSION_STREAM_TIMEOUT_MS,
  NovaError,
  EXTENSION_OBSERVATION_FIELDS,
  WORKBENCH_EXTENSION_ALARM_ACTIVITY_ACTIONS,
  WORKBENCH_EXTENSION_ALARM_ACTIVITY_KINDS,
  WORKBENCH_EXTENSION_APPROVAL_STATES,
  WORKBENCH_EXTENSION_LIFECYCLE_ACTIONS,
  WORKBENCH_EXTENSION_RELEASE_TARGET_STATES,
  canonicalExtensionObservation,
  createWorkbenchGateway,
  extensionObservationDelta,
  extensionObservationDigest,
  extensionObservationHistogram,
  extensionObservationOverview,
  extensionObservationStreamSnapshot,
  extensionReleaseTargetState,
  pageExtensionAlarmActivity,
  pageExtensionAudits,
  extensionWithinTimeWindow,
  extensionSlotDetail,
  filterExtensionAlarmActivity,
  formatExtensionAlarmEventId,
  isExtensionAlarmEventId,
  isExtensionObservationEventId,
  isWorkbenchExtensionApprovalState,
  parseExtensionAlarmEventId,
  parseWorkbenchExtensionApprovalDecision,
  projectExtensionAlarmEvent,
  renderWorkbenchExtensionAlarmActivityExport,
  sliceExtensionAlarmActivity,
  sliceExtensionAlarmSubscribers,
  sliceExtensionAlarmSubscriberQuotas,
  sliceExtensionApprovals,
  sliceExtensionAudits,
  sliceExtensionEvents,
  summarizeExtensionObservation,
  type WorkbenchExtensionAlarmEvent,
  type WorkbenchExtensionAlarmEventSource,
  WORKBENCH_EXTENSION_ALARM_EVENT_TYPES,
  type WorkbenchExtensionApprovalControl,
  type WorkbenchExtensionAuditPage,
  type WorkbenchExtensionAuditPageQuery,
  type WorkbenchExtensionAuditPageSource,
  type WorkbenchExtensionLifecycleControl,
  type WorkbenchExtensionObservation,
  type WorkbenchExtensionReleaseDiffObservation,
  type WorkbenchExtensionReleaseGateObservation,
  type WorkbenchExtensionReleaseHistoryEntryObservation,
  type WorkbenchExtensionStreamDelta,
  type WorkbenchExtensionStreamSnapshot,
  type WorkbenchExtensionTimeWindow,
  type WorkbenchGatewayHost,
  type WorkbenchHttpReply,
  type WorkbenchStreamResponse,
} from '../src/index.ts';

function workbenchConfig(): WorkbenchConfig {
  return {
    link: { maxHops: 4, channels: [] },
    transports: { offered: [], accept: [], require: [], mode: 'strict' },
    audit: { enabled: true },
    persistence: { enabled: false },
    overview: { sampleIntervalMs: 0, maxSamples: 120, persistence: false },
    copy: { availableLocales: ['en'], defaultLocale: 'en', fallbackLocale: null, catalogs: {} },
    supportedMajors: [1],
    allowThirdPartyRenderers: false,
    rendererDefaultPriority: 100,
    actionForwarding: false,
  };
}

function sampleReleaseDiff(): WorkbenchExtensionReleaseDiffObservation {
  return {
    manifest: '/etc/nova/release.json',
    acceptedAt: 19,
    changed: true,
    added: [
      { slotId: 'monitor', version: '1.0.0', entry: '/etc/nova/monitor/1.0.0/index.js' },
    ],
    removed: [{ slotId: 'aws', version: '0.9.0', entry: '/etc/nova/aws/0.9.0/index.js' }],
    updated: [
      {
        slotId: 'ai',
        fromVersion: '1.9.0',
        toVersion: '2.0.0',
        fromEntry: '/etc/nova/ai/1.9.0/index.js',
        toEntry: '/etc/nova/ai/2.0.0/index.js',
        versionChanged: true,
        entryChanged: true,
      },
    ],
    unchanged: 1,
  };
}

function sampleReleaseGate(): WorkbenchExtensionReleaseGateObservation {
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
        days: null,
        startMinute: null,
        endMinute: null,
        timezone: null,
        startAt: 1000,
        endAt: 2000,
        slots: [],
      },
    ],
    rules: [
      {
        actions: ['added', 'updated'],
        slots: [],
        minMajorDelta: 1,
        toMajorAtLeast: null,
        entryPatterns: ['/etc/nova/*/index.js'],
        fromEntryPatterns: [],
        condition: 'majorDelta >= 1 && slot == "ai"',
        quorum: 2,
        ttlMs: 15000,
        freezeWindows: [],
      },
      {
        actions: ['updated'],
        slots: ['ai'],
        minMajorDelta: null,
        toMajorAtLeast: 2,
        entryPatterns: [],
        fromEntryPatterns: ['/etc/nova/ai/1.*/index.js'],
        condition: null,
        quorum: 3,
        ttlMs: null,
        freezeWindows: [
          {
            days: [1],
            startMinute: 60,
            endMinute: 120,
            timezone: 'Asia/Tokyo',
            startAt: null,
            endAt: null,
            slots: ['ai'],
          },
        ],
      },
    ],
    approvals: [
      {
        id: 'rel-approval-1',
        slotId: 'ai',
        action: 'updated',
        fromVersion: '1.9.0',
        fromEntry: '/etc/nova/ai/1.9.0/index.js',
        toVersion: '2.0.0',
        toEntry: '/etc/nova/ai/2.0.0/index.js',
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
        ],
        signoffs: [
          { decidedBy: 'sre', decidedAt: 658, reason: 'checked' },
          { decidedBy: 'ops', decidedAt: 660, reason: 'window' },
        ],
        decidedAt: 660,
        decidedBy: 'ops',
        reason: 'window',
        error: null,
      },
      {
        id: 'rel-approval-2',
        slotId: 'monitor',
        action: 'added',
        fromVersion: null,
        fromEntry: null,
        toVersion: '1.0.0',
        toEntry: '/etc/nova/monitor/1.0.0/index.js',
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
        signoffs: [{ decidedBy: 'sre', decidedAt: 700, reason: null }],
        decidedAt: null,
        decidedBy: null,
        reason: null,
        error: null,
      },
    ],
  };
}

function sampleReleaseHistory(): readonly WorkbenchExtensionReleaseHistoryEntryObservation[] {
  return [
    {
      acceptedAt: 650,
      slots: [
        { slotId: 'ai', version: '2.0.0', entry: '/etc/nova/ai/2.0.0/index.js' },
        { slotId: 'monitor', version: '1.0.0', entry: '/etc/nova/monitor/1.0.0/index.js' },
      ],
    },
    {
      acceptedAt: 640,
      slots: [
        { slotId: 'ai', version: '1.9.0', entry: '/etc/nova/ai/1.9.0/index.js' },
        { slotId: 'aws', version: '0.9.0', entry: '/etc/nova/aws/0.9.0/index.js' },
      ],
    },
  ];
}

function sampleObservation(): WorkbenchExtensionObservation {
  return {
    nodeId: 'node-a',
    approvalMetrics: {
      total: 4,
      pending: 1,
      approved: 1,
      rejected: 0,
      failed: 1,
      expired: 1,
      nearDue: 1,
      nextDeadlineAt: 110,
      oldestPendingAt: 10,
      nearDueMs: 60_000,
      nearDueAcknowledged: 2,
      nearDueSnoozed: 1,
      expiredAcknowledged: 1,
      expiredSnoozed: 0,
    },
    alarmMetrics: {
      acknowledgements: 2,
      snoozes: 1,
      actors: [
        { actor: 'alice', acknowledgements: 1, snoozes: 1, total: 2 },
        { actor: null, acknowledgements: 1, snoozes: 0, total: 1 },
      ],
    },
    alarmActivity: [
      {
        sequence: 1,
        activity: 'acknowledged',
        kind: 'expired',
        approvalId: 'appr-1',
        slotId: 'ai',
        deadlineAt: 110,
        at: 20,
        actor: 'alice',
        snoozedUntil: null,
      },
      {
        sequence: 2,
        activity: 'snoozed',
        kind: 'near-due',
        approvalId: 'appr-1',
        slotId: 'ai',
        deadlineAt: 110,
        at: 25,
        actor: 'alice',
        snoozedUntil: 35,
      },
      {
        sequence: 3,
        activity: 'acknowledged',
        kind: 'near-due',
        approvalId: 'appr-1',
        slotId: 'monitor',
        deadlineAt: 210,
        at: 30,
        actor: null,
        snoozedUntil: null,
      },
    ],
    alarmSubscribers: [
      {
        tenant: 'acme',
        name: 'dash',
        cursor: 4,
        types: ['alarm.delivered', 'alarm.acknowledged'],
        createdAt: 40,
        updatedAt: 45,
        lease: { owner: 'worker-a', expiresAt: 500 },
        leaseEpoch: 2,
      },
      {
        tenant: 'acme',
        name: 'pager',
        cursor: 0,
        types: null,
        createdAt: 41,
        updatedAt: 41,
        lease: null,
        leaseEpoch: 0,
      },
      {
        tenant: 'beta',
        name: 'audit',
        cursor: 7,
        types: [],
        createdAt: 42,
        updatedAt: 43,
        lease: { owner: 'worker-b', expiresAt: 900 },
        leaseEpoch: 1,
      },
    ],
    alarmSubscriberQuotas: [
      {
        tenant: 'acme',
        subscribers: 32,
        eventsPerMinute: 600,
        subscriberCount: 2,
        eventsUsed: 12,
        windowResetAt: 60_050,
      },
      {
        tenant: 'beta',
        subscribers: 8,
        eventsPerMinute: 120,
        subscriberCount: 1,
        eventsUsed: 0,
        windowResetAt: null,
      },
    ],
    slots: [
      {
        slotId: 'ai',
        state: 'active',
        version: '2.0.0',
        activeVersion: '2.0.0',
        standbyVersion: null,
        installedVersions: ['1.0.0', '2.0.0'],
        busy: false,
        restored: false,
        resources: [{ name: 'serving-pool', kind: 'pool', phase: 'serving', version: '2.0.0' }],
      },
      {
        slotId: 'monitor',
        state: 'installed',
        version: '1.0.0',
        activeVersion: null,
        standbyVersion: '1.0.0',
        installedVersions: ['1.0.0'],
        busy: true,
        restored: false,
        resources: [],
      },
      {
        slotId: 'aws',
        state: 'active',
        version: '3.0.0',
        activeVersion: '3.0.0',
        standbyVersion: null,
        installedVersions: ['3.0.0'],
        busy: false,
        restored: false,
        resources: [],
      },
      {
        slotId: 'gcp',
        state: 'restoring',
        version: null,
        activeVersion: null,
        standbyVersion: null,
        installedVersions: [],
        busy: false,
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
        reason: null,
      },
      {
        slotId: 'ai',
        version: '1.5.0',
        policy: 'quorum',
        phase: 'collecting',
        nodes: ['node-a', 'node-b'],
        confirmed: ['node-a'],
        failed: [{ nodeId: 'node-c', reason: 'load failed' }],
        missing: ['node-b'],
        ready: false,
        reason: 'waiting for node-b',
      },
    ],
    events: [
      { type: 'install_started', timestamp: 1, slotId: 'ai', nodeId: 'node-a', version: '2.0.0' },
      { type: 'installed', timestamp: 2, slotId: 'ai', nodeId: 'node-a', version: '2.0.0' },
      { type: 'started', timestamp: 3, slotId: 'monitor', nodeId: 'node-a', version: '1.0.0' },
    ],
    approvals: [
      {
        id: 'appr-1',
        slotId: 'ai',
        action: 'install',
        version: '2.0.0',
        nodeId: 'node-a',
        state: 'pending',
        requestedAt: 10,
        deadlineAt: 110,
        requestReason: 'maintenance window',
        requestedBy: 'carol',
        requiredApprovals: 2,
        signatures: [
          { approver: 'alice', decidedAt: 15, reason: 'first approval' },
        ],
        decidedAt: null,
        decidedBy: null,
        reason: null,
        executedAt: null,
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
        id: 'appr-2',
        slotId: 'ai',
        action: 'rollingUpdate',
        version: '2.0.0',
        nodeId: 'node-a',
        state: 'approved',
        requestedAt: 11,
        deadlineAt: 111,
        requestReason: null,
        requestedBy: null,
        requiredApprovals: 1,
        signatures: [{ approver: 'ops', decidedAt: 12, reason: 'ok' }],
        decidedAt: 12,
        decidedBy: 'ops',
        reason: 'ok',
        executedAt: 13,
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
        id: 'appr-3',
        slotId: 'monitor',
        action: 'start',
        version: '1.0.0',
        nodeId: 'node-a',
        state: 'failed',
        requestedAt: 14,
        deadlineAt: 114,
        requestReason: null,
        requestedBy: null,
        requiredApprovals: 1,
        signatures: [{ approver: 'ops', decidedAt: 15, reason: 'ok' }],
        decidedAt: 15,
        decidedBy: 'ops',
        reason: 'ok',
        executedAt: 16,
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
      {
        id: 'appr-4',
        slotId: 'monitor',
        action: 'unload',
        version: '1.0.0',
        nodeId: 'node-a',
        state: 'expired',
        requestedAt: 17,
        deadlineAt: 26,
        requestReason: null,
        requestedBy: null,
        requiredApprovals: 1,
        signatures: [],
        decidedAt: null,
        decidedBy: null,
        reason: null,
        executedAt: null,
        failureCode: null,
        expiredAt: 26,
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
    ],
    leases: [{ slotId: 'ai', active: '2.0.0', retiring: '1.0.0', revoked: [], activeSince: 10, retiringSince: 11, history: [] }],
    releases: {
      manifest: '/etc/nova/release.json',
      running: true,
      events: [{ type: 'applied', timestamp: 20, slotId: 'ai', version: '2.0.0' }],
      manifestBody: '{"slots":{}}',
      manifestTruncated: false,
      targets: [
        { slotId: 'ai', version: '2.0.0', entry: '/etc/nova/ai/2.0.0/index.js', currentVersion: '2.0.0' },
        { slotId: 'monitor', version: '1.0.0', entry: '/etc/nova/monitor/1.0.0/index.js', currentVersion: null },
      ],
      targetsValid: true,
      diff: sampleReleaseDiff(),
      history: sampleReleaseHistory(),
      gate: sampleReleaseGate(),
    },
    audits: [
      {
        seq: 1,
        slotId: 'ai',
        action: 'upgrade',
        timestamp: 30,
        ok: true,
        errorCode: null,
        events: [
          { type: 'upgrade_started', timestamp: 28, version: '2.0.0' },
          { type: 'version_loaded', timestamp: 29, version: '2.0.0' },
        ],
      },
      {
        seq: 2,
        slotId: 'monitor',
        action: 'rollback',
        timestamp: 31,
        ok: false,
        errorCode: 'E_EXTENSION_UPGRADE_FAILED',
        events: [],
      },
      {
        seq: 3,
        slotId: 'ai',
        action: 'retire',
        timestamp: 32,
        ok: true,
        errorCode: null,
        events: [{ type: 'version_retired', timestamp: 32, version: '1.5.0' }],
      },
    ],
  };
}

test('extension observation constants and approval state guard stay closed', () => {
  assert.equal(DEFAULT_EXTENSION_OBSERVATION_LIMIT, 50);
  assert.equal(MAX_EXTENSION_OBSERVATION_LIMIT, 200);
  assert.deepEqual([...WORKBENCH_EXTENSION_APPROVAL_STATES], [
    'pending',
    'approved',
    'rejected',
    'failed',
    'expired',
  ]);
  assert.equal(isWorkbenchExtensionApprovalState('pending'), true);
  assert.equal(isWorkbenchExtensionApprovalState('approved'), true);
  assert.equal(isWorkbenchExtensionApprovalState('rejected'), true);
  assert.equal(isWorkbenchExtensionApprovalState('failed'), true);
  assert.equal(isWorkbenchExtensionApprovalState('expired'), true);
  assert.equal(isWorkbenchExtensionApprovalState('cancelled'), false);
  assert.equal(isWorkbenchExtensionApprovalState(''), false);
});

test('extension release targets compare declared and active versions', () => {
  assert.deepEqual([...WORKBENCH_EXTENSION_RELEASE_TARGET_STATES], [
    'satisfied',
    'out-of-sync',
    'not-installed',
  ]);
  const base = { slotId: 'ai', version: '2.0.0', entry: '/etc/nova/ai/2.0.0/index.js' };
  assert.equal(extensionReleaseTargetState({ ...base, currentVersion: '2.0.0' }), 'satisfied');
  assert.equal(extensionReleaseTargetState({ ...base, currentVersion: '1.9.0' }), 'out-of-sync');
  assert.equal(extensionReleaseTargetState({ ...base, currentVersion: null }), 'not-installed');
});

test('extension time window filters timestamped slices inclusively on both bounds', () => {
  const observation = sampleObservation();
  const both: WorkbenchExtensionTimeWindow = { since: 2, until: 4 };
  assert.equal(extensionWithinTimeWindow(5, undefined), true);
  assert.equal(extensionWithinTimeWindow(5, { since: 5, until: 5 }), true);
  assert.equal(extensionWithinTimeWindow(4, { since: 5, until: null }), false);
  assert.equal(extensionWithinTimeWindow(5, { since: 5, until: null }), true);
  assert.equal(extensionWithinTimeWindow(6, { since: null, until: 5 }), false);
  assert.equal(extensionWithinTimeWindow(5, { since: null, until: 5 }), true);
  assert.equal(extensionWithinTimeWindow(2, both), true);
  assert.equal(extensionWithinTimeWindow(4, both), true);
  assert.equal(extensionWithinTimeWindow(1, both), false);
  assert.equal(extensionWithinTimeWindow(5, both), false);

  assert.deepEqual(
    sliceExtensionEvents(observation, 10, { since: 2, until: 3 }).map((event) => event.type),
    ['installed', 'started'],
  );
  assert.deepEqual(
    sliceExtensionEvents(observation, 10, { since: null, until: 1 }).map((event) => event.type),
    ['install_started'],
  );
  assert.deepEqual(
    sliceExtensionEvents(observation, 1, { since: 2, until: null }).map((event) => event.type),
    ['started'],
  );
  assert.deepEqual(sliceExtensionEvents(null, 10, both), []);

  assert.deepEqual(
    sliceExtensionApprovals(observation, 10, undefined, { since: 11, until: 14 }).map(
      (approval) => approval.id,
    ),
    ['appr-2', 'appr-3'],
  );
  assert.deepEqual(
    sliceExtensionApprovals(observation, 10, 'approved', { since: 11, until: 11 }).map(
      (approval) => approval.id,
    ),
    ['appr-2'],
  );
  assert.deepEqual(sliceExtensionApprovals(observation, 10, 'approved', { since: 12, until: 14 }), []);
  assert.deepEqual(
    sliceExtensionApprovals(observation, 10, undefined, { since: null, until: 10 }).map(
      (approval) => approval.id,
    ),
    ['appr-1'],
  );
  assert.deepEqual(sliceExtensionApprovals(null, 10, 'pending', both), []);

  assert.deepEqual(
    sliceExtensionAudits(observation, 10, undefined, { since: 31, until: 32 }).map((audit) => audit.seq),
    [2, 3],
  );
  assert.deepEqual(
    sliceExtensionAudits(observation, 10, 'ai', { since: 30, until: 30 }).map((audit) => audit.seq),
    [1],
  );
  assert.deepEqual(
    sliceExtensionAudits(observation, 10, 'monitor', { since: 30, until: 31 }).map((audit) => audit.seq),
    [2],
  );
  assert.deepEqual(sliceExtensionAudits(observation, 10, 'ai', { since: 33, until: null }), []);
  assert.deepEqual(sliceExtensionAudits(null, 10, undefined, both), []);

  const overview = extensionObservationOverview(observation, 10, { since: 2, until: 14 });
  assert.deepEqual(overview.events.map((event) => event.timestamp), [2, 3]);
  assert.deepEqual(overview.approvals.map((approval) => approval.id), ['appr-1', 'appr-2', 'appr-3']);
  assert.deepEqual(overview.audits, []);
  assert.deepEqual(overview.releases, observation.releases);
  // The summary always reflects the full observation, never the time window.
  assert.equal(overview.summary.events, 3);
  assert.equal(overview.summary.approvals, 4);
  assert.equal(overview.summary.audits, 3);
});

test('extension observation summary counts slots, approvals, rollouts, leases and release watcher', () => {
  const empty = summarizeExtensionObservation(null);
  assert.deepEqual(empty, {
    available: false,
    nodeId: null,
    slots: { total: 0, busy: 0, stateCounts: {} },
    approvals: 0,
    pendingApprovals: 0,
    expiredApprovals: 0,
    nearDueApprovals: 0,
    nextApprovalDeadlineAt: null,
    oldestPendingApprovalAt: null,
    acknowledgedApprovals: 0,
    snoozedApprovals: 0,
    alarmAcknowledgements: 0,
    alarmSnoozes: 0,
    alarmActors: 0,
    alarmSubscribers: 0,
    leasedAlarmSubscribers: 0,
    alarmSubscriberTenants: 0,
    rollouts: 0,
    readyRollouts: 0,
    events: 0,
    leases: 0,
    releaseRunning: null,
    releaseTargets: 0,
    releaseDrift: 0,
    releaseChanges: 0,
    releaseHistory: 0,
    releaseApprovals: 0,
    pendingReleaseApprovals: 0,
    audits: 0,
    failedAudits: 0,
  });
  const summary = summarizeExtensionObservation(sampleObservation());
  assert.deepEqual(summary, {
    available: true,
    nodeId: 'node-a',
    slots: { total: 4, busy: 1, stateCounts: { active: 2, installed: 1, restoring: 1 } },
    approvals: 4,
    pendingApprovals: 1,
    expiredApprovals: 1,
    nearDueApprovals: 1,
    nextApprovalDeadlineAt: 110,
    oldestPendingApprovalAt: 10,
    acknowledgedApprovals: 3,
    snoozedApprovals: 1,
    alarmAcknowledgements: 2,
    alarmSnoozes: 1,
    alarmActors: 2,
    alarmSubscribers: 3,
    leasedAlarmSubscribers: 2,
    alarmSubscriberTenants: 2,
    rollouts: 2,
    readyRollouts: 1,
    events: 3,
    leases: 1,
    releaseRunning: true,
    releaseTargets: 2,
    releaseDrift: 1,
    releaseChanges: 3,
    releaseHistory: 2,
    releaseApprovals: 2,
    pendingReleaseApprovals: 1,
    audits: 3,
    failedAudits: 1,
  });
  const withoutRelease = sampleObservation();
  const quiet: WorkbenchExtensionObservation = { ...withoutRelease, releases: null };
  const quietSummary = summarizeExtensionObservation(quiet);
  assert.equal(quietSummary.releaseRunning, null);
  assert.equal(quietSummary.releaseTargets, 0);
  assert.equal(quietSummary.releaseDrift, 0);
  assert.equal(quietSummary.releaseChanges, 0);
  assert.equal(quietSummary.releaseHistory, 0);
  assert.equal(quietSummary.releaseApprovals, 0);
  assert.equal(quietSummary.pendingReleaseApprovals, 0);
  assert.equal(quietSummary.available, true);
  const idle: WorkbenchExtensionObservation = {
    ...withoutRelease,
    approvalMetrics: null,
    slots: [],
    rollouts: [],
    approvals: [],
    releases: {
      manifest: '/etc/nova/release.json',
      running: false,
      events: [],
      manifestBody: null,
      manifestTruncated: false,
      targets: [],
      targetsValid: false,
      diff: null,
      history: [],
      gate: null,
    },
  };
  const idleSummary = summarizeExtensionObservation(idle);
  assert.equal(idleSummary.slots.total, 0);
  assert.equal(idleSummary.pendingApprovals, 0);
  assert.equal(idleSummary.expiredApprovals, 0);
  assert.equal(idleSummary.readyRollouts, 0);
  assert.equal(idleSummary.releaseRunning, false);
  assert.equal(idleSummary.releaseTargets, 0);
  assert.equal(idleSummary.releaseDrift, 0);
  assert.equal(idleSummary.releaseChanges, 0);
  assert.equal(idleSummary.releaseHistory, 0);
  assert.equal(idleSummary.releaseApprovals, 0);
  assert.equal(idleSummary.pendingReleaseApprovals, 0);
  assert.equal(idleSummary.audits, 3);
  assert.equal(idleSummary.failedAudits, 1);
  const noAudits: WorkbenchExtensionObservation = { ...withoutRelease, audits: [] };
  const noAuditSummary = summarizeExtensionObservation(noAudits);
  assert.equal(noAuditSummary.audits, 0);
  assert.equal(noAuditSummary.failedAudits, 0);
});

test('extension observation slices events and approvals from the tail', () => {
  const observation = sampleObservation();
  assert.deepEqual(sliceExtensionEvents(null, 10), []);
  assert.deepEqual(sliceExtensionApprovals(null, 10), (() => {
    assert.equal(sliceExtensionApprovals(null, 10, 'pending').length, 0);
    return [];
  })());
  assert.deepEqual(
    sliceExtensionEvents(observation, 2).map((event) => event.type),
    ['installed', 'started'],
  );
  assert.deepEqual(
    sliceExtensionEvents(observation, 50).map((event) => event.timestamp),
    [1, 2, 3],
  );
  assert.deepEqual(
    sliceExtensionApprovals(observation, 2).map((approval) => approval.id),
    ['appr-3', 'appr-4'],
  );
  assert.deepEqual(
    sliceExtensionApprovals(observation, 10, 'pending').map((approval) => approval.id),
    ['appr-1'],
  );
  assert.deepEqual(
    sliceExtensionApprovals(observation, 10, 'rejected').map((approval) => approval.id),
    [],
  );
  assert.deepEqual(
    sliceExtensionApprovals(observation, 1, 'failed').map((approval) => approval.id),
    ['appr-3'],
  );
  assert.deepEqual(
    sliceExtensionApprovals(observation, 10, 'expired').map((approval) => approval.id),
    ['appr-4'],
  );
});

test('extension observation slices upgrade audits by limit and slot', () => {
  const observation = sampleObservation();
  assert.deepEqual(sliceExtensionAudits(null, 10), []);
  assert.deepEqual(
    sliceExtensionAudits(observation, 2).map((audit) => audit.seq),
    [2, 3],
  );
  assert.deepEqual(
    sliceExtensionAudits(observation, 10, 'ai').map((audit) => audit.seq),
    [1, 3],
  );
  assert.deepEqual(
    sliceExtensionAudits(observation, 1, 'ai').map((audit) => audit.seq),
    [3],
  );
  assert.deepEqual(sliceExtensionAudits(observation, 10, 'workbench'), []);
  const failed = sliceExtensionAudits(observation, 10, 'monitor')[0];
  assert.equal(failed?.ok, false);
  assert.equal(failed?.errorCode, 'E_EXTENSION_UPGRADE_FAILED');
  assert.deepEqual(failed?.events, []);
});

test('extension audit pages walk sequence cursors with slot and time window filters', () => {
  assert.deepEqual(pageExtensionAudits(null, { limit: 2 }), {
    audits: [],
    limit: 2,
    total: 0,
    before: null,
    after: null,
    hasOlder: false,
    hasNewer: false,
    olderCursor: null,
    newerCursor: null,
  });
  const observation = sampleObservation();
  const latest = pageExtensionAudits(observation, { limit: 2 });
  assert.notEqual(latest.audits, observation.audits);
  assert.deepEqual(
    latest.audits.map((audit) => audit.seq),
    [2, 3],
  );
  assert.deepEqual(latest, {
    audits: latest.audits,
    limit: 2,
    total: 3,
    before: null,
    after: null,
    hasOlder: true,
    hasNewer: false,
    olderCursor: 2,
    newerCursor: null,
  });
  const older = pageExtensionAudits(observation, { limit: 1, before: 2 });
  assert.deepEqual(
    older.audits.map((audit) => audit.seq),
    [1],
  );
  assert.deepEqual(
    { ...older, audits: undefined },
    {
      audits: undefined,
      limit: 1,
      total: 3,
      before: 2,
      after: null,
      hasOlder: false,
      hasNewer: true,
      olderCursor: null,
      newerCursor: 1,
    },
  );
  const forward = pageExtensionAudits(observation, { limit: 1, after: 1 });
  assert.deepEqual(
    forward.audits.map((audit) => audit.seq),
    [2],
  );
  assert.equal(forward.total, 3);
  assert.equal(forward.before, null);
  assert.equal(forward.after, 1);
  assert.equal(forward.hasOlder, true);
  assert.equal(forward.hasNewer, true);
  assert.equal(forward.olderCursor, 2);
  assert.equal(forward.newerCursor, 2);
  const bounded = pageExtensionAudits(observation, { limit: 1, after: 1, before: 3 });
  assert.deepEqual(
    bounded.audits.map((audit) => audit.seq),
    [2],
  );
  assert.equal(bounded.hasOlder, true);
  assert.equal(bounded.hasNewer, true);
  const emptyBefore = pageExtensionAudits(observation, { limit: 5, before: 1 });
  assert.deepEqual(emptyBefore.audits, []);
  assert.equal(emptyBefore.total, 3);
  assert.equal(emptyBefore.before, 1);
  assert.equal(emptyBefore.hasOlder, false);
  assert.equal(emptyBefore.hasNewer, false);
  assert.equal(emptyBefore.olderCursor, null);
  assert.equal(emptyBefore.newerCursor, null);
  const emptyAfter = pageExtensionAudits(observation, { limit: 5, after: 3 });
  assert.deepEqual(emptyAfter.audits, []);
  assert.equal(emptyAfter.after, 3);
  assert.equal(emptyAfter.hasOlder, false);
  assert.equal(emptyAfter.hasNewer, false);
  const aiOnly = pageExtensionAudits(observation, { limit: 10, slotId: 'ai' });
  assert.deepEqual(
    aiOnly.audits.map((audit) => audit.seq),
    [1, 3],
  );
  assert.equal(aiOnly.total, 2);
  const windowed = pageExtensionAudits(observation, {
    limit: 1,
    window: { since: 31, until: 32 },
  });
  assert.deepEqual(
    windowed.audits.map((audit) => audit.seq),
    [3],
  );
  assert.equal(windowed.total, 2);
  assert.equal(windowed.hasOlder, true);
  assert.equal(windowed.olderCursor, 3);
  const aiWindowed = pageExtensionAudits(observation, {
    limit: 10,
    slotId: 'ai',
    window: { since: 30, until: 31 },
  });
  assert.deepEqual(
    aiWindowed.audits.map((audit) => audit.seq),
    [1],
  );
  assert.equal(aiWindowed.total, 1);
  const unknownSlot = pageExtensionAudits(observation, { limit: 10, slotId: 'unknown' });
  assert.deepEqual(unknownSlot.audits, []);
  assert.equal(unknownSlot.total, 0);
  const reversed = {
    ...observation,
    audits: [...observation.audits].reverse(),
  };
  assert.deepEqual(
    pageExtensionAudits(reversed, { limit: 2 }).audits.map((audit) => audit.seq),
    [2, 3],
  );
  for (const [query, message] of [
    [{ limit: 0 }, 'limit must be an integer between 1 and 200'],
    [{ limit: 201 }, 'limit must be an integer between 1 and 200'],
    [{ limit: 1.5 }, 'limit must be an integer between 1 and 200'],
    [{ limit: 2, before: 0 }, 'before must be a positive integer'],
    [{ limit: 2, before: 1.5 }, 'before must be a positive integer'],
    [{ limit: 2, before: Number.NaN }, 'before must be a positive integer'],
    [{ limit: 2, after: -1 }, 'after must be a non-negative integer'],
    [{ limit: 2, after: 0.5 }, 'after must be a non-negative integer'],
    [{ limit: 2, after: Number.NaN }, 'after must be a non-negative integer'],
    [{ limit: 2, after: 2, before: 2 }, 'after must be less than before'],
    [{ limit: 2, after: 3, before: 2 }, 'after must be less than before'],
  ] as const) {
    expectViewError(
      () => pageExtensionAudits(observation, query as WorkbenchExtensionAuditPageQuery),
      'E_VIEW_BAD_INPUT',
      message,
    );
  }
});

test('extension slot detail narrows events, approvals, lease and last recorded rollout', () => {
  const observation = sampleObservation();
  assert.deepEqual(extensionSlotDetail(null, 'ai'), {
    slot: null,
    events: [],
    approvals: [],
    lease: null,
    rollout: null,
    audits: [],
  });
  assert.deepEqual(extensionSlotDetail(observation, 'unknown'), {
    slot: null,
    events: [],
    approvals: [],
    lease: null,
    rollout: null,
    audits: [],
  });
  const ai = extensionSlotDetail(observation, 'ai');
  assert.equal(ai.slot?.slotId, 'ai');
  assert.equal(ai.slot?.state, 'active');
  assert.deepEqual(
    ai.events.map((event) => event.timestamp),
    [1, 2],
  );
  assert.deepEqual(
    ai.approvals.map((approval) => approval.id),
    ['appr-1', 'appr-2'],
  );
  assert.equal(ai.lease?.active, '2.0.0');
  assert.equal(ai.rollout?.version, '1.5.0');
  assert.equal(ai.rollout?.ready, false);
  assert.deepEqual(
    ai.audits.map((audit) => audit.seq),
    [1, 3],
  );
  const monitor = extensionSlotDetail(observation, 'monitor');
  assert.equal(monitor.slot?.busy, true);
  assert.equal(monitor.lease, null);
  assert.equal(monitor.rollout, null);
  assert.deepEqual(
    monitor.events.map((event) => event.type),
    ['started'],
  );
  assert.deepEqual(
    monitor.approvals.map((approval) => approval.id),
    ['appr-3', 'appr-4'],
  );
  assert.deepEqual(
    monitor.audits.map((audit) => audit.seq),
    [2],
  );
});

interface CapturedRoute {
  readonly method: string;
  readonly pattern: string;
  readonly handler: (
    params: Record<string, string>,
    ctx: never,
  ) => WorkbenchHttpReply | Promise<WorkbenchHttpReply>;
}

function captureRoutes(
  extensionObservation?: () => WorkbenchExtensionObservation | null,
  extensionControl?: WorkbenchExtensionApprovalControl,
  extensionLifecycleControl?: WorkbenchExtensionLifecycleControl,
  extensionAuditPage?: WorkbenchExtensionAuditPageSource,
  extensionAlarmEvents?: WorkbenchExtensionAlarmEventSource,
  sharedDataDir?: string,
): {
  gateway: ReturnType<typeof createWorkbenchGateway>;
  routes: CapturedRoute[];
  dataDir: string;
  cleanup(): void;
} {
  const dataDir = sharedDataDir ?? mkdtempSync(join(tmpdir(), 'novadb-wb-observability-'));
  const gateway = createWorkbenchGateway({
    workbench: workbenchConfig(),
    dataDir,
    ...(extensionObservation === undefined ? {} : { extensionObservation }),
    ...(extensionControl === undefined ? {} : { extensionControl }),
    ...(extensionLifecycleControl === undefined ? {} : { extensionLifecycleControl }),
    ...(extensionAuditPage === undefined ? {} : { extensionAuditPage }),
    ...(extensionAlarmEvents === undefined ? {} : { extensionAlarmEvents }),
  });
  const routes: CapturedRoute[] = [];
  const host: WorkbenchGatewayHost = {
    add(method, pattern, handler) {
      routes.push({ method, pattern, handler: handler as never });
    },
    addStaticAsset() {},
    engine: { query: () => ({ results: { rows: [] } }) },
    lsn: () => 11,
  };
  gateway.register(host);
  return {
    gateway,
    routes,
    dataDir,
    cleanup(): void {
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function findRoute(routes: readonly CapturedRoute[], method: string, pattern: string): CapturedRoute {
  const route = routes.find((entry) => entry.method === method && entry.pattern === pattern);
  assert.ok(route !== undefined, `missing route ${method} ${pattern}`);
  return route;
}

function context(url: string, headers: Record<string, string> = {}): never {
  const parsed = new URL(url, 'http://localhost');
  return {
    method: 'GET',
    pathname: parsed.pathname,
    url: parsed,
    headers,
    tenant: 'tenant-a',
    principal: 'tester',
    body: undefined,
    idempotencyKey: undefined,
  } as never;
}

function replyOf(value: WorkbenchHttpReply | Promise<WorkbenchHttpReply>): WorkbenchHttpReply {
  assert.ok(!(value instanceof Promise), 'route handler must answer synchronously');
  return value;
}

function resultsOf(reply: WorkbenchHttpReply | Promise<WorkbenchHttpReply>): Record<string, unknown> {
  assert.ok(!(reply instanceof Promise), 'route handler must answer synchronously');
  const results = reply.results;
  assert.ok(typeof results === 'object' && results !== null);
  return results as Record<string, unknown>;
}

function expectViewError(run: () => unknown, code: string, message?: string): void {
  assert.throws(run, (error: unknown) => {
    if (!(error instanceof NovaError) || error.code !== code) return false;
    return message === undefined || (error.detail ?? '').includes(message);
  });
}

test('Workbench extension observation routes reject unknown query keys and out-of-range limits', () => {
  const captured = captureRoutes(() => sampleObservation());
  try {
    const overview = findRoute(captured.routes, 'GET', '/workbench/extensions');
    const detail = findRoute(captured.routes, 'GET', '/workbench/extensions/slots/:slotId');
    const approvals = findRoute(captured.routes, 'GET', '/workbench/extensions/approvals');
    const events = findRoute(captured.routes, 'GET', '/workbench/extensions/events');
    const audits = findRoute(captured.routes, 'GET', '/workbench/extensions/audits');
    expectViewError(
      () => overview.handler({}, context('/workbench/extensions?limit=0')),
      'E_VIEW_BAD_INPUT',
      'limit must be an integer between 1 and 200',
    );
    expectViewError(
      () => overview.handler({}, context('/workbench/extensions?limit=201')),
      'E_VIEW_BAD_INPUT',
    );
    expectViewError(
      () => overview.handler({}, context('/workbench/extensions?limit=abc')),
      'E_VIEW_BAD_INPUT',
    );
    expectViewError(
      () => overview.handler({}, context('/workbench/extensions?tenant=other')),
      'E_VALIDATION_FAILED',
      'query parameter tenant is not supported here',
    );
    expectViewError(
      () => detail.handler({ slotId: 'ai' }, context('/workbench/extensions/slots/ai?extra=1')),
      'E_VALIDATION_FAILED',
    );
    expectViewError(
      () => detail.handler({ slotId: 'ai' }, context('/workbench/extensions/slots/ai?limit=500')),
      'E_VIEW_BAD_INPUT',
    );
    expectViewError(
      () => approvals.handler({}, context('/workbench/extensions/approvals?state=cancelled')),
      'E_VIEW_BAD_INPUT',
      'state must be one of pending, approved, rejected, failed, expired',
    );
    expectViewError(
      () => approvals.handler({}, context('/workbench/extensions/approvals?slotId=ai')),
      'E_VALIDATION_FAILED',
    );
    expectViewError(
      () => events.handler({}, context('/workbench/extensions/events?limit=0')),
      'E_VIEW_BAD_INPUT',
    );
    expectViewError(
      () => events.handler({}, context('/workbench/extensions/events?follow=true')),
      'E_VALIDATION_FAILED',
    );
    expectViewError(
      () => audits.handler({}, context('/workbench/extensions/audits?limit=0')),
      'E_VIEW_BAD_INPUT',
    );
    expectViewError(
      () => audits.handler({}, context('/workbench/extensions/audits?slotId=')),
      'E_VIEW_BAD_INPUT',
      'slotId must be a non-empty string',
    );
    expectViewError(
      () => audits.handler({}, context('/workbench/extensions/audits?slotId=ai&extra=1')),
      'E_VALIDATION_FAILED',
    );
    expectViewError(
      () => overview.handler({}, context('/workbench/extensions?since=abc')),
      'E_VIEW_BAD_INPUT',
      'since must be an epoch millisecond timestamp',
    );
    expectViewError(
      () => overview.handler({}, context('/workbench/extensions?until=-1')),
      'E_VIEW_BAD_INPUT',
      'until must be an epoch millisecond timestamp',
    );
    expectViewError(
      () => overview.handler({}, context('/workbench/extensions?since=9007199254740992')),
      'E_VIEW_BAD_INPUT',
      'since must be an epoch millisecond timestamp',
    );
    expectViewError(
      () => overview.handler({}, context('/workbench/extensions?since=20&until=10')),
      'E_VIEW_BAD_INPUT',
      'since must not be after until',
    );
    expectViewError(
      () => events.handler({}, context('/workbench/extensions/events?since=')),
      'E_VIEW_BAD_INPUT',
      'since must be an epoch millisecond timestamp',
    );
    expectViewError(
      () => audits.handler({}, context('/workbench/extensions/audits?until=1e3')),
      'E_VIEW_BAD_INPUT',
      'until must be an epoch millisecond timestamp',
    );
    expectViewError(
      () => approvals.handler({}, context('/workbench/extensions/approvals?since=5&until=4')),
      'E_VIEW_BAD_INPUT',
      'since must not be after until',
    );
  } finally {
    captured.cleanup();
  }
});

test('Workbench extension audit route pages observed audits and delegates to an injected page source', () => {
  const captured = captureRoutes(() => sampleObservation());
  try {
    const audits = findRoute(captured.routes, 'GET', '/workbench/extensions/audits');
    const latest = resultsOf(
      audits.handler({}, context('/workbench/extensions/audits?limit=2')),
    );
    assert.equal(latest['available'], true);
    assert.deepEqual(
      (latest['audits'] as { seq: number }[]).map((audit) => audit.seq),
      [2, 3],
    );
    assert.deepEqual(latest['page'], {
      limit: 2,
      total: 3,
      before: null,
      after: null,
      hasOlder: true,
      hasNewer: false,
      olderCursor: 2,
      newerCursor: null,
    });
    const older = resultsOf(
      audits.handler({}, context('/workbench/extensions/audits?limit=1&before=3')),
    );
    assert.deepEqual(
      (older['audits'] as { seq: number }[]).map((audit) => audit.seq),
      [2],
    );
    assert.deepEqual(older['page'], {
      limit: 1,
      total: 3,
      before: 3,
      after: null,
      hasOlder: true,
      hasNewer: true,
      olderCursor: 2,
      newerCursor: 2,
    });
    const forward = resultsOf(
      audits.handler(
        {},
        context('/workbench/extensions/audits?limit=1&after=1&slotId=ai&since=30&until=32'),
      ),
    );
    assert.deepEqual(
      (forward['audits'] as { seq: number }[]).map((audit) => audit.seq),
      [3],
    );
    assert.deepEqual(forward['page'], {
      limit: 1,
      total: 2,
      before: null,
      after: 1,
      hasOlder: true,
      hasNewer: false,
      olderCursor: 3,
      newerCursor: null,
    });
    const unknownSlot = resultsOf(
      audits.handler({}, context('/workbench/extensions/audits?slotId=unknown')),
    );
    assert.deepEqual(unknownSlot['audits'], []);
    assert.deepEqual(unknownSlot['page'], {
      limit: 50,
      total: 0,
      before: null,
      after: null,
      hasOlder: false,
      hasNewer: false,
      olderCursor: null,
      newerCursor: null,
    });
    for (const [query, message] of [
      ['before=0', 'before must be a positive integer'],
      ['before=-1', 'before must be a positive integer'],
      ['before=1.5', 'before must be a positive integer'],
      ['before=abc', 'before must be a positive integer'],
      ['before=9007199254740992', 'before must be a positive integer'],
      ['after=-1', 'after must be a non-negative integer'],
      ['after=abc', 'after must be a non-negative integer'],
      ['after=1e2', 'after must be a non-negative integer'],
      ['after=9007199254740992', 'after must be a non-negative integer'],
      ['after=2&before=2', 'after must be less than before'],
      ['after=3&before=2', 'after must be less than before'],
    ] as const) {
      expectViewError(
        () => audits.handler({}, context(`/workbench/extensions/audits?${query}`)),
        'E_VIEW_BAD_INPUT',
        message,
      );
    }
  } finally {
    captured.cleanup();
  }

  const customAudit = {
    seq: 9,
    slotId: 'ai',
    action: 'upgrade',
    timestamp: 99,
    ok: true,
    errorCode: null,
    events: [],
  };
  const customPage: WorkbenchExtensionAuditPage = {
    audits: [customAudit],
    limit: 1,
    total: 7,
    before: 5,
    after: 1,
    hasOlder: true,
    hasNewer: true,
    olderCursor: 9,
    newerCursor: 9,
  };
  const queries: WorkbenchExtensionAuditPageQuery[] = [];
  let pageReply: WorkbenchExtensionAuditPage | null = customPage;
  const injected = captureRoutes(
    () => sampleObservation(),
    undefined,
    undefined,
    (query) => {
      queries.push(query);
      return pageReply;
    },
  );
  try {
    const audits = findRoute(injected.routes, 'GET', '/workbench/extensions/audits');
    const served = resultsOf(
      audits.handler(
        {},
        context('/workbench/extensions/audits?limit=1&slotId=ai&since=30&until=32&before=5&after=1'),
      ),
    );
    assert.deepEqual(queries, [
      { limit: 1, slotId: 'ai', window: { since: 30, until: 32 }, before: 5, after: 1 },
    ]);
    assert.deepEqual(served['audits'], [customAudit]);
    assert.deepEqual(served['page'], {
      limit: 1,
      total: 7,
      before: 5,
      after: 1,
      hasOlder: true,
      hasNewer: true,
      olderCursor: 9,
      newerCursor: 9,
    });
    pageReply = null;
    const fallback = resultsOf(
      audits.handler({}, context('/workbench/extensions/audits?limit=2')),
    );
    assert.deepEqual(queries[1], { limit: 2 });
    assert.deepEqual(
      (fallback['audits'] as { seq: number }[]).map((audit) => audit.seq),
      [2, 3],
    );
    assert.equal((fallback['page'] as Record<string, unknown>)['total'], 3);
  } finally {
    injected.cleanup();
  }

  const calls: WorkbenchExtensionAuditPageQuery[] = [];
  const unconfigured = captureRoutes(undefined, undefined, undefined, (query) => {
    calls.push(query);
    return customPage;
  });
  try {
    const audits = findRoute(unconfigured.routes, 'GET', '/workbench/extensions/audits');
    const empty = resultsOf(audits.handler({}, context('/workbench/extensions/audits?limit=2')));
    assert.equal(empty['available'], false);
    assert.deepEqual(empty['audits'], []);
    assert.deepEqual(empty['page'], {
      limit: 2,
      total: 0,
      before: null,
      after: null,
      hasOlder: false,
      hasNewer: false,
      olderCursor: null,
      newerCursor: null,
    });
    assert.deepEqual(calls, []);
  } finally {
    unconfigured.cleanup();
  }
});

test('Workbench extension observation routes answer an unconfigured host with available false', () => {
  const captured = captureRoutes();
  try {
    const overview = resultsOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions').handler(
        {},
        context('/workbench/extensions'),
      ),
    );
    assert.equal(overview['available'], false);
    assert.equal(overview['approvalMetrics'], null);
    assert.deepEqual(overview['slots'], []);
    assert.deepEqual(overview['rollouts'], []);
    assert.deepEqual(overview['events'], []);
    assert.deepEqual(overview['approvals'], []);
    assert.deepEqual(overview['leases'], []);
    assert.equal(overview['releases'], null);
    assert.deepEqual(overview['audits'], []);
    assert.deepEqual(overview['summary'], summarizeExtensionObservation(null));
    expectViewError(
      () =>
        findRoute(captured.routes, 'GET', '/workbench/extensions/slots/:slotId').handler(
          { slotId: 'ai' },
          context('/workbench/extensions/slots/ai'),
        ),
      'E_NOT_FOUND',
      'extension slot ai is not observed',
    );
    const approvals = resultsOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions/approvals').handler(
        {},
        context('/workbench/extensions/approvals?state=pending'),
      ),
    );
    assert.equal(approvals['available'], false);
    assert.deepEqual(approvals['approvals'], []);
    const events = resultsOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions/events').handler(
        {},
        context('/workbench/extensions/events'),
      ),
    );
    assert.equal(events['available'], false);
    assert.deepEqual(events['events'], []);
    const audits = resultsOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions/audits').handler(
        {},
        context('/workbench/extensions/audits?slotId=ai'),
      ),
    );
    assert.equal(audits['available'], false);
    assert.deepEqual(audits['audits'], []);
  } finally {
    captured.cleanup();
  }
});

test('Workbench extension observation routes serve overview, slot detail, approvals and events', () => {
  const captured = captureRoutes(() => sampleObservation());
  try {
    const overviewReply = replyOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions').handler(
        {},
        context('/workbench/extensions?limit=2'),
      ),
    );
    assert.equal(overviewReply.status, 200);
    assert.equal(overviewReply.applied, 11);
    const overview = resultsOf(overviewReply);
    assert.equal(overview['available'], true);
    assert.equal((overview['summary'] as Record<string, unknown>)['pendingApprovals'], 1);
    assert.equal((overview['summary'] as Record<string, unknown>)['nearDueApprovals'], 1);
    assert.deepEqual(overview['approvalMetrics'], sampleObservation().approvalMetrics);
    assert.equal((overview['slots'] as unknown[]).length, 4);
    assert.equal((overview['rollouts'] as unknown[]).length, 2);
    assert.deepEqual(
      (overview['events'] as { type: string }[]).map((event) => event.type),
      ['installed', 'started'],
    );
    assert.deepEqual(
      (overview['approvals'] as { id: string }[]).map((approval) => approval.id),
      ['appr-3', 'appr-4'],
    );
    assert.equal((overview['leases'] as unknown[]).length, 1);
    assert.deepEqual(overview['releases'], {
      manifest: '/etc/nova/release.json',
      running: true,
      events: [{ type: 'applied', timestamp: 20, slotId: 'ai', version: '2.0.0' }],
      manifestBody: '{"slots":{}}',
      manifestTruncated: false,
      targets: [
        { slotId: 'ai', version: '2.0.0', entry: '/etc/nova/ai/2.0.0/index.js', currentVersion: '2.0.0' },
        { slotId: 'monitor', version: '1.0.0', entry: '/etc/nova/monitor/1.0.0/index.js', currentVersion: null },
      ],
      targetsValid: true,
      diff: sampleReleaseDiff(),
      history: sampleReleaseHistory(),
      gate: sampleReleaseGate(),
    });
    assert.deepEqual(
      (overview['audits'] as { seq: number }[]).map((audit) => audit.seq),
      [2, 3],
    );

    const detailReply = replyOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions/slots/:slotId').handler(
        { slotId: 'ai' },
        context('/workbench/extensions/slots/ai?limit=1'),
      ),
    );
    assert.equal(detailReply.status, 200);
    const detail = resultsOf(detailReply);
    assert.equal(detail['available'], true);
    assert.equal((detail['slot'] as Record<string, unknown>)['slotId'], 'ai');
    assert.deepEqual(
      (detail['events'] as { type: string }[]).map((event) => event.type),
      ['installed'],
    );
    assert.deepEqual(
      (detail['approvals'] as { id: string }[]).map((approval) => approval.id),
      ['appr-2'],
    );
    assert.equal((detail['lease'] as Record<string, unknown>)['active'], '2.0.0');
    assert.equal((detail['rollout'] as Record<string, unknown>)['version'], '1.5.0');
    assert.deepEqual(
      (detail['audits'] as { seq: number }[]).map((audit) => audit.seq),
      [3],
    );
    expectViewError(
      () =>
        findRoute(captured.routes, 'GET', '/workbench/extensions/slots/:slotId').handler(
          { slotId: 'gadget' },
          context('/workbench/extensions/slots/gadget'),
        ),
      'E_NOT_FOUND',
      'extension slot gadget is not observed',
    );

    const pending = resultsOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions/approvals').handler(
        {},
        context('/workbench/extensions/approvals?state=pending&limit=5'),
      ),
    );
    assert.equal(pending['available'], true);
    assert.deepEqual(
      (pending['approvals'] as { id: string }[]).map((approval) => approval.id),
      ['appr-1'],
    );
    const all = resultsOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions/approvals').handler(
        {},
        context('/workbench/extensions/approvals'),
      ),
    );
    assert.equal((all['approvals'] as unknown[]).length, 4);

    const events = resultsOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions/events').handler(
        {},
        context('/workbench/extensions/events?limit=2'),
      ),
    );
    assert.equal(events['available'], true);
    assert.deepEqual(
      (events['events'] as { type: string }[]).map((event) => event.type),
      ['installed', 'started'],
    );
    const audits = resultsOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions/audits').handler(
        {},
        context('/workbench/extensions/audits?slotId=ai&limit=1'),
      ),
    );
    assert.equal(audits['available'], true);
    assert.deepEqual(
      (audits['audits'] as { seq: number; slotId: string }[]).map((audit) => [audit.seq, audit.slotId]),
      [[3, 'ai']],
    );
    const allAudits = resultsOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions/audits').handler(
        {},
        context('/workbench/extensions/audits?limit=5'),
      ),
    );
    assert.deepEqual(
      (allAudits['audits'] as { seq: number }[]).map((audit) => audit.seq),
      [1, 2, 3],
    );

    const windowedOverview = resultsOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions').handler(
        {},
        context('/workbench/extensions?limit=10&since=2&until=14'),
      ),
    );
    assert.deepEqual(
      (windowedOverview['events'] as { timestamp: number }[]).map((event) => event.timestamp),
      [2, 3],
    );
    assert.deepEqual(
      (windowedOverview['approvals'] as { id: string }[]).map((approval) => approval.id),
      ['appr-1', 'appr-2', 'appr-3'],
    );
    assert.deepEqual(windowedOverview['audits'], []);
    assert.equal(
      (windowedOverview['releases'] as Record<string, unknown>)['manifest'],
      '/etc/nova/release.json',
    );
    const sinceOnlyOverview = resultsOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions').handler(
        {},
        context('/workbench/extensions?limit=10&since=31'),
      ),
    );
    assert.deepEqual(sinceOnlyOverview['events'], []);
    assert.deepEqual(sinceOnlyOverview['approvals'], []);
    assert.deepEqual(
      (sinceOnlyOverview['audits'] as { seq: number }[]).map((audit) => audit.seq),
      [2, 3],
    );
    const untilOnlyEvents = resultsOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions/events').handler(
        {},
        context('/workbench/extensions/events?until=1'),
      ),
    );
    assert.deepEqual(
      (untilOnlyEvents['events'] as { type: string }[]).map((event) => event.type),
      ['install_started'],
    );
    const windowedApprovals = resultsOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions/approvals').handler(
        {},
        context('/workbench/extensions/approvals?state=approved&since=11&until=11'),
      ),
    );
    assert.deepEqual(
      (windowedApprovals['approvals'] as { id: string }[]).map((approval) => approval.id),
      ['appr-2'],
    );
    const windowedAudits = resultsOf(
      findRoute(captured.routes, 'GET', '/workbench/extensions/audits').handler(
        {},
        context('/workbench/extensions/audits?slotId=ai&since=30&until=32'),
      ),
    );
    assert.deepEqual(
      (windowedAudits['audits'] as { seq: number }[]).map((audit) => audit.seq),
      [1, 3],
    );
    assert.equal(captured.gateway.dataPlaneOperation('GET', '/workbench/extensions'), 'novadb.view:read');
    assert.equal(
      captured.gateway.dataPlaneOperation('GET', '/workbench/extensions/slots/ai'),
      'novadb.view:read',
    );
    assert.equal(
      captured.gateway.dataPlaneOperation('GET', '/workbench/extensions/audits'),
      'novadb.view:read',
    );
  } finally {
    captured.cleanup();
  }
});


function expectValidationError(run: () => unknown, message: string): void {
  assert.throws(run, (error: unknown) => {
    if (!(error instanceof NovaError) || error.code !== 'E_VALIDATION_FAILED') return false;
    return (error.detail ?? '').includes(message);
  });
}

test('extension stream constants and approval decision parser stay closed', () => {
  assert.equal(DEFAULT_EXTENSION_STREAM_INTERVAL_MS, 1000);
  assert.equal(MIN_EXTENSION_STREAM_INTERVAL_MS, 50);
  assert.equal(MAX_EXTENSION_STREAM_INTERVAL_MS, 60000);
  assert.equal(DEFAULT_EXTENSION_STREAM_TIMEOUT_MS, 30000);
  assert.equal(MIN_EXTENSION_STREAM_TIMEOUT_MS, 1);
  assert.equal(MAX_EXTENSION_STREAM_TIMEOUT_MS, 120000);
  assert.equal(DEFAULT_EXTENSION_STREAM_MAX_EVENTS, 10);
  assert.equal(MAX_EXTENSION_STREAM_MAX_EVENTS, 100);
  assert.equal(DEFAULT_EXTENSION_STREAM_HEARTBEAT_MS, 15000);
  assert.equal(MIN_EXTENSION_STREAM_HEARTBEAT_MS, 50);
  assert.equal(MAX_EXTENSION_STREAM_HEARTBEAT_MS, 60000);
  assert.equal(DEFAULT_EXTENSION_REPLAY_CAPACITY, 16);
  assert.equal(MAX_EXTENSION_REPLAY_CAPACITY, 64);
  assert.equal(MAX_EXTENSION_APPROVAL_DECIDER_LENGTH, 128);
  assert.equal(MAX_EXTENSION_APPROVAL_REASON_LENGTH, 1024);

  assert.deepEqual(parseWorkbenchExtensionApprovalDecision(undefined), {});
  assert.deepEqual(parseWorkbenchExtensionApprovalDecision({ decidedBy: 'ops', reason: 'ok' }), {
    decidedBy: 'ops',
    reason: 'ok',
  });
  assert.deepEqual(parseWorkbenchExtensionApprovalDecision({ decidedBy: 'ops' }), { decidedBy: 'ops' });
  assert.deepEqual(parseWorkbenchExtensionApprovalDecision({}), {});
  assert.equal(Object.isFrozen(parseWorkbenchExtensionApprovalDecision({ decidedBy: 'ops' })), true);
  expectValidationError(() => parseWorkbenchExtensionApprovalDecision(null), 'body must be a JSON object');
  expectValidationError(() => parseWorkbenchExtensionApprovalDecision(['ops']), 'body must be a JSON object');
  expectValidationError(() => parseWorkbenchExtensionApprovalDecision('ops'), 'body must be a JSON object');
  expectValidationError(
    () => parseWorkbenchExtensionApprovalDecision({ extra: true }),
    'body.extra is not a supported field',
  );
  expectValidationError(
    () => parseWorkbenchExtensionApprovalDecision({ decidedBy: '' }),
    'body.decidedBy must be a non-empty string',
  );
  expectValidationError(
    () => parseWorkbenchExtensionApprovalDecision({ decidedBy: 7 }),
    'body.decidedBy must be a non-empty string',
  );
  expectValidationError(
    () => parseWorkbenchExtensionApprovalDecision({ decidedBy: 'x'.repeat(129) }),
    'at most 128 characters',
  );
  expectValidationError(
    () => parseWorkbenchExtensionApprovalDecision({ reason: '' }),
    'body.reason must be a non-empty string',
  );
  expectValidationError(
    () => parseWorkbenchExtensionApprovalDecision({ reason: false }),
    'body.reason must be a non-empty string',
  );
  expectValidationError(
    () => parseWorkbenchExtensionApprovalDecision({ reason: 'x'.repeat(1025) }),
    'at most 1024 characters',
  );
});

test('extension observation digest is canonical across key order and tracks changes', () => {
  const observation = sampleObservation();
  const canonical = canonicalExtensionObservation(observation);
  const digest = extensionObservationDigest(observation);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(extensionObservationDigest(sampleObservation()), digest);
  assert.equal(extensionObservationDigest(null), extensionObservationDigest(null));
  assert.notEqual(extensionObservationDigest(null), digest);

  const reordered = {
    approvalMetrics: observation.approvalMetrics,
    alarmMetrics: observation.alarmMetrics,
    alarmActivity: observation.alarmActivity,
    alarmSubscriberQuotas: observation.alarmSubscriberQuotas,
    alarmSubscribers: observation.alarmSubscribers,
    audits: observation.audits,
    releases: observation.releases,
    leases: observation.leases,
    approvals: observation.approvals,
    events: observation.events,
    rollouts: observation.rollouts,
    slots: observation.slots,
    nodeId: observation.nodeId,
  } as unknown as WorkbenchExtensionObservation;
  assert.equal(canonicalExtensionObservation(reordered), canonical);
  assert.equal(extensionObservationDigest(reordered), digest);

  const withUndefined = {
    ...observation,
    ignored: undefined,
  } as unknown as WorkbenchExtensionObservation;
  assert.equal(extensionObservationDigest(withUndefined), digest);

  const changed: WorkbenchExtensionObservation = {
    ...observation,
    slots: observation.slots.map((slot) =>
      slot.slotId === 'ai' ? { ...slot, busy: true } : slot,
    ),
  };
  assert.notEqual(extensionObservationDigest(changed), digest);
  assert.equal(
    extensionObservationDigest(
      {
        ...observation,
        events: [...observation.events].reverse(),
      },
    ) === digest,
    false,
  );
});

test('extension observation overview and stream snapshots reuse one payload', () => {
  const empty = extensionObservationOverview(null, 10);
  assert.deepEqual(empty, {
    available: false,
    summary: summarizeExtensionObservation(null),
    approvalMetrics: null,
    alarmMetrics: null,
    alarmActivity: [],
    alarmSubscribers: [],
    alarmSubscriberQuotas: [],
    slots: [],
    rollouts: [],
    events: [],
    approvals: [],
    leases: [],
    releases: null,
    audits: [],
  });
  const overview = extensionObservationOverview(sampleObservation(), 2);
  assert.equal(overview.available, true);
  assert.equal(overview.summary.nearDueApprovals, 1);
  assert.equal(overview.summary.nextApprovalDeadlineAt, 110);
  assert.equal(overview.summary.oldestPendingApprovalAt, 10);
  assert.deepEqual(overview.approvalMetrics, sampleObservation().approvalMetrics);
  assert.deepEqual(overview.alarmMetrics, sampleObservation().alarmMetrics);
  assert.deepEqual(
    overview.alarmActivity.map((entry) => entry.activity),
    ['snoozed', 'acknowledged'],
  );
  assert.deepEqual(
    overview.alarmSubscribers.map((subscriber) => `${subscriber.tenant}/${subscriber.name}`),
    ['acme/dash', 'acme/pager'],
  );
  assert.deepEqual(
    overview.alarmSubscriberQuotas.map((quota) => quota.tenant),
    ['acme', 'beta'],
  );
  assert.equal(overview.slots.length, 4);
  assert.equal(overview.rollouts.length, 2);
  assert.deepEqual(
    overview.events.map((event) => event.type),
    ['installed', 'started'],
  );
  assert.deepEqual(
    overview.approvals.map((approval) => approval.id),
    ['appr-3', 'appr-4'],
  );
  assert.equal(overview.leases.length, 1);
  assert.equal(overview.releases?.running, true);
  assert.deepEqual(
    overview.audits.map((audit) => audit.seq),
    [2, 3],
  );

  const snapshot = extensionObservationStreamSnapshot(sampleObservation(), 2);
  assert.equal(snapshot.digest, extensionObservationDigest(sampleObservation()));
  assert.deepEqual(snapshot.overview, overview);
  assert.equal(extensionObservationStreamSnapshot(null, 2).overview.available, false);
});

interface StreamRecorder extends WorkbenchStreamResponse {
  readonly headers: Record<string, string>[];
  readonly chunks: string[];
  ended: boolean;
  emitClose(): void;
}

function streamRecorder(): StreamRecorder {
  let closeListener: (() => void) | null = null;
  const headers: Record<string, string>[] = [];
  const chunks: string[] = [];
  const recorder: StreamRecorder = {
    headers,
    chunks,
    ended: false,
    writeHead(_status: number, incoming: Readonly<Record<string, string>>): void {
      headers.push({ ...incoming });
    },
    write(chunk: string): boolean {
      chunks.push(chunk);
      return true;
    },
    end(): void {
      recorder.ended = true;
    },
    on(event: 'close', listener: () => void): void {
      assert.equal(event, 'close');
      closeListener = listener;
    },
    emitClose(): void {
      closeListener?.();
    },
  };
  return recorder;
}

function framesOf(recorder: StreamRecorder): { id: string | null; event: string; data: string }[] {
  return recorder.chunks
    .join('')
    .split('\n\n')
    .filter((frame) => frame.length > 0)
    .map((frame) => {
      let id: string | null = null;
      let event = 'message';
      let data = '';
      for (const line of frame.split('\n')) {
        if (line.startsWith('id: ')) id = line.slice(4);
        else if (line.startsWith('event: ')) event = line.slice(7);
        else if (line.startsWith('data: ')) data += line.slice(6);
      }
      return { id, event, data };
    });
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition was not reached in time');
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
  }
}

function postContext(url: string, body: unknown): never {
  const parsed = new URL(url, 'http://localhost');
  return {
    method: 'POST',
    pathname: parsed.pathname,
    url: parsed,
    headers: {},
    tenant: 'tenant-a',
    principal: 'tester',
    body,
    idempotencyKey: undefined,
  } as never;
}

test('Workbench approval routes call the injected control and validate bodies', async () => {
  const calls: { verb: string; approvalId: string; decision: unknown; actor: string | undefined }[] = [];
  const control: WorkbenchExtensionApprovalControl = {
    approve(approvalId, decision, actor) {
      calls.push({ verb: 'approve', approvalId, decision, actor });
      return Promise.resolve({ approval: { id: approvalId, state: 'approved' }, snapshot: { state: 'installed' } });
    },
    reject(approvalId, decision, actor) {
      calls.push({ verb: 'reject', approvalId, decision, actor });
      return { approval: { id: approvalId, state: 'rejected' } };
    },
  };
  const captured = captureRoutes(() => sampleObservation(), control);
  try {
    const approve = findRoute(captured.routes, 'POST', '/workbench/extensions/approvals/:approvalId/approve');
    const reject = findRoute(captured.routes, 'POST', '/workbench/extensions/approvals/:approvalId/reject');

    const approved = await approve.handler(
      { approvalId: 'appr-1' },
      postContext('/workbench/extensions/approvals/appr-1/approve', {
        decidedBy: 'operator',
        reason: 'change CH-1',
      }),
    );
    assert.equal(approved.status, 200);
    assert.equal(approved.applied, 11);
    assert.deepEqual(approved.results, {
      approval: { id: 'appr-1', state: 'approved' },
      snapshot: { state: 'installed' },
    });
    const rejected = await reject.handler(
      { approvalId: 'appr-9' },
      postContext('/workbench/extensions/approvals/appr-9/reject', undefined),
    );
    assert.equal(rejected.status, 200);
    assert.deepEqual(rejected.results, { approval: { id: 'appr-9', state: 'rejected' } });
    assert.deepEqual(calls, [
      {
        verb: 'approve',
        approvalId: 'appr-1',
        decision: { decidedBy: 'operator', reason: 'change CH-1' },
        actor: 'tester',
      },
      { verb: 'reject', approvalId: 'appr-9', decision: {}, actor: 'tester' },
    ]);

    await assert.rejects(
      () =>
        Promise.resolve(
          approve.handler(
            { approvalId: 'appr-1' },
            postContext('/workbench/extensions/approvals/appr-1/approve?force=true', {}),
          ),
        ),
      (error: unknown) => {
        if (!(error instanceof NovaError) || error.code !== 'E_VALIDATION_FAILED') return false;
        return (error.detail ?? '').includes('query parameter force is not supported here');
      },
    );
    await assert.rejects(
      () =>
        Promise.resolve(
          approve.handler(
            { approvalId: 'appr-1' },
            postContext('/workbench/extensions/approvals/appr-1/approve', { extra: 1 }),
          ),
        ),
      (error: unknown) => {
        if (!(error instanceof NovaError) || error.code !== 'E_VALIDATION_FAILED') return false;
        return (error.detail ?? '').includes('body.extra is not a supported field');
      },
    );

    assert.equal(
      captured.gateway.dataPlaneOperation('POST', '/workbench/extensions/approvals/appr-1/approve'),
      'novadb.table:write',
    );
    assert.equal(
      captured.gateway.dataPlaneOperation('POST', '/workbench/extensions/approvals/appr-1/reject'),
      'novadb.table:write',
    );
    assert.equal(
      captured.gateway.dataPlaneOperation('POST', '/workbench/extensions/approvals/appr-1/other'),
      'novadb.view:read',
    );
    assert.equal(
      captured.gateway.dataPlaneOperation('GET', '/workbench/extensions/stream'),
      'novadb.view:read',
    );
  } finally {
    captured.cleanup();
  }
});

test('Workbench approval routes report unavailable control and propagate control failures', async () => {
  const unavailable = captureRoutes(() => sampleObservation());
  try {
    const approve = findRoute(unavailable.routes, 'POST', '/workbench/extensions/approvals/:approvalId/approve');
    await assert.rejects(
      () =>
        Promise.resolve(
          approve.handler(
            { approvalId: 'appr-1' },
            postContext('/workbench/extensions/approvals/appr-1/approve', { decidedBy: 'ops' }),
          ),
        ),
      (error: unknown) => {
        if (!(error instanceof NovaError)) return false;
        assert.equal(error.code, 'E_EXTENSION_LIFECYCLE_UNAVAILABLE');
        assert.equal(error.status, 503);
        return true;
      },
    );
    const reject = findRoute(unavailable.routes, 'POST', '/workbench/extensions/approvals/:approvalId/reject');
    await assert.rejects(
      () =>
        Promise.resolve(
          reject.handler(
            { approvalId: 'appr-1' },
            postContext('/workbench/extensions/approvals/appr-1/reject', undefined),
          ),
        ),
      (error: unknown) =>
        error instanceof NovaError && error.code === 'E_EXTENSION_LIFECYCLE_UNAVAILABLE',
    );
  } finally {
    unavailable.cleanup();
  }

  const failing = captureRoutes(
    () => sampleObservation(),
    {
      approve() {
        throw new NovaError('E_EXTENSION_APPROVAL_STATE', 'extension approval is not pending');
      },
      reject() {
        return Promise.reject(new NovaError('E_NOT_FOUND', 'extension approval missing is not known'));
      },
    },
  );
  try {
    const approve = findRoute(failing.routes, 'POST', '/workbench/extensions/approvals/:approvalId/approve');
    await assert.rejects(
      () =>
        Promise.resolve(
          approve.handler({ approvalId: 'appr-2' }, postContext('/workbench/extensions/approvals/appr-2/approve', {})),
        ),
      (error: unknown) => error instanceof NovaError && error.code === 'E_EXTENSION_APPROVAL_STATE',
    );
    const reject = findRoute(failing.routes, 'POST', '/workbench/extensions/approvals/:approvalId/reject');
    await assert.rejects(
      () =>
        Promise.resolve(
          reject.handler({ approvalId: 'missing' }, postContext('/workbench/extensions/approvals/missing/reject', {})),
        ),
      (error: unknown) => error instanceof NovaError && error.code === 'E_NOT_FOUND',
    );
  } finally {
    failing.cleanup();
  }
});

test('Workbench extension lifecycle routes run injected actions and enforce availability', async () => {
  const calls: { slotId: string; action: string; body: unknown; actor: string | undefined }[] = [];
  const lifecycleControl: WorkbenchExtensionLifecycleControl = {
    act(slotId, action, body, actor) {
      calls.push({ slotId, action, body, actor });
      return action === 'unload'
        ? { status: 'pending', results: { approval: { id: 'appr-7', state: 'pending' } } }
        : { status: 'completed', results: { snapshot: { state: 'installed' } } };
    },
  };
  const captured = captureRoutes(() => sampleObservation(), undefined, lifecycleControl);
  try {
    assert.deepEqual([...WORKBENCH_EXTENSION_LIFECYCLE_ACTIONS], [
      'install',
      'load',
      'start',
      'stop',
      'unload',
      'restart',
      'uninstall',
      'rolling-update',
    ]);
    for (const action of WORKBENCH_EXTENSION_LIFECYCLE_ACTIONS) {
      findRoute(captured.routes, 'POST', `/workbench/extensions/slots/:slotId/${action}`);
      assert.equal(
        captured.gateway.dataPlaneOperation('POST', `/workbench/extensions/slots/ai/${action}`),
        'novadb.table:write',
      );
    }
    const install = findRoute(captured.routes, 'POST', '/workbench/extensions/slots/:slotId/install');
    const unload = findRoute(captured.routes, 'POST', '/workbench/extensions/slots/:slotId/unload');

    const pending = await unload.handler(
      { slotId: 'ai' },
      postContext('/workbench/extensions/slots/ai/unload', { version: '1.0.0' }),
    );
    assert.equal(pending.status, 202);
    assert.equal(pending.applied, 11);
    assert.deepEqual(pending.results, { approval: { id: 'appr-7', state: 'pending' } });
    const completed = await install.handler(
      { slotId: 'ai' },
      postContext('/workbench/extensions/slots/ai/install', { version: '1.0.0' }),
    );
    assert.equal(completed.status, 200);
    assert.equal(completed.applied, 11);
    assert.deepEqual(completed.results, { snapshot: { state: 'installed' } });
    assert.deepEqual(calls, [
      { slotId: 'ai', action: 'unload', body: { version: '1.0.0' }, actor: 'tester' },
      { slotId: 'ai', action: 'install', body: { version: '1.0.0' }, actor: 'tester' },
    ]);

    await assert.rejects(
      () =>
        Promise.resolve(
          unload.handler(
            { slotId: 'ai' },
            postContext('/workbench/extensions/slots/ai/unload?force=true', { version: '1.0.0' }),
          ),
        ),
      (error: unknown) => {
        if (!(error instanceof NovaError) || error.code !== 'E_VALIDATION_FAILED') return false;
        return (error.detail ?? '').includes('query parameter force is not supported here');
      },
    );
    assert.equal(
      captured.gateway.dataPlaneOperation('POST', '/workbench/extensions/slots/ai/bogus'),
      'novadb.view:read',
    );
    assert.equal(
      captured.gateway.dataPlaneOperation('GET', '/workbench/extensions/slots/ai/install'),
      'novadb.view:read',
    );
  } finally {
    captured.cleanup();
  }

  const unavailable = captureRoutes(() => sampleObservation());
  try {
    const start = findRoute(unavailable.routes, 'POST', '/workbench/extensions/slots/:slotId/start');
    await assert.rejects(
      () =>
        Promise.resolve(
          start.handler({ slotId: 'ai' }, postContext('/workbench/extensions/slots/ai/start', { version: '1.0.0' })),
        ),
      (error: unknown) => {
        if (!(error instanceof NovaError)) return false;
        assert.equal(error.code, 'E_EXTENSION_LIFECYCLE_UNAVAILABLE');
        assert.equal(error.status, 503);
        return true;
      },
    );
  } finally {
    unavailable.cleanup();
  }

  const failing = captureRoutes(() => sampleObservation(), undefined, {
    act() {
      return Promise.reject(new NovaError('E_EXTENSION_APPROVAL_DENIED', 'extension lifecycle action was denied'));
    },
  });
  try {
    const restart = findRoute(failing.routes, 'POST', '/workbench/extensions/slots/:slotId/restart');
    await assert.rejects(
      () =>
        Promise.resolve(
          restart.handler({ slotId: 'ai' }, postContext('/workbench/extensions/slots/ai/restart', {})),
        ),
      (error: unknown) => error instanceof NovaError && error.code === 'E_EXTENSION_APPROVAL_DENIED',
    );
  } finally {
    failing.cleanup();
  }
});

test('Workbench extension stream validates bounds and emits changes until max events', async () => {
  let observation: WorkbenchExtensionObservation | null = null;
  const captured = captureRoutes(() => observation);
  try {
    const stream = findRoute(captured.routes, 'GET', '/workbench/extensions/stream');
    for (const query of ['?extra=1', '?limit=0', '?intervalMs=10', '?intervalMs=60001', '?timeoutMs=0', '?timeoutMs=120001', '?maxEvents=0', '?maxEvents=101', '?delta=maybe', '?heartbeatMs=0', '?heartbeatMs=49', '?heartbeatMs=60001']) {
      expectViewError(() => stream.handler({}, context(`/workbench/extensions/stream${query}`)), query.includes('extra') ? 'E_VALIDATION_FAILED' : 'E_VIEW_BAD_INPUT');
    }

    const reply = replyOf(stream.handler({}, context('/workbench/extensions/stream?intervalMs=50&timeoutMs=2000&maxEvents=2&limit=1')));
    assert.equal(reply.status, 200);
    assert.equal(reply.applied, 11);
    assert.ok(reply.stream !== undefined);
    const recorder = streamRecorder();
    reply.stream(recorder);
    assert.deepEqual(recorder.headers, [
      {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        'x-workbench-transport': 'sse',
        'x-accel-buffering': 'no',
      },
    ]);
    const first = framesOf(recorder);
    assert.equal(first.length, 1);
    assert.equal(first[0]?.event, 'snapshot');
    const firstData = JSON.parse(first[0]!.data) as WorkbenchExtensionStreamSnapshot;
    assert.equal(first[0]?.id, firstData.digest);
    assert.equal(firstData.overview.available, false);
    assert.equal(firstData.digest, extensionObservationDigest(null));

    observation = sampleObservation();
    await waitFor(() => framesOf(recorder).length >= 3);
    const frames = framesOf(recorder);
    assert.equal(frames[0]?.event, 'snapshot');
    assert.equal(frames[1]?.event, 'snapshot');
    const secondData = JSON.parse(frames[1]!.data) as WorkbenchExtensionStreamSnapshot;
    assert.equal(frames[1]?.id, secondData.digest);
    assert.equal(secondData.overview.available, true);
    assert.equal(secondData.overview.events.length, 1);
    assert.notEqual(secondData.digest, firstData.digest);
    assert.equal(frames[2]?.event, 'closed');
    assert.equal(frames[2]?.id, null);
    assert.deepEqual(JSON.parse(frames[2]!.data), { reason: 'max_events' });
    assert.equal(recorder.ended, true);
    recorder.emitClose();

    const singleReply = replyOf(stream.handler({}, context('/workbench/extensions/stream?maxEvents=1&timeoutMs=5000')));
    const single = streamRecorder();
    singleReply.stream!(single);
    const singleFrames = framesOf(single);
    assert.equal(singleFrames.length, 2);
    assert.equal(singleFrames[0]?.event, 'snapshot');
    assert.deepEqual(JSON.parse(singleFrames[1]!.data), { reason: 'max_events' });
    single.emitClose();
  } finally {
    captured.cleanup();
  }
});

test('extension observation deltas carry only changed fields and event ids are digests', () => {
  const base = sampleObservation();
  const first = extensionObservationStreamSnapshot(base, 2);
  assert.deepEqual(extensionObservationDelta(first, extensionObservationStreamSnapshot(base, 2)), null);
  assert.deepEqual([...EXTENSION_OBSERVATION_FIELDS], [
    'available',
    'summary',
    'approvalMetrics',
    'alarmMetrics',
    'alarmActivity',
    'alarmSubscribers',
    'alarmSubscriberQuotas',
    'slots',
    'rollouts',
    'events',
    'approvals',
    'leases',
    'releases',
    'audits',
  ]);
  assert.equal(isExtensionObservationEventId(first.digest), true);
  assert.equal(isExtensionObservationEventId('1'), false);
  assert.equal(isExtensionObservationEventId(first.digest.toUpperCase()), false);
  assert.equal(isExtensionObservationEventId(`${first.digest}0`), false);

  const slots = [...base.slots];
  slots[0] = {
    ...slots[0]!,
    state: 'loaded',
    version: '1.0.0',
    activeVersion: null,
    standbyVersion: '1.0.0',
  };
  const nextObservation: WorkbenchExtensionObservation = {
    ...base,
    slots,
    events: [
      ...base.events,
      { type: 'loaded', timestamp: 999, slotId: 'ai', nodeId: 'node-a', version: '1.0.0' },
    ],
  };
  const next = extensionObservationStreamSnapshot(nextObservation, 2);
  const delta = extensionObservationDelta(first, next);
  assert.ok(delta !== null);
  assert.equal(delta.from, first.digest);
  assert.equal(delta.digest, next.digest);
  assert.deepEqual([...delta.changed], ['summary', 'slots', 'events']);
  assert.deepEqual(Object.keys(delta.patch).sort(), ['events', 'slots', 'summary']);
  const merged = { ...first.overview, ...delta.patch };
  assert.deepEqual(merged, next.overview);
  assert.deepEqual(merged.events, next.overview.events);

  const audits = base.audits.map((audit, index) =>
    index === 1 ? { ...audit, ok: true, errorCode: null } : audit,
  );
  const auditNext = extensionObservationStreamSnapshot({ ...base, audits }, 2);
  const auditDelta = extensionObservationDelta(first, auditNext);
  assert.ok(auditDelta !== null);
  assert.deepEqual([...auditDelta.changed], ['summary', 'audits']);
  assert.deepEqual(Object.keys(auditDelta.patch).sort(), ['audits', 'summary']);
  assert.deepEqual({ ...first.overview, ...auditDelta.patch }, auditNext.overview);

  const metricsNext = extensionObservationStreamSnapshot(
    {
      ...base,
      approvalMetrics: { ...base.approvalMetrics!, nearDue: 0 },
    },
    2,
  );
  const metricsDelta = extensionObservationDelta(first, metricsNext);
  assert.ok(metricsDelta !== null);
  assert.deepEqual([...metricsDelta.changed], ['summary', 'approvalMetrics']);
  assert.deepEqual(Object.keys(metricsDelta.patch).sort(), ['approvalMetrics', 'summary']);
  assert.deepEqual({ ...first.overview, ...metricsDelta.patch }, metricsNext.overview);
});

test('Workbench extension stream resumes by digest and emits field deltas', async () => {
  let observation: WorkbenchExtensionObservation | null = sampleObservation();
  const captured = captureRoutes(() => observation);
  try {
    const stream = findRoute(captured.routes, 'GET', '/workbench/extensions/stream');
    expectViewError(
      () =>
        stream.handler(
          {},
          context('/workbench/extensions/stream', { 'last-event-id': 'not-a-digest' }),
        ),
      'E_RESUME_UNAVAILABLE',
      'resume marker',
    );
    const initialSnapshot = extensionObservationStreamSnapshot(observation, 1);
    const resumed = replyOf(
      stream.handler(
        {},
        context(
          '/workbench/extensions/stream?delta=true&maxEvents=1&intervalMs=50&timeoutMs=2000&limit=1',
          { 'last-event-id': initialSnapshot.digest },
        ),
      ),
    );
    const recorder = streamRecorder();
    resumed.stream!(recorder);
    assert.equal(framesOf(recorder).length, 0);

    const slots = [...observation.slots];
    slots[0] = { ...slots[0]!, state: 'active', busy: true };
    observation = { ...observation, slots };
    await waitFor(() => framesOf(recorder).length >= 2);
    const frames = framesOf(recorder);
    assert.equal(frames[0]?.event, 'delta');
    const delta = JSON.parse(frames[0]!.data) as WorkbenchExtensionStreamDelta;
    assert.equal(delta.from, initialSnapshot.digest);
    assert.equal(frames[0]?.id, delta.digest);
    assert.deepEqual([...delta.changed], ['summary', 'slots']);
    assert.deepEqual(Object.keys(delta.patch).sort(), ['slots', 'summary']);
    assert.equal(frames[1]?.event, 'closed');
    assert.deepEqual(JSON.parse(frames[1]!.data), { reason: 'max_events' });
    recorder.emitClose();

    const stale = 'b'.repeat(64);
    observation = {
      ...observation,
      slots: [...observation.slots].map((slot, index) =>
        index === 0 ? { ...slot, state: 'loaded', busy: false } : slot,
      ),
    };
    const staleReply = replyOf(
      stream.handler(
        {},
        context('/workbench/extensions/stream?delta=true&maxEvents=1&intervalMs=50&timeoutMs=2000', {
          'last-event-id': stale,
        }),
      ),
    );
    const staleRecorder = streamRecorder();
    staleReply.stream!(staleRecorder);
    const staleFrames = framesOf(staleRecorder);
    assert.equal(staleFrames[0]?.event, 'snapshot');
    const staleSnapshot = JSON.parse(staleFrames[0]!.data) as WorkbenchExtensionStreamSnapshot;
    assert.equal(staleFrames[0]?.id, staleSnapshot.digest);
    assert.notEqual(staleSnapshot.digest, stale);
    assert.notEqual(stale, initialSnapshot.digest);
    assert.equal(staleSnapshot.overview.available, true);
    assert.deepEqual(JSON.parse(staleFrames[1]!.data), { reason: 'max_events' });
    staleRecorder.emitClose();
  } finally {
    captured.cleanup();
  }
});

test('Workbench extension stream suppresses frames for digest-only changes outside visible slices', async () => {
  let observation: WorkbenchExtensionObservation | null = sampleObservation();
  const captured = captureRoutes(() => observation);
  try {
    const stream = findRoute(captured.routes, 'GET', '/workbench/extensions/stream');
    const initial = extensionObservationStreamSnapshot(observation, 1);
    const reply = replyOf(
      stream.handler(
        {},
        context(
          '/workbench/extensions/stream?delta=true&intervalMs=50&timeoutMs=250&maxEvents=2&limit=1',
          { 'last-event-id': initial.digest },
        ),
      ),
    );
    const recorder = streamRecorder();
    reply.stream!(recorder);
    assert.equal(framesOf(recorder).length, 0);

    const firstApproval = observation.approvals[0]!;
    observation = {
      ...observation,
      approvals: [
        { ...firstApproval, requestReason: `${firstApproval.requestReason ?? ''} edited` },
        ...observation.approvals.slice(1),
      ],
    };
    await waitFor(() => recorder.ended);
    const frames = framesOf(recorder);
    assert.equal(frames.length, 1);
    assert.equal(frames[0]?.event, 'closed');
    assert.equal(frames[0]?.id, null);
    assert.deepEqual(JSON.parse(frames[0]!.data), { reason: 'timeout' });
    recorder.emitClose();
  } finally {
    captured.cleanup();
  }
});

test('Workbench extension stream ends on timeout, source errors and client close', async () => {
  const captured = captureRoutes(() => sampleObservation());
  try {
    const stream = findRoute(captured.routes, 'GET', '/workbench/extensions/stream');
    const timedReply = replyOf(
      stream.handler({}, context('/workbench/extensions/stream?intervalMs=500&timeoutMs=30&maxEvents=5')),
    );
    const timed = streamRecorder();
    timedReply.stream!(timed);
    await waitFor(() => timed.ended);
    const timedFrames = framesOf(timed);
    assert.equal(timedFrames.length, 2);
    assert.equal(timedFrames[0]?.event, 'snapshot');
    assert.deepEqual(JSON.parse(timedFrames[1]!.data), { reason: 'timeout' });
  } finally {
    captured.cleanup();
  }

  let reads = 0;
  const failing = captureRoutes(() => {
    reads += 1;
    if (reads === 1) return sampleObservation();
    throw new Error('source failed');
  });
  try {
    const stream = findRoute(failing.routes, 'GET', '/workbench/extensions/stream');
    const reply = replyOf(stream.handler({}, context('/workbench/extensions/stream?intervalMs=50&timeoutMs=1000&maxEvents=5')));
    const recorder = streamRecorder();
    reply.stream!(recorder);
    await waitFor(() => recorder.ended);
    const frames = framesOf(recorder);
    assert.equal(frames.length, 2);
    assert.deepEqual(JSON.parse(frames[1]!.data), { reason: 'source_error' });
  } finally {
    failing.cleanup();
  }

  const closing = captureRoutes(() => sampleObservation());
  try {
    const stream = findRoute(closing.routes, 'GET', '/workbench/extensions/stream');
    const reply = replyOf(stream.handler({}, context('/workbench/extensions/stream?intervalMs=50&timeoutMs=5000&maxEvents=5')));
    const recorder = streamRecorder();
    reply.stream!(recorder);
    await waitFor(() => framesOf(recorder).length === 1);
    recorder.emitClose();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 140);
    });
    assert.equal(framesOf(recorder).length, 1);
    assert.equal(recorder.ended, false);
  } finally {
    closing.cleanup();
  }
});


test('extension observation replay log keeps bounded deduplicated observations', () => {
  for (const invalid of [0, 65, 1.5, '16']) {
    assert.throws(
      () => new ExtensionObservationReplayLog(invalid as number),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_VIEW_BAD_INPUT' &&
        (error.detail ?? '').includes('extension replay capacity must be an integer between 1 and 64'),
    );
  }
  const empty = new ExtensionObservationReplayLog();
  assert.equal(empty.capacity, DEFAULT_EXTENSION_REPLAY_CAPACITY);
  assert.equal(empty.size, 0);
  assert.equal(empty.since('0'.repeat(64)), null);

  const log = new ExtensionObservationReplayLog(2);
  assert.equal(log.capacity, 2);
  const base = sampleObservation();
  const first = log.record(base);
  assert.equal(first, extensionObservationDigest(base));
  assert.equal(log.record(sampleObservation()), first);
  assert.equal(log.size, 1);
  const afterFirst = log.since(first);
  assert.ok(afterFirst !== null);
  assert.equal(afterFirst.length, 1);
  assert.equal(Object.isFrozen(afterFirst[0]), true);
  assert.deepEqual(afterFirst[0]?.observation, base);

  const second = log.record({
    ...base,
    slots: base.slots.map((slot, index) => (index === 0 ? { ...slot, busy: true } : slot)),
  });
  assert.notEqual(second, first);
  assert.equal(log.size, 2);
  const afterBoth = log.since(first);
  assert.deepEqual(
    afterBoth?.map((record) => record.digest),
    [first, second],
  );
  assert.equal(log.since('f'.repeat(64)), null);

  const third = log.record(null);
  assert.equal(third, extensionObservationDigest(null));
  assert.equal(log.size, 2);
  assert.equal(log.since(first), null);
  assert.deepEqual(
    log.since(second)?.map((record) => record.digest),
    [second, third],
  );
  assert.equal(log.since(third)?.length, 1);
});

test('Workbench extension stream replays retained observations after Last-Event-ID', async () => {
  const base = sampleObservation();
  const state1: WorkbenchExtensionObservation = {
    ...base,
    slots: base.slots.map((slot, index) => (index === 0 ? { ...slot, busy: true } : slot)),
  };
  const state2: WorkbenchExtensionObservation = {
    ...state1,
    approvals: state1.approvals.map((approval, index) =>
      index === 0 ? { ...approval, requestReason: 'edited outside the visible slice' } : approval,
    ),
  };
  const state3: WorkbenchExtensionObservation = {
    ...state2,
    slots: state2.slots.map((slot, index) => (index === 1 ? { ...slot, state: 'starting' } : slot)),
  };
  let observation: WorkbenchExtensionObservation | null = base;
  const captured = captureRoutes(() => observation);
  try {
    const stream = findRoute(captured.routes, 'GET', '/workbench/extensions/stream');
    const digestOf = (value: WorkbenchExtensionObservation | null): string =>
      extensionObservationDigest(value);
    const d0 = digestOf(base);
    const d1 = digestOf(state1);
    const d2 = digestOf(state2);
    const d3 = digestOf(state3);
    assert.equal(new Set([d0, d1, d2, d3]).size, 4);

    const seedReply = replyOf(
      stream.handler(
        {},
        context('/workbench/extensions/stream?delta=true&intervalMs=50&timeoutMs=2000&maxEvents=3&limit=1'),
      ),
    );
    const seed = streamRecorder();
    seedReply.stream!(seed);
    assert.equal(framesOf(seed).length, 1);
    assert.equal(framesOf(seed)[0]?.event, 'snapshot');
    assert.equal(framesOf(seed)[0]?.id, d0);

    observation = state1;
    await waitFor(() => framesOf(seed).length >= 2);
    const firstDelta = JSON.parse(framesOf(seed)[1]!.data) as WorkbenchExtensionStreamDelta;
    assert.equal(framesOf(seed)[1]?.event, 'delta');
    assert.equal(framesOf(seed)[1]?.id, d1);
    assert.equal(firstDelta.from, d0);
    assert.deepEqual([...firstDelta.changed], ['summary', 'slots']);

    observation = state2;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 160);
    });
    assert.equal(framesOf(seed).length, 2);

    observation = state3;
    await waitFor(() => seed.ended);
    const seedFrames = framesOf(seed);
    assert.equal(seedFrames.length, 4);
    assert.equal(seedFrames[2]?.event, 'delta');
    assert.equal(seedFrames[2]?.id, d3);
    const thirdDelta = JSON.parse(seedFrames[2]!.data) as WorkbenchExtensionStreamDelta;
    assert.equal(thirdDelta.from, d1);
    assert.deepEqual([...thirdDelta.changed], ['summary', 'slots']);
    assert.equal(seedFrames[3]?.event, 'closed');
    assert.deepEqual(JSON.parse(seedFrames[3]!.data), { reason: 'max_events' });
    seed.emitClose();

    const replayReply = replyOf(
      stream.handler(
        {},
        context(
          '/workbench/extensions/stream?delta=true&intervalMs=500&timeoutMs=140&maxEvents=5&limit=1',
          { 'last-event-id': d0 },
        ),
      ),
    );
    const replay = streamRecorder();
    replayReply.stream!(replay);
    await waitFor(() => replay.ended);
    const replayFrames = framesOf(replay);
    assert.equal(replayFrames.length, 3);
    assert.equal(replayFrames[0]?.event, 'delta');
    assert.equal(replayFrames[0]?.id, d1);
    const replayFirst = JSON.parse(replayFrames[0]!.data) as WorkbenchExtensionStreamDelta;
    assert.equal(replayFirst.from, d0);
    assert.deepEqual([...replayFirst.changed], ['summary', 'slots']);
    assert.equal(replayFrames[1]?.event, 'delta');
    assert.equal(replayFrames[1]?.id, d3);
    const replaySecond = JSON.parse(replayFrames[1]!.data) as WorkbenchExtensionStreamDelta;
    assert.equal(replaySecond.from, d1);
    assert.deepEqual([...replaySecond.changed], ['summary', 'slots']);
    assert.equal(replayFrames[2]?.event, 'closed');
    assert.deepEqual(JSON.parse(replayFrames[2]!.data), { reason: 'timeout' });
    const baseOverview = extensionObservationStreamSnapshot(base, 1).overview;
    const merged = { ...baseOverview, ...replayFirst.patch, ...replaySecond.patch };
    assert.deepEqual(merged, extensionObservationStreamSnapshot(state3, 1).overview);
    replay.emitClose();

    const cappedReply = replyOf(
      stream.handler(
        {},
        context(
          '/workbench/extensions/stream?delta=true&intervalMs=500&timeoutMs=2000&maxEvents=1&limit=1',
          { 'last-event-id': d0 },
        ),
      ),
    );
    const capped = streamRecorder();
    cappedReply.stream!(capped);
    const cappedFrames = framesOf(capped);
    assert.equal(cappedFrames.length, 2);
    assert.equal(cappedFrames[0]?.event, 'delta');
    assert.equal(cappedFrames[0]?.id, d1);
    assert.equal(cappedFrames[1]?.event, 'closed');
    assert.deepEqual(JSON.parse(cappedFrames[1]!.data), { reason: 'max_events' });
    assert.equal(capped.ended, true);
    capped.emitClose();

    const snapshotReply = replyOf(
      stream.handler(
        {},
        context(
          '/workbench/extensions/stream?delta=false&maxEvents=1&timeoutMs=2000&limit=1',
          { 'last-event-id': d2 },
        ),
      ),
    );
    const snapshotRecorder = streamRecorder();
    snapshotReply.stream!(snapshotRecorder);
    const snapshotFrames = framesOf(snapshotRecorder);
    assert.equal(snapshotFrames.length, 2);
    assert.equal(snapshotFrames[0]?.event, 'snapshot');
    assert.equal(snapshotFrames[0]?.id, d3);
    assert.equal(snapshotFrames[1]?.event, 'closed');
    assert.deepEqual(JSON.parse(snapshotFrames[1]!.data), { reason: 'max_events' });
    snapshotRecorder.emitClose();
  } finally {
    captured.cleanup();
  }
});

test('Workbench extension stream emits heartbeat comments while idle and skips them while frames flow', async () => {
  const captured = captureRoutes(() => sampleObservation());
  try {
    const stream = findRoute(captured.routes, 'GET', '/workbench/extensions/stream');
    const idleReply = replyOf(
      stream.handler(
        {},
        context('/workbench/extensions/stream?intervalMs=1000&timeoutMs=230&maxEvents=5&heartbeatMs=50'),
      ),
    );
    const idle = streamRecorder();
    idleReply.stream!(idle);
    await waitFor(() => idle.ended);
    const chats = idle.chunks.filter((chunk) => chunk === ': heartbeat\n\n');
    assert.ok(chats.length >= 2, `idle heartbeats: ${chats.length}`);
    const idleFrames = framesOf(idle).filter((frame) => frame.data.length > 0);
    assert.equal(idleFrames.length, 2);
    assert.equal(idleFrames[0]?.event, 'snapshot');
    assert.equal(idleFrames[1]?.event, 'closed');
    assert.deepEqual(JSON.parse(idleFrames[1]!.data), { reason: 'timeout' });
    const idleWrites = idle.chunks.length;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 130);
    });
    assert.equal(idle.chunks.length, idleWrites);
    idle.emitClose();
  } finally {
    captured.cleanup();
  }

  let polls = 0;
  const busy = captureRoutes(() => {
    polls += 1;
    const sample = sampleObservation();
    return {
      ...sample,
      slots: sample.slots.map((slot, index) =>
        index === 0 ? { ...slot, busy: polls % 2 === 0 } : slot,
      ),
    };
  });
  try {
    const stream = findRoute(busy.routes, 'GET', '/workbench/extensions/stream');
    const busyReply = replyOf(
      stream.handler(
        {},
        context('/workbench/extensions/stream?delta=true&intervalMs=50&timeoutMs=220&maxEvents=100&heartbeatMs=100'),
      ),
    );
    const recorder = streamRecorder();
    busyReply.stream!(recorder);
    await waitFor(() => recorder.ended);
    const heartbeats = recorder.chunks.filter((chunk) => chunk === ': heartbeat\n\n');
    assert.equal(heartbeats.length, 0);
    const events = framesOf(recorder).map((frame) => frame.event);
    assert.equal(events[0], 'snapshot');
    assert.ok(events.includes('delta'));
    assert.equal(events[events.length - 1], 'closed');
    assert.deepEqual(JSON.parse(framesOf(recorder)[framesOf(recorder).length - 1]!.data), {
      reason: 'timeout',
    });
    recorder.emitClose();
  } finally {
    busy.cleanup();
  }
});

test('extension observation histogram aggregates events, audits, approvals and releases into aligned buckets', () => {
  const observation = sampleObservation();
  const all = extensionObservationHistogram(observation, { bucketMs: 10 });
  assert.equal(all.available, true);
  assert.equal(all.bucketMs, 10);
  assert.equal(all.since, 1);
  assert.equal(all.until, 32);
  assert.equal(all.total, 11);
  assert.deepEqual(all.buckets, [
    {
      start: 0,
      end: 10,
      events: 3,
      audits: 0,
      failedAudits: 0,
      approvals: 0,
      releaseEvents: 0,
      total: 3,
    },
    {
      start: 10,
      end: 20,
      events: 0,
      audits: 0,
      failedAudits: 0,
      approvals: 4,
      releaseEvents: 0,
      total: 4,
    },
    {
      start: 20,
      end: 30,
      events: 0,
      audits: 0,
      failedAudits: 0,
      approvals: 0,
      releaseEvents: 1,
      total: 1,
    },
    {
      start: 30,
      end: 40,
      events: 0,
      audits: 3,
      failedAudits: 1,
      approvals: 0,
      releaseEvents: 0,
      total: 3,
    },
  ]);

  const ai = extensionObservationHistogram(observation, { bucketMs: 10, slotId: 'ai' });
  assert.equal(ai.total, 7);
  assert.deepEqual(
    ai.buckets.map((bucket) => [bucket.start, bucket.events, bucket.audits, bucket.failedAudits, bucket.approvals, bucket.releaseEvents, bucket.total]),
    [
      [0, 2, 0, 0, 0, 0, 2],
      [10, 0, 0, 0, 2, 0, 2],
      [20, 0, 0, 0, 0, 1, 1],
      [30, 0, 2, 0, 0, 0, 2],
    ],
  );

  const windowed = extensionObservationHistogram(observation, { bucketMs: 10, since: 15, until: 35 });
  assert.equal(windowed.since, 15);
  assert.equal(windowed.until, 35);
  assert.equal(windowed.total, 5);
  assert.deepEqual(
    windowed.buckets.map((bucket) => [bucket.start, bucket.end, bucket.total, bucket.failedAudits]),
    [
      [10, 20, 1, 0],
      [20, 30, 1, 0],
      [30, 40, 3, 1],
    ],
  );

  const sinceOnly = extensionObservationHistogram(observation, { bucketMs: 10, since: 25 });
  assert.equal(sinceOnly.since, 25);
  assert.equal(sinceOnly.until, 32);
  assert.equal(sinceOnly.total, 3);
  assert.deepEqual(
    sinceOnly.buckets.map((bucket) => [bucket.start, bucket.total]),
    [
      [20, 0],
      [30, 3],
    ],
  );

  const untilOnly = extensionObservationHistogram(observation, { bucketMs: 10, until: 5 });
  assert.equal(untilOnly.since, 1);
  assert.equal(untilOnly.until, 5);
  assert.equal(untilOnly.total, 3);
  assert.equal(untilOnly.buckets.length, 1);

  const excluded = extensionObservationHistogram(observation, {
    bucketMs: 10,
    slotId: 'ai',
    since: 100,
    until: 200,
  });
  assert.equal(excluded.available, true);
  assert.equal(excluded.total, 0);
  assert.deepEqual(excluded.buckets, []);
  assert.equal(excluded.since, 100);
  assert.equal(excluded.until, 200);

  const unknownSlot = extensionObservationHistogram(observation, { bucketMs: 10, slotId: 'nope' });
  assert.equal(unknownSlot.total, 0);
  assert.deepEqual(unknownSlot.buckets, []);
  assert.equal(unknownSlot.since, null);
  assert.equal(unknownSlot.until, null);

  const absent = extensionObservationHistogram(null, { bucketMs: 10, since: 5, until: 15 });
  assert.deepEqual(absent, {
    available: false,
    bucketMs: 10,
    since: 5,
    until: 15,
    buckets: [],
    total: 0,
  });
  const absentOpen = extensionObservationHistogram(null, { bucketMs: 10 });
  assert.equal(absentOpen.available, false);
  assert.equal(absentOpen.since, null);
  assert.equal(absentOpen.until, null);
  assert.equal(absentOpen.total, 0);
  assert.deepEqual(absentOpen.buckets, []);
});

test('extension observation histogram supports observations without releases and rejects invalid bounds', () => {
  const quiet: WorkbenchExtensionObservation = { ...sampleObservation(), releases: null };
  const histogram = extensionObservationHistogram(quiet, { bucketMs: 20 });
  assert.equal(histogram.total, 10);
  assert.equal(histogram.buckets.reduce((sum, bucket) => sum + bucket.releaseEvents, 0), 0);

  const invalid: Array<readonly [Parameters<typeof extensionObservationHistogram>[1], string]> = [
    [{ bucketMs: 0 }, 'bucketMs'],
    [{ bucketMs: 1.5 }, 'bucketMs'],
    [{ bucketMs: MAX_EXTENSION_HISTOGRAM_BUCKET_MS + 1 }, 'bucketMs'],
    [{ bucketMs: 100, since: -1 }, 'since'],
    [{ bucketMs: 100, since: 1.5 }, 'since'],
    [{ bucketMs: 100, until: -1 }, 'until'],
    [{ bucketMs: 100, until: 1.5 }, 'until'],
    [{ bucketMs: 100, since: 20, until: 10 }, 'since must not be after until'],
    [{ bucketMs: 100, slotId: '' }, 'slotId'],
  ];
  for (const [query, message] of invalid) {
    assert.throws(
      () => extensionObservationHistogram(sampleObservation(), query),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_VIEW_BAD_INPUT' &&
        (error.detail ?? '').includes(message),
      JSON.stringify(query),
    );
  }

  const spread = sampleObservation();
  const wide = {
    ...spread,
    events: [
      { ...spread.events[0]!, timestamp: 0 },
      { ...spread.events[0]!, timestamp: MAX_EXTENSION_HISTOGRAM_BUCKETS },
    ],
    approvals: [],
    audits: [],
    releases: null,
  };
  assert.throws(
    () => extensionObservationHistogram(wide, { bucketMs: 1 }),
    (error: unknown) =>
      error instanceof NovaError &&
      error.code === 'E_VIEW_BAD_INPUT' &&
      (error.detail ?? '').includes(`${MAX_EXTENSION_HISTOGRAM_BUCKETS + 1} buckets`),
  );
  const fits = extensionObservationHistogram(wide, { bucketMs: 2 });
  assert.equal(fits.buckets.length, Math.floor(MAX_EXTENSION_HISTOGRAM_BUCKETS / 2) + 1);
  assert.equal(fits.total, 2);
});

test('Workbench histogram route serves aggregated buckets and validates its closed query', () => {
  const captured = captureRoutes(() => sampleObservation());
  try {
    const route = findRoute(captured.routes, 'GET', '/workbench/extensions/histogram');
    const reply = replyOf(
      route.handler({}, context('/workbench/extensions/histogram?bucketMs=10&slotId=ai&since=1&until=32')),
    );
    assert.equal(reply.status, 200);
    assert.equal(reply.applied, 11);
    const results = resultsOf(reply);
    assert.equal(results['available'], true);
    assert.equal(results['bucketMs'], 10);
    assert.equal(results['since'], 1);
    assert.equal(results['until'], 32);
    assert.equal(results['total'], 7);
    assert.equal((results['buckets'] as unknown[]).length, 4);

    const defaults = resultsOf(replyOf(route.handler({}, context('/workbench/extensions/histogram'))));
    assert.equal(defaults['bucketMs'], DEFAULT_EXTENSION_HISTOGRAM_BUCKET_MS);
    assert.equal(defaults['total'], 11);
    assert.equal((defaults['buckets'] as unknown[]).length, 1);

    const errors = [
      '/workbench/extensions/histogram?bucketMs=0',
      `/workbench/extensions/histogram?bucketMs=${MAX_EXTENSION_HISTOGRAM_BUCKET_MS + 1}`,
      '/workbench/extensions/histogram?bucketMs=abc',
      '/workbench/extensions/histogram?since=-1',
      '/workbench/extensions/histogram?until=1.5',
      '/workbench/extensions/histogram?since=9007199254740992',
      '/workbench/extensions/histogram?since=20&until=10',
      '/workbench/extensions/histogram?slotId=',
    ];
    for (const url of errors) {
      expectViewError(() => route.handler({}, context(url)), 'E_VIEW_BAD_INPUT');
    }
    expectViewError(
      () => route.handler({}, context('/workbench/extensions/histogram?extra=1')),
      'E_VALIDATION_FAILED',
      'query parameter extra is not supported here',
    );
  } finally {
    captured.cleanup();
  }

  const unconfigured = captureRoutes();
  try {
    const route = findRoute(unconfigured.routes, 'GET', '/workbench/extensions/histogram');
    const results = resultsOf(
      replyOf(route.handler({}, context('/workbench/extensions/histogram?bucketMs=10'))),
    );
    assert.equal(results['available'], false);
    assert.equal(results['bucketMs'], 10);
    assert.equal(results['since'], null);
    assert.equal(results['until'], null);
    assert.deepEqual(results['buckets'], []);
    assert.equal(results['total'], 0);
  } finally {
    unconfigured.cleanup();
  }
});

test('overview carries lease history entries through unchanged', () => {
  const observation = sampleObservation();
  const withHistory: WorkbenchExtensionObservation = {
    ...observation,
    leases: [
      {
        ...observation.leases[0]!,
        history: [
          { version: '1.0.0', outcome: 'replaced', since: 1, until: 9 },
          { version: '0.9.0', outcome: 'retired', since: null, until: 1 },
        ],
      },
    ],
  };
  const overview = extensionObservationOverview(withHistory, 10);
  assert.deepEqual(overview.leases, withHistory.leases);
  assert.equal(extensionObservationDigest(withHistory) !== extensionObservationDigest(observation), true);
});

test('alarm activity slices, summary totals and delta frames follow the alarm timeline', () => {
  const observation = sampleObservation();
  assert.deepEqual(sliceExtensionAlarmActivity(null, 10), []);
  assert.deepEqual(
    sliceExtensionAlarmActivity(observation, 2).map((entry) => entry.at),
    [25, 30],
  );
  assert.deepEqual(
    sliceExtensionAlarmActivity(observation, 10, { since: 25, until: 30 }).map(
      (entry) => entry.activity,
    ),
    ['snoozed', 'acknowledged'],
  );
  assert.deepEqual(sliceExtensionAlarmActivity(observation, 10, { since: 31, until: null }), []);

  const withoutAlarms: WorkbenchExtensionObservation = {
    ...observation,
    alarmMetrics: null,
    alarmActivity: [],
  };
  const summary = summarizeExtensionObservation(withoutAlarms);
  assert.equal(summary.alarmAcknowledgements, 0);
  assert.equal(summary.alarmSnoozes, 0);
  assert.equal(summary.alarmActors, 0);

  const base = extensionObservationStreamSnapshot(observation, 10);
  const trimmed = extensionObservationStreamSnapshot(
    { ...observation, alarmActivity: observation.alarmActivity.slice(1) },
    10,
  );
  const delta = extensionObservationDelta(base, trimmed);
  assert.ok(delta !== null);
  assert.deepEqual([...delta.changed], ['alarmActivity']);
  assert.deepEqual(Object.keys(delta.patch), ['alarmActivity']);
  assert.equal((delta.patch.alarmActivity ?? []).length, 2);

  const acked: WorkbenchExtensionObservation = {
    ...observation,
    alarmMetrics: {
      acknowledgements: 3,
      snoozes: 1,
      actors: [
        { actor: 'alice', acknowledgements: 2, snoozes: 1, total: 3 },
        { actor: null, acknowledgements: 1, snoozes: 0, total: 1 },
      ],
    },
  };
  const metricsDelta = extensionObservationDelta(
    base,
    extensionObservationStreamSnapshot(acked, 10),
  );
  assert.ok(metricsDelta !== null);
  assert.deepEqual([...metricsDelta.changed], ['summary', 'alarmMetrics']);
  assert.equal(summarizeExtensionObservation(acked).alarmAcknowledgements, 3);
  assert.equal(summarizeExtensionObservation(acked).alarmActors, 2);
});

test('alarm subscriber slices, summary counts, legacy observations and delta frames follow stored leases', () => {
  const observation = sampleObservation();
  assert.deepEqual(sliceExtensionAlarmSubscribers(null, 10), []);
  assert.deepEqual(sliceExtensionAlarmSubscriberQuotas(null, 10), []);
  assert.deepEqual(
    sliceExtensionAlarmSubscribers(observation, 10).map((subscriber) => subscriber.name),
    ['dash', 'pager', 'audit'],
  );
  assert.deepEqual(
    sliceExtensionAlarmSubscribers(observation, 1).map((subscriber) => subscriber.name),
    ['dash'],
  );
  assert.deepEqual(
    sliceExtensionAlarmSubscriberQuotas(observation, 1).map((quota) => quota.tenant),
    ['acme'],
  );
  assert.equal(observation.alarmSubscribers[0]?.lease?.owner, 'worker-a');
  assert.equal(observation.alarmSubscriberQuotas[0]?.windowResetAt, 60_050);

  const summary = summarizeExtensionObservation(observation);
  assert.equal(summary.alarmSubscribers, 3);
  assert.equal(summary.leasedAlarmSubscribers, 2);
  assert.equal(summary.alarmSubscriberTenants, 2);

  // Legacy restored observations recorded before subscribers existed still project.
  const legacy = {
    ...observation,
    alarmSubscribers: undefined,
    alarmSubscriberQuotas: undefined,
  } as unknown as WorkbenchExtensionObservation;
  assert.deepEqual(sliceExtensionAlarmSubscribers(legacy, 10), []);
  assert.deepEqual(sliceExtensionAlarmSubscriberQuotas(legacy, 10), []);
  const legacySummary = summarizeExtensionObservation(legacy);
  assert.equal(legacySummary.alarmSubscribers, 0);
  assert.equal(legacySummary.leasedAlarmSubscribers, 0);
  assert.equal(legacySummary.alarmSubscriberTenants, 0);
  const legacyOverview = extensionObservationOverview(legacy, 10);
  assert.deepEqual(legacyOverview.alarmSubscribers, []);
  assert.deepEqual(legacyOverview.alarmSubscriberQuotas, []);

  const base = extensionObservationStreamSnapshot(observation, 10);
  const leased: WorkbenchExtensionObservation = {
    ...observation,
    alarmSubscribers: observation.alarmSubscribers.map((subscriber, index) =>
      index === 1
        ? { ...subscriber, lease: { owner: 'worker-c', expiresAt: 700 }, leaseEpoch: 1 }
        : subscriber,
    ),
    alarmSubscriberQuotas: observation.alarmSubscriberQuotas.map((quota, index) =>
      index === 0 ? { ...quota, eventsUsed: 13 } : quota,
    ),
  };
  const delta = extensionObservationDelta(base, extensionObservationStreamSnapshot(leased, 10));
  assert.ok(delta !== null);
  assert.deepEqual([...delta.changed], ['summary', 'alarmSubscribers', 'alarmSubscriberQuotas']);
  assert.deepEqual(Object.keys(delta.patch), [
    'summary',
    'alarmSubscribers',
    'alarmSubscriberQuotas',
  ]);
  assert.equal((delta.patch.summary as { leasedAlarmSubscribers: number }).leasedAlarmSubscribers, 3);
  assert.deepEqual({ ...base.overview, ...delta.patch }, extensionObservationOverview(leased, 10));
});

function alarmEventSource(): {
  source: WorkbenchExtensionAlarmEventSource;
  emit(event: WorkbenchExtensionAlarmEvent): void;
  active(): number;
} {
  const listeners = new Set<(event: WorkbenchExtensionAlarmEvent) => void>();
  return {
    source: {
      subscribe(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    emit(event) {
      for (const listener of [...listeners]) listener(event);
    },
    active: () => listeners.size,
  };
}

const DELIVERED_ALARM: WorkbenchExtensionAlarmEvent = {
  seq: 1,
  type: 'alarm.delivered',
  at: 31,
  approvalId: 'appr-2',
  kind: 'near-due',
  deadlineAt: 40,
};

test('projectExtensionAlarmEvent validates closed alarm event fields', () => {
  assert.deepEqual(WORKBENCH_EXTENSION_ALARM_EVENT_TYPES, [
    'alarm.enqueued',
    'alarm.delivered',
    'alarm.failed',
    'alarm.dead',
    'alarm.cancelled',
    'alarm.acknowledged',
    'alarm.snoozed',
  ]);
  const minimal = projectExtensionAlarmEvent(DELIVERED_ALARM);
  assert.deepEqual(minimal, DELIVERED_ALARM);
  const full: WorkbenchExtensionAlarmEvent = {
    seq: 7,
    type: 'alarm.snoozed',
    at: 10,
    approvalId: 'appr-1',
    kind: 'expired',
    deadlineAt: 9,
    attempts: 2,
    retryAt: 12,
    snoozedUntil: 30,
    actor: 'ops',
  };
  assert.deepEqual(projectExtensionAlarmEvent(full), full);
  const invalid: unknown[] = [
    null,
    { ...DELIVERED_ALARM, seq: 0 },
    { ...DELIVERED_ALARM, seq: 1.5 },
    { ...DELIVERED_ALARM, type: 'alarm.unknown' },
    { ...DELIVERED_ALARM, kind: 'overdue' },
    { ...DELIVERED_ALARM, approvalId: '' },
    { ...DELIVERED_ALARM, at: -1 },
    { ...DELIVERED_ALARM, deadlineAt: 'later' },
    { ...DELIVERED_ALARM, attempts: -1 },
    { ...DELIVERED_ALARM, retryAt: 0.5 },
    { ...DELIVERED_ALARM, snoozedUntil: null },
    { ...DELIVERED_ALARM, actor: '' },
  ];
  for (const input of invalid) {
    assert.throws(
      () => projectExtensionAlarmEvent(input as WorkbenchExtensionAlarmEvent),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VIEW_BAD_INPUT',
    );
  }
});

test('Workbench extension stream forwards pushed alarm events and refreshes the observation', () => {
  let observation: WorkbenchExtensionObservation | null = sampleObservation();
  const alarms = alarmEventSource();
  const captured = captureRoutes(() => observation, undefined, undefined, undefined, alarms.source);
  try {
    const stream = findRoute(captured.routes, 'GET', '/workbench/extensions/stream');
    const reply = replyOf(
      stream.handler(
        {},
        context('/workbench/extensions/stream?delta=true&intervalMs=50&timeoutMs=400&maxEvents=10'),
      ),
    );
    const recorder = streamRecorder();
    reply.stream!(recorder);
    assert.equal(alarms.active(), 1);
    assert.equal(framesOf(recorder).length, 1);
    assert.equal(framesOf(recorder)[0]?.event, 'snapshot');

    // A pushed event that leaves the observation untouched reaches the client
    // as an alarm frame without spending a snapshot or delta.
    alarms.emit(DELIVERED_ALARM);
    let frames = framesOf(recorder);
    assert.equal(frames.length, 2);
    assert.equal(frames[1]?.event, 'alarm');
    assert.equal(frames[1]?.id, 'alarm-1');
    assert.deepEqual(JSON.parse(frames[1]!.data), DELIVERED_ALARM);

    // A pushed event that changes the observation emits the alarm frame first
    // and then the field delta it triggered.
    observation = {
      ...observation,
      alarmMetrics: {
        acknowledgements: 3,
        snoozes: 1,
        actors: [
          { actor: 'alice', acknowledgements: 1, snoozes: 1, total: 2 },
          { actor: 'bob', acknowledgements: 1, snoozes: 0, total: 1 },
          { actor: null, acknowledgements: 1, snoozes: 0, total: 1 },
        ],
      },
      alarmActivity: [
        ...observation.alarmActivity,
        {
          sequence: 4,
          activity: 'acknowledged',
          kind: 'near-due',
          approvalId: 'appr-2',
          slotId: 'ai',
          deadlineAt: 40,
          at: 31,
          actor: 'bob',
          snoozedUntil: null,
        },
      ],
    };
    const acknowledged: WorkbenchExtensionAlarmEvent = {
      seq: 2,
      type: 'alarm.acknowledged',
      at: 31,
      approvalId: 'appr-2',
      kind: 'near-due',
      deadlineAt: 40,
      actor: 'bob',
    };
    alarms.emit(acknowledged);
    frames = framesOf(recorder);
    assert.equal(frames.length, 4);
    assert.equal(frames[2]?.event, 'alarm');
    assert.equal(frames[2]?.id, 'alarm-2');
    assert.deepEqual(JSON.parse(frames[2]!.data), acknowledged);
    assert.equal(frames[3]?.event, 'delta');
    const delta = JSON.parse(frames[3]!.data) as WorkbenchExtensionStreamDelta;
    assert.deepEqual([...delta.changed], ['summary', 'alarmMetrics', 'alarmActivity']);
    assert.equal(frames[3]?.id, delta.digest);

    recorder.emitClose();
    assert.equal(alarms.active(), 0);
    alarms.emit({ ...DELIVERED_ALARM, seq: 3 });
    assert.equal(framesOf(recorder).length, 4);
  } finally {
    captured.cleanup();
  }
});

test('Workbench extension stream pushes full snapshots and respects the frame budget', () => {
  let observation: WorkbenchExtensionObservation | null = sampleObservation();
  const alarms = alarmEventSource();
  const captured = captureRoutes(() => observation, undefined, undefined, undefined, alarms.source);
  try {
    const stream = findRoute(captured.routes, 'GET', '/workbench/extensions/stream');
    const reply = replyOf(
      stream.handler({}, context('/workbench/extensions/stream?intervalMs=50&timeoutMs=400&maxEvents=10')),
    );
    const recorder = streamRecorder();
    reply.stream!(recorder);
    observation = {
      ...observation,
      alarmActivity: observation.alarmActivity.slice(0, 1),
    };
    alarms.emit({ ...DELIVERED_ALARM, seq: 2 });
    const frames = framesOf(recorder);
    assert.equal(frames.length, 3);
    assert.equal(frames[1]?.event, 'alarm');
    assert.equal(frames[2]?.event, 'snapshot');
    assert.equal(JSON.parse(frames[2]!.data).overview.alarmActivity.length, 1);
    recorder.emitClose();

    // The frame budget may end right after an alarm frame, before the refresh.
    observation = sampleObservation();
    const budget = replyOf(
      stream.handler({}, context('/workbench/extensions/stream?delta=true&intervalMs=50&timeoutMs=400&maxEvents=2')),
    );
    const budgetRecorder = streamRecorder();
    budget.stream!(budgetRecorder);
    assert.equal(alarms.active(), 1);
    alarms.emit({ ...DELIVERED_ALARM, seq: 3 });
    const budgetFrames = framesOf(budgetRecorder);
    assert.equal(budgetFrames.length, 3);
    assert.equal(budgetFrames[1]?.event, 'alarm');
    assert.equal(budgetFrames[2]?.event, 'closed');
    assert.deepEqual(JSON.parse(budgetFrames[2]!.data), { reason: 'max_events' });
    assert.equal(alarms.active(), 0);

    // The frame budget may also end on the delta that follows the alarm frame.
    const capped = replyOf(
      stream.handler({}, context('/workbench/extensions/stream?delta=true&intervalMs=50&timeoutMs=400&maxEvents=3')),
    );
    const cappedRecorder = streamRecorder();
    capped.stream!(cappedRecorder);
    observation = {
      ...observation,
      alarmActivity: observation.alarmActivity.slice(0, 1),
    };
    alarms.emit({ ...DELIVERED_ALARM, seq: 4 });
    const cappedFrames = framesOf(cappedRecorder);
    assert.equal(cappedFrames.length, 4);
    assert.equal(cappedFrames[1]?.event, 'alarm');
    assert.equal(cappedFrames[2]?.event, 'delta');
    assert.deepEqual(JSON.parse(cappedFrames[3]!.data), { reason: 'max_events' });
    assert.equal(alarms.active(), 0);
  } finally {
    captured.cleanup();
  }
});

test('Workbench extension stream closes on alarm push errors and detaches defensively', () => {
  let observation: WorkbenchExtensionObservation | null = sampleObservation();
  const alarms = alarmEventSource();
  let failObservation = false;
  const captured = captureRoutes(
    () => {
      if (failObservation) throw new Error('observation unavailable');
      return observation;
    },
    undefined,
    undefined,
    undefined,
    alarms.source,
  );
  try {
    const stream = findRoute(captured.routes, 'GET', '/workbench/extensions/stream');

    // A malformed pushed event ends the stream with `source_error`.
    const malformedReply = replyOf(
      stream.handler({}, context('/workbench/extensions/stream?delta=true&intervalMs=50&timeoutMs=400&maxEvents=10')),
    );
    const malformedRecorder = streamRecorder();
    malformedReply.stream!(malformedRecorder);
    alarms.emit({ ...DELIVERED_ALARM, seq: 0 });
    let frames = framesOf(malformedRecorder);
    assert.equal(frames.length, 2);
    assert.equal(frames[1]?.event, 'closed');
    assert.deepEqual(JSON.parse(frames[1]!.data), { reason: 'source_error' });
    assert.equal(alarms.active(), 0);

    // An observation source failure while refreshing after a push also ends the stream.
    const brokenReply = replyOf(
      stream.handler({}, context('/workbench/extensions/stream?delta=true&intervalMs=50&timeoutMs=400&maxEvents=10')),
    );
    const brokenRecorder = streamRecorder();
    brokenReply.stream!(brokenRecorder);
    failObservation = true;
    alarms.emit(DELIVERED_ALARM);
    frames = framesOf(brokenRecorder);
    assert.equal(frames.length, 3);
    assert.equal(frames[1]?.event, 'alarm');
    assert.equal(frames[2]?.event, 'closed');
    assert.deepEqual(JSON.parse(frames[2]!.data), { reason: 'source_error' });
    assert.equal(alarms.active(), 0);
    failObservation = false;

    // A host subscribe that throws closes the stream after the first frame.
    const throwingSubscribe = captureRoutes(() => observation, undefined, undefined, undefined, {
      subscribe() {
        throw new Error('subscribe unavailable');
      },
    });
    try {
      const subscribeStream = findRoute(throwingSubscribe.routes, 'GET', '/workbench/extensions/stream');
      const subscribeReply = replyOf(
        subscribeStream.handler({}, context('/workbench/extensions/stream?delta=true&intervalMs=50&timeoutMs=400&maxEvents=10')),
      );
      const subscribeRecorder = streamRecorder();
      subscribeReply.stream!(subscribeRecorder);
      const subscribeFrames = framesOf(subscribeRecorder);
      assert.equal(subscribeFrames[0]?.event, 'snapshot');
      assert.equal(subscribeFrames[1]?.event, 'closed');
      assert.deepEqual(JSON.parse(subscribeFrames[1]!.data), { reason: 'source_error' });
    } finally {
      throwingSubscribe.cleanup();
    }

    // A detach that throws must not disturb stream shutdown.
    const throwingDetach = captureRoutes(() => observation, undefined, undefined, undefined, {
      subscribe() {
        return () => {
          throw new Error('detach unavailable');
        };
      },
    });
    try {
      const detachStream = findRoute(throwingDetach.routes, 'GET', '/workbench/extensions/stream');
      const detachReply = replyOf(
        detachStream.handler({}, context('/workbench/extensions/stream?delta=true&intervalMs=50&timeoutMs=400&maxEvents=10')),
      );
      const detachRecorder = streamRecorder();
      detachReply.stream!(detachRecorder);
      detachRecorder.emitClose();
      assert.equal(framesOf(detachRecorder).length, 1);
    } finally {
      throwingDetach.cleanup();
    }

    // A host source whose detach leaves the listener attached still stops
    // delivering once the stream closed.
    const leakyListeners: ((event: WorkbenchExtensionAlarmEvent) => void)[] = [];
    const leaky = captureRoutes(() => observation, undefined, undefined, undefined, {
      subscribe(listener) {
        leakyListeners.push(listener);
        return () => {};
      },
    });
    try {
      const leakyStream = findRoute(leaky.routes, 'GET', '/workbench/extensions/stream');
      const leakyReply = replyOf(
        leakyStream.handler({}, context('/workbench/extensions/stream?delta=true&intervalMs=50&timeoutMs=400&maxEvents=10')),
      );
      const leakyRecorder = streamRecorder();
      leakyReply.stream!(leakyRecorder);
      assert.equal(framesOf(leakyRecorder).length, 1);
      leakyRecorder.emitClose();
      for (const listener of leakyListeners) listener({ ...DELIVERED_ALARM, seq: 5 });
      assert.equal(framesOf(leakyRecorder).length, 1);
    } finally {
      leaky.cleanup();
    }
  } finally {
    captured.cleanup();
  }
});

test('extension alarm replay log assigns monotonic ids and evicts oldest frames', () => {
  for (const invalid of [0, MAX_EXTENSION_ALARM_REPLAY_CAPACITY + 1, 1.5, '32']) {
    assert.throws(
      () => new ExtensionAlarmReplayLog(invalid as number),
      (error: unknown) =>
        error instanceof NovaError &&
        error.code === 'E_VIEW_BAD_INPUT' &&
        (error.detail ?? '').includes(
          `extension alarm replay capacity must be an integer between 1 and ${MAX_EXTENSION_ALARM_REPLAY_CAPACITY}`,
        ),
    );
  }
  assert.equal(DEFAULT_EXTENSION_ALARM_REPLAY_CAPACITY, 32);
  assert.equal(formatExtensionAlarmEventId(1), 'alarm-1');
  assert.equal(formatExtensionAlarmEventId(42), 'alarm-42');
  for (const invalid of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => formatExtensionAlarmEventId(invalid),
      (error: unknown) => error instanceof NovaError && error.code === 'E_VIEW_BAD_INPUT',
    );
  }
  assert.equal(isExtensionAlarmEventId('alarm-1'), true);
  for (const invalid of ['alarm-0', 'alarm-01', 'alarm-', 'alarm-x', 'ALARM-1', '0'.repeat(64), '']) {
    assert.equal(isExtensionAlarmEventId(invalid), false);
  }
  assert.equal(parseExtensionAlarmEventId('alarm-7'), 7);
  for (const invalid of ['alarm-0', 'alarm-9007199254740992', '0'.repeat(64)]) {
    assert.equal(parseExtensionAlarmEventId(invalid), null);
  }

  const empty = new ExtensionAlarmReplayLog();
  assert.equal(empty.capacity, DEFAULT_EXTENSION_ALARM_REPLAY_CAPACITY);
  assert.equal(empty.size, 0);
  assert.equal(empty.latestSequence, 0);
  assert.equal(empty.since(1), null);

  const log = new ExtensionAlarmReplayLog(2);
  const first = log.push({ ...DELIVERED_ALARM, seq: 1 });
  assert.equal(first.sequence, 1);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(log.size, 1);
  assert.equal(log.latestSequence, 1);
  assert.deepEqual(log.since(1), []);
  assert.equal(log.since(0), null);
  assert.equal(log.since(2), null);
  const second = log.push({ ...DELIVERED_ALARM, seq: 2 });
  assert.equal(second.sequence, 2);
  assert.deepEqual(
    log.since(1)?.map((record) => record.sequence),
    [2],
  );
  const third = log.push({ ...DELIVERED_ALARM, seq: 3 });
  assert.equal(third.sequence, 3);
  assert.equal(log.size, 2);
  assert.equal(log.latestSequence, 3);
  assert.deepEqual(
    log.since(1)?.map((record) => record.sequence),
    [2, 3],
  );
  assert.deepEqual(
    log.since(2)?.map((record) => record.sequence),
    [3],
  );
  assert.deepEqual(log.since(3), []);
  assert.equal(log.since(4), null);
  const fourth = log.push({ ...DELIVERED_ALARM, seq: 4 });
  assert.equal(fourth.sequence, 4);
  assert.equal(log.size, 2);
  assert.equal(log.since(1), null);
  assert.deepEqual(
    log.since(2)?.map((record) => record.sequence),
    [3, 4],
  );
  assert.deepEqual(
    log.since(3)?.map((record) => record.sequence),
    [4],
  );

  const single = new ExtensionAlarmReplayLog(1);
  single.push({ ...DELIVERED_ALARM, seq: 1 });
  assert.deepEqual(single.since(1), []);
  single.push({ ...DELIVERED_ALARM, seq: 2 });
  assert.deepEqual(
    single.since(1)?.map((record) => record.sequence),
    [2],
  );
  single.push({ ...DELIVERED_ALARM, seq: 3 });
  assert.equal(single.since(1), null);
  assert.deepEqual(
    single.since(2)?.map((record) => record.sequence),
    [3],
  );
});

test('extension replay logs export and restore validated windows', () => {
  const alarms = new ExtensionAlarmReplayLog(2);
  alarms.push({ ...DELIVERED_ALARM, seq: 1 });
  alarms.push({ ...DELIVERED_ALARM, seq: 2 });
  alarms.push({ ...DELIVERED_ALARM, seq: 3 });
  const alarmState = alarms.exportState();
  assert.equal(alarmState.latestSequence, 3);
  assert.deepEqual(
    alarmState.records.map((record) => record.sequence),
    [2, 3],
  );

  const restoredAlarms = new ExtensionAlarmReplayLog(2);
  restoredAlarms.restore({
    latestSequence: Number.NaN,
    records: [
      { sequence: 0, event: DELIVERED_ALARM },
      { sequence: 1.5, event: DELIVERED_ALARM },
      { sequence: Number.MAX_SAFE_INTEGER + 1, event: DELIVERED_ALARM },
      { sequence: 1, event: { ...DELIVERED_ALARM, type: 'alarm.bogus' as never } },
      { sequence: 1, event: DELIVERED_ALARM },
      { sequence: 1, event: DELIVERED_ALARM },
      { sequence: 2, event: { ...DELIVERED_ALARM, seq: 2 } },
      { sequence: 3, event: { ...DELIVERED_ALARM, seq: 3 } },
    ],
  });
  assert.equal(restoredAlarms.latestSequence, 3);
  assert.deepEqual(
    restoredAlarms.exportState().records.map((record) => record.sequence),
    [2, 3],
  );
  assert.deepEqual(
    restoredAlarms.since(1)?.map((record) => record.sequence),
    [2, 3],
  );
  assert.deepEqual(restoredAlarms.since(3), []);

  restoredAlarms.restore({
    latestSequence: 5,
    records: [{ sequence: 1, event: DELIVERED_ALARM }],
  });
  assert.equal(restoredAlarms.latestSequence, 5);
  assert.deepEqual(restoredAlarms.since(5), []);
  assert.equal(restoredAlarms.since(6), null);

  restoredAlarms.restore({
    latestSequence: 1,
    records: [{ sequence: 4, event: { ...DELIVERED_ALARM, seq: 4 } }],
  });
  assert.equal(restoredAlarms.latestSequence, 4);

  const obsLog = new ExtensionObservationReplayLog(2);
  const obsA = sampleObservation();
  const obsB = { ...sampleObservation(), nodeId: 'node-b' };
  const obsC = { ...sampleObservation(), nodeId: 'node-c' };
  const digestA = obsLog.record(obsA);
  const digestB = obsLog.record(obsB);
  const digestC = obsLog.record(obsC);
  assert.deepEqual(
    obsLog.exportState().records.map((record) => record.digest),
    [digestB, digestC],
  );

  const restoredObs = new ExtensionObservationReplayLog(2);
  restoredObs.restore({
    records: [
      { digest: 'xyz', observation: obsA },
      { digest: 7 as never, observation: obsA },
      { digest: digestA, observation: 'bad' as never },
      { digest: digestA, observation: null },
      { digest: digestA, observation: obsA },
      { digest: digestA, observation: obsA },
      { digest: digestB, observation: obsB },
      { digest: digestC, observation: obsC },
    ],
  });
  assert.deepEqual(
    restoredObs.exportState().records.map((record) => record.digest),
    [digestB, digestC],
  );
  assert.deepEqual(
    restoredObs.since(digestB)?.map((record) => record.digest),
    [digestB, digestC],
  );

  const nullDigest = extensionObservationDigest(null);
  restoredObs.restore({ records: [{ digest: nullDigest, observation: null }] });
  assert.deepEqual(restoredObs.exportState().records, [{ digest: nullDigest, observation: null }]);
});

test('ExtensionReplayStore reads defensively and saves atomically with deduplication', () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-replay-store-'));
  try {
    const target = join(dir, EXTENSION_REPLAY_STORE_FILENAME);
    assert.equal(new ExtensionReplayStore(target).load(), null);

    writeFileSync(target, 'not json');
    assert.equal(new ExtensionReplayStore(target).load(), null);
    writeFileSync(target, '[]');
    assert.equal(new ExtensionReplayStore(target).load(), null);
    writeFileSync(target, JSON.stringify({ schema: EXTENSION_REPLAY_STORE_SCHEMA + 1 }));
    assert.equal(new ExtensionReplayStore(target).load(), null);

    writeFileSync(
      target,
      JSON.stringify({ schema: EXTENSION_REPLAY_STORE_SCHEMA, alarms: 'bad', observations: 7 }),
    );
    assert.deepEqual(new ExtensionReplayStore(target).load(), {
      alarms: { latestSequence: 0, records: [] },
      observations: { records: [] },
    });

    writeFileSync(
      target,
      JSON.stringify({
        schema: EXTENSION_REPLAY_STORE_SCHEMA,
        alarms: { latestSequence: 4, records: 'bad' },
        observations: { records: 'bad' },
      }),
    );
    assert.deepEqual(new ExtensionReplayStore(target).load(), {
      alarms: { latestSequence: 4, records: [] },
      observations: { records: [] },
    });

    writeFileSync(
      target,
      JSON.stringify({
        schema: EXTENSION_REPLAY_STORE_SCHEMA,
        alarms: { latestSequence: 'bad', records: [] },
        observations: { records: [] },
      }),
    );
    assert.deepEqual(new ExtensionReplayStore(target).load(), {
      alarms: { latestSequence: 0, records: [] },
      observations: { records: [] },
    });

    writeFileSync(
      target,
      JSON.stringify({
        schema: EXTENSION_REPLAY_STORE_SCHEMA,
        alarms: { latestSequence: 2, records: [null, 5, { sequence: 1, event: DELIVERED_ALARM }] },
        observations: {
          records: [null, { digest: 'd' }, { digest: 'e', observation: { nodeId: 'x' } }],
        },
      }),
    );
    assert.deepEqual(new ExtensionReplayStore(target).load(), {
      alarms: { latestSequence: 2, records: [{ sequence: 1, event: DELIVERED_ALARM }] },
      observations: {
        records: [
          { digest: 'd', observation: null },
          { digest: 'e', observation: { nodeId: 'x' } },
        ],
      },
    });

    const nested = join(dir, 'nested', EXTENSION_REPLAY_STORE_FILENAME);
    const store = new ExtensionReplayStore(nested);
    const firstState = {
      alarms: { latestSequence: 1, records: [{ sequence: 1, event: DELIVERED_ALARM }] },
      observations: { records: [] },
    };
    store.save(firstState);
    const written = readFileSync(nested, 'utf8');
    assert.equal(statSync(nested).mode & 0o777, 0o600);
    const parsed = JSON.parse(written);
    assert.equal(parsed.schema, EXTENSION_REPLAY_STORE_SCHEMA);
    assert.equal(typeof parsed.savedAt, 'number');
    assert.deepEqual(parsed.alarms, firstState.alarms);
    assert.deepEqual(parsed.observations, firstState.observations);

    writeFileSync(nested, 'corrupted');
    store.save(firstState);
    assert.equal(readFileSync(nested, 'utf8'), 'corrupted');
    store.save({
      alarms: { latestSequence: 2, records: [] },
      observations: { records: [] },
    });
    assert.equal(JSON.parse(readFileSync(nested, 'utf8')).alarms.latestSequence, 2);

    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'x');
    new ExtensionReplayStore(join(blocker, EXTENSION_REPLAY_STORE_FILENAME)).save(firstState);
    assert.equal(readFileSync(blocker, 'utf8'), 'x');

    const asDirectory = join(dir, 'as-directory');
    mkdirSync(asDirectory);
    new ExtensionReplayStore(asDirectory).save(firstState);
    assert.equal(statSync(asDirectory).isDirectory(), true);
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.endsWith('.tmp')),
      [],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Workbench gateway replays persisted alarm and observation windows after a restart', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'novadb-wb-replay-store-'));
  const alarms = alarmEventSource();
  let current = sampleObservation();
  const first = captureRoutes(() => current, undefined, undefined, undefined, alarms.source, dataDir);
  try {
    const stream = findRoute(first.routes, 'GET', '/workbench/extensions/stream');
    const digestA = extensionObservationDigest(current);
    const seedReply = replyOf(
      stream.handler(
        {},
        context(
          '/workbench/extensions/stream?delta=true&intervalMs=50&timeoutMs=3000&maxEvents=40&limit=1',
        ),
      ),
    );
    const seed = streamRecorder();
    seedReply.stream!(seed);
    alarms.emit({ ...DELIVERED_ALARM, seq: 1 });
    alarms.emit({ ...DELIVERED_ALARM, seq: 2, at: 32 });
    alarms.emit({ ...DELIVERED_ALARM, seq: 3, at: 33 });
    current = { ...sampleObservation(), nodeId: 'node-b' };
    const digestB = extensionObservationDigest(current);
    await waitFor(() => framesOf(seed).some((frame) => frame.event === 'delta'));
    assert.deepEqual(
      framesOf(seed).map((frame) => [frame.event, frame.id]),
      [
        ['snapshot', digestA],
        ['alarm', 'alarm-1'],
        ['alarm', 'alarm-2'],
        ['alarm', 'alarm-3'],
        ['delta', digestB],
      ],
    );
    seed.emitClose();
    assert.equal(alarms.active(), 0);

    const storeFile = join(dataDir, EXTENSION_REPLAY_STORE_FILENAME);
    const stored = JSON.parse(readFileSync(storeFile, 'utf8'));
    assert.equal(stored.schema, EXTENSION_REPLAY_STORE_SCHEMA);
    assert.equal(stored.alarms.latestSequence, 3);
    assert.deepEqual(
      stored.alarms.records.map((record: { sequence: number }) => record.sequence),
      [1, 2, 3],
    );
    assert.deepEqual(
      stored.observations.records.map((record: { digest: string }) => record.digest),
      [digestA, digestB],
    );
    assert.equal(statSync(storeFile).mode & 0o777, 0o600);

    const restarted = alarmEventSource();
    const second = captureRoutes(
      () => current,
      undefined,
      undefined,
      undefined,
      restarted.source,
      dataDir,
    );
    const stream2 = findRoute(second.routes, 'GET', '/workbench/extensions/stream');
    const alarmReply = replyOf(
      stream2.handler(
        {},
        context(
          '/workbench/extensions/stream?delta=true&intervalMs=50&timeoutMs=80&maxEvents=6&limit=1',
          { 'last-event-id': 'alarm-1' },
        ),
      ),
    );
    const replay = streamRecorder();
    alarmReply.stream!(replay);
    await waitFor(() => replay.ended);
    assert.deepEqual(
      framesOf(replay).map((frame) => [frame.event, frame.id]),
      [
        ['alarm', 'alarm-2'],
        ['alarm', 'alarm-3'],
        ['snapshot', digestB],
        ['closed', null],
      ],
    );
    replay.emitClose();

    const obsReply = replyOf(
      stream2.handler(
        {},
        context(
          '/workbench/extensions/stream?delta=true&intervalMs=50&timeoutMs=80&maxEvents=6&limit=1',
          { 'last-event-id': digestA },
        ),
      ),
    );
    const obs = streamRecorder();
    obsReply.stream!(obs);
    await waitFor(() => obs.ended);
    const obsFrames = framesOf(obs);
    assert.deepEqual(
      obsFrames.map((frame) => [frame.event, frame.id]),
      [
        ['delta', digestB],
        ['closed', null],
      ],
    );
    assert.equal(JSON.parse(obsFrames[0]!.data).from, digestA);
    assert.equal(JSON.parse(obsFrames[0]!.data).digest, digestB);
    obs.emitClose();

    const liveReply = replyOf(
      stream2.handler(
        {},
        context(
          '/workbench/extensions/stream?delta=true&intervalMs=50&timeoutMs=1500&maxEvents=6&limit=1',
        ),
      ),
    );
    const live = streamRecorder();
    liveReply.stream!(live);
    restarted.emit({ ...DELIVERED_ALARM, seq: 4, at: 34 });
    assert.deepEqual(
      framesOf(live).map((frame) => [frame.event, frame.id]),
      [
        ['snapshot', digestB],
        ['alarm', 'alarm-4'],
      ],
    );
    live.emitClose();
    assert.equal(restarted.active(), 0);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Workbench extension stream replays retained alarm frames after Last-Event-ID', async () => {
  const observation = sampleObservation();
  const alarms = alarmEventSource();
  const captured = captureRoutes(() => observation, undefined, undefined, undefined, alarms.source);
  try {
    const stream = findRoute(captured.routes, 'GET', '/workbench/extensions/stream');
    const digest = extensionObservationDigest(observation);
    const seedReply = replyOf(
      stream.handler(
        {},
        context(
          '/workbench/extensions/stream?delta=true&intervalMs=500&timeoutMs=3000&maxEvents=40&limit=1',
        ),
      ),
    );
    const seed = streamRecorder();
    seedReply.stream!(seed);
    assert.deepEqual(
      framesOf(seed).map((frame) => [frame.event, frame.id]),
      [['snapshot', digest]],
    );

    alarms.emit(DELIVERED_ALARM);
    alarms.emit({ ...DELIVERED_ALARM, seq: 2, at: 32 });
    alarms.emit({ ...DELIVERED_ALARM, seq: 3, at: 33 });
    const seedFrames = framesOf(seed);
    assert.deepEqual(
      seedFrames.map((frame) => [frame.event, frame.id]),
      [
        ['snapshot', digest],
        ['alarm', 'alarm-1'],
        ['alarm', 'alarm-2'],
        ['alarm', 'alarm-3'],
      ],
    );
    assert.deepEqual(
      seedFrames.slice(1).map((frame) => JSON.parse(frame.data).seq),
      [1, 2, 3],
    );
    seed.emitClose();

    for (const marker of [
      'alarm-0',
      'alarm-01',
      'alarm-',
      'alarm-x',
      'ALARM-1',
      'alarm-9007199254740992',
    ]) {
      expectViewError(
        () =>
          stream.handler(
            {},
            context('/workbench/extensions/stream', { 'last-event-id': marker }),
          ),
        'E_RESUME_UNAVAILABLE',
        'resume marker',
      );
    }

    const replayReply = replyOf(
      stream.handler(
        {},
        context(
          '/workbench/extensions/stream?delta=true&intervalMs=500&timeoutMs=80&maxEvents=6&limit=1',
          { 'last-event-id': 'alarm-1' },
        ),
      ),
    );
    const replay = streamRecorder();
    replayReply.stream!(replay);
    await waitFor(() => replay.ended);
    const replayFrames = framesOf(replay);
    assert.deepEqual(
      replayFrames.map((frame) => [frame.event, frame.id]),
      [
        ['alarm', 'alarm-2'],
        ['alarm', 'alarm-3'],
        ['snapshot', digest],
        ['closed', null],
      ],
    );
    assert.equal(JSON.parse(replayFrames[2]!.data).digest, digest);
    assert.deepEqual(JSON.parse(replayFrames[3]!.data), { reason: 'timeout' });
    replay.emitClose();

    // Resume from the newest retained alarm: no alarms are replayed, the stream
    // still re-syncs the observation baseline with a snapshot.
    const latestReply = replyOf(
      stream.handler(
        {},
        context('/workbench/extensions/stream?delta=true&maxEvents=1&timeoutMs=2000&limit=1', {
          'last-event-id': 'alarm-3',
        }),
      ),
    );
    const latest = streamRecorder();
    latestReply.stream!(latest);
    assert.deepEqual(
      framesOf(latest).map((frame) => [frame.event, frame.id]),
      [
        ['snapshot', digest],
        ['closed', null],
      ],
    );
    assert.deepEqual(JSON.parse(framesOf(latest)[1]!.data), { reason: 'max_events' });
    latest.emitClose();

    // Unknown but well-formed markers fall back to a snapshot alone.
    const futureReply = replyOf(
      stream.handler(
        {},
        context('/workbench/extensions/stream?delta=true&maxEvents=1&timeoutMs=2000&limit=1', {
          'last-event-id': 'alarm-99',
        }),
      ),
    );
    const future = streamRecorder();
    futureReply.stream!(future);
    assert.deepEqual(
      framesOf(future).map((frame) => [frame.event, frame.id]),
      [
        ['snapshot', digest],
        ['closed', null],
      ],
    );
    assert.deepEqual(JSON.parse(framesOf(future)[1]!.data), { reason: 'max_events' });
    future.emitClose();

    // Replay frames spend the frame budget before the snapshot.
    const budgetReply = replyOf(
      stream.handler(
        {},
        context('/workbench/extensions/stream?delta=true&maxEvents=1&timeoutMs=2000&limit=1', {
          'last-event-id': 'alarm-1',
        }),
      ),
    );
    const budget = streamRecorder();
    budgetReply.stream!(budget);
    const budgetFrames = framesOf(budget);
    assert.deepEqual(
      budgetFrames.map((frame) => [frame.event, frame.id]),
      [
        ['alarm', 'alarm-2'],
        ['closed', null],
      ],
    );
    assert.deepEqual(JSON.parse(budgetFrames[1]!.data), { reason: 'max_events' });
    assert.equal(alarms.active(), 0);
    budget.emitClose();

    // Live pushes continue after the replayed prefix.
    const liveReply = replyOf(
      stream.handler(
        {},
        context(
          '/workbench/extensions/stream?delta=true&intervalMs=500&timeoutMs=2000&maxEvents=6&limit=1',
          { 'last-event-id': 'alarm-1' },
        ),
      ),
    );
    const live = streamRecorder();
    liveReply.stream!(live);
    assert.equal(framesOf(live).length, 3);
    alarms.emit({ ...DELIVERED_ALARM, seq: 4, at: 34 });
    const liveFrames = framesOf(live);
    assert.equal(liveFrames.length, 4);
    assert.equal(liveFrames[3]?.event, 'alarm');
    assert.equal(liveFrames[3]?.id, 'alarm-4');
    assert.equal(JSON.parse(liveFrames[3]!.data).seq, 4);
    live.emitClose();
    assert.equal(alarms.active(), 0);
  } finally {
    captured.cleanup();
  }
});

test('Workbench extension stream drops evicted alarm resume markers to a snapshot', async () => {
  const observation = sampleObservation();
  const alarms = alarmEventSource();
  const captured = captureRoutes(() => observation, undefined, undefined, undefined, alarms.source);
  try {
    const stream = findRoute(captured.routes, 'GET', '/workbench/extensions/stream');
    const digest = extensionObservationDigest(observation);
    const seedReply = replyOf(
      stream.handler(
        {},
        context(
          '/workbench/extensions/stream?delta=true&intervalMs=500&timeoutMs=3000&maxEvents=60&limit=1',
        ),
      ),
    );
    const seed = streamRecorder();
    seedReply.stream!(seed);
    for (let index = 1; index <= DEFAULT_EXTENSION_ALARM_REPLAY_CAPACITY + 2; index += 1) {
      alarms.emit({ ...DELIVERED_ALARM, seq: index, at: 30 + index });
    }
    const seedFrames = framesOf(seed);
    assert.equal(seedFrames.length, DEFAULT_EXTENSION_ALARM_REPLAY_CAPACITY + 3);
    assert.equal(
      seedFrames[seedFrames.length - 1]?.id,
      `alarm-${DEFAULT_EXTENSION_ALARM_REPLAY_CAPACITY + 2}`,
    );
    seed.emitClose();

    // alarm-1 is two positions behind the oldest retained frame: alarm-2 was
    // evicted, so the gap cannot be replayed and the stream answers a snapshot.
    const gapReply = replyOf(
      stream.handler(
        {},
        context('/workbench/extensions/stream?delta=true&maxEvents=1&timeoutMs=2000&limit=1', {
          'last-event-id': 'alarm-1',
        }),
      ),
    );
    const gap = streamRecorder();
    gapReply.stream!(gap);
    assert.deepEqual(
      framesOf(gap).map((frame) => [frame.event, frame.id]),
      [
        ['snapshot', digest],
        ['closed', null],
      ],
    );
    assert.deepEqual(JSON.parse(framesOf(gap)[1]!.data), { reason: 'max_events' });
    gap.emitClose();

    // alarm-2 sits immediately before the oldest retained frame, so every
    // event after it is still retained and replays completely before the snapshot.
    const fullReply = replyOf(
      stream.handler(
        {},
        context(
          '/workbench/extensions/stream?delta=true&intervalMs=500&timeoutMs=40&maxEvents=100&limit=1',
          { 'last-event-id': 'alarm-2' },
        ),
      ),
    );
    const full = streamRecorder();
    fullReply.stream!(full);
    await waitFor(() => full.ended);
    const fullFrames = framesOf(full);
    assert.equal(fullFrames.length, DEFAULT_EXTENSION_ALARM_REPLAY_CAPACITY + 2);
    assert.equal(fullFrames[0]?.event, 'alarm');
    assert.equal(fullFrames[0]?.id, 'alarm-3');
    assert.equal(
      fullFrames[DEFAULT_EXTENSION_ALARM_REPLAY_CAPACITY - 1]?.id,
      `alarm-${DEFAULT_EXTENSION_ALARM_REPLAY_CAPACITY + 2}`,
    );
    assert.equal(fullFrames[DEFAULT_EXTENSION_ALARM_REPLAY_CAPACITY]?.event, 'snapshot');
    assert.equal(fullFrames[DEFAULT_EXTENSION_ALARM_REPLAY_CAPACITY + 1]?.event, 'closed');
    assert.deepEqual(JSON.parse(fullFrames[DEFAULT_EXTENSION_ALARM_REPLAY_CAPACITY + 1]!.data), {
      reason: 'timeout',
    });
    full.emitClose();
  } finally {
    captured.cleanup();
  }
});

test('pageExtensionAlarmActivity filters, paginates and validates cursor bounds', () => {
  const observation = sampleObservation();
  assert.equal(WORKBENCH_EXTENSION_ALARM_ACTIVITY_ACTIONS.length, 2);
  assert.equal(WORKBENCH_EXTENSION_ALARM_ACTIVITY_KINDS.length, 2);
  assert.deepEqual(
    filterExtensionAlarmActivity(observation, { activity: 'acknowledged' }).map((entry) => entry.sequence),
    [1, 3],
  );
  assert.deepEqual(
    filterExtensionAlarmActivity(observation, { kind: 'near-due' }).map((entry) => entry.sequence),
    [2, 3],
  );
  assert.deepEqual(
    filterExtensionAlarmActivity(observation, { slotId: 'monitor' }).map((entry) => entry.sequence),
    [3],
  );
  assert.deepEqual(
    filterExtensionAlarmActivity(observation, { approvalId: 'appr-1', actor: 'alice' }).map(
      (entry) => entry.sequence,
    ),
    [1, 2],
  );
  assert.deepEqual(
    filterExtensionAlarmActivity(observation, { window: { since: 25, until: 30 } }).map(
      (entry) => entry.sequence,
    ),
    [2, 3],
  );
  assert.deepEqual(filterExtensionAlarmActivity(null), []);
  assert.deepEqual(filterExtensionAlarmActivity(observation, { actor: 'nobody' }), []);

  const all = pageExtensionAlarmActivity(observation, { limit: 10 });
  assert.deepEqual(all.activity.map((entry) => entry.sequence), [1, 2, 3]);
  assert.deepEqual(all, {
    activity: observation.alarmActivity,
    limit: 10,
    total: 3,
    before: null,
    after: null,
    hasOlder: false,
    hasNewer: false,
    olderCursor: null,
    newerCursor: null,
  });

  const newest = pageExtensionAlarmActivity(observation, { limit: 1 });
  assert.deepEqual(newest.activity.map((entry) => entry.sequence), [3]);
  assert.equal(newest.total, 3);
  assert.equal(newest.hasOlder, true);
  assert.equal(newest.hasNewer, false);
  assert.equal(newest.olderCursor, 3);
  assert.equal(newest.newerCursor, null);

  const older = pageExtensionAlarmActivity(observation, { limit: 1, before: 3 });
  assert.deepEqual(older.activity.map((entry) => entry.sequence), [2]);
  assert.equal(older.before, 3);
  assert.equal(older.hasOlder, true);
  assert.equal(older.hasNewer, true);
  assert.equal(older.olderCursor, 2);
  assert.equal(older.newerCursor, 2);

  const oldest = pageExtensionAlarmActivity(observation, { limit: 1, before: 2 });
  assert.deepEqual(oldest.activity.map((entry) => entry.sequence), [1]);
  assert.equal(oldest.hasOlder, false);
  assert.equal(oldest.hasNewer, true);
  assert.equal(oldest.olderCursor, null);
  assert.equal(oldest.newerCursor, 1);

  const forward = pageExtensionAlarmActivity(observation, { limit: 1, after: 1 });
  assert.deepEqual(forward.activity.map((entry) => entry.sequence), [2]);
  assert.equal(forward.after, 1);
  assert.equal(forward.hasOlder, true);
  assert.equal(forward.hasNewer, true);
  assert.equal(forward.olderCursor, 2);
  assert.equal(forward.newerCursor, 2);

  const bounded = pageExtensionAlarmActivity(observation, { limit: 5, after: 0, before: 3 });
  assert.deepEqual(bounded.activity.map((entry) => entry.sequence), [1, 2]);
  assert.equal(bounded.hasOlder, false);
  assert.equal(bounded.hasNewer, true);
  assert.equal(bounded.newerCursor, 2);

  const filtered = pageExtensionAlarmActivity(observation, {
    limit: 1,
    activity: 'acknowledged',
    kind: 'near-due',
  });
  assert.deepEqual(filtered.activity.map((entry) => entry.sequence), [3]);
  assert.equal(filtered.total, 1);
  assert.equal(filtered.hasOlder, false);

  const windowed = pageExtensionAlarmActivity(observation, {
    limit: 5,
    window: { since: 25, until: 25 },
  });
  assert.deepEqual(windowed.activity.map((entry) => entry.sequence), [2]);
  assert.equal(windowed.total, 1);

  const empty = pageExtensionAlarmActivity(null, { limit: 2 });
  assert.deepEqual(empty, {
    activity: [],
    limit: 2,
    total: 0,
    before: null,
    after: null,
    hasOlder: false,
    hasNewer: false,
    olderCursor: null,
    newerCursor: null,
  });

  for (const query of [
    { limit: 0 },
    { limit: MAX_EXTENSION_OBSERVATION_LIMIT + 1 },
    { limit: 1.5 },
    { limit: 2, before: 0 },
    { limit: 2, before: 1.5 },
    { limit: 2, after: -1 },
    { limit: 2, before: 2, after: 2 },
    { limit: 2, before: 1, after: 2 },
    { limit: 2, activity: 'dismissed' },
    { limit: 2, kind: 'imminent' },
    { limit: 2, slotId: '' },
    { limit: 2, approvalId: '' },
    { limit: 2, actor: '' },
  ]) {
    expectViewError(() => pageExtensionAlarmActivity(observation, query as never), 'E_VIEW_BAD_INPUT');
  }
});

test('renderWorkbenchExtensionAlarmActivityExport writes CSV and NDJSON', () => {
  const observation = sampleObservation();
  assert.equal(
    renderWorkbenchExtensionAlarmActivityExport(observation.alarmActivity, 'csv'),
    [
      'sequence,at,activity,kind,slotId,approvalId,deadlineAt,actor,snoozedUntil',
      '1,20,acknowledged,expired,ai,appr-1,110,alice,',
      '2,25,snoozed,near-due,ai,appr-1,110,alice,35',
      '3,30,acknowledged,near-due,monitor,appr-1,210,,',
      '',
    ].join('\n'),
  );
  assert.equal(
    renderWorkbenchExtensionAlarmActivityExport(observation.alarmActivity, 'ndjson'),
    `${observation.alarmActivity.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
  );
  assert.equal(renderWorkbenchExtensionAlarmActivityExport([], 'ndjson'), '');
  assert.equal(
    renderWorkbenchExtensionAlarmActivityExport([], 'csv'),
    'sequence,at,activity,kind,slotId,approvalId,deadlineAt,actor,snoozedUntil\n',
  );
  const special = [
    {
      ...observation.alarmActivity[0]!,
      sequence: 9,
      approvalId: 'a,b',
      actor: 'a"b',
    },
  ];
  assert.equal(
    renderWorkbenchExtensionAlarmActivityExport(special, 'csv').split('\n')[1],
    '9,20,acknowledged,expired,ai,"a,b",110,"a""b",',
  );
});

test('Workbench alarm activity routes page filters and export observation data', () => {
  const captured = captureRoutes(() => sampleObservation());
  try {
    const route = findRoute(captured.routes, 'GET', '/workbench/extensions/alarm-activity');
    const exportRoute = findRoute(
      captured.routes,
      'GET',
      '/workbench/extensions/alarm-activity/export',
    );
    const page = resultsOf(
      replyOf(
        route.handler(
          {},
          context('/workbench/extensions/alarm-activity?limit=1&activity=acknowledged'),
        ),
      ),
    );
    assert.equal(page['available'], true);
    assert.deepEqual(
      (page['activity'] as Array<Record<string, unknown>>).map((entry) => entry['sequence']),
      [3],
    );
    assert.deepEqual(page['page'], {
      limit: 1,
      total: 2,
      before: null,
      after: null,
      hasOlder: true,
      hasNewer: false,
      olderCursor: 3,
      newerCursor: null,
    });

    const older = resultsOf(
      replyOf(
        route.handler(
          {},
          context(
            '/workbench/extensions/alarm-activity?limit=1&activity=acknowledged&before=3',
          ),
        ),
      ),
    );
    assert.deepEqual(
      (older['activity'] as Array<Record<string, unknown>>).map((entry) => entry['sequence']),
      [1],
    );
    assert.equal((older['page'] as Record<string, unknown>)['hasOlder'], false);
    assert.equal((older['page'] as Record<string, unknown>)['hasNewer'], true);
    assert.equal((older['page'] as Record<string, unknown>)['newerCursor'], 1);

    const forward = resultsOf(
      replyOf(
        route.handler(
          {},
          context('/workbench/extensions/alarm-activity?after=1&slotId=ai'),
        ),
      ),
    );
    assert.deepEqual(
      (forward['activity'] as Array<Record<string, unknown>>).map((entry) => entry['sequence']),
      [2],
    );
    assert.equal((forward['page'] as Record<string, unknown>)['after'], 1);

    const filtered = resultsOf(
      replyOf(
        route.handler(
          {},
          context(
            '/workbench/extensions/alarm-activity?slotId=ai&actor=alice&since=25&until=30&approvalId=appr-1',
          ),
        ),
      ),
    );
    assert.deepEqual(
      (filtered['activity'] as Array<Record<string, unknown>>).map((entry) => entry['sequence']),
      [2],
    );
    assert.equal((filtered['page'] as Record<string, unknown>)['total'], 1);

    for (const query of [
      'limit=0',
      'limit=201',
      'limit=abc',
      'before=0',
      'after=-1',
      'before=2&after=2',
      'activity=dismissed',
      'kind=imminent',
      'slotId=',
      'approvalId=',
      'actor=',
      'since=30&until=20',
      'extra=1',
    ]) {
      const expectedCode = query === 'extra=1' ? 'E_VALIDATION_FAILED' : 'E_VIEW_BAD_INPUT';
      expectViewError(
        () => route.handler({}, context(`/workbench/extensions/alarm-activity?${query}`)),
        expectedCode,
      );
    }

    const csvReply = replyOf(
      exportRoute.handler(
        {},
        context('/workbench/extensions/alarm-activity/export?format=csv&activity=acknowledged'),
      ),
    );
    assert.equal(csvReply.status, 200);
    assert.equal(csvReply.raw?.contentType, 'text/csv; charset=utf-8');
    assert.equal(
      csvReply.raw?.headers?.['content-disposition'],
      'attachment; filename="extension-alarm-activity.csv"',
    );
    assert.deepEqual(csvReply.raw?.body.trimEnd().split('\n'), [
      'sequence,at,activity,kind,slotId,approvalId,deadlineAt,actor,snoozedUntil',
      '1,20,acknowledged,expired,ai,appr-1,110,alice,',
      '3,30,acknowledged,near-due,monitor,appr-1,210,,',
    ]);

    const ndjsonReply = replyOf(
      exportRoute.handler(
        {},
        context('/workbench/extensions/alarm-activity/export?format=ndjson&kind=near-due'),
      ),
    );
    assert.equal(ndjsonReply.raw?.contentType, 'application/x-ndjson; charset=utf-8');
    assert.equal(
      ndjsonReply.raw?.headers?.['content-disposition'],
      'attachment; filename="extension-alarm-activity.ndjson"',
    );
    const ndjsonLines = ndjsonReply.raw?.body.trimEnd().split('\n') ?? [];
    assert.deepEqual(
      ndjsonLines.map((line) => (JSON.parse(line) as Record<string, unknown>)['sequence']),
      [2, 3],
    );

    const defaultCsv = replyOf(
      exportRoute.handler({}, context('/workbench/extensions/alarm-activity/export')),
    );
    assert.equal(
      defaultCsv.raw?.contentType,
      'text/csv; charset=utf-8',
    );
    assert.equal(defaultCsv.raw?.body.trimEnd().split('\n').length, 4);

    for (const query of [
      'format=xml',
      'actor=',
      'kind=imminent',
      'since=30&until=20',
      'limit=1',
      'extra=1',
    ]) {
      const expectedCode = query === 'limit=1' || query === 'extra=1'
        ? 'E_VALIDATION_FAILED'
        : 'E_VIEW_BAD_INPUT';
      expectViewError(
        () => exportRoute.handler({}, context(`/workbench/extensions/alarm-activity/export?${query}`)),
        expectedCode,
      );
    }
  } finally {
    captured.cleanup();
  }

  const unconfigured = captureRoutes();
  try {
    const route = findRoute(unconfigured.routes, 'GET', '/workbench/extensions/alarm-activity');
    const page = resultsOf(replyOf(route.handler({}, context('/workbench/extensions/alarm-activity'))));
    assert.equal(page['available'], false);
    assert.deepEqual(page['activity'], []);
    assert.equal((page['page'] as Record<string, unknown>)['total'], 0);
    const exportRoute = findRoute(
      unconfigured.routes,
      'GET',
      '/workbench/extensions/alarm-activity/export',
    );
    const emptyNdjson = replyOf(
      exportRoute.handler({}, context('/workbench/extensions/alarm-activity/export?format=ndjson')),
    );
    assert.equal(emptyNdjson.raw?.body, '');
    const emptyCsv = replyOf(
      exportRoute.handler({}, context('/workbench/extensions/alarm-activity/export')),
    );
    assert.equal(
      emptyCsv.raw?.body,
      'sequence,at,activity,kind,slotId,approvalId,deadlineAt,actor,snoozedUntil\n',
    );
  } finally {
    unconfigured.cleanup();
  }
});

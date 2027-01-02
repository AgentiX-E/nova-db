const formEl = document.querySelector('#workbench-form');
const layoutFormEl = document.querySelector('#layout-form');
const viewFormEl = document.querySelector('#view-form');
const questionEl = document.querySelector('#question');
const queryEl = document.querySelector('#query');
const tablesEl = document.querySelector('#tables');
const tenantEl = document.querySelector('#tenant');
const overviewRefreshEl = document.querySelector('#overview-refresh');
const overviewStatusEl = document.querySelector('#overview-status');
const overviewErrorEl = document.querySelector('#overview-error');
const overviewCardsEl = document.querySelector('#overview-cards');
const overviewClusterRefreshEl = document.querySelector('#overview-cluster-refresh');
const overviewClusterStatusEl = document.querySelector('#overview-cluster-status');
const overviewClusterErrorEl = document.querySelector('#overview-cluster-error');
const overviewClusterCardsEl = document.querySelector('#overview-cluster-cards');
const overviewClusterNodesEl = document.querySelector('#overview-cluster-nodes');
const overviewHistoryRangeEl = document.querySelector('#overview-history-range');
const overviewHistoryStepEl = document.querySelector('#overview-history-step');
const overviewHistoryAggregateEl = document.querySelector('#overview-history-aggregate');
const overviewHistoryRefreshEl = document.querySelector('#overview-history-refresh');
const overviewHistoryOlderEl = document.querySelector('#overview-history-older');
const overviewHistoryResetZoomEl = document.querySelector('#overview-history-reset-zoom');
const overviewHistoryStatusEl = document.querySelector('#overview-history-status');
const overviewHistoryErrorEl = document.querySelector('#overview-history-error');
const overviewHistoryChartEl = document.querySelector('#overview-history-chart');
const overviewHistoryInspectorEl = document.querySelector('#overview-history-inspector');
const overviewHistoryRowsEl = document.querySelector('#overview-history-rows');
const overviewHistoryExportEl = document.querySelector('#overview-history-export');
const overviewHistoryDeleteEl = document.querySelector('#overview-history-delete');
const overviewHistoryRetentionStatusEl = document.querySelector(
  '#overview-history-retention-status',
);
const downloadApprovalRefreshEl = document.querySelector('#download-approval-refresh');
const downloadApprovalFilterEl = document.querySelector('#download-approval-filter');
const downloadApprovalRetryEl = document.querySelector('#download-approval-retry');
const downloadApprovalClearEl = document.querySelector('#download-approval-clear');
const downloadApprovalPendingEl = document.querySelector('#download-approval-pending');
const downloadApprovalStatusEl = document.querySelector('#download-approval-status');
const downloadApprovalErrorEl = document.querySelector('#download-approval-error');
const downloadApprovalRowsEl = document.querySelector('#download-approval-rows');
const downloadApprovalLedgerActionEl = document.querySelector('#download-approval-ledger-action');
const downloadApprovalLedgerRefreshEl = document.querySelector(
  '#download-approval-ledger-refresh',
);
const downloadApprovalLedgerExportEl = document.querySelector('#download-approval-ledger-export');
const downloadApprovalLedgerMoreEl = document.querySelector('#download-approval-ledger-more');
const downloadApprovalLedgerStatusEl = document.querySelector('#download-approval-ledger-status');
const downloadApprovalLedgerErrorEl = document.querySelector('#download-approval-ledger-error');
const downloadApprovalLedgerRowsEl = document.querySelector('#download-approval-ledger-rows');
const downloadApprovalNotificationsStateEl = document.querySelector(
  '#download-approval-notifications-state',
);
const downloadApprovalNotificationsEventEl = document.querySelector(
  '#download-approval-notifications-event',
);
const downloadApprovalNotificationsKindEl = document.querySelector(
  '#download-approval-notifications-kind',
);
const downloadApprovalNotificationsTargetEl = document.querySelector(
  '#download-approval-notifications-target',
);
const downloadApprovalNotificationsRefreshEl = document.querySelector(
  '#download-approval-notifications-refresh',
);
const downloadApprovalNotificationsMoreEl = document.querySelector(
  '#download-approval-notifications-more',
);
const downloadApprovalNotificationsStatusEl = document.querySelector(
  '#download-approval-notifications-status',
);
const downloadApprovalNotificationsErrorEl = document.querySelector(
  '#download-approval-notifications-error',
);
const downloadApprovalNotificationsRowsEl = document.querySelector(
  '#download-approval-notifications-rows',
);
const downloadApprovalNotificationsSearchEl = document.querySelector(
  '#download-approval-notifications-q',
);
const downloadApprovalNotificationsSearchButtonEl = document.querySelector(
  '#download-approval-notifications-search',
);
const downloadApprovalNotificationsReplayDeadEl = document.querySelector(
  '#download-approval-notifications-replay-dead',
);
const downloadApprovalNotificationsPurgeEl = document.querySelector(
  '#download-approval-notifications-purge',
);
const downloadApprovalNotificationSummaryBlockEl = document.querySelector(
  '#download-approval-notification-summary-block',
);
const downloadApprovalNotificationSummaryEl = document.querySelector(
  '#download-approval-notification-summary',
);
const downloadApprovalNotificationDetailEl = document.querySelector(
  '#download-approval-notification-detail',
);
const downloadApprovalNotificationDetailStatusEl = document.querySelector(
  '#download-approval-notification-detail-status',
);
const downloadApprovalNotificationDetailFieldsEl = document.querySelector(
  '#download-approval-notification-detail-fields',
);
const downloadApprovalNotificationDetailBodyEl = document.querySelector(
  '#download-approval-notification-detail-body',
);
const downloadApprovalNotificationDetailCloseEl = document.querySelector(
  '#download-approval-notification-detail-close',
);
const DOWNLOAD_APPROVAL_NOTIFICATION_PAGE_SIZE = 20;
const overviewHistoryLimitEl = document.querySelector('#overview-history-limit');
const overviewHistoryScopeEl = document.querySelector('#overview-history-scope');
const overviewHistoryClusterPanelEl = document.querySelector('#overview-history-cluster-panel');
const overviewHistoryClusterRowsEl = document.querySelector('#overview-history-cluster-rows');
const overviewHistoryViewNameEl = document.querySelector('#overview-history-view-name');
const overviewHistoryViewVisibilityEl = document.querySelector('#overview-history-view-visibility');
const overviewHistoryViewSaveEl = document.querySelector('#overview-history-view-save');
const overviewHistoryViewsScopeEl = document.querySelector('#overview-history-views-scope');
const overviewHistoryViewsRefreshEl = document.querySelector('#overview-history-views-refresh');
const overviewHistoryViewsStatusEl = document.querySelector('#overview-history-views-status');
const overviewHistoryViewsErrorEl = document.querySelector('#overview-history-views-error');
const overviewHistoryViewRowsEl = document.querySelector('#overview-history-view-rows');
const overviewHistoryViewAuditRefreshEl = document.querySelector('#overview-history-view-audit-refresh');
const overviewHistoryViewAuditStatusEl = document.querySelector('#overview-history-view-audit-status');
const overviewHistoryViewAuditErrorEl = document.querySelector('#overview-history-view-audit-error');
const overviewHistoryViewAuditRowsEl = document.querySelector('#overview-history-view-audit-rows');
const overviewHistoryPreviewEl = document.querySelector('#overview-history-preview');
const overviewHistoryAuditRefreshEl = document.querySelector('#overview-history-audit-refresh');
const overviewHistoryAuditStatusEl = document.querySelector('#overview-history-audit-status');
const overviewHistoryAuditErrorEl = document.querySelector('#overview-history-audit-error');
const overviewHistoryAuditRowsEl = document.querySelector('#overview-history-audit-rows');
const overviewClusterFilterEl = document.querySelector('#overview-cluster-filter');
const overviewClusterSortEl = document.querySelector('#overview-cluster-sort');
const overviewClusterDirectionEl = document.querySelector('#overview-cluster-direction');
const overviewClusterFilterStatusEl = document.querySelector('#overview-cluster-filter-status');
const overviewAlertsRefreshEl = document.querySelector('#overview-alerts-refresh');
const overviewAlertsStatusEl = document.querySelector('#overview-alerts-status');
const overviewAlertsErrorEl = document.querySelector('#overview-alerts-error');
const overviewAlertRowsEl = document.querySelector('#overview-alert-rows');
const overviewAlertFormEl = document.querySelector('#overview-alert-form');
const overviewAlertIdEl = document.querySelector('#overview-alert-id');
const overviewAlertMetricEl = document.querySelector('#overview-alert-metric');
const overviewAlertComparatorEl = document.querySelector('#overview-alert-comparator');
const overviewAlertThresholdEl = document.querySelector('#overview-alert-threshold');
const overviewAlertForEl = document.querySelector('#overview-alert-for');
const overviewAlertSeverityEl = document.querySelector('#overview-alert-severity');
const overviewAlertHistoryRowsEl = document.querySelector('#overview-alert-history-rows');
const overviewReceiversRefreshEl = document.querySelector('#overview-receivers-refresh');
const overviewReceiversStatusEl = document.querySelector('#overview-receivers-status');
const overviewReceiversErrorEl = document.querySelector('#overview-receivers-error');
const overviewReceiverRowsEl = document.querySelector('#overview-receiver-rows');
const overviewReceiverFormEl = document.querySelector('#overview-receiver-form');
const overviewReceiverNameEl = document.querySelector('#overview-receiver-name');
const overviewReceiverUrlEl = document.querySelector('#overview-receiver-url');
const overviewReceiverFormatEl = document.querySelector('#overview-receiver-format');
const overviewReceiverTokenEl = document.querySelector('#overview-receiver-token');
const overviewReceiverSecretEl = document.querySelector('#overview-receiver-secret');
const overviewReceiverTimeoutEl = document.querySelector('#overview-receiver-timeout');
const overviewReceiverAttemptsEl = document.querySelector('#overview-receiver-attempts');
const overviewReceiverBaseDelayEl = document.querySelector('#overview-receiver-base-delay');
const overviewReceiverJitterEl = document.querySelector('#overview-receiver-jitter');
const overviewReceiverRepeatEl = document.querySelector('#overview-receiver-repeat');
const overviewReceiverWebFieldsEl = document.querySelector('#overview-receiver-web-fields');
const overviewReceiverEmailFieldsEl = document.querySelector('#overview-receiver-email-fields');
const overviewReceiverEmailHostEl = document.querySelector('#overview-receiver-email-host');
const overviewReceiverEmailPortEl = document.querySelector('#overview-receiver-email-port');
const overviewReceiverEmailSecurityEl = document.querySelector('#overview-receiver-email-security');
const overviewReceiverEmailFromEl = document.querySelector('#overview-receiver-email-from');
const overviewReceiverEmailToEl = document.querySelector('#overview-receiver-email-to');
const overviewReceiverEmailUsernameEl = document.querySelector('#overview-receiver-email-username');
const overviewReceiverEmailPasswordEl = document.querySelector('#overview-receiver-email-password');
const overviewReceiverEmailCaEl = document.querySelector('#overview-receiver-email-ca');
const overviewReceiverEmailSubjectPrefixEl = document.querySelector('#overview-receiver-email-subject-prefix');
const overviewReceiverEmailHeloEl = document.querySelector('#overview-receiver-email-helo');
const overviewReceiverRotatedEl = document.querySelector('#overview-receiver-rotated');
const overviewReceiverRotatedSecretEl = document.querySelector('#overview-receiver-rotated-secret');
const overviewReceiverAuditStatusEl = document.querySelector('#overview-receiver-audit-status');
const overviewReceiverAuditErrorEl = document.querySelector('#overview-receiver-audit-error');
const overviewReceiverAuditRowsEl = document.querySelector('#overview-receiver-audit-rows');
const overviewReceiverAuditActionEl = document.querySelector('#overview-receiver-audit-action');
const overviewReceiverAuditReceiverEl = document.querySelector('#overview-receiver-audit-receiver');
const overviewReceiverAuditSilenceEl = document.querySelector('#overview-receiver-audit-silence');
const overviewReceiverAuditActorEl = document.querySelector('#overview-receiver-audit-actor');
const overviewReceiverAuditApplyEl = document.querySelector('#overview-receiver-audit-apply');
const overviewReceiverAuditResetEl = document.querySelector('#overview-receiver-audit-reset');
const overviewReceiverAuditOlderEl = document.querySelector('#overview-receiver-audit-older');
const overviewAuditSinkStatusEl = document.querySelector('#overview-audit-sink-status');
const overviewAuditSinkErrorEl = document.querySelector('#overview-audit-sink-error');
const overviewSilencesRefreshEl = document.querySelector('#overview-silences-refresh');
const overviewSilencesStatusEl = document.querySelector('#overview-silences-status');
const overviewSilencesErrorEl = document.querySelector('#overview-silences-error');
const overviewSilenceFormEl = document.querySelector('#overview-silence-form');
const overviewSilenceIdEl = document.querySelector('#overview-silence-id');
const overviewSilenceRuleEl = document.querySelector('#overview-silence-rule');
const overviewSilenceMatchersEl = document.querySelector('#overview-silence-matchers');
const overviewSilenceDurationEl = document.querySelector('#overview-silence-duration');
const overviewSilenceReasonEl = document.querySelector('#overview-silence-reason');
const overviewSilenceRowsEl = document.querySelector('#overview-silence-rows');
const overviewDeliveriesRefreshEl = document.querySelector('#overview-deliveries-refresh');
const overviewDeliveriesStatusEl = document.querySelector('#overview-deliveries-status');
const overviewDeliveriesErrorEl = document.querySelector('#overview-deliveries-error');
const overviewDeliveryRowsEl = document.querySelector('#overview-delivery-rows');
const overviewReceiptsRefreshEl = document.querySelector('#overview-receipts-refresh');
const overviewReceiptsStatusEl = document.querySelector('#overview-receipts-status');
const overviewReceiptsErrorEl = document.querySelector('#overview-receipts-error');
const overviewReceiptRowsEl = document.querySelector('#overview-receipt-rows');
const storageRefreshEl = document.querySelector('#storage-refresh');
const storageStatusEl = document.querySelector('#storage-status');
const storageErrorEl = document.querySelector('#storage-error');
const storageSummaryEl = document.querySelector('#storage-summary');
const storageSnapshotsBodyEl = document.querySelector('#storage-snapshots-body');
const storageSchedulesBodyEl = document.querySelector('#storage-schedules-body');
const storageScheduleRunsStatusEl = document.querySelector('#storage-schedule-runs-status');
const storageScheduleJobsStatusEl = document.querySelector('#storage-schedule-jobs-status');
const storageScheduleJobsEl = document.querySelector('#storage-schedule-jobs');
const storageBackendsBodyEl = document.querySelector('#storage-backends-body');
const storageApprovalsEl = document.querySelector('#storage-approvals');
const storageApprovalReasonEl = document.querySelector('#storage-approval-reason');
const storagePrincipalEl = document.querySelector('#storage-principal');
const storageActionFormEl = document.querySelector('#storage-action-form');
const storageActionNameEl = document.querySelector('#storage-action-name');
const storageActionTableEl = document.querySelector('#storage-action-table');
const storageActionSnapshotEl = document.querySelector('#storage-action-snapshot');
const storageActionTargetLsnEl = document.querySelector('#storage-action-target-lsn');
const storageActionLockSecondsEl = document.querySelector('#storage-action-lock-seconds');
const storageActionIntervalEl = document.querySelector('#storage-action-interval-seconds');
const storageActionKeepLastEl = document.querySelector('#storage-action-keep-last');
const storageActionMaxAgeEl = document.querySelector('#storage-action-max-age-seconds');
const storageActionRetryMaxEl = document.querySelector('#storage-action-retry-max');
const storageActionRetryBaseEl = document.querySelector('#storage-action-retry-base-seconds');
const storageActionRetryMaxDelayEl = document.querySelector('#storage-action-retry-max-delay-seconds');
const storageActionRetryJitterEl = document.querySelector('#storage-action-retry-jitter');
const storageActionNonRetryableEl = document.querySelector('#storage-action-non-retryable');
const storageActionMisfireEl = document.querySelector('#storage-action-misfire');
const storageActionStartingDeadlineEl = document.querySelector('#storage-action-starting-deadline');
const storageActionMissedThresholdEl = document.querySelector('#storage-action-missed-threshold');
const storageApprovalStateEl = document.querySelector('#storage-approval-state');
const storageApprovalOperationEl = document.querySelector('#storage-approval-operation');
const storageApprovalSearchEl = document.querySelector('#storage-approval-search');
const storageApprovalSweepEl = document.querySelector('#storage-approval-sweep');
const storageApprovalOlderEl = document.querySelector('#storage-approval-older');
const storageApprovalCallbackEl = document.querySelector('#storage-approval-callback');
const storageOutboxEl = document.querySelector('#storage-outbox');
const storageOutboxStateEl = document.querySelector('#storage-outbox-state');
const storageOutboxFlushEl = document.querySelector('#storage-outbox-flush');
const storageOutboxOlderEl = document.querySelector('#storage-outbox-older');
const storageOutboxSchedulerEl = document.querySelector('#storage-outbox-scheduler');
const storageOutboxBreakersEl = document.querySelector('#storage-outbox-breakers');
const storageOutboxConcurrencyEl = document.querySelector('#storage-outbox-concurrency');
const storageOutboxPolicyEl = document.querySelector('#storage-outbox-policy');
const storageOutboxMetricsEl = document.querySelector('#storage-outbox-metrics');
const storageLiveEl = document.querySelector('#storage-live');
const storageLiveStatusEl = document.querySelector('#storage-live-status');
const storageActivityTypeEl = document.querySelector('#storage-activity-type');
const storageActivitySubjectEl = document.querySelector('#storage-activity-subject');
const storageActivityPatternEl = document.querySelector('#storage-activity-pattern');
const storageActivityTopicEl = document.querySelector('#storage-activity-topic');
const storageActivityExportEl = document.querySelector('#storage-activity-export');
const storageActivityHistoryEl = document.querySelector('#storage-activity-history');
const storageActivityMetricsEl = document.querySelector('#storage-activity-metrics');
const storageActivityEl = document.querySelector('#storage-activity');
const layoutIdEl = document.querySelector('#layout-id');
const viewIdEl = document.querySelector('#view-id');
const awsLiveStateEl = document.querySelector('#aws-live-state');
const awsRefreshEl = document.querySelector('#aws-refresh');
const awsApprovalStateEl = document.querySelector('#aws-approval-state');
const awsDecisionReasonEl = document.querySelector('#aws-decision-reason');
const awsStatusEl = document.querySelector('#aws-status');
const awsErrorEl = document.querySelector('#aws-error');
const awsSummaryEl = document.querySelector('#aws-summary');
const awsAuditEl = document.querySelector('#aws-audit');
const awsApprovalDistributionEl = document.querySelector('#aws-approval-distribution');
const awsConnectorsBodyEl = document.querySelector('#aws-connectors-body');
const awsApprovalsBodyEl = document.querySelector('#aws-approvals-body');
const awsAuditActionEl = document.querySelector('#aws-audit-action');
const awsConnectorAuditEl = document.querySelector('#aws-connector-audit');
const awsAuditHistoryBodyEl = document.querySelector('#aws-audit-history-body');
const dvsRefreshStateEl = document.querySelector('#dvs-refresh-state');
const dvsRefreshEl = document.querySelector('#dvs-refresh');
const dvsApprovalStateEl = document.querySelector('#dvs-approval-state');
const dvsDecisionReasonEl = document.querySelector('#dvs-decision-reason');
const dvsStatusEl = document.querySelector('#dvs-status');
const dvsErrorEl = document.querySelector('#dvs-error');
const dvsSummaryEl = document.querySelector('#dvs-summary');
const dvsAuditEl = document.querySelector('#dvs-audit');
const dvsConnectorAuditEl = document.querySelector('#dvs-connector-audit');
const dvsApprovalDistributionEl = document.querySelector('#dvs-approval-distribution');
const dvsConnectorsBodyEl = document.querySelector('#dvs-connectors-body');
const dvsApprovalsBodyEl = document.querySelector('#dvs-approvals-body');
const dvsAuditActionEl = document.querySelector('#dvs-audit-action');
const dvsAuditHistoryBodyEl = document.querySelector('#dvs-audit-history-body');
const dvsUsageEl = document.querySelector('#dvs-usage');
const dvsUsageBodyEl = document.querySelector('#dvs-usage-body');
const dvsDecisionsBodyEl = document.querySelector('#dvs-decisions-body');
const gcpRefreshStateEl = document.querySelector('#gcp-refresh-state');
const gcpRefreshEl = document.querySelector('#gcp-refresh');
const gcpAuditActionEl = document.querySelector('#gcp-audit-action');
const gcpStatusEl = document.querySelector('#gcp-status');
const gcpErrorEl = document.querySelector('#gcp-error');
const gcpSummaryEl = document.querySelector('#gcp-summary');
const gcpAuditEl = document.querySelector('#gcp-audit');
const gcpCredentialsEl = document.querySelector('#gcp-credentials');
const gcpBindingsBodyEl = document.querySelector('#gcp-bindings-body');
const gcpConnectorsBodyEl = document.querySelector('#gcp-connectors-body');
const gcpAuditHistoryBodyEl = document.querySelector('#gcp-audit-history-body');
const gcpProbeHistoryBodyEl = document.querySelector('#gcp-probe-history-body');
const auditArchiveRefreshStateEl = document.querySelector('#audit-archive-refresh-state');
const auditArchiveRefreshEl = document.querySelector('#audit-archive-refresh');
const auditArchiveStatusEl = document.querySelector('#audit-archive-status');
const auditArchiveErrorEl = document.querySelector('#audit-archive-error');
const auditArchiveSummaryEl = document.querySelector('#audit-archive-summary');
const auditArchivesBodyEl = document.querySelector('#audit-archives-body');
const extensionsRefreshEl = document.querySelector('#extensions-refresh');
const extensionsLiveEl = document.querySelector('#extensions-live');
const extensionsStatusEl = document.querySelector('#extensions-status');
const extensionsErrorEl = document.querySelector('#extensions-error');
const extensionsSummaryEl = document.querySelector('#extensions-summary');
const extensionsSlotsBodyEl = document.querySelector('#extensions-slots-body');
const extensionsRolloutsBodyEl = document.querySelector('#extensions-rollouts-body');
const extensionsLeasesBodyEl = document.querySelector('#extensions-leases-body');
const extensionsLeaseTimelineEl = document.querySelector('#extensions-lease-timeline');
const extensionsLeaseTimelineStatusEl = document.querySelector('#extensions-lease-timeline-status');
const extensionsLeaseWindowEl = document.querySelector('#extensions-lease-window');
const extensionsLeaseZoomInEl = document.querySelector('#extensions-lease-zoom-in');
const extensionsLeaseZoomOutEl = document.querySelector('#extensions-lease-zoom-out');
const extensionsLeaseZoomResetEl = document.querySelector('#extensions-lease-zoom-reset');
const extensionsLeasePanLeftEl = document.querySelector('#extensions-lease-pan-left');
const extensionsLeasePanRightEl = document.querySelector('#extensions-lease-pan-right');
const extensionsProgressEl = document.querySelector('#extensions-progress');
const extensionsActivityEl = document.querySelector('#extensions-activity');
const extensionsActivityWindowEl = document.querySelector('#extensions-activity-window');
const extensionsActivityZoomInEl = document.querySelector('#extensions-activity-zoom-in');
const extensionsActivityZoomOutEl = document.querySelector('#extensions-activity-zoom-out');
const extensionsActivityZoomResetEl = document.querySelector('#extensions-activity-zoom-reset');
const extensionsActivityPanLeftEl = document.querySelector('#extensions-activity-pan-left');
const extensionsActivityPanRightEl = document.querySelector('#extensions-activity-pan-right');
const extensionsHistogramEl = document.querySelector('#extensions-histogram');
const extensionsHistogramStatusEl = document.querySelector('#extensions-histogram-status');
const extensionsAuditSlotEl = document.querySelector('#extensions-audit-slot');
const extensionsAuditsBodyEl = document.querySelector('#extensions-audits-body');
const extensionsAuditsNewerEl = document.querySelector('#extensions-audits-newer');
const extensionsAuditsOlderEl = document.querySelector('#extensions-audits-older');
const extensionsAuditsPageEl = document.querySelector('#extensions-audits-page');
const extensionsReleaseEl = document.querySelector('#extensions-release');
const extensionsReleaseEventsEl = document.querySelector('#extensions-release-events');
const extensionsReleaseManifestEl = document.querySelector('#extensions-release-manifest');
const extensionsReleaseTargetsBodyEl = document.querySelector('#extensions-release-targets-body');
const extensionsReleaseDiffEl = document.querySelector('#extensions-release-diff');
const extensionsReleaseChangesBodyEl = document.querySelector('#extensions-release-changes-body');
const extensionsReleaseHistoryEl = document.querySelector('#extensions-release-history');
const extensionsReleaseHistoryBodyEl = document.querySelector('#extensions-release-history-body');
const extensionsReleaseApprovalsEl = document.querySelector('#extensions-release-approvals');
const extensionsReleaseApprovalsBodyEl = document.querySelector('#extensions-release-approvals-body');
const extensionsEventsEl = document.querySelector('#extensions-events');
const extensionsApprovalsEl = document.querySelector('#extensions-approvals');
const extensionsAlarmSummaryEl = document.querySelector('#extensions-alarm-summary');
const extensionsAlarmActivityEl = document.querySelector('#extensions-alarm-activity');
const extensionsAlarmEventsEl = document.querySelector('#extensions-alarm-events');
const extensionsSubscriberSummaryEl = document.querySelector('#extensions-subscriber-summary');
const extensionsSubscribersBodyEl = document.querySelector('#extensions-subscribers-body');
const extensionsSubscriberQuotasBodyEl = document.querySelector(
  '#extensions-subscriber-quotas-body',
);
const extensionsAlarmFilterActivityEl = document.querySelector('#extensions-alarm-filter-activity');
const extensionsAlarmFilterKindEl = document.querySelector('#extensions-alarm-filter-kind');
const extensionsAlarmLoadOlderEl = document.querySelector('#extensions-alarm-load-older');
const extensionsAlarmExportEl = document.querySelector('#extensions-alarm-export');
const extensionsAlarmExportStatusEl = document.querySelector('#extensions-alarm-export-status');
const extensionsAlarmExportErrorEl = document.querySelector('#extensions-alarm-export-error');
const MAX_LIVE_ALARM_EVENTS = 12;
let extensionLiveAlarmEvents = [];
const extensionsActionFormEl = document.querySelector('#extensions-action-form');
const extensionsActionSlotEl = document.querySelector('#extensions-action-slot');
const extensionsActionNameEl = document.querySelector('#extensions-action-name');
const extensionsActionVersionEl = document.querySelector('#extensions-action-version');
const extensionsActionNodesEl = document.querySelector('#extensions-action-nodes');
const streamFormEl = document.querySelector('#stream-form');
const streamViewIdEl = document.querySelector('#stream-view-id');
const streamStatusEl = document.querySelector('#stream-status');
const streamErrorEl = document.querySelector('#stream-error');
const streamTextEl = document.querySelector('#stream-text');
const streamEventsEl = document.querySelector('#stream-events');
const streamResumeEl = document.querySelector('#stream-resume');
const streamExportEl = document.querySelector('#stream-export');
const compileStreamFormEl = document.querySelector('#compile-stream-form');
const compileStreamViewIdEl = document.querySelector('#compile-stream-view-id');
const compileStreamAdapterEl = document.querySelector('#compile-stream-adapter');
const compileStreamStatusEl = document.querySelector('#compile-stream-status');
const compileStreamErrorEl = document.querySelector('#compile-stream-error');
const compileStreamProgramEl = document.querySelector('#compile-stream-program');
const compileStreamEventsEl = document.querySelector('#compile-stream-events');
const compileStreamResumeEl = document.querySelector('#compile-stream-resume');
const compileStreamRenderEl = document.querySelector('#compile-stream-render');
const compileStreamRenderStatusEl = document.querySelector('#compile-stream-render-status');
const compileStreamViewEl = document.querySelector('#compile-stream-view');
let lastStreamEventId = null;
let streamAbort = null;
let lastCompileStreamEventId = null;
let compileStreamAbort = null;
let compileStreaming = false;
let openUiProgram = '';
let openUiHost = null;
let openUiRuntimePromise = null;
let compileStreamMark = 'bar';
const STREAM_MAX_ATTEMPTS = 3;
const STREAM_RETRY_DELAY_MS = 25;
const statusEl = document.querySelector('#status');
const errorEl = document.querySelector('#error');
const resultEl = document.querySelector('#result');
let manifestPromise = null;
const modulePromise = new Map();

function loadManifest() {
  if (manifestPromise === null) {
    manifestPromise = fetch('/workbench/ui/manifest')
      .then((response) => {
        if (!response.ok) throw new Error('manifest request failed');
        return response.json();
      })
      .then((body) => body.results);
  }
  return manifestPromise;
}

function loadModule(entry) {
  let pending = modulePromise.get(entry.module);
  if (pending === undefined) {
    pending = import(entry.module);
    modulePromise.set(entry.module, pending);
  }
  return pending;
}

function showError(message) {
  errorEl.hidden = false;
  errorEl.textContent = message;
}

function clearError() {
  errorEl.hidden = true;
  errorEl.textContent = '';
}

function beginRender(label) {
  clearError();
  resultEl.replaceChildren();
  resultEl.hidden = true;
  delete resultEl.dataset.renderer;
  delete resultEl.dataset.viewId;
  statusEl.dataset.state = 'loading';
  statusEl.textContent = label;
}

function finishRender(node, entry, view) {
  resultEl.replaceChildren(node);
  resultEl.hidden = false;
  resultEl.dataset.renderer = entry.name;
  resultEl.dataset.viewId = view.viewId;
  statusEl.dataset.state = 'ready';
  statusEl.textContent = `Rendered ${view.kind}.`;
}

/**
 * Resolve the renderer entry a view needs. A server-negotiated renderer name is
 * authoritative; without one the manifest is filtered with the same payload and
 * contract-major rules the server applies, preserving registry priority order.
 */
function rendererEntry(manifest, view, negotiated) {
  if (typeof negotiated === 'string') {
    const entry = manifest.renderers.find((renderer) => renderer.name === negotiated);
    if (entry !== undefined) return entry;
    if (manifest.omitted.includes(negotiated)) {
      throw new Error(`E_UI_NO_MODULE: renderer ${negotiated} has no browser module`);
    }
    throw new Error(`E_UI_NO_RENDERER: renderer ${negotiated} is not served by this manifest`);
  }
  const kind = view.kind;
  const candidates = manifest.renderers.filter((renderer) => renderer.kinds.includes(kind));
  if (candidates.length === 0) throw new Error(`E_UI_NO_RENDERER: no renderer covers view kind ${kind}`);
  const major = view.contract && typeof view.contract.major === 'number' ? view.contract.major : 1;
  const covered = candidates.filter((renderer) =>
    (renderer.acceptsMajors ?? [1]).includes(major),
  );
  if (covered.length === 0) {
    throw new Error(`E_UI_NO_RENDERER: no renderer accepts contract major ${major} for kind ${kind}`);
  }
  const keys = Object.keys(view.payload ?? {});
  const serviceable = covered.filter((renderer) =>
    (renderer.requiredPayload ?? []).every((key) => keys.includes(key)),
  );
  if (serviceable.length === 0) {
    throw new Error(`E_UI_NO_RENDERER: no renderer accepts the payload shape for kind ${kind}`);
  }
  return serviceable[0];
}

async function fetchRows(tenant, queryRef, sort) {
  const query =
    sort === undefined
      ? ''
      : `?sort=${encodeURIComponent(sort.column)}&order=${encodeURIComponent(sort.order)}`;
  const response = await fetch(`/workbench/data/${encodeURIComponent(queryRef)}${query}`, {
    headers: { 'x-nova-tenant': tenant },
  });
  const body = await response.json();
  if (!response.ok) throw new Error(`${body.code}: ${body.detail ?? body.title}`);
  return body.results.rows;
}

async function resolveEntry(view, negotiated) {
  const manifest = await loadManifest();
  return rendererEntry(manifest, view, negotiated);
}

async function renderEntry(entry, view, tenant) {
  const module = await loadModule(entry);
  const render = module[entry.export];
  if (typeof render !== 'function') throw new Error(`E_UI_BAD_EXPORT: ${entry.export}`);
  const queryRef = view.payload && typeof view.payload.queryRef === 'string' ? view.payload.queryRef : null;
  const rows = queryRef === null ? [] : await fetchRows(tenant, queryRef);
  const context = {
    renderView: (child) => renderView(child, tenant),
    loadRows: (ref, sort) => fetchRows(tenant, ref, sort),
  };
  return render(view, rows, document, context);
}

async function renderView(view, tenant, negotiated) {
  const entry = await resolveEntry(view, negotiated);
  return renderEntry(entry, view, tenant);
}

function parseSseFrame(frame) {
  if (frame.trim().length === 0) return null;
  let id = null;
  let name = null;
  const dataLines = [];
  for (const line of frame.split('\n')) {
    if (line.startsWith('id:')) id = line.slice(3).trim();
    else if (line.startsWith('event:')) name = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return null;
  const data = JSON.parse(dataLines.join('\n'));
  return { id, name: name ?? data.type, data };
}

function parseStreamFrames(text) {
  const events = [];
  for (const frame of text.split('\n\n')) {
    const event = parseSseFrame(frame);
    if (event !== null) events.push(event);
  }
  return events;
}

/**
 * Read an SSE response incrementally so every decoded frame can be delivered
 * as soon as it arrives; the complete list is still returned for callers that
 * need the whole transcript. Responses without a readable body fall back to a
 * single buffered parse.
 */
async function readSseBody(response, onEvent) {
  if (response.body === undefined || response.body === null) {
    const events = parseStreamFrames(await response.text());
    for (const event of events) onEvent(event);
    return events;
  }
  const events = [];
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const emit = (frame) => {
    const event = parseSseFrame(frame);
    if (event === null) return;
    events.push(event);
    onEvent(event);
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    for (;;) {
      const boundary = buffer.indexOf('\n\n');
      if (boundary < 0) break;
      emit(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary + 2);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim().length > 0) emit(buffer);
  return events;
}

function describeStreamEvent(name, data) {
  if (name === 'RUN_STARTED') return `Run ${data.runId} on thread ${data.threadId}`;
  if (name === 'STEP_STARTED') return `Step ${data.stepName} started`;
  if (name === 'STEP_FINISHED') return `Step ${data.stepName} finished`;
  if (name === 'STATE_SNAPSHOT') return 'State snapshot applied';
  if (name === 'TEXT_MESSAGE_START') return `Message ${data.messageId} started`;
  if (name === 'TEXT_MESSAGE_CONTENT') return typeof data.delta === 'string' ? data.delta : '';
  if (name === 'TEXT_MESSAGE_END') return `Message ${data.messageId} ended`;
  if (name === 'CUSTOM') return `Custom ${String(data.name)}`;
  if (name === 'RUN_FINISHED') return 'Run finished';
  if (name === 'RUN_ERROR') return `Run error: ${String(data.message)}`;
  return '';
}

function clearStreamPanel() {
  clearError();
  streamErrorEl.hidden = true;
  streamErrorEl.textContent = '';
  streamEventsEl.replaceChildren();
  streamTextEl.textContent = '';
  streamResumeEl.hidden = true;
  streamExportEl.hidden = true;
  delete streamStatusEl.dataset.reconnects;
}

function showStreamError(message) {
  streamStatusEl.dataset.state = 'error';
  streamStatusEl.textContent = 'Stream could not be loaded.';
  streamErrorEl.hidden = false;
  streamErrorEl.textContent = message;
}

function appendStreamEvents(events) {
  let transcript = streamTextEl.textContent ?? '';
  for (const event of events) {
    const item = document.createElement('li');
    item.dataset.eventType = event.name;
    const code = document.createElement('code');
    code.textContent = event.name;
    const summary = document.createElement('span');
    const seq = event.data && typeof event.data.seq === 'number' ? `#${event.data.seq} ` : '';
    const text = describeStreamEvent(event.name, event.data);
    summary.textContent = ` ${seq}${text}`;
    item.append(code, summary);
    streamEventsEl.append(item);
    if (event.name === 'TEXT_MESSAGE_CONTENT' && typeof event.data.delta === 'string') {
      transcript += event.data.delta;
    }
  }
  streamTextEl.textContent = transcript;
}

function streamSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function streamFailure(message, transient) {
  const error = new Error(message);
  error.transient = transient;
  return error;
}

/**
 * Fetch an AG-UI SSE endpoint under the existing retry policy: transient
 * network failures and 429/5xx responses are retried up to STREAM_MAX_ATTEMPTS
 * with the last seen event id, while 4xx problem responses fail immediately
 * with any server hint attached to the message.
 */
async function readSseWithRetry(url, tenant, controller, statusEl, label, resume, lastEventId, onEvent) {
  let latestId = lastEventId;
  let retryId = lastEventId;
  for (let attempt = 1; ; attempt += 1) {
    const headers = { 'x-nova-tenant': tenant };
    if ((resume || attempt > 1) && retryId !== null) headers['last-event-id'] = retryId;
    let events;
    try {
      const response = await fetch(url, { headers, signal: controller.signal });
      if (!response.ok) {
        const parsed = await response.json().catch(() => ({}));
        const body = parsed !== null && typeof parsed === 'object' ? parsed : {};
        const transient = response.status === 429 || response.status >= 500;
        const hint =
          body.context !== null && typeof body.context === 'object' && typeof body.context.hint === 'string'
            ? ` (hint: ${body.context.hint})`
            : '';
        throw streamFailure(
          `${body.code ?? `HTTP ${response.status}`}: ${body.detail ?? body.title ?? response.statusText}${hint}`,
          transient,
        );
      }
      events = await readSseBody(response, (event) => {
        if (typeof event.id === 'string' && event.id.length > 0) {
          latestId = event.id;
          if (onEvent !== undefined) retryId = event.id;
        }
        if (onEvent !== undefined) onEvent(event);
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error;
      const retryable = error instanceof TypeError || (error instanceof Error && error.transient === true);
      if (!retryable || attempt >= STREAM_MAX_ATTEMPTS) throw error;
      statusEl.dataset.state = 'reconnecting';
      statusEl.textContent = `Reconnecting ${label} (attempt ${attempt + 1} of ${STREAM_MAX_ATTEMPTS})...`;
      await streamSleep(STREAM_RETRY_DELAY_MS * attempt);
      continue;
    }
    return { events, retries: attempt - 1, lastEventId: latestId };
  }
}

async function requestStream(viewId, resume) {
  const tenant = tenantEl.value.trim() || 'default';
  if (viewId.length === 0) throw new Error('E_VIEW_BAD_INPUT: view id is required');
  if (streamAbort !== null) streamAbort.abort();
  const controller = new AbortController();
  streamAbort = controller;
  try {
    const { events, retries, lastEventId } = await readSseWithRetry(
      `/workbench/stream?viewId=${encodeURIComponent(viewId)}`,
      tenant,
      controller,
      streamStatusEl,
      'stream',
      resume,
      lastStreamEventId,
    );
    lastStreamEventId = lastEventId;
    appendStreamEvents(events);
    streamResumeEl.hidden = lastStreamEventId === null;
    streamExportEl.hidden = streamEventsEl.childElementCount === 0;
    const prefix = resume ? 'Stream resumed' : 'Stream complete';
    const suffix = retries > 0 ? ` after reconnect (${retries})` : '';
    const count = events.length === 0 ? 'up to date.' : `${events.length} events.`;
    streamStatusEl.dataset.state = 'complete';
    streamStatusEl.dataset.reconnects = String(retries);
    streamStatusEl.textContent = `${prefix}${suffix}: ${count}`;
  } finally {
    if (streamAbort === controller) streamAbort = null;
  }
}

function clearCompileStreamPanel() {
  clearError();
  compileStreamErrorEl.hidden = true;
  compileStreamErrorEl.textContent = '';
  compileStreamEventsEl.replaceChildren();
  compileStreamProgramEl.replaceChildren();
  compileStreamResumeEl.hidden = true;
  delete compileStreamStatusEl.dataset.reconnects;
  openUiProgram = '';
  compileStreaming = true;
}

function showCompileStreamError(message) {
  compileStreamStatusEl.dataset.state = 'error';
  compileStreamStatusEl.textContent = 'Compile stream could not be loaded.';
  compileStreamErrorEl.hidden = false;
  compileStreamErrorEl.textContent = message;
}

function appendCompileStreamEvent(event) {
  const item = document.createElement('li');
  item.dataset.eventType = event.name;
  const code = document.createElement('code');
  code.textContent = event.name;
  const summary = document.createElement('span');
  const seq = event.data && typeof event.data.seq === 'number' ? `#${event.data.seq} ` : '';
  summary.textContent = ` ${seq}${describeStreamEvent(event.name, event.data)}`;
  item.append(code, summary);
  compileStreamEventsEl.append(item);
  if (event.name === 'TEXT_MESSAGE_CONTENT' && typeof event.data.delta === 'string') {
    compileStreamProgramEl.append(document.createTextNode(event.data.delta));
    openUiProgram += event.data.delta;
    if (openUiHost !== null) openUiHost.update(openUiProgram, true);
  }
}

function loadOpenUiRuntime() {
  if (openUiRuntimePromise === null) {
    openUiRuntimePromise = import('/workbench/ui/openui-runtime.js').catch((error) => {
      openUiRuntimePromise = null;
      throw error;
    });
  }
  return openUiRuntimePromise;
}

function stopOpenUiHost(message) {
  if (openUiHost !== null) {
    openUiHost.dispose();
    openUiHost = null;
  }
  compileStreamViewEl.replaceChildren();
  compileStreamViewEl.hidden = true;
  delete compileStreamViewEl.dataset.openuiState;
  delete compileStreamViewEl.dataset.openuiStreaming;
  delete compileStreamViewEl.dataset.openuiUpdates;
  delete compileStreamViewEl.dataset.openuiStatements;
  delete compileStreamViewEl.dataset.openuiErrors;
  delete compileStreamViewEl.dataset.openuiRoot;
  delete compileStreamViewEl.dataset.openuiMark;
  compileStreamRenderEl.setAttribute('aria-pressed', 'false');
  compileStreamRenderEl.textContent = 'Render with OpenUI runtime';
  compileStreamRenderStatusEl.dataset.state = 'idle';
  compileStreamRenderStatusEl.textContent = message;
}

async function toggleOpenUiRender() {
  if (openUiHost !== null) {
    stopOpenUiHost('OpenUI runtime stopped.');
    return;
  }
  compileStreamRenderStatusEl.dataset.state = 'loading';
  compileStreamRenderStatusEl.textContent = 'Loading OpenUI runtime...';
  try {
    const runtime = await loadOpenUiRuntime();
    compileStreamViewEl.replaceChildren();
    compileStreamViewEl.hidden = false;
    openUiHost = runtime.mountOpenUiHost({
      container: compileStreamViewEl,
      tenant: tenantEl.value.trim() || 'default',
      mark: compileStreamMark,
    });
    openUiHost.update(openUiProgram, compileStreaming);
    compileStreamRenderEl.setAttribute('aria-pressed', 'true');
    compileStreamRenderEl.textContent = 'Stop OpenUI rendering';
    compileStreamRenderStatusEl.dataset.state = 'ready';
    compileStreamRenderStatusEl.textContent = 'OpenUI runtime ready.';
  } catch (error) {
    stopOpenUiHost(`OpenUI runtime could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
    compileStreamRenderStatusEl.dataset.state = 'error';
  }
}

async function resolveCompileStreamMark(tenant, viewId, signal) {
  if (viewId.length === 0) return 'bar';
  try {
    const response = await fetch(`/workbench/views/${encodeURIComponent(viewId)}`, {
      headers: { 'x-nova-tenant': tenant },
      signal,
    });
    if (!response.ok) return 'bar';
    const body = await response.json().catch(() => null);
    const results = body !== null && typeof body === 'object' ? body.results : null;
    const view = results !== null && typeof results === 'object' ? results.view : null;
    const payload = view !== null && typeof view === 'object' ? view.payload : null;
    const mark = payload !== null && typeof payload === 'object' ? payload.mark : undefined;
    return typeof mark === 'string' && mark.length > 0 ? mark : 'bar';
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    return 'bar';
  }
}

async function requestCompileStream(viewId, adapter, resume) {
  const tenant = tenantEl.value.trim() || 'default';
  if (viewId.length === 0) throw new Error('E_VIEW_BAD_INPUT: view id is required');
  if (adapter.length === 0) throw new Error('E_VIEW_BAD_INPUT: adapter is required');
  if (compileStreamAbort !== null) compileStreamAbort.abort();
  const controller = new AbortController();
  compileStreamAbort = controller;
  let received = 0;
  compileStreaming = true;
  const previousMark = compileStreamMark;
  try {
    compileStreamMark = await resolveCompileStreamMark(tenant, viewId, controller.signal);
  } catch (error) {
    compileStreaming = false;
    if (compileStreamAbort === controller) compileStreamAbort = null;
    throw error;
  }
  if (openUiHost !== null) {
    openUiHost.setTenant(tenant);
    openUiHost.setMark(compileStreamMark);
    openUiHost.update(openUiProgram, true);
  }
  try {
    const { retries, lastEventId } = await readSseWithRetry(
      `/workbench/compile/stream?viewId=${encodeURIComponent(viewId)}&adapter=${encodeURIComponent(adapter)}`,
      tenant,
      controller,
      compileStreamStatusEl,
      'compile stream',
      resume,
      lastCompileStreamEventId,
      (event) => {
        received += 1;
        appendCompileStreamEvent(event);
      },
    );
    lastCompileStreamEventId = lastEventId;
    compileStreaming = false;
    if (openUiHost !== null) openUiHost.update(openUiProgram, false);
    compileStreamResumeEl.hidden = lastCompileStreamEventId === null;
    const prefix = resume ? 'Compile stream resumed' : 'Compile stream complete';
    const suffix = retries > 0 ? ` after reconnect (${retries})` : '';
    const count = received === 0 ? 'up to date.' : `${received} events.`;
    compileStreamStatusEl.dataset.state = 'complete';
    compileStreamStatusEl.dataset.reconnects = String(retries);
    compileStreamStatusEl.textContent = `${prefix}${suffix}: ${count}`;
  } catch (error) {
    compileStreaming = false;
    compileStreamMark = previousMark;
    if (openUiHost !== null) {
      openUiHost.setMark(previousMark);
      openUiHost.update(openUiProgram, false);
    }
    throw error;
  } finally {
    if (compileStreamAbort === controller) compileStreamAbort = null;
  }
}

async function openCompileStream(event) {
  event.preventDefault();
  clearError();
  clearCompileStreamPanel();
  lastCompileStreamEventId = null;
  compileStreamStatusEl.dataset.state = 'loading';
  compileStreamStatusEl.textContent = 'Loading compile stream...';
  const viewId = compileStreamViewIdEl.value.trim();
  const adapter = compileStreamAdapterEl.value.trim();
  try {
    await requestCompileStream(viewId, adapter, false);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    showCompileStreamError(error instanceof Error ? error.message : String(error));
  }
}

async function resumeCompileStream() {
  clearError();
  compileStreamErrorEl.hidden = true;
  compileStreamErrorEl.textContent = '';
  if (lastCompileStreamEventId === null) return;
  compileStreamStatusEl.dataset.state = 'loading';
  compileStreamStatusEl.textContent = 'Resuming compile stream...';
  const viewId = compileStreamViewIdEl.value.trim();
  const adapter = compileStreamAdapterEl.value.trim();
  try {
    await requestCompileStream(viewId, adapter, true);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    showCompileStreamError(error instanceof Error ? error.message : String(error));
  }
}

async function exportTranscript() {
  const tenant = tenantEl.value.trim() || 'default';
  const viewId = streamViewIdEl.value.trim();
  streamErrorEl.hidden = true;
  streamErrorEl.textContent = '';
  try {
    const outcome = await downloadWithApproval({
      url: `/workbench/transcript?viewId=${encodeURIComponent(viewId)}`,
      headers: { 'x-nova-tenant': tenant },
      label: 'transcript export',
      onDownload: async (response) => {
        await saveResponseAsFile(response, 'workbench-transcript.md');
      },
    });
    if (outcome.pending) {
      streamStatusEl.dataset.state = 'idle';
      streamStatusEl.textContent = `Transcript export awaits approval: ${outcome.approval.approvalId}.`;
    }
  } catch (error) {
    streamStatusEl.dataset.state = 'error';
    streamStatusEl.textContent = 'Transcript could not be exported.';
    streamErrorEl.hidden = false;
    streamErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function exportAlarmActivity() {
  extensionsAlarmExportErrorEl.hidden = true;
  extensionsAlarmExportErrorEl.textContent = '';
  extensionsAlarmExportStatusEl.dataset.state = 'loading';
  extensionsAlarmExportStatusEl.textContent = 'Exporting alarm activity...';
  const url =
    extensionsAlarmExportEl.getAttribute('href') ??
    '/workbench/extensions/alarm-activity/export?format=csv';
  const format = new URL(url, 'http://localhost').searchParams.get('format') ?? 'csv';
  try {
    const outcome = await downloadWithApproval({
      url,
      headers: { accept: format === 'ndjson' ? 'application/x-ndjson' : 'text/csv' },
      label: 'alarm activity export',
      onDownload: async (response) => {
        const filename = await saveResponseAsFile(response, `extension-alarm-activity.${format}`);
        extensionsAlarmExportStatusEl.dataset.state = 'ready';
        extensionsAlarmExportStatusEl.textContent = `Alarm activity exported: ${filename}.`;
      },
    });
    if (outcome.pending) {
      extensionsAlarmExportStatusEl.dataset.state = 'idle';
      extensionsAlarmExportStatusEl.textContent =
        `Alarm activity export awaits approval: ${outcome.approval.approvalId}.`;
    }
  } catch (error) {
    extensionsAlarmExportStatusEl.dataset.state = 'error';
    extensionsAlarmExportStatusEl.textContent = 'Alarm activity could not be exported.';
    extensionsAlarmExportErrorEl.hidden = false;
    extensionsAlarmExportErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function openStream(event) {
  event.preventDefault();
  clearError();
  clearStreamPanel();
  lastStreamEventId = null;
  streamStatusEl.dataset.state = 'loading';
  streamStatusEl.textContent = 'Loading stream...';
  const viewId = streamViewIdEl.value.trim();
  try {
    await requestStream(viewId, false);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    showStreamError(error instanceof Error ? error.message : String(error));
  }
}

async function resumeStream() {
  clearError();
  streamErrorEl.hidden = true;
  streamErrorEl.textContent = '';
  if (lastStreamEventId === null) return;
  streamStatusEl.dataset.state = 'loading';
  streamStatusEl.textContent = 'Resuming stream...';
  const viewId = streamViewIdEl.value.trim();
  try {
    await requestStream(viewId, true);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    showStreamError(error instanceof Error ? error.message : String(error));
  }
}

async function run(event) {
  event.preventDefault();
  const tenant = tenantEl.value.trim() || 'default';
  const tables = tablesEl.value
    .split(',')
    .map((table) => table.trim())
    .filter((table) => table.length > 0);
  const jsonHeaders = { 'content-type': 'application/json', 'x-nova-tenant': tenant };
  beginRender('Compiling view...');
  try {
    const response = await fetch('/workbench/charts/compile', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        question: questionEl.value,
        query: { lang: 'sql', tables, text: queryEl.value },
      }),
    });
    const body = await response.json();
    if (!response.ok) {
      throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    }
    const view = body.results.view;
    const entry = await resolveEntry(view);
    const node = await renderEntry(entry, view, tenant);
    finishRender(node, entry, view);
  } catch (error) {
    statusEl.dataset.state = 'error';
    statusEl.textContent = 'View could not be rendered.';
    showError(error instanceof Error ? error.message : String(error));
  }
}

async function runLayout(event) {
  event.preventDefault();
  const tenant = tenantEl.value.trim() || 'default';
  const layoutId = layoutIdEl.value.trim();
  beginRender('Loading layout...');
  try {
    const response = await fetch(`/workbench/layouts/${encodeURIComponent(layoutId)}`, {
      headers: { 'x-nova-tenant': tenant },
    });
    const body = await response.json();
    if (!response.ok) {
      throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    }
    const view = body.results.view;
    const entry = await resolveEntry(view);
    const node = await renderEntry(entry, view, tenant);
    finishRender(node, entry, view);
  } catch (error) {
    statusEl.dataset.state = 'error';
    statusEl.textContent = 'Layout could not be rendered.';
    showError(error instanceof Error ? error.message : String(error));
  }
}

async function runView(event) {
  event.preventDefault();
  const tenant = tenantEl.value.trim() || 'default';
  const viewId = viewIdEl.value.trim();
  beginRender('Loading view...');
  try {
    if (viewId.length === 0) throw new Error('E_VIEW_BAD_INPUT: view id is required');
    const response = await fetch(`/workbench/views/${encodeURIComponent(viewId)}`, {
      headers: { 'x-nova-tenant': tenant },
    });
    const body = await response.json();
    if (!response.ok) {
      throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    }
    const view = body.results.view;
    const entry = await resolveEntry(view, body.results.renderer);
    const node = await renderEntry(entry, view, tenant);
    finishRender(node, entry, view);
  } catch (error) {
    statusEl.dataset.state = 'error';
    statusEl.textContent = 'View could not be rendered.';
    showError(error instanceof Error ? error.message : String(error));
  }
}

function renderExtensionTable(bodyEl, rows, emptyText, columns) {
  if (rows.length === 0) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = columns;
    cell.textContent = emptyText;
    row.append(cell);
    bodyEl.replaceChildren(row);
    return;
  }
  bodyEl.replaceChildren(
    ...rows.map((cells) => {
      const row = document.createElement('tr');
      for (const text of cells) {
        const cell = document.createElement('td');
        cell.textContent = text;
        row.append(cell);
      }
      return row;
    }),
  );
}

const EXTENSION_AUDIT_PAGE_SIZE = 5;
let extensionAuditsPage = null;
let extensionAuditRequest = 0;
let lastOverviewAuditSeq = null;
const ACTIVITY_MAX_ZOOM = 8;
const LEASE_MAX_ZOOM = 8;
let activityZoom = 1;
let activityCenter = null;
let activityResults = null;
let leaseZoom = 1;
let leaseCenter = null;
let leaseResults = [];
let histogramRequest = 0;

function renderRolloutProgress(rollouts) {
  if (rollouts.length === 0) {
    const item = document.createElement('li');
    item.textContent = 'No rollout progress.';
    extensionsProgressEl.replaceChildren(item);
    return;
  }
  extensionsProgressEl.replaceChildren(
    ...rollouts.map((rollout) => {
      const item = document.createElement('li');
      item.className = 'rollout-progress-item';
      const label = document.createElement('span');
      label.className = 'rollout-progress-label';
      label.textContent = `${rollout.slotId} ${rollout.version} ${rollout.phase}`;
      const bar = document.createElement('span');
      bar.className = 'rollout-progress-bar';
      bar.setAttribute('aria-hidden', 'true');
      const segments = [
        ['rollout-confirmed', rollout.confirmed.length],
        ['rollout-failed', rollout.failed.length],
        ['rollout-missing', rollout.missing.length],
      ];
      const total = Math.max(
        1,
        segments.reduce((sum, [, count]) => sum + count, 0),
      );
      for (const [className, count] of segments) {
        if (count === 0) continue;
        const segment = document.createElement('span');
        segment.className = `rollout-segment ${className}`;
        segment.style.width = `${(count / total) * 100}%`;
        bar.append(segment);
      }
      const detail = document.createElement('span');
      detail.className = 'rollout-progress-detail';
      detail.textContent = `confirmed ${rollout.confirmed.length}, failed ${rollout.failed.length}, missing ${rollout.missing.length}`;
      item.append(label, bar, detail);
      return item;
    }),
  );
}

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

function activityMarkers(results) {
  const markers = [];
  for (const event of results.events ?? []) {
    markers.push({
      timestamp: event.timestamp,
      lane: event.slotId,
      kind: 'event',
      label: `${event.type} ${event.version}`,
    });
  }
  for (const audit of results.audits ?? []) {
    markers.push({
      timestamp: audit.timestamp,
      lane: audit.slotId,
      kind: audit.ok ? 'audit-ok' : 'audit-failed',
      label: `${audit.action} ${audit.ok ? 'ok' : 'failed'}`,
    });
  }
  for (const event of results.releases?.events ?? []) {
    markers.push({
      timestamp: event.timestamp,
      lane: event.slotId ?? 'node',
      kind: 'release',
      label: `release ${event.type}`,
    });
  }
  return markers;
}

function svgNode(name, attributes) {
  const node = document.createElementNS(SVG_NAMESPACE, name);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}

function zoomedWindow(minTime, maxTime, zoom, center) {
  if (zoom <= 1 || maxTime <= minTime) {
    return {
      start: minTime,
      end: maxTime,
      min: minTime,
      max: maxTime,
      center: (minTime + maxTime) / 2,
    };
  }
  const half = (maxTime - minTime) / (2 * zoom);
  const raw = center === null ? (minTime + maxTime) / 2 : center;
  const mid = Math.min(maxTime - half, Math.max(minTime + half, raw));
  return {
    start: Math.round(mid - half),
    end: Math.round(mid + half),
    min: minTime,
    max: maxTime,
    center: mid,
  };
}

function activityRange(markers, zoom, center) {
  const minTime = Math.min(...markers.map((marker) => marker.timestamp));
  const maxTime = Math.max(...markers.map((marker) => marker.timestamp));
  return zoomedWindow(minTime, maxTime, zoom, center);
}

function setActivityZoomControls(range) {
  const hasRange = range !== null && range.max > range.min;
  extensionsActivityZoomInEl.disabled = !hasRange || activityZoom >= ACTIVITY_MAX_ZOOM;
  extensionsActivityZoomOutEl.disabled = !hasRange || activityZoom <= 1;
  extensionsActivityZoomResetEl.disabled = !hasRange || activityZoom <= 1;
  extensionsActivityPanLeftEl.disabled = !hasRange || activityZoom <= 1 || range.start <= range.min;
  extensionsActivityPanRightEl.disabled = !hasRange || activityZoom <= 1 || range.end >= range.max;
}

function changeActivityZoom(nextZoom) {
  if (nextZoom <= 1) activityCenter = null;
  activityZoom = nextZoom;
  if (activityResults !== null) renderExtensionTimeline(activityResults);
}

function panActivityTimeline(direction) {
  if (activityZoom <= 1 || activityResults === null) return;
  const markers = activityMarkers(activityResults);
  if (markers.length === 0) return;
  const minTime = Math.min(...markers.map((marker) => marker.timestamp));
  const maxTime = Math.max(...markers.map((marker) => marker.timestamp));
  if (maxTime <= minTime) return;
  const range = zoomedWindow(minTime, maxTime, activityZoom, activityCenter);
  const step = ((maxTime - minTime) / activityZoom) * 0.25;
  activityCenter = range.center + direction * step;
  renderExtensionTimeline(activityResults);
}

function leaseBars(leases) {
  const now = Date.now();
  const bars = [];
  for (const lease of leases ?? []) {
    if (
      typeof lease.active === 'string' &&
      typeof lease.activeSince === 'number' &&
      Number.isFinite(lease.activeSince)
    ) {
      bars.push({
        slotId: lease.slotId,
        version: lease.active,
        state: 'active',
        since: lease.activeSince,
        until: Math.max(now, lease.activeSince),
      });
    }
    if (
      typeof lease.retiring === 'string' &&
      typeof lease.retiringSince === 'number' &&
      Number.isFinite(lease.retiringSince)
    ) {
      bars.push({
        slotId: lease.slotId,
        version: lease.retiring,
        state: 'retiring',
        since: lease.retiringSince,
        until: Math.max(now, lease.retiringSince),
      });
    }
    for (const entry of lease.history ?? []) {
      if (
        typeof entry.version !== 'string' ||
        typeof entry.outcome !== 'string' ||
        typeof entry.since !== 'number' ||
        !Number.isFinite(entry.since) ||
        typeof entry.until !== 'number' ||
        !Number.isFinite(entry.until) ||
        entry.until < entry.since
      ) {
        continue;
      }
      bars.push({
        slotId: lease.slotId,
        version: entry.version,
        state: entry.outcome,
        history: true,
        since: entry.since,
        until: entry.until,
      });
    }
  }
  return bars;
}

function setLeaseZoomControls(range) {
  const hasRange = range !== null && range.max > range.min;
  extensionsLeaseZoomInEl.disabled = !hasRange || leaseZoom >= LEASE_MAX_ZOOM;
  extensionsLeaseZoomOutEl.disabled = !hasRange || leaseZoom <= 1;
  extensionsLeaseZoomResetEl.disabled = !hasRange || leaseZoom <= 1;
  extensionsLeasePanLeftEl.disabled = !hasRange || leaseZoom <= 1 || range.start <= range.min;
  extensionsLeasePanRightEl.disabled = !hasRange || leaseZoom <= 1 || range.end >= range.max;
}

function changeLeaseZoom(nextZoom) {
  if (nextZoom <= 1) leaseCenter = null;
  leaseZoom = nextZoom;
  renderLeaseTimeline(leaseResults);
}

function panLeaseTimeline(direction) {
  if (leaseZoom <= 1) return;
  const bars = leaseBars(leaseResults);
  if (bars.length === 0) return;
  const minTime = Math.min(...bars.map((bar) => bar.since));
  const maxTime = Math.max(...bars.map((bar) => bar.until));
  if (maxTime <= minTime) return;
  const range = zoomedWindow(minTime, maxTime, leaseZoom, leaseCenter);
  const step = ((maxTime - minTime) / leaseZoom) * 0.25;
  leaseCenter = range.center + direction * step;
  renderLeaseTimeline(leaseResults);
}

function renderLeaseTimeline(leases) {
  leaseResults = leases ?? [];
  const bars = leaseBars(leaseResults);
  if (bars.length === 0) {
    leaseZoom = 1;
    leaseCenter = null;
    setLeaseZoomControls(null);
    extensionsLeaseWindowEl.textContent = 'Window: no lease bars';
    extensionsLeaseTimelineStatusEl.textContent = 'Lease timeline: no lease history.';
    const empty = document.createElement('p');
    empty.className = 'activity-empty';
    empty.textContent = 'No lease history.';
    extensionsLeaseTimelineEl.replaceChildren(empty);
    return;
  }
  const minSince = Math.min(...bars.map((bar) => bar.since));
  const maxUntil = Math.max(...bars.map((bar) => bar.until));
  const range = zoomedWindow(minSince, maxUntil, leaseZoom, leaseCenter);
  setLeaseZoomControls(range);
  const visibleBars = bars.filter((bar) => bar.since <= range.end && bar.until >= range.start);
  const lanes = [];
  for (const bar of visibleBars) {
    if (!lanes.includes(bar.slotId)) lanes.push(bar.slotId);
  }
  const span = range.end - range.start;
  const left = 96;
  const right = 624;
  const top = 10;
  const rowHeight = 24;
  const axisY = top + lanes.length * rowHeight + 6;
  const height = axisY + 20;
  const xOf = (timestamp) =>
    span <= 0
      ? (left + right) / 2
      : left +
        ((Math.min(Math.max(timestamp, range.start), range.end) - range.start) / span) *
          (right - left);
  const svg = svgNode('svg', {
    viewBox: `0 0 640 ${height}`,
    role: 'img',
    'aria-label': `Extension lease timeline: ${visibleBars.length} ${visibleBars.length === 1 ? 'bar' : 'bars'} across ${lanes.length} ${lanes.length === 1 ? 'slot' : 'slots'}`,
    class: 'lease-chart',
  });
  svg.append(
    svgNode('line', {
      class: 'lease-axis',
      x1: String(left),
      x2: String(right),
      y1: String(axisY),
      y2: String(axisY),
    }),
  );
  for (const [index, lane] of lanes.entries()) {
    const label = svgNode('text', {
      class: 'lease-row-label',
      x: '0',
      y: String(top + index * rowHeight + 14),
    });
    label.textContent = lane;
    svg.append(label);
  }
  for (const [timestamp, anchor, x] of [
    [range.start, 'start', left],
    [range.end, 'end', right],
  ]) {
    const label = svgNode('text', {
      class: 'lease-time-label',
      x: String(x),
      y: String(axisY + 14),
      'text-anchor': anchor,
    });
    label.textContent = new Date(timestamp).toISOString();
    svg.append(label);
  }
  for (const bar of visibleBars) {
    const clippedSince = Math.max(bar.since, range.start);
    const clippedUntil = Math.min(bar.until, range.end);
    const x = xOf(clippedSince);
    const width = Math.max(2, xOf(clippedUntil) - x);
    const className = bar.history
      ? `lease-bar lease-bar-history lease-bar-${bar.state}`
      : `lease-bar lease-bar-${bar.state}`;
    const rect = svgNode('rect', {
      class: className,
      x: String(x),
      y: String(top + lanes.indexOf(bar.slotId) * rowHeight + 4),
      width: String(width),
      height: '14',
      rx: '3',
    });
    const title = document.createElementNS(SVG_NAMESPACE, 'title');
    title.textContent = `${new Date(bar.since).toISOString()} ${bar.slotId} ${bar.version} ${bar.state}`;
    rect.append(title);
    svg.append(rect);
  }
  extensionsLeaseWindowEl.textContent = `Window: ${new Date(range.start).toISOString()} to ${new Date(range.end).toISOString()} showing ${visibleBars.length} of ${bars.length} ${bars.length === 1 ? 'bar' : 'bars'}`;
  extensionsLeaseTimelineStatusEl.textContent = `Lease timeline: ${visibleBars.length} ${visibleBars.length === 1 ? 'bar' : 'bars'} across ${lanes.length} ${lanes.length === 1 ? 'slot' : 'slots'}.`;
  extensionsLeaseTimelineEl.replaceChildren(svg);
}

function renderExtensionTimeline(results) {
  activityResults = results;
  const markers = activityMarkers(results);
  if (markers.length === 0) {
    activityZoom = 1;
    activityCenter = null;
    extensionsActivityWindowEl.textContent = 'Window: no activity';
    setActivityZoomControls(null);
    const empty = document.createElement('p');
    empty.className = 'activity-empty';
    empty.textContent = 'No activity timeline.';
    extensionsActivityEl.replaceChildren(empty);
    return;
  }
  const range = activityRange(markers, activityZoom, activityCenter);
  const visible = markers.filter(
    (marker) => marker.timestamp >= range.start && marker.timestamp <= range.end,
  );
  setActivityZoomControls(range);
  extensionsActivityWindowEl.textContent = `Window: ${new Date(range.start).toISOString()} to ${new Date(range.end).toISOString()} showing ${visible.length} of ${markers.length} markers`;
  const lanes = [];
  for (const marker of visible) {
    if (!lanes.includes(marker.lane)) lanes.push(marker.lane);
  }
  const left = 96;
  const right = 624;
  const top = 10;
  const rowHeight = 24;
  const axisY = top + Math.max(1, lanes.length) * rowHeight + 6;
  const height = axisY + 20;
  const span = range.end - range.start;
  const xOf = (timestamp) =>
    span <= 0 ? (left + right) / 2 : left + ((timestamp - range.start) / span) * (right - left);
  const svg = svgNode('svg', {
    viewBox: `0 0 640 ${height}`,
    role: 'img',
    'aria-label': `Extension activity timeline: ${visible.length} markers across ${lanes.length} lanes`,
    class: 'activity-chart',
  });
  svg.append(
    svgNode('line', {
      class: 'activity-axis',
      x1: String(left),
      x2: String(right),
      y1: String(axisY),
      y2: String(axisY),
    }),
  );
  for (const [index, lane] of lanes.entries()) {
    const label = svgNode('text', {
      class: 'activity-lane-label',
      x: '0',
      y: String(top + index * rowHeight + 14),
    });
    label.textContent = lane;
    svg.append(label);
  }
  if (visible.length === 0) {
    const note = svgNode('text', {
      class: 'activity-window-empty',
      x: String(left),
      y: String(top + 12),
    });
    note.textContent = 'No markers in window.';
    svg.append(note);
  }
  for (const [timestamp, anchor, x] of [
    [range.start, 'start', left],
    [range.end, 'end', right],
  ]) {
    const label = svgNode('text', {
      class: 'activity-time-label',
      x: String(x),
      y: String(axisY + 14),
      'text-anchor': anchor,
    });
    label.textContent = new Date(timestamp).toISOString();
    svg.append(label);
  }
  for (const marker of visible) {
    const point = svgNode('circle', {
      class: `activity-point activity-${marker.kind}`,
      cx: String(xOf(marker.timestamp)),
      cy: String(top + lanes.indexOf(marker.lane) * rowHeight + 10),
      r: '4',
    });
    const title = document.createElementNS(SVG_NAMESPACE, 'title');
    title.textContent = `${new Date(marker.timestamp).toISOString()} ${marker.lane} ${marker.label}`;
    point.append(title);
    svg.append(point);
  }
  extensionsActivityEl.replaceChildren(svg);
}

function extensionHistogramQuery(markers) {
  const params = new URLSearchParams();
  if (markers.length === 0) {
    params.set('bucketMs', '60000');
    return params;
  }
  let min = markers[0].timestamp;
  let max = markers[0].timestamp;
  for (const marker of markers) {
    if (marker.timestamp < min) min = marker.timestamp;
    if (marker.timestamp > max) max = marker.timestamp;
  }
  const bucketMs = Math.max(1, Math.ceil((max - min + 1) / 12));
  params.set('bucketMs', String(bucketMs));
  params.set('since', String(min));
  params.set('until', String(max));
  return params;
}

function renderExtensionHistogram(histogram) {
  const buckets = histogram?.buckets ?? [];
  if (buckets.length === 0) {
    extensionsHistogramStatusEl.textContent = 'Histogram: no activity';
    const empty = document.createElement('p');
    empty.className = 'activity-empty';
    empty.textContent = 'No activity histogram.';
    extensionsHistogramEl.replaceChildren(empty);
    return;
  }
  const total = histogram.total ?? 0;
  extensionsHistogramStatusEl.textContent = `Histogram: ${buckets.length} ${buckets.length === 1 ? 'bucket' : 'buckets'}, ${total} ${total === 1 ? 'entry' : 'entries'}.`;
  const left = 40;
  const right = 624;
  const bottom = 96;
  const height = bottom + 30;
  const maxTotal = Math.max(1, ...buckets.map((bucket) => bucket.total));
  const slotWidth = (right - left) / buckets.length;
  const barWidth = Math.max(1, slotWidth - 1);
  const svg = svgNode('svg', {
    viewBox: `0 0 640 ${height}`,
    role: 'img',
    'aria-label': `Extension activity histogram: ${buckets.length} ${buckets.length === 1 ? 'bucket' : 'buckets'}`,
    class: 'histogram-chart',
  });
  svg.append(
    svgNode('line', {
      class: 'histogram-axis',
      x1: String(left),
      x2: String(right),
      y1: String(bottom),
      y2: String(bottom),
    }),
  );
  for (const [index, bucket] of buckets.entries()) {
    if (bucket.total === 0) continue;
    const barHeight = Math.max(2, (bucket.total / maxTotal) * 72);
    const rect = svgNode('rect', {
      class: 'histogram-bar',
      x: String(left + index * slotWidth),
      y: String(bottom - barHeight),
      width: String(barWidth),
      height: String(barHeight),
      rx: '1',
    });
    const title = document.createElementNS(SVG_NAMESPACE, 'title');
    title.textContent = `${new Date(bucket.start).toISOString()} total ${bucket.total} events ${bucket.events} audits ${bucket.audits} failed ${bucket.failedAudits} approvals ${bucket.approvals} releases ${bucket.releaseEvents}`;
    rect.append(title);
    svg.append(rect);
  }
  for (const [timestamp, anchor, x] of [
    [buckets[0].start, 'start', left],
    [buckets[buckets.length - 1].end, 'end', right],
  ]) {
    const label = svgNode('text', {
      class: 'histogram-time-label',
      x: String(x),
      y: String(bottom + 16),
      'text-anchor': anchor,
    });
    label.textContent = new Date(timestamp).toISOString();
    svg.append(label);
  }
  extensionsHistogramEl.replaceChildren(svg);
}

async function refreshExtensionHistogram(results) {
  const request = ++histogramRequest;
  const tenant = tenantEl.value.trim() || 'default';
  const params = extensionHistogramQuery(activityMarkers(results));
  try {
    const response = await fetch(`/workbench/extensions/histogram?${params.toString()}`, {
      headers: { 'x-nova-tenant': tenant },
    });
    const body = await response.json();
    if (request !== histogramRequest) return;
    if (!response.ok) throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    renderExtensionHistogram(body.results);
  } catch (error) {
    if (request !== histogramRequest) return;
    extensionsHistogramStatusEl.textContent = 'Histogram: unavailable';
    const empty = document.createElement('p');
    empty.className = 'activity-empty';
    empty.textContent = 'No activity histogram.';
    extensionsHistogramEl.replaceChildren(empty);
  }
}

function fetchExtensionAuditPage(slotId, before, after) {
  const tenant = tenantEl.value.trim() || 'default';
  const params = new URLSearchParams();
  params.set('limit', String(EXTENSION_AUDIT_PAGE_SIZE));
  if (slotId.length > 0) params.set('slotId', slotId);
  if (before !== null) params.set('before', String(before));
  if (after !== null) params.set('after', String(after));
  return fetch(`/workbench/extensions/audits?${params.toString()}`, {
    headers: { 'x-nova-tenant': tenant },
  }).then(async (response) => {
    const body = await response.json();
    if (!response.ok) throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    return body.results;
  });
}

function renderExtensionAudits() {
  const state = extensionAuditsPage;
  if (state === null) return;
  const { audits, page } = state;
  renderExtensionTable(
    extensionsAuditsBodyEl,
    audits.map((audit) => [
      String(audit.seq),
      audit.slotId,
      audit.action,
      new Date(audit.timestamp).toISOString(),
      audit.ok ? 'ok' : `failed${audit.errorCode === null ? '' : ` ${audit.errorCode}`}`,
      audit.events.length === 0
        ? '-'
        : audit.events
            .map((event) => (event.version === null ? event.type : `${event.type} ${event.version}`))
            .join(' > '),
    ]),
    'No upgrade audit entries.',
    6,
  );
  extensionsAuditsOlderEl.disabled = !page.hasOlder || page.olderCursor === null;
  extensionsAuditsNewerEl.disabled = !page.hasNewer || page.newerCursor === null;
  if (audits.length === 0) {
    extensionsAuditsPageEl.textContent =
      page.total === 0 ? 'No upgrade audit entries.' : 'No audit entries on this page.';
    return;
  }
  const first = audits[0].seq;
  const last = audits[audits.length - 1].seq;
  extensionsAuditsPageEl.textContent = `Showing ${audits.length} of ${page.total} audits (seq ${first}-${last}).`;
}

async function showExtensionAuditPage(slotId, before = null, after = null) {
  const request = ++extensionAuditRequest;
  try {
    const results = await fetchExtensionAuditPage(slotId, before, after);
    if (request !== extensionAuditRequest) return;
    extensionAuditsPage = {
      audits: results.audits ?? [],
      page: results.page,
      slotId,
    };
    renderExtensionAudits();
  } catch (error) {
    if (request !== extensionAuditRequest) return;
    extensionsErrorEl.hidden = false;
    extensionsErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

function renderReleaseManifestBody(release) {
  if (release === null || release === undefined || typeof release.manifestBody !== 'string') {
    extensionsReleaseManifestEl.textContent = 'No manifest body available.';
    return;
  }
  extensionsReleaseManifestEl.textContent = release.manifestTruncated
    ? `${release.manifestBody}\n... (truncated)`
    : release.manifestBody;
}

function releaseTargetState(target) {
  if (target.currentVersion === null) return 'not installed';
  return target.currentVersion === target.version ? 'in sync' : 'pending';
}

function renderReleaseTargets(release) {
  if (release === null || release === undefined) {
    renderExtensionTable(extensionsReleaseTargetsBodyEl, [], 'No release targets.', 5);
    return;
  }
  if (release.targetsValid !== true) {
    renderExtensionTable(
      extensionsReleaseTargetsBodyEl,
      [],
      'Release manifest is not a valid slot declaration.',
      5,
    );
    return;
  }
  renderExtensionTable(
    extensionsReleaseTargetsBodyEl,
    (release.targets ?? []).map((target) => [
      target.slotId,
      target.version,
      target.currentVersion ?? '-',
      releaseTargetState(target),
      target.entry,
    ]),
    'No release targets.',
    5,
  );
}

function renderReleaseDiff(release) {
  const diff = release === null || release === undefined ? null : (release.diff ?? null);
  if (diff === null) {
    extensionsReleaseDiffEl.textContent = 'No accepted manifest declaration.';
    renderExtensionTable(extensionsReleaseChangesBodyEl, [], 'No manifest changes.', 4);
    return;
  }
  extensionsReleaseDiffEl.textContent = `Manifest ${diff.manifest} accepted ${new Date(diff.acceptedAt).toISOString()} | added ${diff.added.length} | removed ${diff.removed.length} | updated ${diff.updated.length} | unchanged ${diff.unchanged}`;
  const updatedKind = (entry) => {
    if (entry.versionChanged && entry.entryChanged) return 'updated (version, entry)';
    if (entry.versionChanged) return 'updated (version)';
    return 'updated (entry)';
  };
  const rows = [
    ...diff.added.map((entry) => [entry.slotId, 'added', '-', `${entry.version} (${entry.entry})`]),
    ...diff.removed.map((entry) => [
      entry.slotId,
      'removed',
      `${entry.version} (${entry.entry})`,
      '-',
    ]),
    ...diff.updated.map((entry) => [
      entry.slotId,
      updatedKind(entry),
      `${entry.fromVersion} (${entry.fromEntry})`,
      `${entry.toVersion} (${entry.toEntry})`,
    ]),
  ];
  renderExtensionTable(extensionsReleaseChangesBodyEl, rows, 'No manifest changes.', 4);
}

function renderReleaseHistory(release) {
  const history = release === null || release === undefined ? [] : (release.history ?? []);
  if (history.length === 0) {
    extensionsReleaseHistoryEl.textContent = 'No accepted declarations.';
    renderExtensionTable(extensionsReleaseHistoryBodyEl, [], 'No accepted declarations.', 3);
    return;
  }
  extensionsReleaseHistoryEl.textContent = `Accepted declarations ${history.length} | newest ${new Date(history[0].acceptedAt).toISOString()}`;
  renderExtensionTable(
    extensionsReleaseHistoryBodyEl,
    history.map((entry) => [
      new Date(entry.acceptedAt).toISOString(),
      String(entry.slots.length),
      entry.slots.map((slot) => `${slot.slotId}@${slot.version} (${slot.entry})`).join(', '),
    ]),
    'No accepted declarations.',
    3,
  );
}

function renderReleaseApprovals(release) {
  const gate = release === null || release === undefined ? null : (release.gate ?? null);
  if (gate === null) {
    extensionsReleaseApprovalsEl.textContent = 'No release approval gate configured.';
    renderExtensionTable(extensionsReleaseApprovalsBodyEl, [], 'No release approvals.', 5);
    return;
  }
  const approvals = gate.approvals ?? [];
  const rules = gate.rules ?? [];
  const freezeWindows = gate.freezeWindows ?? [];
  const managedWindows = gate.managedFreezeWindows ?? [];
  const pending = approvals.filter((approval) => approval.state === 'pending').length;
  const ruleText = rules
    .map((rule) => {
      const parts = [];
      if (rule.slots.length > 0) parts.push(`slot ${rule.slots.join('/')}`);
      parts.push(rule.actions.join('/'));
      if (rule.minMajorDelta !== null) parts.push(`major delta >= ${rule.minMajorDelta}`);
      if (rule.toMajorAtLeast !== null) parts.push(`to major >= ${rule.toMajorAtLeast}`);
      if ((rule.entryPatterns ?? []).length > 0) parts.push(`entry ${rule.entryPatterns.join('/')}`);
      if ((rule.fromEntryPatterns ?? []).length > 0) {
        parts.push(`from-entry ${rule.fromEntryPatterns.join('/')}`);
      }
      if (rule.condition) parts.push(`when ${rule.condition}`);
      parts.push(`quorum ${rule.quorum}`);
      if (rule.ttlMs !== null) parts.push(`ttl ${formatDurationMs(rule.ttlMs)}`);
      if ((rule.freezeWindows ?? []).length > 0) {
        parts.push(`freeze ${rule.freezeWindows.map(formatFreezeWindow).join('/')}`);
      }
      return parts.join(' ');
    })
    .join('; ');
  const freezeText =
    freezeWindows.length === 0
      ? 'none'
      : freezeWindows.map((window) => formatFreezeWindow(window)).join('; ');
  const managedText =
    managedWindows.length === 0
      ? 'none'
      : managedWindows
          .map(
            (entry) =>
              `${entry.id}${entry.enabled ? '' : ' (disabled)'} ${formatFreezeWindow(entry.window)}`,
          )
          .join('; ');
  const archivedWindows = gate.archivedFreezeWindows ?? [];
  const archiveText =
    archivedWindows.length === 0
      ? 'none'
      : `${archivedWindows.length} (latest ${archivedWindows.at(-1).id})`;
  const effectivePolicy = gate.effectivePolicy ?? null;
  const effectiveText =
    effectivePolicy === null
      ? 'off'
      : `${effectivePolicy.freezeWindows.length}w q${effectivePolicy.quorum} src ${effectivePolicy.sources.policyWindows}+${effectivePolicy.sources.ruleWindows}+${effectivePolicy.sources.enabledManagedWindows} frozen ${effectivePolicy.frozenUntil === null ? 'no' : formatDurationMs(Math.max(0, effectivePolicy.frozenUntil - Date.now()))}`;
  const retryText =
    gate.retry === null || gate.retry === undefined
      ? 'default'
      : `${gate.retry.maxAttempts} attempts, ${formatDurationMs(gate.retry.backoffMs)} backoff`;
  const redrive = gate.deadLetterRedrive ?? null;
  const redriveText =
    redrive === null
      ? 'off'
      : `${redrive.maxRedrives}x every ${formatDurationMs(redrive.delayMs)} x${redrive.backoffMultiplier ?? 1} cap ${formatDurationMs(redrive.maxDelayMs ?? redrive.delayMs)}`;
  const broadcastText =
    (gate.webhooks ?? []).length === 0
      ? 'none'
      : gate.webhooks.map((recipient) => recipient.id).join(',');
  const lease = gate.lease ?? null;
  const leaseText =
    lease === null
      ? 'off'
      : lease.holderId === null
        ? `free (local ${lease.localHolderId})`
        : `${lease.holderId}${lease.held ? '*' : ''} t${lease.token} ${lease.expired ? 'expired' : formatDurationMs(Math.max(0, lease.remainingMs))}`;
  const notify = gate.notify ?? null;
  const notifyText =
    notify === null ? 'off' : `${notify.transport} ${notify.target}`;
  const quorumLedger = gate.quorumLedger ?? null;
  const quorumLedgerText =
    quorumLedger === null
      ? 'off'
      : `${quorumLedger.localWriterId} ${quorumLedger.quorum}w rev${quorumLedger.revision} pending ${quorumLedger.pending} committed ${quorumLedger.committed} rejected ${quorumLedger.rejected} expired ${quorumLedger.expired} stale ${quorumLedger.stale}`;
  const webhookSigning = gate.webhookSigning ?? null;
  const signingText =
    webhookSigning === null || webhookSigning.activeKeyId === null
      ? 'none'
      : `${webhookSigning.activeKeyId} (${(webhookSigning.keyIds ?? []).length} keys)`;
  const signingKeys = gate.signingKeys ?? [];
  const signingKeysText =
    signingKeys.length === 0
      ? 'none'
      : signingKeys
          .map(
            (key) =>
              `${key.id}:${key.status}${key.expiresAt === null || key.expiresAt === undefined ? '' : `@${new Date(key.expiresAt).toISOString()}`}`,
          )
          .join(',');
  const revocationText =
    (gate.signingRevocations ?? []).length === 0
      ? 'none'
      : gate.signingRevocations
          .map(
            (entry) =>
              `${entry.keyId}@${new Date(entry.revokedAt).toISOString()}${entry.reason === null || entry.reason === undefined ? '' : ` (${entry.reason})`}`,
          )
          .join(',');
  const toleranceText =
    gate.signatureToleranceMs === null || gate.signatureToleranceMs === undefined
      ? 'default'
      : formatDurationMs(gate.signatureToleranceMs);
  const remindText =
    gate.remindBeforeMs === null || gate.remindBeforeMs === undefined
      ? 'none'
      : formatDurationMs(gate.remindBeforeMs);
  const escalationText =
    (gate.escalations ?? []).length === 0
      ? 'none'
      : gate.escalations.map((step) => formatDurationMs(step.beforeMs)).join(',');
  extensionsReleaseApprovalsEl.textContent = `Policy actions ${gate.actions.join(', ')} | slots ${gate.slots.length === 0 ? 'all' : gate.slots.join(', ')} | quorum ${gate.quorum} | ttl ${gate.ttlMs === null ? 'none' : formatDurationMs(gate.ttlMs)} | remind ${remindText} | escalate ${escalationText} | freeze ${freezeText} | managed freeze ${managedText} | archive ${archiveText} | effective ${effectiveText} | retry ${retryText} | signing ${signingText} | keys ${signingKeysText} | revoked ${revocationText} | tolerance ${toleranceText} | redrive ${redriveText} | broadcast ${broadcastText} | lease ${leaseText} | notify ${notifyText} | quorum-ledger ${quorumLedgerText} | rules ${rules.length}${ruleText === '' ? '' : ` (${ruleText})`} | approvals ${approvals.length} | pending ${pending}`;
  renderExtensionTable(
    extensionsReleaseApprovalsBodyEl,
    approvals.map((approval) => {
      const signoffs = approval.signoffs ?? [];
      const stateLabel =
        approval.state === 'pending' && approval.quorum > 1
          ? `pending ${signoffs.length}/${approval.quorum}`
          : approval.state;
      const expiry =
        approval.state === 'pending' && approval.expiresAt !== null
          ? ` (expires ${new Date(approval.expiresAt).toISOString()})`
          : '';
      const reminded =
        approval.state === 'pending' && approval.remindedAt !== null && approval.remindedAt !== undefined
          ? ` [reminded ${new Date(approval.remindedAt).toISOString()}]`
          : '';
      const escalated =
        approval.state === 'pending' &&
        approval.escalatedLevel !== null &&
        approval.escalatedLevel !== undefined &&
        approval.escalatedAt !== null &&
        approval.escalatedAt !== undefined
          ? ` [escalated L${approval.escalatedLevel} ${new Date(approval.escalatedAt).toISOString()}]`
          : '';
      const webhook =
        approval.state === 'pending' &&
        approval.webhookAt !== null &&
        approval.webhookAt !== undefined
          ? ` [webhook ${new Date(approval.webhookAt).toISOString()}]`
          : '';
      const deadLetters = approval.webhookDeadLetters ?? [];
      const dead =
        approval.state === 'pending' && deadLetters.length > 0
          ? ` [dead letters ${deadLetters.map((entry) => entry.recipient).join(',')}]`
          : '';
      const reminderDead =
        approval.state === 'pending' && approval.reminderDeadLetter !== null && approval.reminderDeadLetter !== undefined
          ? ` [reminder dead letter ${approval.reminderDeadLetter.attempts}]`
          : '';
      const escalationDeadLetters = approval.escalationDeadLetters ?? [];
      const escalationDead =
        approval.state === 'pending' && escalationDeadLetters.length > 0
          ? ` [escalation dead letters ${escalationDeadLetters.map((entry) => `L${entry.level}`).join(',')}]`
          : '';
      const callbackReceipts = approval.callbackReceipts ?? [];
      const callback =
        callbackReceipts.length === 0
          ? ''
          : ` [callback ${callbackReceipts[callbackReceipts.length - 1].decision} ${new Date(callbackReceipts[callbackReceipts.length - 1].receivedAt).toISOString()}]`;
      const decided =
        approval.decidedAt === null
          ? signoffs.length === 0
            ? approval.reason === null
              ? '-'
              : approval.reason
            : `signed by ${signoffs.map((signoff) => (signoff.decidedBy === null ? 'operator' : signoff.decidedBy)).join(', ')}`
          : `${approval.decidedBy === null ? 'operator' : approval.decidedBy} @ ${new Date(approval.decidedAt).toISOString()}${approval.reason === null ? '' : `: ${approval.reason}`}`;
      return [
        approval.slotId,
        approval.action,
        `${approval.toVersion} (${approval.toEntry})`,
        approval.error === null
          ? `${stateLabel}${expiry}${reminded}${escalated}${webhook}${dead}${reminderDead}${escalationDead}${callback}`
          : `${stateLabel}${expiry}${reminded}${escalated}${webhook}${dead}${reminderDead}${escalationDead}${callback}: ${approval.error}`,
        decided,
      ];
    }),
    'No release approvals.',
    5,
  );
}

function renderReleaseWatcher(release) {
  renderReleaseDiff(release);
  renderReleaseHistory(release);
  renderReleaseApprovals(release);
  renderReleaseManifestBody(release);
  renderReleaseTargets(release);
  if (release === null || release === undefined) {
    extensionsReleaseEl.textContent = 'No release manifest configured.';
    const item = document.createElement('li');
    item.textContent = 'No release events.';
    extensionsReleaseEventsEl.replaceChildren(item);
    return;
  }
  extensionsReleaseEl.textContent = `Release manifest ${release.manifest} | running ${release.running ? 'yes' : 'no'} | events ${release.events.length}`;
  if (release.events.length === 0) {
    const item = document.createElement('li');
    item.textContent = 'No release events.';
    extensionsReleaseEventsEl.replaceChildren(item);
    return;
  }
  extensionsReleaseEventsEl.replaceChildren(
    ...release.events.map((event) => {
      const item = document.createElement('li');
      item.textContent = `${new Date(event.timestamp).toISOString()} | ${event.type} | ${event.slotId ?? '-'} | ${event.version ?? '-'}`;
      return item;
    }),
  );
}

function formatDeadline(deadlineAt) {
  const remaining = Math.max(0, deadlineAt - Date.now());
  const seconds = Math.ceil(remaining / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

const FREEZE_WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function formatFreezeMinute(minute) {
  const hours = Math.floor(minute / 60);
  const minutes = minute % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

function formatFreezeWindow(window) {
  const scope = (window.slots ?? []).length > 0 ? ` [${window.slots.join(',')}]` : '';
  if (window.startAt !== null && window.startAt !== undefined) {
    return `one-off ${new Date(window.startAt).toISOString()}..${new Date(window.endAt).toISOString()} UTC${scope}`;
  }
  const days = (window.days ?? []).map((day) => FREEZE_WEEKDAYS[day] ?? `#${day}`).join(',');
  const zone = window.timezone ?? 'UTC';
  return `${days} ${formatFreezeMinute(window.startMinute)}-${formatFreezeMinute(window.endMinute)} ${zone}${scope}`;
}

function formatDurationMs(ms) {
  if (ms < 1000) return `${ms}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function renderLiveAlarmEvents() {
  if (extensionLiveAlarmEvents.length === 0) {
    const item = document.createElement('li');
    item.textContent = 'No live alarm events.';
    extensionsAlarmEventsEl.replaceChildren(item);
    return;
  }
  extensionsAlarmEventsEl.replaceChildren(
    ...extensionLiveAlarmEvents.map((event) => {
      const item = document.createElement('li');
      const actor = typeof event.actor === 'string' ? ` | ${event.actor}` : '';
      const quiet =
        typeof event.snoozedUntil === 'number'
          ? ` | quiet until ${new Date(event.snoozedUntil).toISOString()}`
          : '';
      item.textContent = `${new Date(event.at).toISOString()} | ${event.type} | ${event.kind} | ${event.approvalId}${actor}${quiet}`;
      return item;
    }),
  );
}

let extensionAlarmPage = null;
let extensionAlarmRequest = 0;
let extensionLastResults = null;

function alarmActivityFilterParams(includeLimit = true, before = null) {
  const params = new URLSearchParams();
  if (includeLimit) params.set('limit', '50');
  if (before !== null) params.set('before', String(before));
  const activity = extensionsAlarmFilterActivityEl.value;
  if (activity) params.set('activity', activity);
  const kind = extensionsAlarmFilterKindEl.value;
  if (kind) params.set('kind', kind);
  return params;
}

function updateAlarmExportLink() {
  const params = alarmActivityFilterParams(false);
  params.set('format', 'csv');
  extensionsAlarmExportEl.href = `/workbench/extensions/alarm-activity/export?${params.toString()}`;
}

function renderAlarmActivityEntries(entries) {
  if (entries.length === 0) {
    const item = document.createElement('li');
    item.textContent = 'No alarm activity.';
    extensionsAlarmActivityEl.replaceChildren(item);
    return;
  }
  extensionsAlarmActivityEl.replaceChildren(
    ...entries.map((entry) => {
      const item = document.createElement('li');
      const actor = typeof entry.actor === 'string' ? entry.actor : '-';
      let quiet = '';
      if (typeof entry.snoozedUntil === 'number') {
        const duration = Math.max(0, entry.snoozedUntil - entry.at);
        const state = entry.snoozedUntil > Date.now() ? 'quiet active' : 'quiet ended';
        quiet = ` | quiet ${formatDurationMs(duration)} until ${new Date(entry.snoozedUntil).toISOString()} [${state}]`;
      }
      const sequence = typeof entry.sequence === 'number' ? `#${entry.sequence} | ` : '';
      item.textContent = `${sequence}${new Date(entry.at).toISOString()} | ${entry.kind} ${entry.activity} | ${entry.slotId} | ${entry.approvalId} | ${actor}${quiet}`;
      return item;
    }),
  );
}

function renderAlarmActivity(results) {
  const summary = results.summary;
  const metrics = results.alarmMetrics;
  const actors = metrics?.actors ?? [];
  const actorCount = actors.length;
  extensionsAlarmSummaryEl.textContent = `Alarm activity: acked ${summary?.alarmAcknowledgements ?? metrics?.acknowledgements ?? 0}, snoozed ${summary?.alarmSnoozes ?? metrics?.snoozes ?? 0} across ${actorCount} ${actorCount === 1 ? 'actor' : 'actors'}.`;
  const entries =
    extensionAlarmPage === null ? (results.alarmActivity ?? []) : extensionAlarmPage.entries;
  renderAlarmActivityEntries(entries);
  updateAlarmExportLink();
  extensionsAlarmLoadOlderEl.disabled =
    extensionAlarmPage === null || extensionAlarmPage.page?.hasOlder !== true;
  renderLiveAlarmEvents();
}

function renderAlarmSubscribers(results) {
  const summary = results.summary;
  const subscribers = results.alarmSubscribers ?? [];
  const quotas = results.alarmSubscriberQuotas ?? [];
  const tenants = summary?.alarmSubscriberTenants ?? 0;
  const tenantLabel = tenants === 1 ? 'tenant' : 'tenants';
  extensionsSubscriberSummaryEl.textContent = `Alarm subscribers: ${summary?.alarmSubscribers ?? 0} across ${tenants} ${tenantLabel} (leased ${summary?.leasedAlarmSubscribers ?? 0}).`;
  const now = Date.now();
  renderExtensionTable(
    extensionsSubscribersBodyEl,
    subscribers.map((subscriber) => {
      const lease = subscriber.lease ?? null;
      let types = 'all';
      if (subscriber.types !== null) {
        types = subscriber.types.length === 0 ? 'none' : subscriber.types.join(', ');
      }
      let leaseState = '-';
      if (lease !== null) {
        const state = lease.expiresAt > now ? 'active' : 'expired';
        leaseState = `${new Date(lease.expiresAt).toISOString()} [${state}]`;
      }
      return [
        subscriber.tenant,
        subscriber.name,
        String(subscriber.cursor),
        types,
        lease === null ? '-' : lease.owner,
        leaseState,
        String(subscriber.leaseEpoch),
      ];
    }),
    'No alarm subscribers.',
    7,
  );
  renderExtensionTable(
    extensionsSubscriberQuotasBodyEl,
    quotas.map((quota) => [
      quota.tenant,
      `${quota.subscriberCount}/${quota.subscribers}`,
      `${quota.eventsUsed}/${quota.eventsPerMinute}`,
      quota.windowResetAt === null ? '-' : new Date(quota.windowResetAt).toISOString(),
    ]),
    'No subscriber quotas.',
    4,
  );
}

function reportExtensionFailure(error) {
  extensionsStatusEl.dataset.state = 'error';
  extensionsStatusEl.textContent = 'Extensions observation failed.';
  extensionsErrorEl.hidden = false;
  extensionsErrorEl.textContent = error instanceof Error ? error.message : String(error);
}

async function loadAlarmActivityPage(before = null, appendOlder = false) {
  const request = ++extensionAlarmRequest;
  const tenant = tenantEl.value.trim() || 'default';
  const params = alarmActivityFilterParams(true, before);
  const response = await fetch(`/workbench/extensions/alarm-activity?${params.toString()}`, {
    headers: { 'x-nova-tenant': tenant },
  });
  const body = await response.json();
  if (!response.ok) throw new Error(`${body.code}: ${body.detail ?? body.title}`);
  if (request !== extensionAlarmRequest) return;
  const results = body.results;
  const entries =
    appendOlder && extensionAlarmPage !== null
      ? [...(results.activity ?? []), ...extensionAlarmPage.entries]
      : (results.activity ?? []);
  extensionAlarmPage = { entries, page: results.page ?? null };
  renderAlarmActivityEntries(entries);
  updateAlarmExportLink();
  extensionsAlarmLoadOlderEl.disabled = !(results.page && results.page.hasOlder === true);
}

function refreshFilteredAlarmActivity() {
  if (extensionAlarmPage === null) return;
  const activity = extensionsAlarmFilterActivityEl.value;
  const kind = extensionsAlarmFilterKindEl.value;
  if (!activity && !kind) return;
  void loadAlarmActivityPage(null, false).catch(reportExtensionFailure);
}

async function resetAlarmActivityPage() {
  extensionAlarmRequest += 1;
  extensionAlarmPage = null;
  const activity = extensionsAlarmFilterActivityEl.value;
  const kind = extensionsAlarmFilterKindEl.value;
  if (!activity && !kind) {
    if (extensionLastResults !== null) renderAlarmActivity(extensionLastResults);
    return;
  }
  try {
    await loadAlarmActivityPage(null, false);
  } catch (error) {
    reportExtensionFailure(error);
  }
}

async function loadOlderAlarmActivity() {
  if (extensionAlarmPage === null || extensionAlarmPage.page?.hasOlder !== true) return;
  try {
    await loadAlarmActivityPage(extensionAlarmPage.page.olderCursor, true);
  } catch (error) {
    reportExtensionFailure(error);
  }
}

function snapshotApprovalLabel(approval) {
  const target = approval.targetLsn === null ? '' : ` @ LSN ${approval.targetLsn}`;
  const subject = approval.snapshotId === null ? 'tenant snapshots' : approval.snapshotId;
  let text = `${approval.approvalId} | ${approval.operation} ${subject}${target} | ${approval.state} | requested by ${approval.requestedBy} | expires ${approval.expiresAt ?? 'never'}`;
  const required = typeof approval.requiredApprovals === 'number' ? approval.requiredApprovals : 1;
  const votes = Array.isArray(approval.votes) ? approval.votes : [];
  if (required > 1 || votes.length > 0) {
    text += ` | approvals ${votes.length}/${required}`;
    if (votes.length > 0) {
      text += ` (${votes.map((vote) => vote.principal).join(', ')})`;
    }
  }
  if (approval.decidedBy !== null) text += ` | decided by ${approval.decidedBy}`;
  if (approval.reason !== null) text += ` | reason: ${approval.reason}`;
  if (approval.error !== null) text += ` | error ${approval.error.code}: ${approval.error.message}`;
  return text;
}

const STORAGE_APPROVAL_PAGE_SIZE = 50;
let storageApprovals = [];
let storageApprovalsNextBefore = null;
let storageDeliveries = [];
let storageDeliveriesNextBefore = null;

function storageApprovalQuery() {
  const params = new URLSearchParams();
  params.set('state', storageApprovalStateEl.value);
  params.set('limit', String(STORAGE_APPROVAL_PAGE_SIZE));
  const operation = storageApprovalOperationEl.value;
  if (operation !== 'all') params.set('operation', operation);
  const search = storageApprovalSearchEl.value.trim();
  if (search.length > 0) params.set('q', search);
  return params;
}

function updateStorageApprovalsOlder() {
  storageApprovalOlderEl.disabled = storageApprovalsNextBefore === null;
}

function storageOutboxQuery() {
  const params = new URLSearchParams();
  params.set('state', storageOutboxStateEl.value);
  params.set('limit', String(STORAGE_APPROVAL_PAGE_SIZE));
  return params;
}

function updateStorageDeliveriesOlder() {
  storageOutboxOlderEl.disabled = storageDeliveriesNextBefore === null;
}

function storageOutboxSchedulerLabel(scheduler) {
  if (scheduler === null || scheduler.autoFlushMs === null) return 'Auto flush: disabled.';
  let text = `Auto flush: every ${scheduler.autoFlushMs} ms | runs ${scheduler.runs}`;
  if (scheduler.lastRunAt !== null) text += ` | last ${scheduler.lastRunAt}`;
  if (scheduler.lastResult !== null) {
    text += ` | ${scheduler.lastResult.delivered} delivered, ${scheduler.lastResult.retried} retried, ${scheduler.lastResult.dead} dead`;
  }
  if (scheduler.lastError !== null) text += ` | error ${scheduler.lastError}`;
  return text;
}

function storageOutboxBreakersLabel(breakers) {
  if (!Array.isArray(breakers)) return 'Breakers: unavailable.';
  if (breakers.length === 0) return 'Breakers: none.';
  const parts = breakers.map((breaker) => {
    if (breaker.blocked === true) {
      return `${breaker.endpointId}: open until ${String(breaker.openUntil)} (${breaker.consecutiveFailures} consecutive failures)`;
    }
    if (breaker.consecutiveFailures > 0) {
      return `${breaker.endpointId}: closed (${breaker.consecutiveFailures} consecutive failures)`;
    }
    return `${breaker.endpointId}: healthy`;
  });
  return `Breakers: ${parts.join(' | ')}`;
}

function storageOutboxConcurrencyLabel(concurrency) {
  if (!Array.isArray(concurrency)) return 'Concurrency: unavailable.';
  if (concurrency.length === 0) return 'Concurrency: none.';
  const parts = concurrency.map(
    (entry) => `${entry.endpointId} ${entry.inFlight}/${entry.maxConcurrent}`,
  );
  return `Concurrency: ${parts.join(' | ')}`;
}

function storageApprovalCallbackLabel(callback) {
  if (callback === null || typeof callback !== 'object') {
    return 'Callback verification: unavailable.';
  }
  if (callback.enabled === true) {
    const extras = [];
    if (typeof callback.keyId === 'string') extras.push(`key ${callback.keyId}`);
    const previous = Array.isArray(callback.previousKeyIds) ? callback.previousKeyIds : [];
    if (previous.length > 0) extras.push(`previous keys ${previous.join(', ')}`);
    if (typeof callback.nonceTtlMs === 'number') {
      extras.push(`nonce ttl ${callback.nonceTtlMs} ms`);
    }
    const suffix = extras.length === 0 ? '' : ` | ${extras.join(' | ')}`;
    return `Callback verification: enabled (max skew ${callback.maxSkewMs} ms${suffix}).`;
  }
  return 'Callback verification: disabled.';
}

function storageOutboxPolicyLabel(policy) {
  if (policy === null || typeof policy !== 'object') return 'Policy: unavailable.';
  if (policy.enabled !== true) return 'Policy: disabled.';
  const ttl =
    policy.deliveryTtlMs === null
      ? 'delivery ttl disabled'
      : `delivery ttl ${policy.deliveryTtlMs} ms`;
  const priorities =
    policy.eventPriorities !== null && typeof policy.eventPriorities === 'object'
      ? Object.entries(policy.eventPriorities)
          .filter(([, priority]) => priority !== 'normal')
          .map(([event, priority]) => `${event}=${priority}`)
      : [];
  return `Policy: ${ttl} | priorities ${priorities.length === 0 ? 'all normal' : priorities.join(', ')}.`;
}

function storageOutboxMetricsLabel(metrics) {
  if (metrics === null || typeof metrics !== 'object') return 'Metrics: unavailable.';
  const expired = typeof metrics.expired === 'number' ? metrics.expired : 0;
  let text = `Metrics: ${metrics.pending} pending, ${metrics.due} due, ${metrics.inFlight} in flight, ${metrics.delivered} delivered, ${metrics.dead} dead, ${expired} expired`;
  if (metrics.latency !== null && typeof metrics.latency === 'object') {
    text += ` | latency avg ${metrics.latency.averageMs} ms (min ${metrics.latency.minMs}, max ${metrics.latency.maxMs})`;
  }
  if (metrics.oldestPendingAgeMs !== null) {
    text += ` | oldest pending ${metrics.oldestPendingAgeMs} ms`;
  }
  return text;
}

function snapshotDeliveryLabel(delivery) {
  let text = `${delivery.deliveryId} | ${delivery.event} | ${delivery.approvalId} | ${delivery.state} | attempts ${delivery.attempts}`;
  if (delivery.nextAttemptAt !== null) text += ` | next ${delivery.nextAttemptAt}`;
  if (delivery.deliveredAt !== null) text += ` | delivered ${delivery.deliveredAt}`;
  if (delivery.lastStatus !== null) text += ` | status ${delivery.lastStatus}`;
  if (delivery.lastError !== null) text += ` | error ${delivery.lastError}`;
  if (delivery.priority !== undefined && delivery.priority !== 'normal') {
    text += ` | priority ${delivery.priority}`;
  }
  if (delivery.expiresAt !== undefined && delivery.expiresAt !== null) {
    text += ` | expires ${delivery.expiresAt}`;
  }
  if (delivery.expiredAt !== undefined && delivery.expiredAt !== null) {
    text += ` | expired ${delivery.expiredAt}`;
  }
  return text;
}

function renderStorageDeliveries(deliveries) {
  if (deliveries.length === 0) {
    const item = document.createElement('li');
    item.textContent = 'No approval deliveries.';
    storageOutboxEl.replaceChildren(item);
    return;
  }
  storageOutboxEl.replaceChildren(
    ...deliveries.map((delivery) => {
      const item = document.createElement('li');
      const label = document.createElement('span');
      label.className = 'delivery-label';
      label.textContent = snapshotDeliveryLabel(delivery);
      item.append(label);
      if (delivery.state !== 'pending') {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'delivery-action';
        button.dataset.outboxDeliveryId = delivery.deliveryId;
        button.setAttribute('aria-label', `Replay snapshot approval delivery ${delivery.deliveryId}`);
        button.textContent = 'Replay';
        item.append(button);
      }
      return item;
    }),
  );
}

function renderStorageApprovals(approvals) {
  if (approvals.length === 0) {
    const item = document.createElement('li');
    item.textContent = 'No snapshot approvals.';
    storageApprovalsEl.replaceChildren(item);
    return;
  }
  storageApprovalsEl.replaceChildren(
    ...approvals.map((approval) => {
      const item = document.createElement('li');
      const label = document.createElement('span');
      label.className = 'approval-label';
      label.textContent = snapshotApprovalLabel(approval);
      item.append(label);
      if (approval.state === 'pending') {
        for (const [decision, text] of [
          ['approve', 'Approve'],
          ['reject', 'Reject'],
        ]) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'approval-action';
          button.dataset.snapshotApprovalId = approval.approvalId;
          button.dataset.snapshotDecision = decision;
          button.setAttribute('aria-label', `${text} snapshot approval ${approval.approvalId}`);
          button.textContent = text;
          item.append(button);
        }
      }
      return item;
    }),
  );
}

function scheduleJobLabel(job) {
  const outcome =
    job.status === 'captured'
      ? `snapshot ${job.snapshotId}`
      : `error ${job.error}`;
  const retryOf = job.retryOf === null ? '' : ` retryOf ${job.retryOf}`;
  const nextRetry = job.nextRetryAt === null ? '' : ` | next retry ${job.nextRetryAt}`;
  const cancelled =
    job.retryCancelledAt === null
      ? ''
      : ` | retry cancelled ${job.retryCancelledAt}${job.retryCancelledReason ? `: ${job.retryCancelledReason}` : ''}`;
  const suppressed = job.retrySuppressed ? ' | non-retryable' : '';
  const scheduledFor = job.scheduledFor === null ? '' : ` | for ${job.scheduledFor}`;
  return `${job.jobId} | ${job.scheduleId} | ${job.trigger} attempt ${job.attempt}${retryOf} | ${job.status} | ${outcome} | finished ${job.finishedAt}${nextRetry}${cancelled}${suppressed}${scheduledFor}`;
}

function scheduleRunsSummaryLabel(summary) {
  if (summary === null || typeof summary !== 'object') {
    return 'Schedule runs: unavailable.';
  }
  return `Schedule runs: ${summary.total} total | ${summary.captured} captured | ${summary.running} running | ${summary.failed} failed | ${summary.replaced} replaced | ${summary.lease_lost} lease lost | ${summary.cancelled} cancelled | ${summary.abandoned} abandoned | ${summary.unsuccessful} unsuccessful.`;
}

function renderStorageScheduleJobs(jobs) {
  const failed = jobs.filter((job) => job.status === 'failed').length;
  storageScheduleJobsStatusEl.textContent =
    jobs.length === 0
      ? 'Schedule jobs: none.'
      : `Schedule jobs: ${jobs.length} shown, ${failed} failed.`;
  if (jobs.length === 0) {
    const item = document.createElement('li');
    item.textContent = 'No schedule jobs.';
    storageScheduleJobsEl.replaceChildren(item);
    return;
  }
  storageScheduleJobsEl.replaceChildren(
    ...jobs.map((job) => {
      const item = document.createElement('li');
      const label = document.createElement('span');
      label.className = 'schedule-job-label';
      label.textContent = scheduleJobLabel(job);
      item.append(label);
      if (job.status === 'failed') {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'schedule-job-retry';
        button.dataset.scheduleJobId = job.jobId;
        button.dataset.scheduleJobSchedule = job.scheduleId;
        button.setAttribute('aria-label', `Retry snapshot schedule job ${job.jobId}`);
        button.textContent = 'Retry';
        item.append(button);
        if (job.nextRetryAt !== null) {
          const cancel = document.createElement('button');
          cancel.type = 'button';
          cancel.className = 'schedule-job-cancel';
          cancel.dataset.scheduleCancelId = job.jobId;
          cancel.dataset.scheduleCancelSchedule = job.scheduleId;
          cancel.setAttribute(
            'aria-label',
            `Cancel retry for snapshot schedule job ${job.jobId}`,
          );
          cancel.textContent = 'Cancel retry';
          item.append(cancel);
        }
      }
      return item;
    }),
  );
}

function scheduleRetryPolicyLabel(policy) {
  if (policy === null) return '-';
  let text = `${policy.maxRetries} retries, ${policy.baseDelaySeconds}-${policy.maxDelaySeconds} s`;
  if (policy.jitterPercent > 0) text += `, jitter ${policy.jitterPercent}%`;
  if (
    Array.isArray(policy.nonRetryableErrorCodes) &&
    policy.nonRetryableErrorCodes.length > 0
  ) {
    text += `, non-retryable ${policy.nonRetryableErrorCodes.join(',')}`;
  }
  return text;
}

function renderStorageSchedules(schedules) {
  if (schedules.length === 0) {
    renderExtensionTable(storageSchedulesBodyEl, [], 'No retention schedules.', 17);
    return;
  }
  storageSchedulesBodyEl.replaceChildren(
    ...schedules.map((schedule) => {
      const row = document.createElement('tr');
      const cells = [
        schedule.scheduleId,
        schedule.table,
        String(schedule.intervalSeconds),
        String(schedule.retention.keepLast),
        schedule.retention.maxAgeSeconds === null
          ? '-'
          : String(schedule.retention.maxAgeSeconds),
        scheduleRetryPolicyLabel(schedule.retryPolicy),
        schedule.concurrencyPolicy,
        schedule.startingDeadlineSeconds === null
          ? '-'
          : `${schedule.startingDeadlineSeconds} s`,
        schedule.activeDeadlineSeconds === null
          ? '-'
          : `${schedule.activeDeadlineSeconds} s`,
        schedule.misfirePolicy,
        String(schedule.missedRunCount),
        schedule.missedRunThreshold === null ? '-' : String(schedule.missedRunThreshold),
        `${schedule.successfulJobsHistoryLimit} ok / ${schedule.failedJobsHistoryLimit} failed`,
        schedule.nextRunAt,
        schedule.lastStatus,
        schedule.paused ? `paused (${schedule.pauseReason ?? 'manual'})` : 'active',
      ];
      for (const text of cells) {
        const cell = document.createElement('td');
        cell.textContent = text;
        row.append(cell);
      }
      const actionCell = document.createElement('td');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'schedule-toggle';
      button.dataset.scheduleToggleId = schedule.scheduleId;
      button.dataset.scheduleToggleAction = schedule.paused ? 'resume' : 'pause';
      button.setAttribute(
        'aria-label',
        `${schedule.paused ? 'Resume' : 'Pause'} snapshot schedule ${schedule.scheduleId}`,
      );
      button.textContent = schedule.paused ? 'Resume' : 'Pause';
      actionCell.append(button);
      row.append(actionCell);
      return row;
    }),
  );
}

function renderStorage(results) {
  const { snapshots, schedules, approvals, backends, deliveries, deliveriesNextBefore } = results;
  storageApprovals = approvals;
  storageApprovalsNextBefore = results.nextBefore ?? null;
  storageDeliveries = deliveries;
  storageDeliveriesNextBefore = deliveriesNextBefore ?? null;
  const totalBytes = snapshots.reduce((sum, snapshot) => sum + snapshot.bytes, 0);
  const pendingApprovals = approvals.filter((approval) => approval.state === 'pending').length;
  const pendingDeliveries = deliveries.filter((delivery) => delivery.state === 'pending').length;
  storageSummaryEl.textContent = `Snapshots ${snapshots.length} (${totalBytes} bytes) | schedules ${schedules.length} | approvals ${pendingApprovals} pending of ${approvals.length} | deliveries ${pendingDeliveries} pending of ${deliveries.length} | backends ${backends.length}`;
  renderExtensionTable(
    storageSnapshotsBodyEl,
    snapshots.map((snapshot) => [
      snapshot.snapshotId,
      snapshot.table,
      String(snapshot.lsn),
      `${snapshot.bytes} B`,
      String(snapshot.chunks.length),
      snapshot.compression,
      snapshot.encryption,
      snapshot.createdAt,
      snapshot.lockedUntil ?? '-',
    ]),
    'No active snapshots.',
    9,
  );
  renderStorageSchedules(schedules);
  storageScheduleRunsStatusEl.textContent = scheduleRunsSummaryLabel(results.runSummary ?? null);
  renderStorageScheduleJobs(results.scheduleJobs ?? []);
  renderExtensionTable(
    storageBackendsBodyEl,
    backends.map((backend) => [
      backend.name,
      backend.package,
      backend.schemes.length === 0 ? '-' : backend.schemes.join(', '),
      String(backend.priority),
    ]),
    'No storage backends.',
    4,
  );
  renderStorageApprovals(approvals);
  updateStorageApprovalsOlder();
  renderStorageDeliveries(deliveries);
  updateStorageDeliveriesOlder();
  storageOutboxSchedulerEl.textContent = storageOutboxSchedulerLabel(results.outboxScheduler ?? null);
  storageOutboxBreakersEl.textContent = storageOutboxBreakersLabel(
    results.outboxScheduler?.breakers ?? null,
  );
  storageOutboxConcurrencyEl.textContent = storageOutboxConcurrencyLabel(
    results.outboxScheduler?.concurrency ?? null,
  );
  storageOutboxPolicyEl.textContent = storageOutboxPolicyLabel(
    results.outboxPolicy ?? null,
  );
  storageOutboxMetricsEl.textContent = storageOutboxMetricsLabel(
    results.outboxMetrics ?? null,
  );
  storageApprovalCallbackEl.textContent = storageApprovalCallbackLabel(
    results.approvalCallback ?? null,
  );
}

async function readStorageResults(tenant) {
  const headers = { 'x-nova-tenant': tenant };
  const approvalQuery = storageApprovalQuery();
  const outboxQuery = storageOutboxQuery();
  const responses = await Promise.all([
    fetch('/snapshots', { headers }),
    fetch('/snapshots/schedules', { headers }),
    fetch(`/snapshots/approvals?${approvalQuery.toString()}`, { headers }),
    fetch('/admin/storage/backends', { headers }),
    fetch(`/snapshots/approvals/outbox?${outboxQuery.toString()}`, { headers }),
    fetch('/snapshots/approvals/outbox/scheduler', { headers }),
    fetch('/snapshots/approvals/outbox/metrics', { headers }),
    fetch('/snapshots/approvals/callback', { headers }),
    fetch('/snapshots/approvals/outbox/policy', { headers }),
    fetch('/snapshots/schedules/runs/summary', { headers }),
  ]);
  const payloads = await Promise.all(
    responses.map(async (response) => {
      const body = await response.json();
      if (!response.ok) throw new Error(`${body.code}: ${body.detail ?? body.title}`);
      return body.results;
    }),
  );
  const schedules = payloads[1].schedules ?? [];
  const jobResponses = await Promise.all(
    schedules.map((schedule) =>
      fetch(`/snapshots/schedules/${encodeURIComponent(schedule.scheduleId)}/jobs?limit=10`, {
        headers,
      }),
    ),
  );
  const jobPayloads = await Promise.all(
    jobResponses.map(async (response) => {
      const body = await response.json();
      if (!response.ok) throw new Error(`${body.code}: ${body.detail ?? body.title}`);
      return body.results;
    }),
  );
  const scheduleJobs = jobPayloads
    .flatMap((payload) => payload.jobs ?? [])
    .sort((left, right) => Number(right.jobId.slice(1)) - Number(left.jobId.slice(1)));
  return {
    snapshots: payloads[0].snapshots ?? [],
    schedules,
    scheduleJobs,
    approvals: payloads[2].approvals ?? [],
    nextBefore: payloads[2].nextBefore ?? null,
    backends: payloads[3].backends ?? [],
    deliveries: payloads[4].deliveries ?? [],
    deliveriesNextBefore: payloads[4].nextBefore ?? null,
    outboxScheduler: payloads[5] ?? null,
    outboxMetrics: payloads[6] ?? null,
    approvalCallback: payloads[7] ?? null,
    outboxPolicy: payloads[8] ?? null,
    runSummary: payloads[9]?.summary ?? null,
  };
}

async function loadStorage() {
  storageErrorEl.hidden = true;
  storageErrorEl.textContent = '';
  storageStatusEl.dataset.state = 'loading';
  storageStatusEl.textContent = 'Loading storage...';
  try {
    const results = await readStorageResults(tenantEl.value.trim() || 'default');
    renderStorage(results);
    storageStatusEl.dataset.state = 'ready';
    storageStatusEl.textContent = `Storage observed: ${results.snapshots.length} active snapshots, ${results.schedules.length} schedules, ${results.approvals.length} approvals, ${results.deliveries.length} deliveries.`;
    ensureStorageLive();
    return true;
  } catch (error) {
    storageStatusEl.dataset.state = 'error';
    storageStatusEl.textContent = 'Storage observation failed.';
    storageErrorEl.hidden = false;
    storageErrorEl.textContent = error instanceof Error ? error.message : String(error);
    return false;
  }
}

const STORAGE_ACTIVITY_LIMIT = 50;
let storageActivity = [];
let storageLiveEnabled = true;
let storageLiveAbort = null;
let storageLiveTenant = null;
let storageLiveLastEventId = null;
let storageLiveRefreshTimer = null;
let storageActivityHistoryRequest = 0;

function storageActivityLabel(event) {
  const subject =
    typeof event.subjectId === 'string' && event.subjectId.length > 0
      ? ` [${event.subjectId}]`
      : '';
  return `${event.at} | ${event.type}${subject} | ${event.summary}`;
}

function storageActivityMetricsLabel(metrics) {
  if (metrics === null || typeof metrics !== 'object') {
    return 'Activity stream metrics: unavailable.';
  }
  return `Activity streams: ${metrics.openedStreams ?? 0} opened, ${metrics.activeStreams ?? 0} active, ${metrics.slowConsumerCloses ?? 0} slow-consumer closes, ${metrics.droppedFrames ?? 0} dropped frames, ${metrics.droppedBytes ?? 0} dropped bytes.`;
}

async function loadStorageActivityMetrics() {
  const tenant = tenantEl.value.trim() || 'default';
  try {
    const response = await fetch('/snapshots/events/metrics', {
      headers: { 'x-nova-tenant': tenant },
    });
    if (!response.ok) {
      throw new Error(`activity metrics failed with HTTP ${response.status}`);
    }
    const payload = await response.json();
    storageActivityMetricsEl.textContent = storageActivityMetricsLabel(payload.results ?? null);
  } catch {
    storageActivityMetricsEl.textContent = 'Activity stream metrics: unavailable.';
  }
}

function storageActivitySubjectMatchesPattern(pattern, subject) {
  let patternIndex = 0;
  let subjectIndex = 0;
  let starIndex = -1;
  let starSubjectIndex = 0;
  while (subjectIndex < subject.length) {
    if (
      patternIndex < pattern.length &&
      (pattern[patternIndex] === '?' || pattern[patternIndex] === subject[subjectIndex])
    ) {
      patternIndex += 1;
      subjectIndex += 1;
    } else if (patternIndex < pattern.length && pattern[patternIndex] === '*') {
      starIndex = patternIndex;
      starSubjectIndex = subjectIndex;
      patternIndex += 1;
    } else if (starIndex !== -1) {
      patternIndex = starIndex + 1;
      starSubjectIndex += 1;
      subjectIndex = starSubjectIndex;
    } else {
      return false;
    }
  }
  while (patternIndex < pattern.length && pattern[patternIndex] === '*') patternIndex += 1;
  return patternIndex === pattern.length;
}

function storageActivitySubjectMatchesTopic(topic, subject) {
  const patternTokens = topic.split('.');
  const subjectTokens = subject.split('.');
  const trailing = patternTokens[patternTokens.length - 1] === '>';
  if (
    trailing
      ? subjectTokens.length < patternTokens.length
      : subjectTokens.length !== patternTokens.length
  ) {
    return false;
  }
  const fixed = trailing ? patternTokens.length - 1 : patternTokens.length;
  for (let index = 0; index < fixed; index += 1) {
    const token = patternTokens[index];
    if (token !== '*' && token !== subjectTokens[index]) return false;
  }
  return true;
}

function storageActivityMatchesFilter(event) {
  const filter = storageActivityTypeEl.value;
  const subject = storageActivitySubjectEl.value.trim();
  const pattern = storageActivityPatternEl.value.trim();
  const topic = storageActivityTopicEl.value.trim();
  const subjectId = typeof event.subjectId === 'string' ? event.subjectId : null;
  return (
    (filter === '' || event.type === filter) &&
    (subject === '' || event.subjectId === subject) &&
    (pattern === '' ||
      (subjectId !== null && storageActivitySubjectMatchesPattern(pattern, subjectId))) &&
    (topic === '' ||
      (subjectId !== null && storageActivitySubjectMatchesTopic(topic, subjectId)))
  );
}

function renderStorageActivity() {
  if (storageActivity.length === 0) {
    const item = document.createElement('li');
    item.textContent =
      storageActivitySubjectEl.value.trim() !== '' ||
      storageActivityPatternEl.value.trim() !== '' ||
      storageActivityTopicEl.value.trim() !== ''
        ? 'No storage activity for this filter.'
        : storageActivityTypeEl.value === ''
          ? 'No storage activity.'
          : 'No storage activity for this type.';
    storageActivityEl.replaceChildren(item);
    return;
  }
  storageActivityEl.replaceChildren(
    ...storageActivity.map((event) => {
      const item = document.createElement('li');
      item.dataset.storageEventId = event.eventId;
      item.textContent = storageActivityLabel(event);
      return item;
    }),
  );
}

function mergeStorageActivity(incoming) {
  const byId = new Map();
  for (const event of [...incoming, ...storageActivity]) {
    if (!storageActivityMatchesFilter(event)) continue;
    byId.set(event.eventId, event);
  }
  storageActivity = [...byId.values()]
    .sort((left, right) => right.sequence - left.sequence)
    .slice(0, STORAGE_ACTIVITY_LIMIT);
  renderStorageActivity();
}

function recordStorageActivity(event) {
  if (
    event === null ||
    typeof event !== 'object' ||
    typeof event.eventId !== 'string' ||
    typeof event.sequence !== 'number'
  ) {
    return;
  }
  storageLiveLastEventId = event.eventId;
  if (storageActivityMatchesFilter(event)) mergeStorageActivity([event]);
  if (storageLiveRefreshTimer !== null) clearTimeout(storageLiveRefreshTimer);
  storageLiveRefreshTimer = setTimeout(() => {
    storageLiveRefreshTimer = null;
    void refreshStorageFromActivity();
  }, 120);
}

async function loadStorageActivityHistory() {
  const generation = ++storageActivityHistoryRequest;
  const tenant = tenantEl.value.trim() || 'default';
  const filter = storageActivityTypeEl.value;
  const subject = storageActivitySubjectEl.value.trim();
  const pattern = storageActivityPatternEl.value.trim();
  const topic = storageActivityTopicEl.value.trim();
  storageActivityHistoryEl.textContent = 'Activity history: loading...';
  try {
    const params = new URLSearchParams({ limit: String(STORAGE_ACTIVITY_LIMIT) });
    if (filter !== '') params.set('type', filter);
    if (subject !== '') params.set('subject', subject);
    if (pattern !== '') params.set('subjectPattern', pattern);
    if (topic !== '') params.set('subjectTopic', topic);
    const response = await fetch(`/snapshots/events/history?${params.toString()}`, {
      headers: { 'x-nova-tenant': tenant },
    });
    const payload = await response.json();
    if (generation !== storageActivityHistoryRequest) return;
    if (!response.ok) {
      throw new Error(
        `${payload.code}: ${payload.detail ?? payload.title ?? response.status}`,
      );
    }
    const results = payload.results ?? {};
    const events = Array.isArray(results.events) ? results.events : [];
    mergeStorageActivity(events);
    const scope =
      subject !== ''
        ? `${filter === '' ? 'all types' : filter} subject ${subject}`
        : pattern !== ''
          ? `${filter === '' ? 'all types' : filter} subject matching ${pattern}`
          : topic !== ''
            ? `${filter === '' ? 'all types' : filter} subject topic ${topic}`
            : filter === ''
              ? 'all types'
              : filter;
    storageActivityHistoryEl.textContent = `Activity history: ${events.length} event(s) for ${scope}.`;
    void loadStorageActivityMetrics();
  } catch (error) {
    if (generation !== storageActivityHistoryRequest) return;
    storageActivityHistoryEl.textContent = 'Activity history failed.';
    storageErrorEl.hidden = false;
    storageErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function exportStorageActivity() {
  const generation = ++storageActivityHistoryRequest;
  const tenant = tenantEl.value.trim() || 'default';
  const filter = storageActivityTypeEl.value;
  const subject = storageActivitySubjectEl.value.trim();
  const pattern = storageActivityPatternEl.value.trim();
  const topic = storageActivityTopicEl.value.trim();
  const params = new URLSearchParams();
  if (filter !== '') params.set('type', filter);
  if (subject !== '') params.set('subject', subject);
  if (pattern !== '') params.set('subjectPattern', pattern);
  if (topic !== '') params.set('subjectTopic', topic);
  const query = params.toString();
  try {
    const response = await fetch(`/snapshots/events/export${query === '' ? '' : `?${query}`}`, {
      headers: { 'x-nova-tenant': tenant },
    });
    if (!response.ok) {
      throw new Error(`activity export failed with HTTP ${response.status}`);
    }
    const text = await response.text();
    const exported = Number(response.headers.get('x-nova-storage-exported') ?? '0');
    const url = URL.createObjectURL(new Blob([text], { type: 'application/x-ndjson' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    const patternSegment = pattern.replace(/[^A-Za-z0-9._-]/g, '_');
    const topicSegment = topic.replace(/[^A-Za-z0-9._-]/g, '_');
    anchor.download = `storage-activity-${tenant}${filter === '' ? '' : `-${filter}`}${subject === '' ? '' : `-subject-${subject}`}${patternSegment === '' ? '' : `-pattern-${patternSegment}`}${topicSegment === '' ? '' : `-topic-${topicSegment}`}.ndjson`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    if (generation === storageActivityHistoryRequest) {
      storageActivityHistoryEl.textContent = `Activity export: ${exported} event(s) downloaded.`;
    }
  } catch (error) {
    storageErrorEl.hidden = false;
    storageErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function refreshStorageFromActivity() {
  try {
    const results = await readStorageResults(tenantEl.value.trim() || 'default');
    renderStorage(results);
  } catch {
    // Live refreshes stay silent; the explicit Refresh button reports failures.
  }
}

function handleStorageActivityFrame(frame) {
  let eventName = 'message';
  let data = '';
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) eventName = line.slice(6).trim();
    else if (line.startsWith('data:')) data += line.slice(5).trim();
  }
  if (data.length === 0 || eventName !== 'storage') return;
  try {
    recordStorageActivity(JSON.parse(data));
  } catch {
    // Malformed frames are dropped instead of replacing the timeline.
  }
}

function setStorageLivePressed(active) {
  storageLiveEl.setAttribute('aria-pressed', active ? 'true' : 'false');
  storageLiveEl.textContent = active ? 'Pause activity' : 'Live activity';
}

function stopStorageLive() {
  const controller = storageLiveAbort;
  storageLiveAbort = null;
  if (controller !== null) controller.abort();
  setStorageLivePressed(false);
  storageLiveStatusEl.dataset.state = 'idle';
  storageLiveStatusEl.textContent = 'Activity stream: paused.';
}

async function startStorageLive() {
  const tenant = tenantEl.value.trim() || 'default';
  if (storageLiveAbort !== null && storageLiveTenant === tenant) return;
  if (storageLiveAbort !== null) storageLiveAbort.abort();
  if (storageLiveTenant !== tenant) {
    storageLiveLastEventId = null;
    storageActivityHistoryRequest += 1;
    storageActivityHistoryEl.textContent = 'Activity history: live timeline only.';
    storageActivityMetricsEl.textContent = 'Activity stream metrics: unavailable.';
    void loadStorageActivityMetrics();
    if (storageActivity.length > 0) {
      storageActivity = [];
      renderStorageActivity();
    }
  }
  storageLiveTenant = tenant;
  const controller = new AbortController();
  storageLiveAbort = controller;
  setStorageLivePressed(true);
  storageLiveStatusEl.dataset.state = 'loading';
  storageLiveStatusEl.textContent = `Activity stream: connecting to ${tenant}...`;
  try {
    while (!controller.signal.aborted) {
      const headers = { 'x-nova-tenant': tenant };
      if (storageLiveLastEventId !== null) headers['last-event-id'] = storageLiveLastEventId;
      const response = await fetch('/snapshots/events?limit=50&maxEvents=500&queueLimit=64&queueMaxBytes=262144', {
        headers,
        signal: controller.signal,
      });
      if (!response.ok || response.body === null) {
        let detail = `activity stream failed with HTTP ${response.status}`;
        try {
          const payload = await response.json();
          if (payload && typeof payload === 'object' && typeof payload.code === 'string') {
            detail = `${payload.code}: ${payload.detail ?? payload.title ?? ''}`.trim();
          }
        } catch {
          // Keep the HTTP status when the refusal has no JSON envelope.
        }
        throw new Error(detail);
      }
      storageLiveStatusEl.dataset.state = 'ready';
      storageLiveStatusEl.textContent = `Activity stream: live for tenant ${tenant}.`;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let index = buffer.indexOf('\n\n');
        while (index >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          if (frame.length > 0) handleStorageActivityFrame(frame);
          index = buffer.indexOf('\n\n');
        }
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      storageLiveLastEventId = null;
      storageLiveStatusEl.dataset.state = 'error';
      storageLiveStatusEl.textContent = 'Activity stream failed.';
      storageErrorEl.hidden = false;
      storageErrorEl.textContent = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (storageLiveAbort === controller) {
      storageLiveAbort = null;
      setStorageLivePressed(false);
    }
  }
}

function ensureStorageLive() {
  if (!storageLiveEnabled) return;
  const tenant = tenantEl.value.trim() || 'default';
  if (storageLiveAbort !== null && storageLiveTenant === tenant) return;
  void startStorageLive();
}

function toggleStorageLive() {
  if (storageLiveEnabled) {
    storageLiveEnabled = false;
    stopStorageLive();
    return;
  }
  storageLiveEnabled = true;
  void startStorageLive();
}

async function decideSnapshotApproval(approvalId, decision) {
  storageErrorEl.hidden = true;
  storageErrorEl.textContent = '';
  storageStatusEl.dataset.state = 'loading';
  storageStatusEl.textContent = `Submitting ${decision} for ${approvalId}...`;
  try {
    const tenant = tenantEl.value.trim() || 'default';
    const reason = storageApprovalReasonEl.value;
    const principal = storagePrincipalEl.value.trim();
    const headers = { 'content-type': 'application/json', 'x-nova-tenant': tenant };
    if (principal.length > 0) headers['x-nova-principal'] = principal;
    const response = await fetch(
      `/snapshots/approvals/${encodeURIComponent(approvalId)}/${decision}`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(reason.length === 0 ? {} : { reason }),
      },
    );
    const body = await response.json();
    if (!response.ok) throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    const approval = body.results?.approval;
    const refreshed = await loadStorage();
    if (refreshed && approval !== undefined && approval.state === 'pending') {
      const required = typeof approval.requiredApprovals === 'number' ? approval.requiredApprovals : 1;
      const votes = Array.isArray(approval.votes) ? approval.votes.length : 0;
      storageStatusEl.dataset.state = 'ready';
      storageStatusEl.textContent = `Approval recorded: ${approval.approvalId} (${votes} of ${required} approvals).`;
    }
  } catch (error) {
    storageStatusEl.dataset.state = 'error';
    storageStatusEl.textContent = 'Storage approval failed.';
    storageErrorEl.hidden = false;
    storageErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function loadOlderStorageApprovals() {
  const before = storageApprovalsNextBefore;
  if (before === null) return;
  storageErrorEl.hidden = true;
  storageErrorEl.textContent = '';
  storageStatusEl.dataset.state = 'loading';
  storageStatusEl.textContent = 'Loading older approvals...';
  try {
    const tenant = tenantEl.value.trim() || 'default';
    const params = storageApprovalQuery();
    params.set('before', before);
    const response = await fetch(`/snapshots/approvals?${params.toString()}`, {
      headers: { 'x-nova-tenant': tenant },
    });
    const body = await response.json();
    if (!response.ok) throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    const older = body.results?.approvals ?? [];
    storageApprovals = [...older, ...storageApprovals];
    storageApprovalsNextBefore = body.results?.nextBefore ?? null;
    renderStorageApprovals(storageApprovals);
    updateStorageApprovalsOlder();
    storageStatusEl.dataset.state = 'ready';
    storageStatusEl.textContent = `Loaded ${older.length} older approvals (${storageApprovals.length} shown).`;
  } catch (error) {
    storageStatusEl.dataset.state = 'error';
    storageStatusEl.textContent = 'Storage approval page failed.';
    storageErrorEl.hidden = false;
    storageErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function sweepSnapshotApprovals() {
  storageErrorEl.hidden = true;
  storageErrorEl.textContent = '';
  storageStatusEl.dataset.state = 'loading';
  storageStatusEl.textContent = 'Sweeping snapshot approvals...';
  try {
    const tenant = tenantEl.value.trim() || 'default';
    const response = await fetch('/snapshots/approvals/sweep', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-nova-tenant': tenant },
      body: JSON.stringify({}),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    const expired = body.results?.expired ?? [];
    const reminders = body.results?.reminders ?? [];
    const refreshed = await loadStorage();
    if (refreshed) {
      storageStatusEl.dataset.state = 'ready';
      storageStatusEl.textContent = `Approval sweep completed: ${expired.length} expired, ${reminders.length} reminded.`;
    }
  } catch (error) {
    storageStatusEl.dataset.state = 'error';
    storageStatusEl.textContent = 'Storage approval sweep failed.';
    storageErrorEl.hidden = false;
    storageErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function flushSnapshotDeliveryOutbox() {
  storageErrorEl.hidden = true;
  storageErrorEl.textContent = '';
  storageStatusEl.dataset.state = 'loading';
  storageStatusEl.textContent = 'Flushing approval deliveries...';
  try {
    const tenant = tenantEl.value.trim() || 'default';
    const response = await fetch('/snapshots/approvals/outbox/flush', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-nova-tenant': tenant },
      body: JSON.stringify({}),
    });
    const body = await response.json();
    if (!response.ok) throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    const flushed = body.results ?? {};
    const refreshed = await loadStorage();
    if (refreshed) {
      storageStatusEl.dataset.state = 'ready';
      storageStatusEl.textContent = `Delivery flush completed: ${flushed.delivered ?? 0} delivered, ${flushed.retried ?? 0} retried, ${flushed.dead ?? 0} dead.`;
    }
  } catch (error) {
    storageStatusEl.dataset.state = 'error';
    storageStatusEl.textContent = 'Storage outbox flush failed.';
    storageErrorEl.hidden = false;
    storageErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function replaySnapshotDelivery(deliveryId) {
  storageErrorEl.hidden = true;
  storageErrorEl.textContent = '';
  storageStatusEl.dataset.state = 'loading';
  storageStatusEl.textContent = `Replaying delivery ${deliveryId}...`;
  try {
    const tenant = tenantEl.value.trim() || 'default';
    const response = await fetch(
      `/snapshots/approvals/outbox/${encodeURIComponent(deliveryId)}/replay`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-nova-tenant': tenant },
        body: JSON.stringify({}),
      },
    );
    const body = await response.json();
    if (!response.ok) throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    const delivery = body.results?.delivery;
    const refreshed = await loadStorage();
    if (refreshed && delivery !== undefined) {
      storageStatusEl.dataset.state = 'ready';
      storageStatusEl.textContent = `Delivery replayed: ${delivery.deliveryId} is ${delivery.state}.`;
    }
  } catch (error) {
    storageStatusEl.dataset.state = 'error';
    storageStatusEl.textContent = 'Storage delivery replay failed.';
    storageErrorEl.hidden = false;
    storageErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function retrySnapshotScheduleJob(scheduleId, jobId) {
  storageErrorEl.hidden = true;
  storageErrorEl.textContent = '';
  storageStatusEl.dataset.state = 'loading';
  storageStatusEl.textContent = `Retrying schedule job ${jobId}...`;
  try {
    const tenant = tenantEl.value.trim() || 'default';
    const response = await fetch(
      `/snapshots/schedules/${encodeURIComponent(scheduleId)}/jobs/${encodeURIComponent(jobId)}/retry`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-nova-tenant': tenant },
        body: JSON.stringify({}),
      },
    );
    const body = await response.json();
    if (!response.ok) throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    const run = body.results;
    const refreshed = await loadStorage();
    if (refreshed && run !== undefined) {
      storageStatusEl.dataset.state = 'ready';
      storageStatusEl.textContent = `Schedule job retried: ${run.jobId} attempt ${run.attempt} (${run.status}).`;
    }
  } catch (error) {
    storageStatusEl.dataset.state = 'error';
    storageStatusEl.textContent = 'Schedule job retry failed.';
    storageErrorEl.hidden = false;
    storageErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function toggleSnapshotSchedule(scheduleId, action) {
  storageErrorEl.hidden = true;
  storageErrorEl.textContent = '';
  storageStatusEl.dataset.state = 'loading';
  storageStatusEl.textContent = `${action === 'pause' ? 'Pausing' : 'Resuming'} schedule ${scheduleId}...`;
  try {
    const tenant = tenantEl.value.trim() || 'default';
    const response = await fetch(
      `/snapshots/schedules/${encodeURIComponent(scheduleId)}/${action}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-nova-tenant': tenant },
        body: JSON.stringify({}),
      },
    );
    const body = await response.json();
    if (!response.ok) throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    const refreshed = await loadStorage();
    if (refreshed) {
      storageStatusEl.dataset.state = 'ready';
      storageStatusEl.textContent = `Schedule ${action === 'pause' ? 'paused' : 'resumed'}: ${scheduleId}.`;
    }
  } catch (error) {
    storageStatusEl.dataset.state = 'error';
    storageStatusEl.textContent = `Schedule ${action === 'pause' ? 'pause' : 'resume'} failed.`;
    storageErrorEl.hidden = false;
    storageErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function cancelSnapshotScheduleRetry(scheduleId, jobId) {
  storageErrorEl.hidden = true;
  storageErrorEl.textContent = '';
  storageStatusEl.dataset.state = 'loading';
  storageStatusEl.textContent = `Cancelling pending retry for schedule job ${jobId}...`;
  try {
    const tenant = tenantEl.value.trim() || 'default';
    const response = await fetch(
      `/snapshots/schedules/${encodeURIComponent(scheduleId)}/jobs/${encodeURIComponent(jobId)}/retry`,
      {
        method: 'DELETE',
        headers: { 'x-nova-tenant': tenant },
      },
    );
    const body = await response.json();
    if (!response.ok) throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    const refreshed = await loadStorage();
    if (refreshed) {
      storageStatusEl.dataset.state = 'ready';
      storageStatusEl.textContent = `Schedule retry cancelled: ${jobId}.`;
    }
  } catch (error) {
    storageStatusEl.dataset.state = 'error';
    storageStatusEl.textContent = 'Schedule retry cancellation failed.';
    storageErrorEl.hidden = false;
    storageErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function loadOlderStorageDeliveries() {
  const before = storageDeliveriesNextBefore;
  if (before === null) return;
  storageErrorEl.hidden = true;
  storageErrorEl.textContent = '';
  storageStatusEl.dataset.state = 'loading';
  storageStatusEl.textContent = 'Loading older deliveries...';
  try {
    const tenant = tenantEl.value.trim() || 'default';
    const params = storageOutboxQuery();
    params.set('before', before);
    const response = await fetch(`/snapshots/approvals/outbox?${params.toString()}`, {
      headers: { 'x-nova-tenant': tenant },
    });
    const body = await response.json();
    if (!response.ok) throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    const older = body.results?.deliveries ?? [];
    storageDeliveries = [...older, ...storageDeliveries];
    storageDeliveriesNextBefore = body.results?.nextBefore ?? null;
    renderStorageDeliveries(storageDeliveries);
    updateStorageDeliveriesOlder();
    storageStatusEl.dataset.state = 'ready';
    storageStatusEl.textContent = `Loaded ${older.length} older deliveries (${storageDeliveries.length} shown).`;
  } catch (error) {
    storageStatusEl.dataset.state = 'error';
    storageStatusEl.textContent = 'Storage delivery page failed.';
    storageErrorEl.hidden = false;
    storageErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

function requireStorageField(element, label) {
  const value = element.value.trim();
  if (value.length === 0) throw new Error(`${label} is required.`);
  return value;
}

function parseStorageInteger(element, label, minimum) {
  const raw = element.value.trim();
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error(`${label} must be an integer of at least ${String(minimum)}.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`${label} must be an integer of at least ${String(minimum)}.`);
  }
  return value;
}

function optionalStorageInteger(element, label, minimum) {
  const raw = element.value.trim();
  if (raw.length === 0) return null;
  return parseStorageInteger(element, label, minimum);
}

function storageRetentionBody() {
  const retention = { keepLast: parseStorageInteger(storageActionKeepLastEl, 'Keep last', 1) };
  const maxAgeSeconds = optionalStorageInteger(storageActionMaxAgeEl, 'Max age seconds', 1);
  if (maxAgeSeconds !== null) retention.maxAgeSeconds = maxAgeSeconds;
  return retention;
}

function storageRetryPolicyBody() {
  const maxRetries = optionalStorageInteger(storageActionRetryMaxEl, 'Max auto retries', 1);
  if (maxRetries === null) return null;
  const baseDelaySeconds = parseStorageInteger(
    storageActionRetryBaseEl,
    'Retry base seconds',
    1,
  );
  const maxDelaySeconds = parseStorageInteger(
    storageActionRetryMaxDelayEl,
    'Retry max delay seconds',
    1,
  );
  if (maxDelaySeconds < baseDelaySeconds) {
    throw new Error('Retry max delay seconds must not be smaller than retry base seconds.');
  }
  const jitterPercent = parseStorageInteger(
    storageActionRetryJitterEl,
    'Retry jitter percent',
    0,
  );
  if (jitterPercent > 50) {
    throw new Error('Retry jitter percent must not exceed 50.');
  }
  const policy = { maxRetries, baseDelaySeconds, maxDelaySeconds, jitterPercent };
  const rawCodes = storageActionNonRetryableEl.value
    .split(',')
    .map((code) => code.trim())
    .filter((code) => code.length > 0);
  if (rawCodes.length > 0) policy.nonRetryableErrorCodes = rawCodes;
  return policy;
}

async function storageActionRequest(tenant) {
  const action = storageActionNameEl.value;
  if (action === 'recycle') return { action, path: '/snapshots/recycle', body: {} };
  if (action === 'tick-schedules') {
    return { action, path: '/snapshots/schedules/tick', body: {} };
  }
  if (action === 'capture') {
    const table = requireStorageField(storageActionTableEl, 'Table');
    const response = await fetch(`/tables/${encodeURIComponent(table)}`, {
      headers: { 'x-nova-tenant': tenant },
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(`${payload.code}: ${payload.detail ?? payload.title}`);
    const lsn = payload.applied;
    if (typeof lsn !== 'number') throw new Error('Table response did not report an applied LSN.');
    return { action, path: '/snapshots', body: { table, lsn, chunks: 1 } };
  }
  if (action === 'restore') {
    const snapshot = requireStorageField(storageActionSnapshotEl, 'Snapshot');
    const targetLsn = optionalStorageInteger(storageActionTargetLsnEl, 'Target LSN', 0);
    return {
      action,
      path: `/snapshots/${encodeURIComponent(snapshot)}/restore`,
      body: targetLsn === null ? {} : { targetLsn },
    };
  }
  if (action === 'lock') {
    const snapshot = requireStorageField(storageActionSnapshotEl, 'Snapshot');
    const seconds = parseStorageInteger(storageActionLockSecondsEl, 'Lock seconds', 1);
    return {
      action,
      path: `/snapshots/${encodeURIComponent(snapshot)}/lock`,
      body: { seconds },
    };
  }
  if (action === 'create-schedule') {
    const table = requireStorageField(storageActionTableEl, 'Table');
    const intervalSeconds = parseStorageInteger(storageActionIntervalEl, 'Interval seconds', 1);
    const startingDeadlineSeconds = optionalStorageInteger(
      storageActionStartingDeadlineEl,
      'Starting deadline seconds',
      1,
    );
    const missedRunThreshold = optionalStorageInteger(
      storageActionMissedThresholdEl,
      'Missed run threshold',
      1,
    );
    const body = {
      table,
      intervalSeconds,
      retention: storageRetentionBody(),
      retryPolicy: storageRetryPolicyBody(),
      misfirePolicy: storageActionMisfireEl.value,
      ...(startingDeadlineSeconds === null ? {} : { startingDeadlineSeconds }),
      ...(missedRunThreshold === null ? {} : { missedRunThreshold }),
    };
    return { action, path: '/snapshots/schedules', body };
  }
  if (action === 'apply-retention') {
    const table = requireStorageField(storageActionTableEl, 'Table');
    return {
      action,
      path: '/snapshots/retention',
      body: { table, retention: storageRetentionBody() },
    };
  }
  throw new Error(`Unsupported storage action ${action}.`);
}

async function runStorageAction(event) {
  event.preventDefault();
  storageErrorEl.hidden = true;
  storageErrorEl.textContent = '';
  storageStatusEl.dataset.state = 'loading';
  storageStatusEl.textContent = 'Submitting storage action...';
  try {
    const tenant = tenantEl.value.trim() || 'default';
    const request = await storageActionRequest(tenant);
    const response = await fetch(request.path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-nova-tenant': tenant },
      body: JSON.stringify(request.body),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(`${payload.code}: ${payload.detail ?? payload.title}`);
    const approval = payload.results?.approval;
    await loadStorage();
    storageStatusEl.dataset.state = 'ready';
    storageStatusEl.textContent =
      response.status === 202 && approval !== undefined
        ? `Approval requested: ${approval.approvalId}.`
        : `Storage action ${request.action} completed.`;
  } catch (error) {
    storageStatusEl.dataset.state = 'error';
    storageStatusEl.textContent = 'Storage action failed.';
    storageErrorEl.hidden = false;
    storageErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

function renderExtensions(results) {
  extensionLastResults = results;
  const summary = results.summary;
  const nearDueMs = results.approvalMetrics?.nearDueMs ?? 0;
  extensionsSummaryEl.textContent = `Slots ${summary.slots.total} (busy ${summary.slots.busy}) | pending approvals ${summary.pendingApprovals} of ${summary.approvals} (expired ${summary.expiredApprovals}, near due ${summary.nearDueApprovals ?? 0}, acked ${summary.acknowledgedApprovals ?? 0}, snoozed ${summary.snoozedApprovals ?? 0}) | rollouts ${summary.rollouts} (ready ${summary.readyRollouts}) | events ${summary.events} | leases ${summary.leases} | audits ${summary.audits} (failed ${summary.failedAudits})`;
  renderExtensionTable(
    extensionsSlotsBodyEl,
    results.slots.map((slot) => [
      slot.slotId,
      slot.restored ? `${slot.state} (restored)` : slot.state,
      slot.version ?? '-',
      slot.installedVersions.length === 0 ? '-' : slot.installedVersions.join(', '),
      slot.busy ? 'yes' : 'no',
    ]),
    'No slots.',
    5,
  );
  renderExtensionTable(
    extensionsRolloutsBodyEl,
    (results.rollouts ?? []).map((rollout) => [
      rollout.slotId,
      rollout.version,
      rollout.policy,
      rollout.phase,
      `${rollout.confirmed.length}/${rollout.nodes.length}`,
      rollout.ready ? 'yes' : 'no',
      rollout.reason ?? '-',
    ]),
    'No rollouts.',
    7,
  );
  renderExtensionTable(
    extensionsLeasesBodyEl,
    (results.leases ?? []).map((lease) => [
      lease.slotId,
      lease.active ?? '-',
      lease.retiring ?? '-',
      lease.revoked.length === 0 ? '-' : lease.revoked.join(', '),
    ]),
    'No upgrade leases.',
    4,
  );
  renderLeaseTimeline(results.leases ?? []);
  renderRolloutProgress(results.rollouts ?? []);
  renderExtensionTimeline(results);
  renderExtensionAudits();
  renderReleaseWatcher(results.releases);
  renderAlarmActivity(results);
  renderAlarmSubscribers(results);
  const overviewAudits = results.audits ?? [];
  const newestAuditSeq = overviewAudits.length === 0 ? null : overviewAudits[overviewAudits.length - 1].seq;
  const auditChanged = newestAuditSeq !== lastOverviewAuditSeq;
  lastOverviewAuditSeq = newestAuditSeq;
  if (auditChanged && extensionAuditsPage !== null && !extensionAuditsPage.page.hasNewer) {
    void showExtensionAuditPage(extensionAuditsPage.slotId, null, null);
  }
  const events = results.events ?? [];
  if (events.length === 0) {
    const item = document.createElement('li');
    item.textContent = 'No recent events.';
    extensionsEventsEl.replaceChildren(item);
  } else {
    extensionsEventsEl.replaceChildren(
      ...events.map((event) => {
        const item = document.createElement('li');
        item.textContent = `${new Date(event.timestamp).toISOString()} | ${event.slotId} | ${event.type} | ${event.version} | ${event.nodeId}`;
        return item;
      }),
    );
  }
  const pending = results.approvals.filter((approval) => approval.state === 'pending');
  if (pending.length === 0) {
    const item = document.createElement('li');
    item.textContent = 'No pending approvals.';
    extensionsApprovalsEl.replaceChildren(item);
    return;
  }
  extensionsApprovalsEl.replaceChildren(
    ...pending.map((approval) => {
      const item = document.createElement('li');
      const label = document.createElement('span');
      const remaining =
        typeof approval.deadlineAt === 'number' ? approval.deadlineAt - Date.now() : null;
      const dueSoon = remaining !== null && remaining > 0 && remaining <= nearDueMs;
      label.className = dueSoon ? 'approval-label approval-due-soon' : 'approval-label';
      const quorum =
        typeof approval.requiredApprovals === 'number' && approval.requiredApprovals > 1
          ? ` [${(approval.signatures ?? []).length}/${approval.requiredApprovals} approvals]`
          : '';
      const reminded =
        typeof approval.reminders === 'number' && approval.reminders > 0
          ? ` [reminded ${approval.reminders}x]`
          : '';
      const escalationLevel =
        typeof approval.escalationCount === 'number' && approval.escalationCount > 1
          ? ` #${approval.escalationCount}`
          : '';
      const escalated =
        typeof approval.escalatedTemplate === 'string'
          ? ` [escalated ${approval.escalatedTemplate}${escalationLevel}]`
          : '';
      const due =
        typeof approval.deadlineAt === 'number'
          ? ` [due in ${formatDeadline(approval.deadlineAt)}]`
          : '';
      const warning = dueSoon ? ' [due soon]' : '';
      const alarmed =
        typeof approval.deadlineAt === 'number' &&
        approval.nearDueAlarmDeadlineAt === approval.deadlineAt
          ? ' [alarmed]'
          : '';
      const alarmRetry =
        typeof approval.nearDueAlarmRetryAt === 'number'
          ? ` [alarm retry ${approval.nearDueAlarmAttempts}]`
          : '';
      const alarmSnoozed =
        typeof approval.nearDueAlarmSnoozedUntil === 'number' ? ' [alarm snoozed]' : '';
      const alarmAck =
        typeof approval.nearDueAlarmAcknowledgedAt === 'number' ? ' [alarm ack]' : '';
      label.textContent = `${approval.slotId} ${approval.action} ${approval.version}${quorum}${reminded}${escalated}${due}${warning}${alarmed}${alarmRetry}${alarmSnoozed}${alarmAck} (${approval.id})`;
      item.append(label);
      for (const [decision, text] of [
        ['approve', 'Approve'],
        ['reject', 'Reject'],
      ]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'approval-action';
        button.dataset.approvalId = approval.id;
        button.dataset.decision = decision;
        button.textContent = text;
        item.append(button);
      }
      return item;
    }),
  );
}

async function decideExtensionApproval(approvalId, decision) {
  extensionsErrorEl.hidden = true;
  extensionsErrorEl.textContent = '';
  try {
    const tenant = tenantEl.value.trim() || 'default';
    const response = await fetch(
      `/workbench/extensions/approvals/${encodeURIComponent(approvalId)}/${decision}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-nova-tenant': tenant },
        body: JSON.stringify({ decidedBy: 'workbench' }),
      },
    );
    const body = await response.json();
    if (!response.ok) throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    await loadExtensions();
  } catch (error) {
    extensionsStatusEl.dataset.state = 'error';
    extensionsStatusEl.textContent = 'Extensions approval failed.';
    extensionsErrorEl.hidden = false;
    extensionsErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

function extensionActionBody(action, version, nodes) {
  const body = {};
  if (version.length > 0) body.version = version;
  if (action === 'rolling-update') {
    body.nodes = nodes
      .split(',')
      .map((node) => node.trim())
      .filter((node) => node.length > 0);
  }
  return body;
}

async function runExtensionAction(event) {
  event.preventDefault();
  extensionsErrorEl.hidden = true;
  extensionsErrorEl.textContent = '';
  const tenant = tenantEl.value.trim() || 'default';
  const slotId = extensionsActionSlotEl.value;
  const action = extensionsActionNameEl.value;
  const version = extensionsActionVersionEl.value.trim();
  try {
    const response = await fetch(
      `/workbench/extensions/slots/${encodeURIComponent(slotId)}/${encodeURIComponent(action)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-nova-tenant': tenant },
        body: JSON.stringify(extensionActionBody(action, version, extensionsActionNodesEl.value)),
      },
    );
    const payload = await response.json();
    if (!response.ok) throw new Error(`${payload.code}: ${payload.detail ?? payload.title}`);
    const approval = payload.results?.approval;
    await loadExtensions();
    if (extensionLiveAbort === null) {
      extensionsStatusEl.dataset.state = 'ready';
      extensionsStatusEl.textContent =
        response.status === 202 && approval !== undefined
          ? `Approval requested: ${approval.id}.`
          : `Action ${action} on ${slotId} completed.`;
    }
  } catch (error) {
    extensionsStatusEl.dataset.state = 'error';
    extensionsStatusEl.textContent = 'Extensions action failed.';
    extensionsErrorEl.hidden = false;
    extensionsErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

let extensionLiveAbort = null;
let extensionLiveOverview = null;
let extensionLiveDigest = null;
let extensionLiveAlarmId = null;

function setExtensionLive(active) {
  extensionsLiveEl.setAttribute('aria-pressed', active ? 'true' : 'false');
  extensionsLiveEl.textContent = active ? 'Stop live' : 'Live updates';
}

function extensionObservationText(overview, live) {
  if (!overview.available) return 'Extensions observation is not configured on this node.';
  return `${live ? 'Live' : 'Extensions observed'}: ${overview.summary.slots.total} slots, ${overview.summary.pendingApprovals} pending approvals.`;
}

function setExtensionLiveStatus(overview) {
  extensionsStatusEl.dataset.state = 'ready';
  extensionsStatusEl.textContent = extensionObservationText(overview, true);
}

function handleExtensionFrame(frame) {
  let frameId = null;
  let eventName = 'message';
  let data = '';
  for (const line of frame.split('\n')) {
    if (line.startsWith('id:')) frameId = line.slice(3).trim();
    else if (line.startsWith('event:')) eventName = line.slice(6).trim();
    else if (line.startsWith('data:')) data += line.slice(5).trim();
  }
  if (data.length === 0) return;
  if (eventName === 'alarm') {
    const payload = JSON.parse(data);
    if (payload && typeof payload === 'object') {
      extensionLiveAlarmEvents = [...extensionLiveAlarmEvents, payload].slice(-MAX_LIVE_ALARM_EVENTS);
      if (frameId !== null) extensionLiveAlarmId = frameId;
      renderLiveAlarmEvents();
    }
    return;
  }
  if (eventName === 'snapshot') {
    const payload = JSON.parse(data);
    extensionLiveOverview = payload.overview;
    extensionLiveDigest = frameId ?? payload.digest;
    extensionLiveAlarmId = null;
    renderExtensions(payload.overview);
    refreshFilteredAlarmActivity();
    void refreshExtensionHistogram(payload.overview);
    setExtensionLiveStatus(payload.overview);
    return;
  }
  if (eventName === 'delta') {
    const payload = JSON.parse(data);
    if (extensionLiveOverview === null || payload.from !== extensionLiveDigest) {
      extensionLiveOverview = null;
      extensionLiveDigest = null;
      extensionLiveAlarmId = null;
      void loadExtensions();
      return;
    }
    const merged = { ...extensionLiveOverview, ...payload.patch };
    extensionLiveOverview = merged;
    extensionLiveDigest = frameId ?? payload.digest;
    extensionLiveAlarmId = null;
    renderExtensions(merged);
    refreshFilteredAlarmActivity();
    void refreshExtensionHistogram(merged);
    setExtensionLiveStatus(merged);
  }
}

async function startExtensionLive() {
  const tenant = tenantEl.value.trim() || 'default';
  const controller = new AbortController();
  extensionLiveAbort = controller;
  setExtensionLive(true);
  try {
    while (!controller.signal.aborted) {
      const headers = { 'x-nova-tenant': tenant };
      if (extensionLiveAlarmId !== null) headers['last-event-id'] = extensionLiveAlarmId;
      else if (extensionLiveDigest !== null) headers['last-event-id'] = extensionLiveDigest;
      const response = await fetch(
        '/workbench/extensions/stream?intervalMs=250&timeoutMs=120000&maxEvents=100&delta=true',
        { headers, signal: controller.signal },
      );
      if (!response.ok || response.body === null) {
        let detail = `live stream failed with HTTP ${response.status}`;
        try {
          const payload = await response.json();
          if (payload && typeof payload === 'object' && typeof payload.code === 'string') {
            detail = `${payload.code}: ${payload.detail ?? payload.title ?? ''}`.trim();
          }
        } catch {
          // Keep the HTTP status when the refusal has no JSON envelope.
        }
        throw new Error(detail);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let index = buffer.indexOf('\n\n');
        while (index >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          if (frame.length > 0) handleExtensionFrame(frame);
          index = buffer.indexOf('\n\n');
        }
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      extensionsStatusEl.dataset.state = 'error';
      extensionsStatusEl.textContent = 'Extensions live stream failed.';
      extensionsErrorEl.hidden = false;
      extensionsErrorEl.textContent = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (extensionLiveAbort === controller) {
      extensionLiveAbort = null;
      setExtensionLive(false);
    }
  }
}

function toggleExtensionLive() {
  if (extensionLiveAbort !== null) {
    extensionLiveAbort.abort();
    extensionLiveAbort = null;
    setExtensionLive(false);
    return;
  }
  void startExtensionLive();
}


function overviewCard(cardId, title, lines, dataKey = 'overviewCard') {
  const item = document.createElement('li');
  item.className = 'overview-card';
  item.dataset[dataKey] = cardId;
  const heading = document.createElement('h3');
  heading.textContent = title;
  item.append(heading);
  for (const line of lines) {
    const paragraph = document.createElement('p');
    paragraph.textContent = line;
    item.append(paragraph);
  }
  return item;
}

function describeReplicationOverview(replication) {
  if (!replication.configured) return ['Not configured on this node.'];
  const lines = [
    `Node ${replication.nodeId}: ${replication.records} record(s), ${replication.bytes} byte(s), ${replication.conflicts} conflict(s).`,
    replication.sync.configured
      ? `Sync: ${replication.sync.peers} peer(s), ${replication.sync.healthy} healthy, ${replication.sync.degraded} degraded, ${replication.sync.down} down.`
      : 'Sync: not configured.',
    replication.directory.configured
      ? `Directory: ${replication.directory.seeds} seed(s), ${replication.directory.discovered} discovered, ${replication.directory.stale ? 'stale' : 'fresh'}.`
      : 'Directory: not configured.',
  ];
  return lines;
}

function renderOverview(summary) {
  if (summary === null || typeof summary !== 'object') {
    overviewCardsEl.replaceChildren();
    overviewStatusEl.dataset.state = 'idle';
    overviewStatusEl.textContent = 'Overview is not available on this node.';
    return;
  }
  const extensions = summary.extensions;
  const runs = summary.runs;
  const cards = [
    overviewCard('replication', 'Replication', describeReplicationOverview(summary.replication)),
    overviewCard('requests', 'HTTP requests', [
      `${summary.requests.total} request(s) across ${summary.requests.routes} route(s).`,
    ]),
    overviewCard('queries', 'Queries', [
      `${summary.queries.total} query request(s): ${summary.queries.ok} ok, ${summary.queries.error} error, ${summary.queries.rows} row(s).`,
    ]),
    overviewCard(
      'extensions',
      'Extensions',
      extensions.configured
        ? [
            `${extensions.slots} slot(s), ${extensions.approvalsPending} pending of ${extensions.approvalsTotal} approval(s).`,
          ]
        : ['Lifecycle metrics are not configured.'],
    ),
    overviewCard('storage', 'Storage events', [
      `${summary.storage.activeStreams} active stream(s), ${summary.storage.openedStreams} opened, ${summary.storage.droppedFrames} dropped frame(s).`,
    ]),
    overviewCard(
      'runs',
      'Run progress',
      runs.configured
        ? [
            `${runs.running} running, ${runs.succeeded} succeeded, ${runs.failed} failed, ${runs.cancelled} cancelled, ${runs.events} event(s).`,
          ]
        : ['Run progress is not configured.'],
    ),
  ];
  overviewCardsEl.replaceChildren(...cards);
  overviewStatusEl.dataset.state = 'ready';
  overviewStatusEl.textContent = 'Overview loaded.';
}

function clusterNodeSummary(overview) {
  const replication = overview.replication.configured
    ? `${overview.replication.records} record(s)`
    : 'replication not configured';
  return `${overview.requests.total} request(s), ${overview.queries.total} query request(s), ${replication}.`;
}

function clusterNodeRow(nodeLabel, status, latency, summary) {
  const row = document.createElement('tr');
  const nodeCell = document.createElement('th');
  nodeCell.scope = 'row';
  nodeCell.textContent = nodeLabel;
  const cells = [status, latency, summary].map((text) => {
    const cell = document.createElement('td');
    cell.textContent = text;
    return cell;
  });
  row.append(nodeCell, ...cells);
  return row;
}

let clusterState = null;

function compareClusterRows(left, right, sortKey) {
  if (sortKey === 'node') return left.label.localeCompare(right.label);
  if (sortKey === 'latency') return (left.latencyMs ?? 0) - (right.latencyMs ?? 0);
  if (sortKey === 'requests') return left.requests - right.requests;
  return 0;
}

function renderClusterNodes() {
  if (clusterState === null) {
    overviewClusterNodesEl.replaceChildren();
    overviewClusterFilterStatusEl.textContent = '';
    return;
  }
  const filter = overviewClusterFilterEl.value.trim().toLowerCase();
  const sortKey = overviewClusterSortEl.value;
  const direction = overviewClusterDirectionEl.value === 'desc' ? -1 : 1;
  let rows = clusterState.rows.filter(
    (row) => filter.length === 0 || row.search.includes(filter),
  );
  if (sortKey !== 'position') {
    rows = rows
      .map((row, index) => ({ row, index }))
      .sort((left, right) => {
        const leftMissing = left.row.latencyMs === null;
        const rightMissing = right.row.latencyMs === null;
        if (sortKey === 'latency' && leftMissing !== rightMissing) {
          return leftMissing ? 1 : -1;
        }
        const comparison = compareClusterRows(left.row, right.row, sortKey);
        return comparison !== 0 ? comparison * direction : left.index - right.index;
      })
      .map((entry) => entry.row);
  }
  overviewClusterNodesEl.replaceChildren(...rows.map((row) => row.element));
  overviewClusterFilterStatusEl.textContent = `Showing ${rows.length} of ${clusterState.total} node(s).`;
}

function clusterRowDescriptor(nodeLabel, status, latency, latencyMs, requests, summary) {
  return {
    label: nodeLabel,
    status,
    latency,
    latencyMs,
    requests,
    search: `${nodeLabel} ${status}`.toLowerCase(),
    element: clusterNodeRow(nodeLabel, status, latency, summary),
  };
}

function renderClusterOverview(cluster) {
  if (cluster === null || typeof cluster !== 'object') {
    clusterState = null;
    overviewClusterCardsEl.replaceChildren();
    overviewClusterNodesEl.replaceChildren();
    overviewClusterFilterStatusEl.textContent = '';
    overviewClusterStatusEl.dataset.state = 'idle';
    overviewClusterStatusEl.textContent = 'Cluster overview is not configured on this node.';
    return;
  }
  const summary = cluster.summary;
  const cards = [
    overviewCard(
      'fleet',
      'Fleet',
      [`${summary.reachable} of ${summary.nodes} node(s) reachable.`],
      'overviewClusterCard',
    ),
    overviewCard(
      'requests',
      'HTTP requests',
      [`${summary.requests} request(s) across reachable nodes.`],
      'overviewClusterCard',
    ),
    overviewCard(
      'queries',
      'Queries',
      [
        `${summary.queries.total} query request(s): ${summary.queries.ok} ok, ${summary.queries.error} error, ${summary.queries.rows} row(s).`,
      ],
      'overviewClusterCard',
    ),
    overviewCard(
      'extensions',
      'Extensions',
      [
        `${summary.extensions.slots} slot(s), ${summary.extensions.approvalsPending} pending of ${summary.extensions.approvalsTotal} approval(s).`,
      ],
      'overviewClusterCard',
    ),
    overviewCard(
      'storage',
      'Storage events',
      [
        `${summary.storage.activeStreams} active stream(s), ${summary.storage.openedStreams} opened, ${summary.storage.droppedFrames} dropped frame(s).`,
      ],
      'overviewClusterCard',
    ),
    overviewCard(
      'runs',
      'Run progress',
      [
        `${summary.runs.running} running, ${summary.runs.succeeded} succeeded, ${summary.runs.failed} failed, ${summary.runs.cancelled} cancelled, ${summary.runs.events} event(s).`,
      ],
      'overviewClusterCard',
    ),
  ];
  const rows = [
    clusterRowDescriptor(
      `${cluster.nodeId ?? 'local'} (this node)`,
      'Local',
      '-',
      null,
      cluster.local.requests.total,
      clusterNodeSummary(cluster.local),
    ),
    ...cluster.peers.map((peer) =>
      clusterRowDescriptor(
        peer.peerId,
        peer.ok ? 'Reachable' : `Unreachable: ${peer.error ?? 'unknown error'}`,
        `${peer.latencyMs} ms`,
        peer.latencyMs,
        peer.ok && peer.overview !== null ? peer.overview.requests.total : 0,
        peer.ok && peer.overview !== null
          ? clusterNodeSummary(peer.overview)
          : 'No counters counted.',
      ),
    ),
  ];
  clusterState = { rows, total: rows.length };
  overviewClusterCardsEl.replaceChildren(...cards);
  renderClusterNodes();
  overviewClusterStatusEl.dataset.state = 'ready';
  overviewClusterStatusEl.textContent = `Cluster overview loaded: ${summary.reachable} of ${summary.nodes} node(s) reachable.`;
}

function historyRangeMs(value) {
  if (value === '5m') return 5 * 60 * 1000;
  if (value === '15m') return 15 * 60 * 1000;
  if (value === '60m') return 60 * 60 * 1000;
  if (value === 'all' || value === null || value === undefined) return null;
  const ms = Number(value);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

function historyLimitValue() {
  const limit = Number(overviewHistoryLimitEl.value);
  return Number.isSafeInteger(limit) && limit >= 1 && limit <= 500 ? limit : 60;
}

function historyRangeLabel(rangeMs) {
  if (rangeMs === null) return 'All retained samples';
  if (rangeMs % 60000 === 0) return `Last ${rangeMs / 60000} minute(s)`;
  if (rangeMs % 1000 === 0) return `Last ${rangeMs / 1000} second(s)`;
  return `Last ${rangeMs} ms`;
}

function historyStepLabel(step) {
  if (step === null) return 'Raw samples';
  if (step % 60000 === 0) return `${step / 60000} minute bucket(s)`;
  if (step % 1000 === 0) return `${step / 1000} second bucket(s)`;
  return `${step} ms bucket(s)`;
}

function setSelectValueWithOption(select, value, label) {
  let option = Array.from(select.options).find((entry) => entry.value === value);
  if (option === undefined) {
    option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    select.append(option);
  }
  select.value = value;
}

function renderHistoryChart(points) {
  overviewHistoryChartEl.replaceChildren();
  const width = 560;
  const height = 120;
  const plotLeft = 16;
  const plotRight = width - 16;
  const svg = svgNode('svg', {
    viewBox: `0 0 ${width} ${height}`,
    role: 'img',
    'aria-label':
      'Requests and rows added per sample. Hover to inspect, drag to zoom, click to drill down.',
  });
  if (points.length === 0) {
    const note = svgNode('text', {
      x: '16',
      y: '64',
      'font-size': '12',
      fill: 'currentColor',
    });
    note.textContent = 'No samples are available to draw a trend.';
    svg.append(note);
    overviewHistoryChartEl.append(svg);
    return;
  }
  const maxDelta = Math.max(
    1,
    ...points.map((point) => Math.max(point.deltas.requests, point.deltas.rows)),
  );
  const stepX = points.length > 1 ? (plotRight - plotLeft) / (points.length - 1) : 0;
  const pointX = (index) =>
    points.length > 1 ? plotLeft + index * stepX : (plotLeft + plotRight) / 2;
  const series = [
    ['history-series-requests', 'requests'],
    ['history-series-rows', 'rows'],
  ];
  for (const [className, key] of series) {
    if (points.length === 1) {
      const point = points[0];
      const y = height - 16 - (point.deltas[key] / maxDelta) * (height - 32);
      svg.append(
        svgNode('circle', {
          class: `history-point ${className}`,
          cx: pointX(0).toFixed(1),
          cy: y.toFixed(1),
          r: '4',
        }),
      );
      continue;
    }
    const coordinates = points
      .map((point, index) => {
        const x = pointX(index);
        const y = height - 16 - (point.deltas[key] / maxDelta) * (height - 32);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
    svg.append(
      svgNode('polyline', {
        class: `history-series ${className}`,
        points: coordinates,
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '2',
      }),
    );
  }
  const legend = svgNode('text', {
    x: '16',
    y: '16',
    'font-size': '11',
    fill: 'currentColor',
  });
  legend.textContent = `Max new requests/rows per sample: ${maxDelta}`;
  svg.append(legend);
  svg.append(
    svgNode('rect', {
      class: 'history-overlay',
      x: plotLeft,
      y: 20,
      width: plotRight - plotLeft,
      height: height - 28,
    }),
  );
  const crosshair = svgNode('line', {
    class: 'history-crosshair',
    x1: plotLeft,
    x2: plotLeft,
    y1: 20,
    y2: height - 8,
    visibility: 'hidden',
  });
  svg.append(crosshair);
  const brush = svgNode('rect', {
    class: 'history-brush',
    x: plotLeft,
    y: 20,
    width: 0,
    height: height - 28,
    visibility: 'hidden',
  });
  svg.append(brush);
  const tooltip = svgNode('g', {
    class: 'history-tooltip',
    visibility: 'hidden',
    'data-history-tooltip': 'true',
  });
  tooltip.append(svgNode('rect', { x: 250, y: 22, width: 294, height: 20, rx: 4 }));
  const tooltipText = svgNode('text', { x: 256, y: 36, 'font-size': '10' });
  tooltip.append(tooltipText);
  svg.append(tooltip);

  const ratioAt = (clientX) => {
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    const x = ((clientX - rect.left) / rect.width) * width;
    const ratio = (x - plotLeft) / (plotRight - plotLeft);
    return ratio <= 0 ? 0 : ratio >= 1 ? 1 : ratio;
  };
  const indexAt = (ratio) => Math.round(ratio * (points.length - 1));
  const describePoint = (point, index) =>
    `Point ${index + 1}/${points.length} at ${new Date(point.at).toISOString()}: requests ${point.requests} (+${point.deltas.requests}), queries ${point.queries} (+${point.deltas.queries}), rows ${point.rows} (+${point.deltas.rows}), errors ${point.errors}, pending approvals ${point.pendingApprovals}, samples ${point.samples ?? 1}.`;
  const showHover = (index) => {
    const point = points[index];
    if (!point) return;
    const x = pointX(index);
    crosshair.setAttribute('x1', String(x));
    crosshair.setAttribute('x2', String(x));
    crosshair.setAttribute('visibility', 'visible');
    tooltipText.textContent = `${new Date(point.at).toISOString()} +req ${point.deltas.requests} +rows ${point.deltas.rows}`;
    tooltip.setAttribute('visibility', 'visible');
    overviewHistoryInspectorEl.dataset.index = String(index);
    overviewHistoryInspectorEl.dataset.at = String(point.at);
    overviewHistoryInspectorEl.textContent = describePoint(point, index);
  };
  let brushStart = null;
  const hideHover = () => {
    crosshair.setAttribute('visibility', 'hidden');
    if (brushStart === null) brush.setAttribute('visibility', 'hidden');
    tooltip.setAttribute('visibility', 'hidden');
  };
  const updateBrush = (ratio) => {
    if (brushStart === null) return;
    const low = Math.min(indexAt(brushStart), indexAt(ratio));
    const high = Math.max(indexAt(brushStart), indexAt(ratio));
    const left = pointX(low);
    const right = pointX(high);
    brush.setAttribute('x', String(left));
    brush.setAttribute('width', String(right - left));
    brush.setAttribute('visibility', 'visible');
  };
  const drillDownAt = (ratio) => {
    const index = indexAt(ratio);
    const point = points[index];
    if (!point) return;
    showHover(index);
    const stepValue =
      historyCache !== null &&
      historyCache.query !== null &&
      typeof historyCache.query === 'object' &&
      typeof historyCache.query.step === 'number'
        ? historyCache.query.step
        : null;
    if (stepValue === null) {
      historyDrilldown = false;
      overviewHistoryResetZoomEl.disabled = historyWindow === null;
      return;
    }
    const since = Math.floor(point.at / stepValue) * stepValue;
    historyWindow = { since, until: since + stepValue - 1 };
    historyForceRaw = true;
    historyDrilldown = true;
    overviewHistoryResetZoomEl.disabled = false;
    void loadOverviewHistory();
  };
  svg.addEventListener('pointermove', (event) => {
    const ratio = ratioAt(event.clientX);
    if (brushStart !== null) {
      updateBrush(ratio);
      return;
    }
    showHover(indexAt(ratio));
  });
  svg.addEventListener('pointerdown', (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    const ratio = ratioAt(event.clientX);
    brushStart = ratio;
    brush.setAttribute('x', String(pointX(indexAt(ratio))));
    brush.setAttribute('width', '0');
    brush.setAttribute('visibility', 'visible');
    svg.setPointerCapture?.(event.pointerId);
  });
  svg.addEventListener('pointerup', (event) => {
    if (brushStart === null) return;
    const ratio = ratioAt(event.clientX);
    const startIndex = indexAt(brushStart);
    const endIndex = indexAt(ratio);
    brushStart = null;
    brush.setAttribute('visibility', 'hidden');
    if (startIndex !== endIndex) {
      const low = Math.min(startIndex, endIndex);
      const high = Math.max(startIndex, endIndex);
      historyWindow = { since: points[low].at, until: points[high].at };
      historyForceRaw = false;
      historyDrilldown = false;
      overviewHistoryResetZoomEl.disabled = false;
      void loadOverviewHistory();
      return;
    }
    drillDownAt(ratio);
  });
  svg.addEventListener('pointercancel', () => {
    brushStart = null;
    brush.setAttribute('visibility', 'hidden');
  });
  svg.addEventListener('pointerleave', () => {
    if (brushStart === null) hideHover();
  });
  overviewHistoryChartEl.append(svg);
}
function renderHistoryRows(points) {
  const rows = points.slice(-20).map((point) => {
    const row = document.createElement('tr');
    const cells = [
      new Date(point.at).toISOString(),
      String(point.samples ?? 1),
      String(point.requests),
      String(point.deltas.requests),
      String(point.rates?.requests ?? 0),
      String(point.queries),
      String(point.errors),
      String(point.rows),
      String(point.deltas.rows),
    ];
    for (const text of cells) {
      const cell = document.createElement('td');
      cell.textContent = text;
      row.append(cell);
    }
    return row;
  });
  overviewHistoryRowsEl.replaceChildren(...rows);
}

let historyCache = null;
let historyWindow = null;
let historyForceRaw = false;
let historyDrilldown = false;

function historyNextBefore(history) {
  if (history === null || typeof history !== 'object') return null;
  const source =
    history.scope === 'cluster'
      ? history.summary !== null && typeof history.summary === 'object'
        ? history.summary.nextBefore
        : undefined
      : history.nextBefore;
  return typeof source === 'number' && Number.isFinite(source) ? source : null;
}

function renderClusterHistoryNodes(nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    overviewHistoryClusterPanelEl.hidden = true;
    overviewHistoryClusterRowsEl.replaceChildren();
    return;
  }
  overviewHistoryClusterPanelEl.hidden = false;
  const rows = nodes.map((node) => {
    const row = document.createElement('tr');
    const cells = [
      String(node.peerId ?? ''),
      String(node.scope ?? ''),
      node.ok === true ? 'ok' : 'error',
      String(node.points ?? 0),
      typeof node.error === 'string' && node.error.length > 0 ? node.error : 'none',
    ];
    for (const text of cells) {
      const cell = document.createElement('td');
      cell.textContent = text;
      row.append(cell);
    }
    return row;
  });
  overviewHistoryClusterRowsEl.replaceChildren(...rows);
}

function renderHistory(history) {
  if (history === null || typeof history !== 'object') {
    historyCache = null;
    overviewHistoryChartEl.replaceChildren();
    overviewHistoryRowsEl.replaceChildren();
    renderClusterHistoryNodes([]);
    overviewHistoryOlderEl.disabled = true;
    overviewHistoryOlderEl.dataset.nextBefore = '';
    overviewHistoryStatusEl.dataset.state = 'idle';
    overviewHistoryStatusEl.textContent = 'Overview history is not available on this node.';
    return;
  }
  const points = Array.isArray(history.points) ? history.points : [];
  const nextBefore = historyNextBefore(history);
  overviewHistoryOlderEl.dataset.nextBefore = nextBefore === null ? '' : String(nextBefore);
  overviewHistoryOlderEl.disabled = nextBefore === null;
  const rangeMs = historyRangeMs(overviewHistoryRangeEl.value);
  const anchor = points.length === 0 ? null : points[points.length - 1].at;
  const visible =
    historyWindow !== null || rangeMs === null || anchor === null
      ? points
      : points.filter((point) => point.at >= anchor - rangeMs);
  const historyAggregate =
    history.query !== null &&
    typeof history.query === 'object' &&
    typeof history.query.aggregate === 'string'
      ? history.query.aggregate
      : 'last';
  overviewHistoryChartEl.dataset.aggregate = historyAggregate;
  overviewHistoryChartEl.dataset.windowed = historyWindow === null ? 'false' : 'true';
  overviewHistoryChartEl.dataset.drilldown = historyDrilldown ? 'true' : 'false';
  renderHistoryChart(visible);
  renderHistoryRows(visible);
  const aggregated = history.query !== null && typeof history.query === 'object' && history.query.step !== null && history.query.step !== undefined;
  const visibleSamples = visible.reduce((sum, point) => sum + (point.samples ?? 1), 0);
  const suffix = historyDrilldown ? ' Drilled into bucket.' : '';
  overviewHistoryStatusEl.dataset.state = 'ready';
  if (history.scope === 'cluster') {
    const summary = history.summary ?? {};
    const reachable = Number.isFinite(summary.reachable) ? summary.reachable : 0;
    const totalNodes = Number.isFinite(summary.nodes) ? summary.nodes : 0;
    const failed = Number.isFinite(summary.failed) ? summary.failed : 0;
    const dropped = Number.isFinite(summary.dropped) ? summary.dropped : 0;
    const matched = Number.isFinite(summary.matched) ? summary.matched : 0;
    overviewHistoryStatusEl.textContent =
      (aggregated
        ? `Cluster overview history loaded: ${visible.length} point(s) from ${visibleSamples} sample(s) across ${reachable}/${totalNodes} node(s), ${failed} failed, ${dropped} evicted.`
        : `Cluster overview history loaded: ${visible.length} of ${matched} merged sample(s) shown across ${reachable}/${totalNodes} node(s), ${failed} failed, ${dropped} evicted.`) +
      suffix;
    renderClusterHistoryNodes(history.nodes);
    return;
  }
  overviewHistoryStatusEl.textContent =
    (aggregated
      ? `Overview history loaded: ${visible.length} point(s) from ${visibleSamples} sample(s), ${history.dropped} evicted.`
      : `Overview history loaded: ${visible.length} of ${history.total} recorded sample(s) shown, ${history.dropped} evicted.`) +
    suffix;
  renderClusterHistoryNodes([]);
}

let historyRequestSeq = 0;

async function loadOverviewHistory() {
  const requestId = ++historyRequestSeq;
  overviewHistoryErrorEl.hidden = true;
  overviewHistoryErrorEl.textContent = '';
  overviewHistoryStatusEl.dataset.state = 'loading';
  overviewHistoryStatusEl.textContent = 'Loading overview history...';
  try {
    const params = new URLSearchParams({ limit: String(historyLimitValue()) });
    if (!historyForceRaw && overviewHistoryStepEl.value !== 'raw') {
      params.set('step', overviewHistoryStepEl.value);
    }
    if (overviewHistoryAggregateEl.value !== 'last') {
      params.set('aggregate', overviewHistoryAggregateEl.value);
    }
    if (historyWindow !== null) {
      params.set('since', String(historyWindow.since));
      params.set('until', String(historyWindow.until));
    }
    const endpoint =
      overviewHistoryScopeEl.value === 'cluster'
        ? '/workbench/overview/history/cluster'
        : '/workbench/overview/history';
    const response = await fetch(`${endpoint}?${params.toString()}`, {
      headers: { accept: 'application/json' },
    });
    const body = await readResponseBody(response);
    if (requestId !== historyRequestSeq) return;
    if (!response.ok) throw responseError(response, body, 'overview history request failed');
    historyCache = body.results ?? null;
    renderHistory(historyCache);
  } catch (error) {
    if (requestId !== historyRequestSeq) return;
    historyCache = null;
    overviewHistoryChartEl.replaceChildren();
    overviewHistoryRowsEl.replaceChildren();
    renderClusterHistoryNodes([]);
    overviewHistoryOlderEl.disabled = true;
    overviewHistoryOlderEl.dataset.nextBefore = '';
    overviewHistoryStatusEl.dataset.state = 'error';
    overviewHistoryStatusEl.textContent = 'Overview history could not be loaded.';
    overviewHistoryErrorEl.hidden = false;
    overviewHistoryErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

function historyRetentionRange(forDelete) {
  if (historyWindow !== null) return { since: historyWindow.since, until: historyWindow.until };
  const rangeMs = historyRangeMs(overviewHistoryRangeEl.value);
  const points =
    historyCache !== null &&
    typeof historyCache === 'object' &&
    Array.isArray(historyCache.points)
      ? historyCache.points
      : [];
  const anchor = points.length === 0 ? null : points[points.length - 1].at;
  if (rangeMs !== null && typeof anchor === 'number') {
    return { since: anchor - rangeMs, until: anchor };
  }
  return forDelete ? { since: 0, until: null } : { since: null, until: null };
}

let pendingDownload = null;
let downloadApprovalsCache = [];
let downloadApprovalLedgerCache = [];
let downloadApprovalLedgerNextBefore = null;
let downloadApprovalNotificationsCache = [];
let downloadApprovalNotificationsTotal = 0;
let downloadApprovalNotificationSelectedId = null;
let downloadApprovalNotificationSummaries = [];

function renderDownloadApprovalPending() {
  downloadApprovalRetryEl.disabled = pendingDownload === null;
  downloadApprovalClearEl.disabled = pendingDownload === null;
  downloadApprovalPendingEl.textContent =
    pendingDownload === null
      ? 'No download approval pending.'
      : `Pending download approval ${pendingDownload.approvalId} for ${pendingDownload.label}.`;
}

function downloadFilename(response, fallback) {
  const disposition = response.headers.get('content-disposition') ?? '';
  const match = /filename="([^"]+)"/.exec(disposition);
  return match === null ? fallback : match[1];
}

async function saveResponseAsFile(response, fallback) {
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = downloadFilename(response, fallback);
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
  return anchor.download;
}

async function downloadWithApproval(options) {
  const attempt = async (approvalId) => {
    const headers = { ...(options.headers ?? {}) };
    if (approvalId !== null) headers['x-novadb-download-approval'] = approvalId;
    const response = await fetch(options.url, { headers });
    if (response.status === 202) {
      const body = await readResponseBody(response);
      const results = body !== null && typeof body === 'object' ? body.results : null;
      const approval = results !== null && typeof results === 'object' ? results.approval : null;
      if (
        approval === null ||
        typeof approval !== 'object' ||
        typeof approval.approvalId !== 'string'
      ) {
        throw new Error('download approval response did not include an approval identifier');
      }
      pendingDownload = {
        approvalId: approval.approvalId,
        label:
          typeof approval.subject === 'string' && approval.subject.length > 0
            ? approval.subject
            : options.label,
        retry: async () => {
          const outcome = await attempt(approval.approvalId);
          if (!outcome.pending) {
            pendingDownload = null;
            renderDownloadApprovalPending();
            await loadDownloadApprovals();
            await loadDownloadApprovalLedgerPage(false);
            if (typeof options.onRedeemed === 'function') await options.onRedeemed();
          }
          return outcome;
        },
      };
      renderDownloadApprovalPending();
      await loadDownloadApprovals();
      await loadDownloadApprovalLedgerPage(false);
      await loadDownloadApprovalNotificationPage(false);
      return { pending: true, approval };
    }
    if (!response.ok) {
      const body = await readResponseBody(response);
      throw responseError(response, body, `${options.label} failed`);
    }
    await options.onDownload(response);
    return { pending: false, approval: null };
  };
  return await attempt(null);
}

function downloadApprovalTimestamp(value) {
  return typeof value === 'number' && Number.isFinite(value)
    ? new Date(value).toISOString()
    : '\u2014';
}

function downloadApprovalApprovedCount(approval) {
  if (!Array.isArray(approval.decisions)) return 0;
  return approval.decisions.filter(
    (entry) => entry !== null && typeof entry === 'object' && entry.decision === 'approve',
  ).length;
}

function downloadApprovalRequiredCount(approval) {
  return typeof approval.requiredApprovals === 'number' ? approval.requiredApprovals : 1;
}

function downloadApprovalProgress(approval) {
  return `${downloadApprovalApprovedCount(approval)} of ${downloadApprovalRequiredCount(approval)} approved`;
}

function renderDownloadApprovalRows() {
  if (downloadApprovalsCache.length === 0) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 9;
    cell.textContent = 'No download approvals recorded.';
    row.append(cell);
    downloadApprovalRowsEl.replaceChildren(row);
    return;
  }
  const rows = downloadApprovalsCache.map((approval) => {
    const row = document.createElement('tr');
    row.dataset.downloadApproval = String(approval.approvalId);
    const cells = [
      String(approval.approvalId),
      String(approval.state),
      downloadApprovalProgress(approval),
      String(approval.subject ?? approval.kind ?? ''),
      String(approval.requestedBy ?? ''),
      downloadApprovalTimestamp(approval.expiresAt),
      approval.decidedBy ? String(approval.decidedBy) : '\u2014',
      approval.reason ? String(approval.reason) : '\u2014',
    ];
    for (const text of cells) {
      const cell = document.createElement('td');
      cell.textContent = text;
      row.append(cell);
    }
    const actions = document.createElement('td');
    if (approval.state === 'pending') {
      const approveButton = document.createElement('button');
      approveButton.type = 'button';
      approveButton.dataset.downloadApprovalDecision = `approve:${approval.approvalId}`;
      approveButton.textContent = 'Approve';
      approveButton.setAttribute('aria-label', `Approve download approval ${approval.approvalId}`);
      const rejectButton = document.createElement('button');
      rejectButton.type = 'button';
      rejectButton.dataset.downloadApprovalDecision = `reject:${approval.approvalId}`;
      rejectButton.textContent = 'Reject';
      rejectButton.setAttribute('aria-label', `Reject download approval ${approval.approvalId}`);
      const withdrawButton = document.createElement('button');
      withdrawButton.type = 'button';
      withdrawButton.dataset.downloadApprovalWithdraw = String(approval.approvalId);
      withdrawButton.textContent = 'Withdraw';
      withdrawButton.setAttribute('aria-label', `Withdraw download approval ${approval.approvalId}`);
      actions.append(approveButton, ' ', rejectButton, ' ', withdrawButton);
    } else {
      actions.textContent = '\u2014';
    }
    row.append(actions);
    return row;
  });
  downloadApprovalRowsEl.replaceChildren(...rows);
}

async function loadDownloadApprovals() {
  downloadApprovalErrorEl.hidden = true;
  downloadApprovalErrorEl.textContent = '';
  downloadApprovalStatusEl.dataset.state = 'loading';
  downloadApprovalStatusEl.textContent = 'Loading download approvals...';
  try {
    const stateFilter =
      downloadApprovalFilterEl instanceof HTMLSelectElement ? downloadApprovalFilterEl.value : '';
    const query = stateFilter === '' ? '' : `?state=${encodeURIComponent(stateFilter)}`;
    const response = await fetch(`/workbench/download-approvals${query}`, {
      headers: { accept: 'application/json' },
    });
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'download approvals request failed');
    const results =
      body !== null && typeof body === 'object' && body.results !== undefined ? body.results : null;
    if (results === null || typeof results !== 'object') {
      downloadApprovalsCache = [];
      renderDownloadApprovalRows();
      downloadApprovalStatusEl.dataset.state = 'idle';
      downloadApprovalStatusEl.textContent = 'Download approvals are not enabled on this node.';
      return;
    }
    const approvals = Array.isArray(results.approvals) ? results.approvals : [];
    downloadApprovalsCache = approvals;
    renderDownloadApprovalRows();
    const pendingCount = approvals.filter((entry) => entry.state === 'pending').length;
    downloadApprovalStatusEl.dataset.state = 'ready';
    downloadApprovalStatusEl.textContent =
      `Download approvals loaded: ${approvals.length} record(s), ${pendingCount} pending.`;
  } catch (error) {
    downloadApprovalsCache = [];
    renderDownloadApprovalRows();
    downloadApprovalStatusEl.dataset.state = 'error';
    downloadApprovalStatusEl.textContent = 'Download approvals could not be loaded.';
    downloadApprovalErrorEl.hidden = false;
    downloadApprovalErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

function downloadApprovalLedgerAction() {
  const action =
    downloadApprovalLedgerActionEl instanceof HTMLSelectElement
      ? downloadApprovalLedgerActionEl.value
      : '';
  return action === '' ? null : action;
}

function renderDownloadApprovalLedgerRows() {
  if (downloadApprovalLedgerCache.length === 0) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 8;
    cell.textContent = 'No download approval decisions recorded.';
    row.append(cell);
    downloadApprovalLedgerRowsEl.replaceChildren(row);
    return;
  }
  const rows = downloadApprovalLedgerCache.map((entry) => {
    const row = document.createElement('tr');
    row.dataset.downloadApprovalLedger = String(entry.sequence);
    const cells = [
      String(entry.sequence),
      downloadApprovalTimestamp(entry.at),
      String(entry.action),
      String(entry.actor),
      String(entry.approvalId),
      String(entry.kind),
      String(entry.subject),
      entry.reason ? String(entry.reason) : '\u2014',
    ];
    for (const text of cells) {
      const cell = document.createElement('td');
      cell.textContent = text;
      row.append(cell);
    }
    return row;
  });
  downloadApprovalLedgerRowsEl.replaceChildren(...rows);
}

function renderDownloadApprovalLedgerStatus() {
  const suffix = downloadApprovalLedgerNextBefore === null ? '' : ', more available';
  downloadApprovalLedgerMoreEl.disabled = downloadApprovalLedgerNextBefore === null;
  downloadApprovalLedgerStatusEl.dataset.state = 'ready';
  downloadApprovalLedgerStatusEl.textContent =
    `Decision ledger loaded: ${downloadApprovalLedgerCache.length} event(s)${suffix}.`;
}

async function loadDownloadApprovalLedgerPage(append) {
  downloadApprovalLedgerErrorEl.hidden = true;
  downloadApprovalLedgerErrorEl.textContent = '';
  downloadApprovalLedgerStatusEl.dataset.state = 'loading';
  downloadApprovalLedgerStatusEl.textContent = 'Loading decision ledger...';
  try {
    const params = new URLSearchParams();
    const action = downloadApprovalLedgerAction();
    if (action !== null) params.set('action', action);
    if (append && downloadApprovalLedgerNextBefore !== null) {
      params.set('before', String(downloadApprovalLedgerNextBefore));
    }
    const query = params.toString();
    const response = await fetch(
      `/workbench/download-approvals/decisions${query === '' ? '' : `?${query}`}`,
      { headers: { accept: 'application/json' } },
    );
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'decision ledger request failed');
    const results =
      body !== null && typeof body === 'object' && body.results !== undefined ? body.results : null;
    if (results === null || typeof results !== 'object') {
      downloadApprovalLedgerCache = [];
      downloadApprovalLedgerNextBefore = null;
      renderDownloadApprovalLedgerRows();
      downloadApprovalLedgerMoreEl.disabled = true;
      downloadApprovalLedgerStatusEl.dataset.state = 'idle';
      downloadApprovalLedgerStatusEl.textContent =
        'The decision ledger is not available on this node.';
      return;
    }
    const entries = Array.isArray(results.entries) ? results.entries : [];
    downloadApprovalLedgerCache = append
      ? downloadApprovalLedgerCache.concat(entries)
      : entries;
    downloadApprovalLedgerNextBefore =
      typeof results.nextBefore === 'number' ? results.nextBefore : null;
    renderDownloadApprovalLedgerRows();
    renderDownloadApprovalLedgerStatus();
  } catch (error) {
    if (!append) {
      downloadApprovalLedgerCache = [];
      downloadApprovalLedgerNextBefore = null;
      renderDownloadApprovalLedgerRows();
    }
    downloadApprovalLedgerMoreEl.disabled = downloadApprovalLedgerNextBefore === null;
    downloadApprovalLedgerStatusEl.dataset.state = 'error';
    downloadApprovalLedgerStatusEl.textContent = 'The decision ledger could not be loaded.';
    downloadApprovalLedgerErrorEl.hidden = false;
    downloadApprovalLedgerErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

function downloadApprovalNotificationFilter(element) {
  return element instanceof HTMLSelectElement && element.value !== '' ? element.value : null;
}

function renderDownloadApprovalNotificationSummary() {
  const items = downloadApprovalNotificationSummaries.map((summary) => {
    const item = document.createElement('li');
    item.dataset.downloadApprovalNotificationSummary = String(summary.targetId);
    item.textContent = `${String(summary.targetId)}: ${String(summary.pending)} pending, ${String(summary.delivered)} delivered, ${String(summary.dead)} dead, ${String(summary.cancelled)} cancelled (${String(summary.total)} total).`;
    return item;
  });
  downloadApprovalNotificationSummaryEl.replaceChildren(...items);
  downloadApprovalNotificationSummaryBlockEl.hidden = items.length === 0;
}

function renderDownloadApprovalNotificationRows() {
  if (downloadApprovalNotificationsCache.length === 0) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 12;
    cell.textContent = 'No download approval notifications recorded.';
    row.append(cell);
    downloadApprovalNotificationsRowsEl.replaceChildren(row);
    return;
  }
  const rows = downloadApprovalNotificationsCache.map((entry) => {
    const row = document.createElement('tr');
    row.dataset.downloadApprovalNotification = String(entry.deliveryId);
    const cells = [
      String(entry.deliveryId),
      String(entry.targetId),
      String(entry.approvalId),
      String(entry.kind),
      String(entry.event),
      String(entry.state),
      `${String(entry.attempts)} of ${String(entry.maxAttempts)}`,
      entry.lastStatusCode === null ? '\u2014' : String(entry.lastStatusCode),
      entry.lastError === null ? '\u2014' : String(entry.lastError),
      downloadApprovalTimestamp(entry.deliveredAt),
      entry.receipt === null || entry.receipt === undefined
        ? '\u2014'
        : String(entry.receipt.status),
    ];
    for (const text of cells) {
      const cell = document.createElement('td');
      cell.textContent = text;
      row.append(cell);
    }
    const actions = document.createElement('td');
    const viewButton = document.createElement('button');
    viewButton.type = 'button';
    viewButton.dataset.downloadApprovalNotificationView = String(entry.deliveryId);
    viewButton.textContent = 'View';
    viewButton.setAttribute(
      'aria-label',
      `View notification delivery ${String(entry.deliveryId)}`,
    );
    actions.append(viewButton);
    if (entry.state === 'dead') {
      const replayButton = document.createElement('button');
      replayButton.type = 'button';
      replayButton.dataset.downloadApprovalNotificationReplay = String(entry.deliveryId);
      replayButton.textContent = 'Replay';
      replayButton.setAttribute(
        'aria-label',
        `Replay notification delivery ${String(entry.deliveryId)}`,
      );
      actions.append(' ');
      actions.append(replayButton);
    }
    if (entry.state === 'pending') {
      const cancelButton = document.createElement('button');
      cancelButton.type = 'button';
      cancelButton.dataset.downloadApprovalNotificationCancel = String(entry.deliveryId);
      cancelButton.textContent = 'Cancel';
      cancelButton.setAttribute(
        'aria-label',
        `Cancel notification delivery ${String(entry.deliveryId)}`,
      );
      actions.append(' ');
      actions.append(cancelButton);
    }
    row.append(actions);
    return row;
  });
  downloadApprovalNotificationsRowsEl.replaceChildren(...rows);
  renderDownloadApprovalNotificationDetail();
}

function renderDownloadApprovalNotificationDetail() {
  const entry =
    downloadApprovalNotificationSelectedId === null
      ? undefined
      : downloadApprovalNotificationsCache.find(
          (candidate) => candidate.deliveryId === downloadApprovalNotificationSelectedId,
        );
  if (entry === undefined) {
    downloadApprovalNotificationSelectedId = null;
    downloadApprovalNotificationDetailEl.hidden = true;
    downloadApprovalNotificationDetailStatusEl.textContent = 'No delivery selected.';
    downloadApprovalNotificationDetailFieldsEl.replaceChildren();
    downloadApprovalNotificationDetailBodyEl.textContent = '';
    return;
  }
  const fields = [
    ['Delivery', String(entry.deliveryId)],
    ['Target', String(entry.targetId)],
    ['Approval', String(entry.approvalId)],
    ['Kind', String(entry.kind)],
    ['Event', String(entry.event)],
    ['State', String(entry.state)],
    ['Attempts', `${String(entry.attempts)} of ${String(entry.maxAttempts)}`],
    ['Created', downloadApprovalTimestamp(entry.createdAt)],
    ['Next attempt', downloadApprovalTimestamp(entry.nextAttemptAt)],
    ['Last attempt', downloadApprovalTimestamp(entry.lastAttemptAt)],
    ['Delivered', downloadApprovalTimestamp(entry.deliveredAt)],
    ['Last status', entry.lastStatusCode === null ? '\u2014' : String(entry.lastStatusCode)],
    ['Error', entry.lastError === null ? '\u2014' : String(entry.lastError)],
  ];
  const receipt =
    entry.receipt === null || entry.receipt === undefined ? null : entry.receipt;
  if (receipt === null) {
    fields.push(['Receipt', 'None']);
  } else {
    fields.push(
      ['Receipt', String(receipt.status)],
      ['Receipt actor', receipt.actor === '' ? '\u2014' : String(receipt.actor)],
      ['Receipt note', receipt.note === '' ? '\u2014' : String(receipt.note)],
      ['Receipt received', String(receipt.receivedAt)],
    );
  }
  const nodes = [];
  for (const [label, value] of fields) {
    const term = document.createElement('dt');
    term.textContent = label;
    const description = document.createElement('dd');
    description.textContent = value;
    nodes.push(term, description);
  }
  downloadApprovalNotificationDetailFieldsEl.replaceChildren(...nodes);
  let formatted = String(entry.body);
  try {
    formatted = JSON.stringify(JSON.parse(String(entry.body)), null, 2);
  } catch {
    formatted = String(entry.body);
  }
  downloadApprovalNotificationDetailBodyEl.textContent = formatted;
  downloadApprovalNotificationDetailStatusEl.textContent =
    `Notification delivery ${String(entry.deliveryId)} details.`;
  downloadApprovalNotificationDetailEl.hidden = false;
}

function renderDownloadApprovalNotificationTargetOptions(targets) {
  if (!Array.isArray(targets)) return;
  const current = downloadApprovalNotificationsTargetEl.value;
  const options = [new Option('All targets', '')];
  for (const target of targets) {
    if (typeof target === 'string' && target !== '') options.push(new Option(target, target));
  }
  downloadApprovalNotificationsTargetEl.replaceChildren(...options);
  downloadApprovalNotificationsTargetEl.value = targets.includes(current) ? current : '';
}

function renderDownloadApprovalNotificationStatus() {
  const shown = downloadApprovalNotificationsCache.length;
  downloadApprovalNotificationsMoreEl.disabled = shown >= downloadApprovalNotificationsTotal;
  downloadApprovalNotificationsStatusEl.dataset.state = 'ready';
  downloadApprovalNotificationsStatusEl.textContent = `Notification deliveries loaded: ${String(shown)} of ${String(downloadApprovalNotificationsTotal)} delivery(s).`;
}

async function loadDownloadApprovalNotificationPage(append) {
  downloadApprovalNotificationsErrorEl.hidden = true;
  downloadApprovalNotificationsErrorEl.textContent = '';
  downloadApprovalNotificationsStatusEl.dataset.state = 'loading';
  downloadApprovalNotificationsStatusEl.textContent = 'Loading notification deliveries...';
  try {
    const params = new URLSearchParams();
    const state = downloadApprovalNotificationFilter(downloadApprovalNotificationsStateEl);
    const event = downloadApprovalNotificationFilter(downloadApprovalNotificationsEventEl);
    const kind = downloadApprovalNotificationFilter(downloadApprovalNotificationsKindEl);
    const target = downloadApprovalNotificationFilter(downloadApprovalNotificationsTargetEl);
    const search = downloadApprovalNotificationsSearchEl.value.trim();
    if (state !== null) params.set('state', state);
    if (event !== null) params.set('event', event);
    if (kind !== null) params.set('kind', kind);
    if (target !== null) params.set('target', target);
    if (search.length > 0) params.set('q', search);
    params.set('limit', String(DOWNLOAD_APPROVAL_NOTIFICATION_PAGE_SIZE));
    params.set(
      'offset',
      String(append ? downloadApprovalNotificationsCache.length : 0),
    );
    const response = await fetch(
      `/workbench/download-approvals/notifications?${params.toString()}`,
      { headers: { accept: 'application/json' } },
    );
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'notification deliveries request failed');
    const results =
      body !== null && typeof body === 'object' && body.results !== undefined ? body.results : null;
    if (results === null || typeof results !== 'object') {
      downloadApprovalNotificationsCache = [];
      downloadApprovalNotificationsTotal = 0;
      downloadApprovalNotificationSummaries = [];
      renderDownloadApprovalNotificationTargetOptions([]);
      renderDownloadApprovalNotificationSummary();
      renderDownloadApprovalNotificationRows();
      downloadApprovalNotificationsMoreEl.disabled = true;
      downloadApprovalNotificationsStatusEl.dataset.state = 'idle';
      downloadApprovalNotificationsStatusEl.textContent =
        'Notification deliveries are not configured on this node.';
      return;
    }
    renderDownloadApprovalNotificationTargetOptions(results.targets);
    downloadApprovalNotificationSummaries = Array.isArray(results.summaries)
      ? results.summaries
      : [];
    renderDownloadApprovalNotificationSummary();
    const entries = Array.isArray(results.notifications) ? results.notifications : [];
    downloadApprovalNotificationsCache = append
      ? downloadApprovalNotificationsCache.concat(entries)
      : entries;
    downloadApprovalNotificationsTotal =
      typeof results.total === 'number' ? results.total : downloadApprovalNotificationsCache.length;
    renderDownloadApprovalNotificationRows();
    renderDownloadApprovalNotificationStatus();
  } catch (error) {
    if (!append) {
      downloadApprovalNotificationsCache = [];
      downloadApprovalNotificationsTotal = 0;
      downloadApprovalNotificationSummaries = [];
      renderDownloadApprovalNotificationSummary();
      renderDownloadApprovalNotificationRows();
    }
    downloadApprovalNotificationsMoreEl.disabled = true;
    downloadApprovalNotificationsStatusEl.dataset.state = 'error';
    downloadApprovalNotificationsStatusEl.textContent =
      'Notification deliveries could not be loaded.';
    downloadApprovalNotificationsErrorEl.hidden = false;
    downloadApprovalNotificationsErrorEl.textContent =
      error instanceof Error ? error.message : String(error);
  }
}

async function replayDownloadApprovalNotification(deliveryId) {
  downloadApprovalNotificationsErrorEl.hidden = true;
  downloadApprovalNotificationsErrorEl.textContent = '';
  downloadApprovalNotificationsStatusEl.dataset.state = 'saving';
  downloadApprovalNotificationsStatusEl.textContent =
    `Replaying notification delivery ${deliveryId}...`;
  try {
    const response = await fetch(
      `/workbench/download-approvals/notifications/${encodeURIComponent(deliveryId)}/replay`,
      { method: 'POST', headers: { accept: 'application/json' } },
    );
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'notification replay failed');
    await loadDownloadApprovalNotificationPage(false);
    downloadApprovalNotificationsStatusEl.dataset.state = 'ready';
    downloadApprovalNotificationsStatusEl.textContent =
      `Notification delivery ${deliveryId} replayed: ${String(downloadApprovalNotificationsCache.length)} of ${String(downloadApprovalNotificationsTotal)} delivery(s) loaded.`;
  } catch (error) {
    downloadApprovalNotificationsMoreEl.disabled = downloadApprovalNotificationsCache.length >= downloadApprovalNotificationsTotal;
    downloadApprovalNotificationsStatusEl.dataset.state = 'error';
    downloadApprovalNotificationsStatusEl.textContent =
      'The notification delivery could not be replayed.';
    downloadApprovalNotificationsErrorEl.hidden = false;
    downloadApprovalNotificationsErrorEl.textContent =
      error instanceof Error ? error.message : String(error);
  }
}

async function cancelDownloadApprovalNotification(deliveryId) {
  downloadApprovalNotificationsErrorEl.hidden = true;
  downloadApprovalNotificationsErrorEl.textContent = '';
  downloadApprovalNotificationsStatusEl.dataset.state = 'saving';
  downloadApprovalNotificationsStatusEl.textContent =
    `Cancelling notification delivery ${deliveryId}...`;
  try {
    const response = await fetch(
      `/workbench/download-approvals/notifications/${encodeURIComponent(deliveryId)}/cancel`,
      { method: 'POST', headers: { accept: 'application/json' } },
    );
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'notification cancellation failed');
    await loadDownloadApprovalNotificationPage(false);
    downloadApprovalNotificationsStatusEl.dataset.state = 'ready';
    downloadApprovalNotificationsStatusEl.textContent =
      `Notification delivery ${deliveryId} cancelled: ${String(downloadApprovalNotificationsCache.length)} of ${String(downloadApprovalNotificationsTotal)} delivery(s) loaded.`;
  } catch (error) {
    downloadApprovalNotificationsMoreEl.disabled = downloadApprovalNotificationsCache.length >= downloadApprovalNotificationsTotal;
    downloadApprovalNotificationsStatusEl.dataset.state = 'error';
    downloadApprovalNotificationsStatusEl.textContent =
      'The notification delivery could not be cancelled.';
    downloadApprovalNotificationsErrorEl.hidden = false;
    downloadApprovalNotificationsErrorEl.textContent =
      error instanceof Error ? error.message : String(error);
  }
}

async function replayDeadDownloadApprovalNotifications() {
  downloadApprovalNotificationsErrorEl.hidden = true;
  downloadApprovalNotificationsErrorEl.textContent = '';
  downloadApprovalNotificationsStatusEl.dataset.state = 'saving';
  downloadApprovalNotificationsStatusEl.textContent = 'Replaying dead notification deliveries...';
  try {
    const target = downloadApprovalNotificationFilter(downloadApprovalNotificationsTargetEl);
    const query = target === null ? '' : `?target=${encodeURIComponent(target)}`;
    const response = await fetch(
      `/workbench/download-approvals/notifications/replay-dead${query}`,
      { method: 'POST', headers: { accept: 'application/json' } },
    );
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'dead notification replay failed');
    const results =
      body !== null && typeof body === 'object' && body.results !== undefined ? body.results : null;
    const replayed =
      results !== null && typeof results === 'object' && typeof results.replayed === 'number'
        ? results.replayed
        : 0;
    await loadDownloadApprovalNotificationPage(false);
    downloadApprovalNotificationsStatusEl.dataset.state = 'ready';
    downloadApprovalNotificationsStatusEl.textContent =
      `Replayed ${String(replayed)} dead notification delivery(s): ${String(downloadApprovalNotificationsCache.length)} of ${String(downloadApprovalNotificationsTotal)} delivery(s) loaded.`;
  } catch (error) {
    downloadApprovalNotificationsMoreEl.disabled = downloadApprovalNotificationsCache.length >= downloadApprovalNotificationsTotal;
    downloadApprovalNotificationsStatusEl.dataset.state = 'error';
    downloadApprovalNotificationsStatusEl.textContent =
      'Dead notification deliveries could not be replayed.';
    downloadApprovalNotificationsErrorEl.hidden = false;
    downloadApprovalNotificationsErrorEl.textContent =
      error instanceof Error ? error.message : String(error);
  }
}

async function purgeDownloadApprovalNotifications() {
  downloadApprovalNotificationsErrorEl.hidden = true;
  downloadApprovalNotificationsErrorEl.textContent = '';
  downloadApprovalNotificationsStatusEl.dataset.state = 'saving';
  downloadApprovalNotificationsStatusEl.textContent = 'Purging terminal notification deliveries...';
  try {
    const target = downloadApprovalNotificationFilter(downloadApprovalNotificationsTargetEl);
    const query = target === null ? '' : `?target=${encodeURIComponent(target)}`;
    const response = await fetch(
      `/workbench/download-approvals/notifications/purge${query}`,
      { method: 'POST', headers: { accept: 'application/json' } },
    );
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'notification purge failed');
    const results =
      body !== null && typeof body === 'object' && body.results !== undefined ? body.results : null;
    const removed =
      results !== null && typeof results === 'object' && typeof results.removed === 'number'
        ? results.removed
        : 0;
    await loadDownloadApprovalNotificationPage(false);
    downloadApprovalNotificationsStatusEl.dataset.state = 'ready';
    downloadApprovalNotificationsStatusEl.textContent =
      `Purged ${String(removed)} terminal notification delivery(s): ${String(downloadApprovalNotificationsCache.length)} of ${String(downloadApprovalNotificationsTotal)} delivery(s) loaded.`;
  } catch (error) {
    downloadApprovalNotificationsMoreEl.disabled = downloadApprovalNotificationsCache.length >= downloadApprovalNotificationsTotal;
    downloadApprovalNotificationsStatusEl.dataset.state = 'error';
    downloadApprovalNotificationsStatusEl.textContent =
      'Terminal notification deliveries could not be purged.';
    downloadApprovalNotificationsErrorEl.hidden = false;
    downloadApprovalNotificationsErrorEl.textContent =
      error instanceof Error ? error.message : String(error);
  }
}

async function exportDownloadApprovalLedger() {
  downloadApprovalLedgerErrorEl.hidden = true;
  downloadApprovalLedgerErrorEl.textContent = '';
  downloadApprovalLedgerStatusEl.dataset.state = 'loading';
  downloadApprovalLedgerStatusEl.textContent = 'Exporting decision ledger...';
  let exportedCount = 0;
  try {
    const action = downloadApprovalLedgerAction();
    const query = action === null ? '' : `?action=${encodeURIComponent(action)}`;
    const outcome = await downloadWithApproval({
      url: `/workbench/download-approvals/decisions/export${query}`,
      headers: { accept: 'application/json' },
      label: 'download approval decision export',
      onRedeemed: async () => {
        downloadApprovalLedgerStatusEl.dataset.state = 'ready';
        downloadApprovalLedgerStatusEl.textContent =
          `Decision ledger exported: ${exportedCount} event(s) downloaded.`;
      },
      onDownload: async (response) => {
        const text = await response.text();
        try {
          const parsed = JSON.parse(text);
          if (parsed !== null && typeof parsed === 'object' && Number.isFinite(parsed.count)) {
            exportedCount = parsed.count;
          }
        } catch {
          exportedCount = 0;
        }
        const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = downloadFilename(response, 'download-approval-decisions.json');
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        URL.revokeObjectURL(url);
      },
    });
    if (outcome.pending) {
      downloadApprovalLedgerStatusEl.dataset.state = 'idle';
      downloadApprovalLedgerStatusEl.textContent =
        `Decision ledger export awaits approval: ${outcome.approval.approvalId}.`;
      return;
    }
    downloadApprovalLedgerStatusEl.dataset.state = 'ready';
    downloadApprovalLedgerStatusEl.textContent =
      `Decision ledger exported: ${exportedCount} event(s) downloaded.`;
  } catch (error) {
    downloadApprovalLedgerStatusEl.dataset.state = 'error';
    downloadApprovalLedgerStatusEl.textContent = 'The decision ledger could not be exported.';
    downloadApprovalLedgerErrorEl.hidden = false;
    downloadApprovalLedgerErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function decideDownloadApproval(approvalId, decision) {
  downloadApprovalErrorEl.hidden = true;
  downloadApprovalErrorEl.textContent = '';
  downloadApprovalStatusEl.dataset.state = 'saving';
  downloadApprovalStatusEl.textContent =
    `${decision === 'approve' ? 'Approving' : 'Rejecting'} download approval ${approvalId}...`;
  try {
    const response = await fetch(
      `/workbench/download-approvals/${encodeURIComponent(approvalId)}/${decision}`,
      {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ decision }),
      },
    );
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'download approval decision failed');
    const results =
      body !== null && typeof body === 'object' && body.results !== undefined ? body.results : null;
    const decided =
      results !== null && typeof results === 'object' && results.approval !== undefined
        ? results.approval
        : null;
    const partial =
      decision === 'approve' &&
      decided !== null &&
      typeof decided === 'object' &&
      decided.state === 'pending';
    await loadDownloadApprovals();
    await loadDownloadApprovalLedgerPage(false);
    await loadDownloadApprovalNotificationPage(false);
    downloadApprovalStatusEl.dataset.state = 'ready';
    downloadApprovalStatusEl.textContent = partial
      ? `Download approval ${approvalId} recorded: ${downloadApprovalProgress(decided)}.`
      : `Download approval ${approvalId} ${decision === 'approve' ? 'approved' : 'rejected'}.`;
  } catch (error) {
    downloadApprovalStatusEl.dataset.state = 'error';
    downloadApprovalStatusEl.textContent = 'The download approval could not be decided.';
    downloadApprovalErrorEl.hidden = false;
    downloadApprovalErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function retryPendingDownload() {
  if (pendingDownload === null) return;
  const entry = pendingDownload;
  downloadApprovalErrorEl.hidden = true;
  downloadApprovalErrorEl.textContent = '';
  downloadApprovalStatusEl.dataset.state = 'saving';
  downloadApprovalStatusEl.textContent = `Redeeming download approval ${entry.approvalId}...`;
  try {
    const outcome = await entry.retry();
    if (outcome.pending) {
      downloadApprovalStatusEl.dataset.state = 'idle';
      downloadApprovalStatusEl.textContent = `The download still awaits approval: ${entry.approvalId}.`;
      return;
    }
    downloadApprovalStatusEl.dataset.state = 'ready';
    downloadApprovalStatusEl.textContent = `Approved download completed: ${entry.approvalId}.`;
  } catch (error) {
    downloadApprovalStatusEl.dataset.state = 'error';
    downloadApprovalStatusEl.textContent = 'The pending download could not be completed.';
    downloadApprovalErrorEl.hidden = false;
    downloadApprovalErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

function handleDownloadApprovalAction(event) {
  if (!(event.target instanceof Element)) return;
  const withdrawButton = event.target.closest('button[data-download-approval-withdraw]');
  if (withdrawButton !== null) {
    const approvalId = withdrawButton.dataset.downloadApprovalWithdraw ?? '';
    if (approvalId !== '') void withdrawDownloadApproval(approvalId);
    return;
  }
  const button = event.target.closest('button[data-download-approval-decision]');
  if (button === null) return;
  const encoded = button.dataset.downloadApprovalDecision ?? '';
  const separator = encoded.indexOf(':');
  if (separator <= 0) return;
  const decision = encoded.slice(0, separator);
  const approvalId = encoded.slice(separator + 1);
  if (decision !== 'approve' && decision !== 'reject') return;
  void decideDownloadApproval(approvalId, decision);
}

async function withdrawDownloadApproval(approvalId) {
  downloadApprovalErrorEl.hidden = true;
  downloadApprovalErrorEl.textContent = '';
  downloadApprovalStatusEl.dataset.state = 'saving';
  downloadApprovalStatusEl.textContent = `Withdrawing download approval ${approvalId}...`;
  try {
    const response = await fetch(
      `/workbench/download-approvals/${encodeURIComponent(approvalId)}/withdraw`,
      {
        method: 'POST',
        headers: { accept: 'application/json' },
      },
    );
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'download approval withdrawal failed');
    if (pendingDownload !== null && pendingDownload.approvalId === approvalId) {
      pendingDownload = null;
      renderDownloadApprovalPending();
    }
    await loadDownloadApprovals();
    await loadDownloadApprovalLedgerPage(false);
    await loadDownloadApprovalNotificationPage(false);
    downloadApprovalStatusEl.dataset.state = 'ready';
    downloadApprovalStatusEl.textContent = `Download approval ${approvalId} withdrawn.`;
  } catch (error) {
    downloadApprovalStatusEl.dataset.state = 'error';
    downloadApprovalStatusEl.textContent = 'The download approval could not be withdrawn.';
    downloadApprovalErrorEl.hidden = false;
    downloadApprovalErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function exportOverviewHistory() {
  overviewHistoryErrorEl.hidden = true;
  overviewHistoryErrorEl.textContent = '';
  overviewHistoryRetentionStatusEl.dataset.state = 'loading';
  overviewHistoryRetentionStatusEl.textContent = 'Exporting overview history...';
  try {
    const range = historyRetentionRange(false);
    const params = new URLSearchParams();
    if (range.since !== null) params.set('since', String(range.since));
    if (range.until !== null) params.set('until', String(range.until));
    const query = params.toString();
    const outcome = await downloadWithApproval({
      url: `/workbench/overview/history/export${query === '' ? '' : `?${query}`}`,
      headers: { accept: 'application/json' },
      label: 'overview history export',
      onDownload: async (response) => {
        const text = await response.text();
        let count = 0;
        try {
          const parsed = JSON.parse(text);
          if (parsed !== null && typeof parsed === 'object' && Number.isFinite(parsed.count)) {
            count = parsed.count;
          }
        } catch {
          count = 0;
        }
        const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = downloadFilename(response, 'overview-history.json');
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
        URL.revokeObjectURL(url);
        overviewHistoryRetentionStatusEl.dataset.state = 'ready';
        overviewHistoryRetentionStatusEl.textContent = `Overview history exported: ${count} sample(s) downloaded.`;
      },
    });
    if (outcome.pending) {
      overviewHistoryRetentionStatusEl.dataset.state = 'idle';
      overviewHistoryRetentionStatusEl.textContent =
        `Overview history export awaits approval: ${outcome.approval.approvalId}.`;
    }
  } catch (error) {
    overviewHistoryRetentionStatusEl.dataset.state = 'error';
    overviewHistoryRetentionStatusEl.textContent = 'Overview history could not be exported.';
    overviewHistoryErrorEl.hidden = false;
    overviewHistoryErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function deleteOverviewHistory() {
  const range = historyRetentionRange(true);
  const windowText =
    range.since === 0 && range.until === null
      ? 'all retained samples'
      : `${String(range.since)}..${range.until === null ? 'now' : String(range.until)}`;
  if (!window.confirm(`Delete overview history samples (${windowText})? This cannot be undone.`)) {
    return;
  }
  overviewHistoryErrorEl.hidden = true;
  overviewHistoryErrorEl.textContent = '';
  overviewHistoryRetentionStatusEl.dataset.state = 'loading';
  overviewHistoryRetentionStatusEl.textContent = 'Deleting overview history samples...';
  try {
    const params = new URLSearchParams();
    if (range.since !== null) params.set('since', String(range.since));
    if (range.until !== null) params.set('until', String(range.until));
    const response = await fetch(`/workbench/overview/history?${params.toString()}`, {
      method: 'DELETE',
      headers: { accept: 'application/json' },
    });
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'overview history deletion failed');
    const removed =
      body.results !== null &&
      typeof body.results === 'object' &&
      Number.isFinite(body.results.removed)
        ? body.results.removed
        : 0;
    overviewHistoryRetentionStatusEl.dataset.state = 'ready';
    overviewHistoryRetentionStatusEl.textContent = `Overview history deletion: ${removed} sample(s) removed.`;
    await loadHistoryAudit();
    await loadOverviewHistory();
  } catch (error) {
    overviewHistoryRetentionStatusEl.dataset.state = 'error';
    overviewHistoryRetentionStatusEl.textContent = 'Overview history could not be deleted.';
    overviewHistoryErrorEl.hidden = false;
    overviewHistoryErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function previewOverviewHistory() {
  const range = historyRetentionRange(true);
  overviewHistoryErrorEl.hidden = true;
  overviewHistoryErrorEl.textContent = '';
  overviewHistoryRetentionStatusEl.dataset.state = 'loading';
  overviewHistoryRetentionStatusEl.textContent = 'Previewing overview history deletion...';
  try {
    const params = new URLSearchParams({ dryRun: 'true' });
    if (range.since !== null) params.set('since', String(range.since));
    if (range.until !== null) params.set('until', String(range.until));
    const response = await fetch(`/workbench/overview/history?${params.toString()}`, {
      method: 'DELETE',
      headers: { accept: 'application/json' },
    });
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'overview history preview failed');
    const removed =
      body.results !== null &&
      typeof body.results === 'object' &&
      Number.isFinite(body.results.removed)
        ? body.results.removed
        : 0;
    overviewHistoryRetentionStatusEl.dataset.state = 'ready';
    overviewHistoryRetentionStatusEl.textContent = `Overview history preview: ${removed} sample(s) would be removed.`;
    await loadHistoryAudit();
  } catch (error) {
    overviewHistoryRetentionStatusEl.dataset.state = 'error';
    overviewHistoryRetentionStatusEl.textContent = 'Overview history could not be previewed.';
    overviewHistoryErrorEl.hidden = false;
    overviewHistoryErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

function renderHistoryAudit(payload) {
  overviewHistoryAuditErrorEl.hidden = true;
  overviewHistoryAuditErrorEl.textContent = '';
  if (payload === null || typeof payload !== 'object') {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 7;
    cell.textContent = 'Deletion audit is not available on this node.';
    row.append(cell);
    overviewHistoryAuditRowsEl.replaceChildren(row);
    overviewHistoryAuditStatusEl.dataset.state = 'idle';
    overviewHistoryAuditStatusEl.textContent = 'Deletion audit is not available on this node.';
    return;
  }
  const events = Array.isArray(payload.events) ? payload.events : [];
  if (events.length === 0) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 7;
    cell.textContent = 'No history retention actions recorded yet.';
    row.append(cell);
    overviewHistoryAuditRowsEl.replaceChildren(row);
  } else {
    const rows = events.map((event) => {
      const row = document.createElement('tr');
      row.dataset.historyAuditSequence = String(event.sequence);
      const cells = [
        String(event.sequence),
        String(event.at),
        String(event.action),
        event.actor ? String(event.actor) : '\u2014',
        event.since === null || event.since === undefined ? 'open' : String(event.since),
        event.until === null || event.until === undefined ? 'open' : String(event.until),
        String(event.removed),
      ];
      for (const text of cells) {
        const cell = document.createElement('td');
        cell.textContent = text;
        row.append(cell);
      }
      return row;
    });
    overviewHistoryAuditRowsEl.replaceChildren(...rows);
  }
  overviewHistoryAuditStatusEl.dataset.state = 'ready';
  overviewHistoryAuditStatusEl.textContent = `Deletion audit loaded: ${events.length} of ${String(payload.total)} event(s).`;
}

async function loadHistoryAudit() {
  overviewHistoryAuditErrorEl.hidden = true;
  overviewHistoryAuditErrorEl.textContent = '';
  overviewHistoryAuditStatusEl.dataset.state = 'loading';
  overviewHistoryAuditStatusEl.textContent = 'Loading deletion audit...';
  try {
    const response = await fetch('/workbench/overview/history/audit', {
      headers: { accept: 'application/json' },
    });
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'deletion audit request failed');
    renderHistoryAudit(body.results ?? null);
  } catch (error) {
    overviewHistoryAuditRowsEl.replaceChildren();
    overviewHistoryAuditStatusEl.dataset.state = 'error';
    overviewHistoryAuditStatusEl.textContent = 'Deletion audit could not be loaded.';
    overviewHistoryAuditErrorEl.hidden = false;
    overviewHistoryAuditErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function loadOlderHistory() {
  if (historyCache === null || typeof historyCache !== 'object') return;
  const nextBefore = historyNextBefore(historyCache);
  if (nextBefore === null) return;
  const cluster = historyCache.scope === 'cluster';
  const requestId = ++historyRequestSeq;
  overviewHistoryOlderEl.disabled = true;
  overviewHistoryErrorEl.hidden = true;
  overviewHistoryErrorEl.textContent = '';
  overviewHistoryStatusEl.dataset.state = 'loading';
  overviewHistoryStatusEl.textContent = 'Loading older overview samples...';
  try {
    const query =
      historyCache.query !== null && typeof historyCache.query === 'object'
        ? historyCache.query
        : {};
    const params = new URLSearchParams({
      limit: String(historyLimitValue()),
      before: String(nextBefore),
    });
    if (typeof query.step === 'number') params.set('step', String(query.step));
    if (typeof query.aggregate === 'string' && query.aggregate !== 'last') {
      params.set('aggregate', query.aggregate);
    }
    if (typeof query.since === 'number') params.set('since', String(query.since));
    if (typeof query.until === 'number') params.set('until', String(query.until));
    const endpoint = cluster
      ? '/workbench/overview/history/cluster'
      : '/workbench/overview/history';
    const response = await fetch(`${endpoint}?${params.toString()}`, {
      headers: { accept: 'application/json' },
    });
    const body = await readResponseBody(response);
    if (requestId !== historyRequestSeq) return;
    if (!response.ok) throw responseError(response, body, 'overview history request failed');
    const older = body.results;
    if (older === null || typeof older !== 'object') {
      throw new Error('overview history is not available on this node');
    }
    const olderPoints = Array.isArray(older.points) ? older.points : [];
    const currentPoints = Array.isArray(historyCache.points) ? historyCache.points : [];
    const olderNextBefore = historyNextBefore(older);
    if (cluster) {
      const olderSummary =
        older.summary !== null && typeof older.summary === 'object' ? older.summary : {};
      const currentSummary =
        historyCache.summary !== null && typeof historyCache.summary === 'object'
          ? historyCache.summary
          : {};
      historyCache = {
        ...historyCache,
        points: [...olderPoints, ...currentPoints],
        summary: {
          ...currentSummary,
          ...olderSummary,
          matched: Math.max(
            typeof currentSummary.matched === 'number' ? currentSummary.matched : 0,
            typeof olderSummary.matched === 'number' ? olderSummary.matched : 0,
          ),
          nextBefore: olderNextBefore,
          truncated: olderSummary.truncated ?? currentSummary.truncated ?? false,
        },
        nodes: Array.isArray(older.nodes) && older.nodes.length > 0 ? older.nodes : historyCache.nodes,
        query: older.query ?? historyCache.query,
      };
    } else {
      historyCache = {
        ...historyCache,
        points: [...olderPoints, ...currentPoints],
        nextBefore: olderNextBefore,
        dropped: typeof older.dropped === 'number' ? older.dropped : historyCache.dropped,
        total: typeof older.total === 'number' ? older.total : historyCache.total,
        matched: typeof older.matched === 'number' ? older.matched : historyCache.matched,
      };
    }
    historyWindow = null;
    historyDrilldown = false;
    overviewHistoryResetZoomEl.disabled = true;
    overviewHistoryRangeEl.value = 'all';
    renderHistory(historyCache);
  } catch (error) {
    if (requestId !== historyRequestSeq) return;
    overviewHistoryOlderEl.disabled = true;
    overviewHistoryOlderEl.dataset.nextBefore = '';
    overviewHistoryStatusEl.dataset.state = 'error';
    overviewHistoryStatusEl.textContent = 'Older overview samples could not be loaded.';
    overviewHistoryErrorEl.hidden = false;
    overviewHistoryErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

let savedViewsCache = [];

function renderSavedViews(payload) {
  overviewHistoryViewsErrorEl.hidden = true;
  overviewHistoryViewsErrorEl.textContent = '';
  if (payload === null || typeof payload !== 'object') {
    savedViewsCache = [];
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 8;
    cell.textContent = 'Saved views are not available on this node.';
    row.append(cell);
    overviewHistoryViewRowsEl.replaceChildren(row);
    overviewHistoryViewsStatusEl.dataset.state = 'idle';
    overviewHistoryViewsStatusEl.textContent = 'Saved views are not available on this node.';
    return;
  }
  const views = Array.isArray(payload.views) ? payload.views : [];
  savedViewsCache = views;
  if (views.length === 0) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 8;
    cell.textContent = 'No saved views yet.';
    row.append(cell);
    overviewHistoryViewRowsEl.replaceChildren(row);
  } else {
    const rows = views.map((view) => {
      const row = document.createElement('tr');
      row.dataset.historyView = String(view.name);
      const cells = [
        String(view.name),
        String(view.visibility ?? 'shared'),
        view.owner ? String(view.owner) : '\u2014',
        historyRangeLabel(view.rangeMs),
        historyStepLabel(view.step),
        String(view.aggregate),
        String(view.limit),
      ];
      for (const text of cells) {
        const cell = document.createElement('td');
        cell.textContent = text;
        row.append(cell);
      }
      const actions = document.createElement('td');
      const applyButton = document.createElement('button');
      applyButton.type = 'button';
      applyButton.dataset.historyViewAction = 'apply';
      applyButton.textContent = 'Apply';
      applyButton.setAttribute('aria-label', `Apply saved view ${view.name}`);
      const deleteButton = document.createElement('button');
      deleteButton.type = 'button';
      deleteButton.dataset.historyViewAction = 'delete';
      deleteButton.textContent = 'Delete';
      deleteButton.setAttribute('aria-label', `Delete saved view ${view.name}`);
      actions.append(applyButton, ' ', deleteButton);
      row.append(actions);
      return row;
    });
    overviewHistoryViewRowsEl.replaceChildren(...rows);
  }
  overviewHistoryViewsStatusEl.dataset.state = 'ready';
  overviewHistoryViewsStatusEl.textContent = `Saved views loaded: ${views.length} view(s).`;
}

async function loadSavedViews() {
  overviewHistoryViewsErrorEl.hidden = true;
  overviewHistoryViewsErrorEl.textContent = '';
  overviewHistoryViewsStatusEl.dataset.state = 'loading';
  overviewHistoryViewsStatusEl.textContent = 'Loading saved views...';
  try {
    const scope = overviewHistoryViewsScopeEl.value;
    const query = scope === 'all' ? '' : `?scope=${encodeURIComponent(scope)}`;
    const response = await fetch(`/workbench/overview/history/views${query}`, {
      headers: { accept: 'application/json' },
    });
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'saved views request failed');
    renderSavedViews(body.results ?? null);
  } catch (error) {
    savedViewsCache = [];
    overviewHistoryViewRowsEl.replaceChildren();
    overviewHistoryViewsStatusEl.dataset.state = 'error';
    overviewHistoryViewsStatusEl.textContent = 'Saved views could not be loaded.';
    overviewHistoryViewsErrorEl.hidden = false;
    overviewHistoryViewsErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function saveCurrentView() {
  overviewHistoryViewsErrorEl.hidden = true;
  overviewHistoryViewsErrorEl.textContent = '';
  const name = overviewHistoryViewNameEl.value.trim();
  if (name === '') {
    overviewHistoryViewsErrorEl.hidden = false;
    overviewHistoryViewsErrorEl.textContent = 'View name is required.';
    return;
  }
  const stepValue = overviewHistoryStepEl.value;
  const payload = {
    rangeMs: historyRangeMs(overviewHistoryRangeEl.value),
    step: stepValue === 'raw' ? null : Number(stepValue),
    aggregate: overviewHistoryAggregateEl.value,
    limit: historyLimitValue(),
    visibility: overviewHistoryViewVisibilityEl.value,
  };
  try {
    const response = await fetch(
      `/workbench/overview/history/views/${encodeURIComponent(name)}`,
      {
        method: 'PUT',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      },
    );
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'saved view request failed');
    overviewHistoryViewNameEl.value = '';
    await loadSavedViews();
    await loadViewAudit();
  } catch (error) {
    overviewHistoryViewsStatusEl.dataset.state = 'error';
    overviewHistoryViewsStatusEl.textContent = 'Saved view could not be saved.';
    overviewHistoryViewsErrorEl.hidden = false;
    overviewHistoryViewsErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function removeSavedView(name) {
  overviewHistoryViewsErrorEl.hidden = true;
  overviewHistoryViewsErrorEl.textContent = '';
  try {
    const response = await fetch(
      `/workbench/overview/history/views/${encodeURIComponent(name)}`,
      {
        method: 'DELETE',
        headers: { accept: 'application/json' },
      },
    );
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'saved view delete failed');
    await loadSavedViews();
    await loadViewAudit();
  } catch (error) {
    overviewHistoryViewsStatusEl.dataset.state = 'error';
    overviewHistoryViewsStatusEl.textContent = 'Saved view could not be deleted.';
    overviewHistoryViewsErrorEl.hidden = false;
    overviewHistoryViewsErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

function renderViewAudit(payload) {
  overviewHistoryViewAuditErrorEl.hidden = true;
  overviewHistoryViewAuditErrorEl.textContent = '';
  if (payload === null || typeof payload !== 'object') {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 7;
    cell.textContent = 'View audit is not available on this node.';
    row.append(cell);
    overviewHistoryViewAuditRowsEl.replaceChildren(row);
    overviewHistoryViewAuditStatusEl.dataset.state = 'idle';
    overviewHistoryViewAuditStatusEl.textContent = 'View audit is not available on this node.';
    return;
  }
  const events = Array.isArray(payload.events) ? payload.events : [];
  if (events.length === 0) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 7;
    cell.textContent = 'No saved view changes recorded yet.';
    row.append(cell);
    overviewHistoryViewAuditRowsEl.replaceChildren(row);
  } else {
    const rows = events.map((event) => {
      const row = document.createElement('tr');
      row.dataset.viewAuditSequence = String(event.sequence);
      const cells = [
        String(event.sequence),
        String(event.at),
        String(event.action),
        String(event.name),
        String(event.visibility),
        event.owner ? String(event.owner) : '\u2014',
        event.actor ? String(event.actor) : '\u2014',
      ];
      for (const text of cells) {
        const cell = document.createElement('td');
        cell.textContent = text;
        row.append(cell);
      }
      return row;
    });
    overviewHistoryViewAuditRowsEl.replaceChildren(...rows);
  }
  overviewHistoryViewAuditStatusEl.dataset.state = 'ready';
  overviewHistoryViewAuditStatusEl.textContent = `View audit loaded: ${events.length} of ${String(payload.total)} event(s).`;
}

async function loadViewAudit() {
  overviewHistoryViewAuditErrorEl.hidden = true;
  overviewHistoryViewAuditErrorEl.textContent = '';
  overviewHistoryViewAuditStatusEl.dataset.state = 'loading';
  overviewHistoryViewAuditStatusEl.textContent = 'Loading view audit...';
  try {
    const response = await fetch('/workbench/overview/history/views/audit', {
      headers: { accept: 'application/json' },
    });
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'view audit request failed');
    renderViewAudit(body.results ?? null);
  } catch (error) {
    overviewHistoryViewAuditRowsEl.replaceChildren();
    overviewHistoryViewAuditStatusEl.dataset.state = 'error';
    overviewHistoryViewAuditStatusEl.textContent = 'View audit could not be loaded.';
    overviewHistoryViewAuditErrorEl.hidden = false;
    overviewHistoryViewAuditErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

function applySavedView(view) {
  setSelectValueWithOption(
    overviewHistoryRangeEl,
    view.rangeMs === null ? 'all' : String(view.rangeMs),
    historyRangeLabel(view.rangeMs),
  );
  setSelectValueWithOption(
    overviewHistoryStepEl,
    view.step === null ? 'raw' : String(view.step),
    historyStepLabel(view.step),
  );
  setSelectValueWithOption(overviewHistoryAggregateEl, String(view.aggregate), String(view.aggregate));
  overviewHistoryLimitEl.value = String(view.limit);
  historyWindow = null;
  historyForceRaw = false;
  historyDrilldown = false;
  overviewHistoryResetZoomEl.disabled = true;
  void loadOverviewHistory();
}

function handleSavedViewAction(event) {
  const button =
    event.target instanceof Element ? event.target.closest('button[data-history-view-action]') : null;
  if (button === null) return;
  const row = button.closest('tr[data-history-view]');
  if (row === null) return;
  const name = row.dataset.historyView ?? '';
  const view = savedViewsCache.find((entry) => entry.name === name);
  if (view === undefined) return;
  if (button.dataset.historyViewAction === 'apply') applySavedView(view);
  else if (button.dataset.historyViewAction === 'delete') void removeSavedView(name);
}

let alertReportCache = null;

function alertRuleFromReport(alert) {
  return {
    id: alert.id,
    metric: alert.metric,
    comparator: alert.comparator,
    threshold: alert.threshold,
    severity: alert.severity,
    for: Number.isInteger(alert.for) ? alert.for : 0,
  };
}

function alertStateLabel(state) {
  if (state === 'firing') return 'Firing';
  if (state === 'pending') return 'Pending';
  return 'Ok';
}

function alertStateAttribute(state) {
  if (state === 'firing') return 'firing';
  if (state === 'pending') return 'pending';
  return 'ok';
}

function renderAlertHistory(history) {
  const transitions = Array.isArray(history) ? [...history].reverse() : [];
  if (transitions.length === 0) {
    const emptyRow = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 5;
    cell.textContent = 'No alert transitions recorded yet.';
    emptyRow.append(cell);
    overviewAlertHistoryRowsEl.replaceChildren(emptyRow);
    return;
  }
  const rows = transitions.map((transition) => {
    const row = document.createElement('tr');
    row.dataset.alertTransitionRule = String(transition.ruleId);
    row.dataset.alertTransitionTo = String(transition.to);
    const cells = [
      new Date(transition.at).toISOString(),
      String(transition.ruleId),
      `${String(transition.from)} -> ${String(transition.to)}`,
      String(transition.value),
      String(transition.severity),
    ];
    for (const text of cells) {
      const cell = document.createElement('td');
      cell.textContent = text;
      row.append(cell);
    }
    return row;
  });
  overviewAlertHistoryRowsEl.replaceChildren(...rows);
}

function renderAlerts(report) {
  if (report === null || typeof report !== 'object') {
    alertReportCache = null;
    overviewAlertRowsEl.replaceChildren();
    overviewAlertHistoryRowsEl.replaceChildren();
    overviewAlertsStatusEl.dataset.state = 'idle';
    overviewAlertsStatusEl.textContent = 'Overview alerts are not available on this node.';
    return;
  }
  alertReportCache = report;
  const alerts = Array.isArray(report.alerts) ? report.alerts : [];
  const rows = alerts.map((alert) => {
    const state = alertStateAttribute(alert.state);
    const row = document.createElement('tr');
    row.dataset.alertState = state;
    const cells = [
      alert.id,
      alert.metric,
      `${alert.comparator} ${alert.threshold}`,
      String(alert.for),
      alert.severity,
      String(alert.value),
      alertStateLabel(alert.state),
    ];
    for (let index = 0; index < cells.length; index += 1) {
      const cell = document.createElement('td');
      cell.textContent = cells[index];
      if (index === 6) cell.dataset.alertCell = 'state';
      row.append(cell);
    }
    const action = document.createElement('td');
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = 'Remove';
    button.dataset.overviewAlertRemove = alert.id;
    button.setAttribute('aria-label', `Remove alert rule ${alert.id}`);
    action.append(button);
    row.append(action);
    return row;
  });
  overviewAlertRowsEl.replaceChildren(...rows);
  renderAlertHistory(report.history);
  overviewAlertsStatusEl.dataset.state = 'ready';
  overviewAlertsStatusEl.textContent = `Overview alerts loaded: ${report.firing} of ${report.rules} rule(s) firing, ${report.pending ?? 0} pending, ${Array.isArray(report.history) ? report.history.length : 0} transition(s) recorded.`;
}

async function loadOverviewAlerts() {
  overviewAlertsErrorEl.hidden = true;
  overviewAlertsErrorEl.textContent = '';
  overviewAlertsStatusEl.dataset.state = 'loading';
  overviewAlertsStatusEl.textContent = 'Loading overview alerts...';
  try {
    const response = await fetch('/workbench/overview/alerts', {
      headers: { accept: 'application/json' },
    });
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'overview alert request failed');
    renderAlerts(body.results ?? null);
  } catch (error) {
    alertReportCache = null;
    overviewAlertRowsEl.replaceChildren();
    overviewAlertHistoryRowsEl.replaceChildren();
    overviewAlertsStatusEl.dataset.state = 'error';
    overviewAlertsStatusEl.textContent = 'Overview alerts could not be loaded.';
    overviewAlertsErrorEl.hidden = false;
    overviewAlertsErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function saveAlerts(rules) {
  overviewAlertsErrorEl.hidden = true;
  overviewAlertsErrorEl.textContent = '';
  overviewAlertsStatusEl.dataset.state = 'saving';
  overviewAlertsStatusEl.textContent = 'Saving overview alert rules...';
  try {
    const response = await fetch('/workbench/overview/alerts', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ rules }),
    });
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'overview alert update failed');
    await loadOverviewAlerts();
  } catch (error) {
    overviewAlertsStatusEl.dataset.state = 'error';
    overviewAlertsStatusEl.textContent = 'Overview alert rules could not be updated.';
    overviewAlertsErrorEl.hidden = false;
    overviewAlertsErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function addAlertRule(event) {
  event.preventDefault();
  const existing =
    alertReportCache !== null &&
    typeof alertReportCache === 'object' &&
    Array.isArray(alertReportCache.alerts)
      ? alertReportCache.alerts.map(alertRuleFromReport)
      : [];
  const thresholdText = overviewAlertThresholdEl.value.trim();
  const threshold = thresholdText === '' ? null : Number(thresholdText);
  const forText = overviewAlertForEl.value.trim();
  const sustained = forText === '' ? 0 : Number(forText);
  await saveAlerts([
    ...existing,
    {
      id: overviewAlertIdEl.value.trim(),
      metric: overviewAlertMetricEl.value,
      comparator: overviewAlertComparatorEl.value,
      threshold,
      for: sustained,
      severity: overviewAlertSeverityEl.value,
    },
  ]);
}

function removeAlertRule(event) {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const ruleId = target.dataset.overviewAlertRemove;
  if (ruleId === undefined) return;
  if (
    alertReportCache === null ||
    typeof alertReportCache !== 'object' ||
    !Array.isArray(alertReportCache.alerts)
  ) {
    return;
  }
  const remaining = alertReportCache.alerts
    .filter((alert) => alert.id !== ruleId)
    .map(alertRuleFromReport);
  void saveAlerts(remaining);
}

function renderReceivers(payload) {
  if (payload === null || typeof payload !== 'object') {
    overviewReceiverRowsEl.replaceChildren();
    overviewReceiversStatusEl.dataset.state = 'idle';
    overviewReceiversStatusEl.textContent = 'Alert receivers are not configured on this node.';
    return;
  }
  const receivers = Array.isArray(payload.receivers) ? payload.receivers : [];
  if (receivers.length === 0) {
    const emptyRow = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 11;
    cell.textContent = 'No alert receivers configured.';
    emptyRow.append(cell);
    overviewReceiverRowsEl.replaceChildren(emptyRow);
  } else {
    const rows = receivers.map((receiver) => {
      const row = document.createElement('tr');
      row.dataset.receiverName = receiver.name;
      const authentication = receiver.authenticated
        ? receiver.format === 'pagerduty'
          ? 'Routing key'
          : receiver.format === 'opsgenie'
            ? 'GenieKey'
            : receiver.format === 'email'
              ? 'SMTP auth'
              : 'Bearer token'
        : 'None';
      const cells = [
        receiver.name,
        receiver.endpoint,
        receiver.format,
        authentication,
        receiver.signed ? 'HMAC-SHA256' : 'None',
        `${receiver.timeoutMs} ms`,
        String(receiver.maxAttempts),
        `${receiver.baseDelayMs} ms`,
        `${receiver.retryJitterMs} ms`,
        `${receiver.repeatIntervalMs} ms`,
      ];
      for (const text of cells) {
        const cell = document.createElement('td');
        cell.textContent = text;
        row.append(cell);
      }
      const action = document.createElement('td');
      if (receiver.signed) {
        const rotate = document.createElement('button');
        rotate.type = 'button';
        rotate.textContent = 'Rotate secret';
        rotate.dataset.overviewReceiverRotate = receiver.name;
        rotate.setAttribute('aria-label', `Rotate secret for alert receiver ${receiver.name}`);
        action.append(rotate);
      }
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Remove';
      button.dataset.overviewReceiverRemove = receiver.name;
      button.setAttribute('aria-label', `Remove alert receiver ${receiver.name}`);
      action.append(button);
      row.append(action);
      return row;
    });
    overviewReceiverRowsEl.replaceChildren(...rows);
  }
  overviewReceiversStatusEl.dataset.state = 'ready';
  overviewReceiversStatusEl.textContent = `Alert receivers loaded: ${receivers.length} receiver(s), ${payload.routeCount} route node(s), ${payload.inhibitionCount} inhibition(s).`;
}

async function loadReceivers() {
  overviewReceiversErrorEl.hidden = true;
  overviewReceiversErrorEl.textContent = '';
  overviewReceiversStatusEl.dataset.state = 'loading';
  overviewReceiversStatusEl.textContent = 'Loading alert receivers...';
  try {
    const response = await fetch('/workbench/overview/alerts/receivers', {
      headers: { accept: 'application/json' },
    });
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'overview alert receivers request failed');
    renderReceivers(body.results ?? null);
    await loadReceiverAudit();
    await loadReceipts();
    await loadAuditSink();
  } catch (error) {
    overviewReceiverRowsEl.replaceChildren();
    overviewReceiversStatusEl.dataset.state = 'error';
    overviewReceiversStatusEl.textContent = 'Alert receivers could not be loaded.';
    overviewReceiversErrorEl.hidden = false;
    overviewReceiversErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

let receiverAuditEvents = [];
let receiverAuditNextBefore = null;

function receiverAuditQueryString(before) {
  const params = new URLSearchParams();
  params.set('limit', '20');
  const action = overviewReceiverAuditActionEl.value;
  if (action !== '') params.set('action', action);
  const receiver = overviewReceiverAuditReceiverEl.value.trim();
  if (receiver !== '') params.set('receiver', receiver);
  const silenceId = overviewReceiverAuditSilenceEl.value.trim();
  if (silenceId !== '') params.set('silenceId', silenceId);
  const actor = overviewReceiverAuditActorEl.value.trim();
  if (actor !== '') params.set('actor', actor);
  if (before !== null) params.set('before', String(before));
  return params.toString();
}

function renderReceiverAuditRows() {
  if (receiverAuditEvents.length === 0) {
    const emptyRow = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 9;
    cell.textContent = 'No receiver audit events match these filters.';
    emptyRow.append(cell);
    overviewReceiverAuditRowsEl.replaceChildren(emptyRow);
    return;
  }
  const rows = receiverAuditEvents.map((event, index) => {
    const row = document.createElement('tr');
    row.dataset.auditSequence = String(event.sequence ?? index);
    const changed = Array.isArray(event.changedFields) && event.changedFields.length > 0
      ? event.changedFields.join(', ')
      : 'None';
    const actor = typeof event.actor === 'string' && event.actor !== '' ? event.actor : 'Unknown';
    const receiptStatus =
      typeof event.receiptStatus === 'string' ? event.receiptStatus : '-';
    const receiver = typeof event.receiver === 'string' ? event.receiver : '-';
    const format = typeof event.format === 'string' ? event.format : '-';
    const silenceId = typeof event.silenceId === 'string' ? event.silenceId : '-';
    const cells = [
      String(event.sequence ?? ''),
      String(event.at ?? ''),
      String(event.action ?? ''),
      receiver,
      format,
      silenceId,
      actor,
      changed,
      receiptStatus,
    ];
    for (const text of cells) {
      const cell = document.createElement('td');
      cell.textContent = text;
      row.append(cell);
    }
    return row;
  });
  overviewReceiverAuditRowsEl.replaceChildren(...rows);
}

async function loadReceiverAudit(options = {}) {
  const append = options.append === true;
  if (!append) {
    receiverAuditEvents = [];
    receiverAuditNextBefore = null;
  }
  overviewReceiverAuditErrorEl.hidden = true;
  overviewReceiverAuditErrorEl.textContent = '';
  overviewReceiverAuditStatusEl.dataset.state = 'loading';
  overviewReceiverAuditStatusEl.textContent = append
    ? 'Loading older receiver audit events...'
    : 'Loading receiver audit...';
  try {
    const before = append ? receiverAuditNextBefore : null;
    const response = await fetch(
      `/workbench/overview/alerts/audit?${receiverAuditQueryString(before)}`,
      { headers: { accept: 'application/json' } },
    );
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'overview alert receiver audit request failed');
    const payload = body.results ?? null;
    overviewReceiverAuditOlderEl.disabled = true;
    if (payload === null || typeof payload !== 'object') {
      receiverAuditEvents = [];
      receiverAuditNextBefore = null;
      renderReceiverAuditRows();
      overviewReceiverAuditStatusEl.dataset.state = 'idle';
      overviewReceiverAuditStatusEl.textContent = 'Receiver audit is not available on this node.';
      return;
    }
    const events = Array.isArray(payload.events) ? payload.events : [];
    const matched = Number.isFinite(payload.matched) ? payload.matched : events.length;
    const total = Number.isFinite(payload.total) ? payload.total : events.length;
    if (append) {
      const seen = new Set(receiverAuditEvents.map((event) => event.sequence));
      for (const event of events) {
        if (!seen.has(event.sequence)) receiverAuditEvents.push(event);
      }
    } else {
      receiverAuditEvents = events;
    }
    receiverAuditNextBefore = Number.isFinite(payload.nextBefore) ? payload.nextBefore : null;
    renderReceiverAuditRows();
    overviewReceiverAuditOlderEl.disabled = receiverAuditNextBefore === null;
    overviewReceiverAuditStatusEl.dataset.state = 'ready';
    overviewReceiverAuditStatusEl.textContent = `Receiver audit loaded: ${receiverAuditEvents.length} of ${matched} matched event(s), ${total} retained.`;
  } catch (error) {
    if (!append) {
      receiverAuditEvents = [];
      receiverAuditNextBefore = null;
    }
    renderReceiverAuditRows();
    overviewReceiverAuditOlderEl.disabled = true;
    overviewReceiverAuditStatusEl.dataset.state = 'error';
    overviewReceiverAuditStatusEl.textContent = 'Receiver audit could not be loaded.';
    overviewReceiverAuditErrorEl.hidden = false;
    overviewReceiverAuditErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function loadAuditSink() {
  overviewAuditSinkErrorEl.hidden = true;
  overviewAuditSinkErrorEl.textContent = '';
  overviewAuditSinkStatusEl.dataset.state = 'loading';
  overviewAuditSinkStatusEl.textContent = 'Loading external audit sink...';
  try {
    const response = await fetch('/workbench/overview/alerts/audit/sink', {
      headers: { accept: 'application/json' },
    });
    const body = await readResponseBody(response);
    if (!response.ok) {
      throw responseError(response, body, 'overview alert audit sink request failed');
    }
    const view = body.results ?? null;
    if (view === null || typeof view !== 'object') {
      overviewAuditSinkStatusEl.dataset.state = 'idle';
      overviewAuditSinkStatusEl.textContent =
        'External audit sink is not configured on this node.';
      return;
    }
    const delivered = Number.isFinite(view.deliveredEvents) ? view.deliveredEvents : 0;
    const pending = Number.isFinite(view.pending) ? view.pending : 0;
    const dropped = Number.isFinite(view.droppedEvents) ? view.droppedEvents : 0;
    const failed = Number.isFinite(view.failedAttempts) ? view.failedAttempts : 0;
    overviewAuditSinkStatusEl.dataset.state = 'ready';
    overviewAuditSinkStatusEl.textContent =
      `External audit sink: ${delivered} event(s) delivered, ${pending} pending, ` +
      `${dropped} dropped, ${failed} failed attempt(s).`;
  } catch (error) {
    overviewAuditSinkStatusEl.dataset.state = 'error';
    overviewAuditSinkStatusEl.textContent = 'External audit sink could not be loaded.';
    overviewAuditSinkErrorEl.hidden = false;
    overviewAuditSinkErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function rotateReceiver(event) {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const button = target.closest('button[data-overview-receiver-rotate]');
  if (!(button instanceof HTMLElement)) return;
  const name = button.dataset.overviewReceiverRotate;
  if (name === undefined) return;
  overviewReceiversErrorEl.hidden = true;
  overviewReceiversErrorEl.textContent = '';
  overviewReceiverRotatedEl.hidden = true;
  overviewReceiverRotatedSecretEl.textContent = '';
  overviewReceiversStatusEl.dataset.state = 'saving';
  overviewReceiversStatusEl.textContent = 'Rotating alert receiver secret...';
  try {
    const response = await fetch(
      `/workbench/overview/alerts/receivers/${encodeURIComponent(name)}/rotate-secret`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: '{}',
      },
    );
    const body = await readResponseBody(response);
    if (!response.ok) {
      throw responseError(response, body, 'overview alert receiver secret rotation failed');
    }
    const result = body.results ?? {};
    overviewReceiverRotatedSecretEl.textContent =
      typeof result.secret === 'string' ? result.secret : '';
    overviewReceiverRotatedEl.hidden = false;
    await loadReceivers();
  } catch (error) {
    overviewReceiversStatusEl.dataset.state = 'error';
    overviewReceiversStatusEl.textContent = 'Alert receiver secret could not be rotated.';
    overviewReceiversErrorEl.hidden = false;
    overviewReceiversErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

function optionalReceiverNumber(element, field, payload) {
  const raw = element.value.trim();
  if (raw === '') return;
  const value = Number(raw);
  if (!Number.isInteger(value)) {
    throw new Error(`${field} must be an integer.`);
  }
  payload[field] = value;
}

function syncReceiverFormatFields() {
  const isEmail = overviewReceiverFormatEl.value === 'email';
  overviewReceiverWebFieldsEl.hidden = isEmail;
  overviewReceiverEmailFieldsEl.hidden = !isEmail;
  overviewReceiverUrlEl.required = !isEmail;
}

async function addReceiver(event) {
  event.preventDefault();
  overviewReceiversErrorEl.hidden = true;
  overviewReceiversErrorEl.textContent = '';
  overviewReceiversStatusEl.dataset.state = 'saving';
  overviewReceiversStatusEl.textContent = 'Creating alert receiver...';
  try {
    const format = overviewReceiverFormatEl.value;
    const payload = {
      name: overviewReceiverNameEl.value.trim(),
      format,
    };
    if (format === 'email') {
      const email = {
        host: overviewReceiverEmailHostEl.value.trim(),
        security: overviewReceiverEmailSecurityEl.value,
        from: overviewReceiverEmailFromEl.value.trim(),
        to: overviewReceiverEmailToEl.value
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry !== ''),
      };
      optionalReceiverNumber(overviewReceiverEmailPortEl, 'port', email);
      const username = overviewReceiverEmailUsernameEl.value.trim();
      if (username !== '') email.username = username;
      const password = overviewReceiverEmailPasswordEl.value.trim();
      if (password !== '') email.password = password;
      const ca = overviewReceiverEmailCaEl.value.trim();
      if (ca !== '') email.ca = ca;
      const subjectPrefix = overviewReceiverEmailSubjectPrefixEl.value.trim();
      if (subjectPrefix !== '') email.subjectPrefix = subjectPrefix;
      const heloDomain = overviewReceiverEmailHeloEl.value.trim();
      if (heloDomain !== '') email.heloDomain = heloDomain;
      payload.email = email;
    } else {
      payload.url = overviewReceiverUrlEl.value.trim();
      const token = overviewReceiverTokenEl.value.trim();
      if (token !== '') payload.token = token;
      const secret = overviewReceiverSecretEl.value.trim();
      if (secret !== '') payload.secret = secret;
    }
    optionalReceiverNumber(overviewReceiverTimeoutEl, 'timeoutMs', payload);
    optionalReceiverNumber(overviewReceiverAttemptsEl, 'maxAttempts', payload);
    optionalReceiverNumber(overviewReceiverBaseDelayEl, 'baseDelayMs', payload);
    optionalReceiverNumber(overviewReceiverJitterEl, 'retryJitterMs', payload);
    optionalReceiverNumber(overviewReceiverRepeatEl, 'repeatIntervalMs', payload);
    const response = await fetch('/workbench/overview/alerts/receivers', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(payload),
    });
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'overview alert receiver creation failed');
    overviewReceiverNameEl.value = '';
    overviewReceiverUrlEl.value = '';
    overviewReceiverTokenEl.value = '';
    overviewReceiverSecretEl.value = '';
    overviewReceiverEmailHostEl.value = '';
    overviewReceiverEmailPortEl.value = '';
    overviewReceiverEmailSecurityEl.value = 'starttls';
    overviewReceiverEmailFromEl.value = '';
    overviewReceiverEmailToEl.value = '';
    overviewReceiverEmailUsernameEl.value = '';
    overviewReceiverEmailPasswordEl.value = '';
    overviewReceiverEmailCaEl.value = '';
    overviewReceiverEmailSubjectPrefixEl.value = '';
    overviewReceiverEmailHeloEl.value = '';
    await loadReceivers();
  } catch (error) {
    overviewReceiversStatusEl.dataset.state = 'error';
    overviewReceiversStatusEl.textContent = 'Alert receiver could not be created.';
    overviewReceiversErrorEl.hidden = false;
    overviewReceiversErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function removeReceiver(event) {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const button = target.closest('button[data-overview-receiver-remove]');
  if (!(button instanceof HTMLElement)) return;
  const name = button.dataset.overviewReceiverRemove;
  if (name === undefined) return;
  overviewReceiversErrorEl.hidden = true;
  overviewReceiversErrorEl.textContent = '';
  overviewReceiversStatusEl.dataset.state = 'saving';
  overviewReceiversStatusEl.textContent = 'Removing alert receiver...';
  try {
    const response = await fetch(
      `/workbench/overview/alerts/receivers/${encodeURIComponent(name)}`,
      { method: 'DELETE', headers: { accept: 'application/json' } },
    );
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'overview alert receiver removal failed');
    await loadReceivers();
  } catch (error) {
    overviewReceiversStatusEl.dataset.state = 'error';
    overviewReceiversStatusEl.textContent = 'Alert receiver could not be removed.';
    overviewReceiversErrorEl.hidden = false;
    overviewReceiversErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

function renderSilences(payload) {
  if (payload === null || typeof payload !== 'object') {
    overviewSilenceRowsEl.replaceChildren();
    overviewSilencesStatusEl.dataset.state = 'idle';
    overviewSilencesStatusEl.textContent = 'Alert silences are not available on this node.';
    return;
  }
  const silences = Array.isArray(payload.silences) ? payload.silences : [];
  if (silences.length === 0) {
    const emptyRow = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 7;
    cell.textContent = 'No alert silences scheduled.';
    emptyRow.append(cell);
    overviewSilenceRowsEl.replaceChildren(emptyRow);
  } else {
    const rows = silences.map((silence) => {
      const row = document.createElement('tr');
      row.dataset.silenceId = silence.id;
      const matchers = Array.isArray(silence.matchers) ? silence.matchers : [];
      const matcherText = matchers
        .map((matcher) => `${matcher.label}${matcher.operator}${matcher.value}`)
        .join(', ');
      const scopeText =
        silence.ruleId === null
          ? matcherText === ''
            ? 'All rules'
            : 'Matching alerts'
          : silence.ruleId;
      const cells = [
        silence.id,
        matcherText === '' ? scopeText : `${scopeText} [${matcherText}]`,
        new Date(silence.startsAt).toISOString(),
        new Date(silence.endsAt).toISOString(),
        silence.reason,
        typeof silence.createdBy === 'string' && silence.createdBy !== '' ? silence.createdBy : 'unknown',
      ];
      for (const text of cells) {
        const cell = document.createElement('td');
        cell.textContent = text;
        row.append(cell);
      }
      const action = document.createElement('td');
      const extend = document.createElement('button');
      extend.type = 'button';
      extend.textContent = 'Extend';
      extend.dataset.overviewSilenceExtend = silence.id;
      extend.dataset.overviewSilenceEndsAt = String(silence.endsAt);
      extend.setAttribute('aria-label', `Extend alert silence ${silence.id} by one hour`);
      action.append(extend);
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = 'Remove';
      button.dataset.overviewSilenceRemove = silence.id;
      button.setAttribute('aria-label', `Remove alert silence ${silence.id}`);
      action.append(button);
      row.append(action);
      return row;
    });
    overviewSilenceRowsEl.replaceChildren(...rows);
  }
  overviewSilencesStatusEl.dataset.state = 'ready';
  overviewSilencesStatusEl.textContent = `Alert silences loaded: ${silences.length} active.`;
}

async function loadSilences() {
  overviewSilencesErrorEl.hidden = true;
  overviewSilencesErrorEl.textContent = '';
  overviewSilencesStatusEl.dataset.state = 'loading';
  overviewSilencesStatusEl.textContent = 'Loading alert silences...';
  try {
    const response = await fetch('/workbench/overview/alerts/silences', {
      headers: { accept: 'application/json' },
    });
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'overview alert silences request failed');
    renderSilences(body.results ?? null);
  } catch (error) {
    overviewSilenceRowsEl.replaceChildren();
    overviewSilencesStatusEl.dataset.state = 'error';
    overviewSilencesStatusEl.textContent = 'Alert silences could not be loaded.';
    overviewSilencesErrorEl.hidden = false;
    overviewSilencesErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

function parseSilenceMatchers(text) {
  if (text.trim() === '') return [];
  return text.split(',').map((part) => {
    const match = /^\s*([a-z][a-z0-9_]*)\s*(=~|!~|!=|=)\s*(.*?)\s*$/.exec(part);
    if (match === null || match[3] === '') {
      throw new Error(`Invalid matcher "${part.trim()}"; expected label=value, label!=value, label=~regex or label!~regex.`);
    }
    return { label: match[1], operator: match[2], value: match[3] };
  });
}

async function addSilence(event) {
  event.preventDefault();
  overviewSilencesErrorEl.hidden = true;
  overviewSilencesErrorEl.textContent = '';
  overviewSilencesStatusEl.dataset.state = 'saving';
  overviewSilencesStatusEl.textContent = 'Creating alert silence...';
  try {
    const durationText = overviewSilenceDurationEl.value.trim();
    const startsAt = Date.now();
    const endsAt = startsAt + Number(durationText);
    const ruleText = overviewSilenceRuleEl.value.trim();
    const matchers = parseSilenceMatchers(overviewSilenceMatchersEl.value);
    const response = await fetch('/workbench/overview/alerts/silences', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        id: overviewSilenceIdEl.value.trim(),
        ruleId: ruleText === '' ? null : ruleText,
        ...(matchers.length === 0 ? {} : { matchers }),
        startsAt,
        endsAt,
        reason: overviewSilenceReasonEl.value,
      }),
    });
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'overview alert silence creation failed');
    await loadSilences();
  } catch (error) {
    overviewSilencesStatusEl.dataset.state = 'error';
    overviewSilencesStatusEl.textContent = 'Alert silence could not be created.';
    overviewSilencesErrorEl.hidden = false;
    overviewSilencesErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function extendSilence(event) {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const button = target.closest('button[data-overview-silence-extend]');
  if (!(button instanceof HTMLElement)) return;
  const silenceId = button.dataset.overviewSilenceExtend;
  const endsAt = Number(button.dataset.overviewSilenceEndsAt);
  if (silenceId === undefined || !Number.isSafeInteger(endsAt)) return;
  overviewSilencesErrorEl.hidden = true;
  overviewSilencesErrorEl.textContent = '';
  overviewSilencesStatusEl.dataset.state = 'saving';
  overviewSilencesStatusEl.textContent = 'Extending alert silence...';
  try {
    const response = await fetch(
      `/workbench/overview/alerts/silences/${encodeURIComponent(silenceId)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ endsAt: endsAt + 3_600_000 }),
      },
    );
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'overview alert silence update failed');
    await loadSilences();
  } catch (error) {
    overviewSilencesStatusEl.dataset.state = 'error';
    overviewSilencesStatusEl.textContent = 'Alert silence could not be extended.';
    overviewSilencesErrorEl.hidden = false;
    overviewSilencesErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function removeSilence(event) {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const silenceId = target.dataset.overviewSilenceRemove;
  if (silenceId === undefined) return;
  overviewSilencesErrorEl.hidden = true;
  overviewSilencesErrorEl.textContent = '';
  overviewSilencesStatusEl.dataset.state = 'saving';
  overviewSilencesStatusEl.textContent = 'Removing alert silence...';
  try {
    const response = await fetch(
      `/workbench/overview/alerts/silences/${encodeURIComponent(silenceId)}`,
      { method: 'DELETE', headers: { accept: 'application/json' } },
    );
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'overview alert silence removal failed');
    await loadSilences();
  } catch (error) {
    overviewSilencesStatusEl.dataset.state = 'error';
    overviewSilencesStatusEl.textContent = 'Alert silence could not be removed.';
    overviewSilencesErrorEl.hidden = false;
    overviewSilencesErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

function renderDeliveries(payload) {
  if (payload === null || typeof payload !== 'object') {
    overviewDeliveryRowsEl.replaceChildren();
    overviewDeliveriesStatusEl.dataset.state = 'idle';
    overviewDeliveriesStatusEl.textContent = 'Alert notifications are not configured on this node.';
    return;
  }
  const entries = Array.isArray(payload.entries) ? [...payload.entries].reverse() : [];
  const counts = payload.counts !== null && typeof payload.counts === 'object' ? payload.counts : {};
  if (entries.length === 0) {
    const emptyRow = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 10;
    cell.textContent = 'No alert deliveries recorded yet.';
    emptyRow.append(cell);
    overviewDeliveryRowsEl.replaceChildren(emptyRow);
  } else {
    const rows = entries.map((entry) => {
      const row = document.createElement('tr');
      row.dataset.deliveryId = entry.deliveryId;
      row.dataset.deliveryState = entry.state;
      const suppression =
        entry.state === 'suppressed' && typeof entry.suppressedBy === 'string'
          ? ` (${entry.suppressedBy})`
          : '';
      const group =
        typeof entry.groupKey === 'string'
          ? `${entry.groupKey} x${entry.alertCount}`
          : '-';
      const cells = [
        entry.deliveryId,
        entry.ruleId ?? 'group',
        entry.receiver ?? 'default',
        group,
        entry.event,
        `${entry.state}${suppression}`,
        `${entry.attempts}/${entry.maxAttempts}`,
        entry.lastStatus === null ? '-' : String(entry.lastStatus),
        entry.lastError === null ? '-' : entry.lastError,
      ];
      for (let index = 0; index < cells.length; index += 1) {
        const cell = document.createElement('td');
        cell.textContent = cells[index];
        if (index === 5) cell.dataset.deliveryCell = 'state';
        row.append(cell);
      }
      const action = document.createElement('td');
      if (entry.state === 'dead') {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Replay';
        button.dataset.overviewDeliveryReplay = entry.deliveryId;
        button.setAttribute('aria-label', `Replay alert delivery ${entry.deliveryId}`);
        action.append(button);
      }
      row.append(action);
      return row;
    });
    overviewDeliveryRowsEl.replaceChildren(...rows);
  }
  overviewDeliveriesStatusEl.dataset.state = 'ready';
  overviewDeliveriesStatusEl.textContent = `Alert deliveries: ${counts.pending ?? 0} pending, ${counts.delivered ?? 0} delivered, ${counts.dead ?? 0} dead, ${counts.suppressed ?? 0} suppressed.`;
}

async function loadDeliveries() {
  overviewDeliveriesErrorEl.hidden = true;
  overviewDeliveriesErrorEl.textContent = '';
  overviewDeliveriesStatusEl.dataset.state = 'loading';
  overviewDeliveriesStatusEl.textContent = 'Loading alert deliveries...';
  try {
    const response = await fetch('/workbench/overview/alerts/outbox', {
      headers: { accept: 'application/json' },
    });
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'overview alert deliveries request failed');
    renderDeliveries(body.results ?? null);
  } catch (error) {
    overviewDeliveryRowsEl.replaceChildren();
    overviewDeliveriesStatusEl.dataset.state = 'error';
    overviewDeliveriesStatusEl.textContent = 'Alert deliveries could not be loaded.';
    overviewDeliveriesErrorEl.hidden = false;
    overviewDeliveriesErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

function renderReceipts(payload) {
  if (payload === null || typeof payload !== 'object') {
    overviewReceiptRowsEl.replaceChildren();
    overviewReceiptsStatusEl.dataset.state = 'idle';
    overviewReceiptsStatusEl.textContent = 'Alert receipts are not available on this node.';
    return;
  }
  const receipts = Array.isArray(payload) ? payload : [];
  if (receipts.length === 0) {
    const emptyRow = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 6;
    cell.textContent = 'No alert delivery receipts recorded yet.';
    emptyRow.append(cell);
    overviewReceiptRowsEl.replaceChildren(emptyRow);
  } else {
    const rows = receipts.map((receipt) => {
      const row = document.createElement('tr');
      row.dataset.receiptDelivery = String(receipt.deliveryId ?? '');
      row.dataset.receiptStatus = String(receipt.status ?? '');
      const actor =
        typeof receipt.actor === 'string' && receipt.actor !== '' ? receipt.actor : '-';
      const note = typeof receipt.note === 'string' && receipt.note !== '' ? receipt.note : '-';
      const cells = [
        String(receipt.receivedAt ?? ''),
        String(receipt.deliveryId ?? ''),
        String(receipt.receiver ?? ''),
        String(receipt.status ?? ''),
        actor,
        note,
      ];
      for (const text of cells) {
        const cell = document.createElement('td');
        cell.textContent = text;
        row.append(cell);
      }
      return row;
    });
    overviewReceiptRowsEl.replaceChildren(...rows);
  }
  overviewReceiptsStatusEl.dataset.state = 'ready';
  overviewReceiptsStatusEl.textContent = `Alert receipts: ${receipts.length} recorded.`;
}

async function loadReceipts() {
  overviewReceiptsErrorEl.hidden = true;
  overviewReceiptsErrorEl.textContent = '';
  overviewReceiptsStatusEl.dataset.state = 'loading';
  overviewReceiptsStatusEl.textContent = 'Loading alert receipts...';
  try {
    const response = await fetch('/workbench/overview/alerts/receipts', {
      headers: { accept: 'application/json' },
    });
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'overview alert receipts request failed');
    renderReceipts(body.results ?? null);
  } catch (error) {
    overviewReceiptRowsEl.replaceChildren();
    overviewReceiptsStatusEl.dataset.state = 'error';
    overviewReceiptsStatusEl.textContent = 'Alert receipts could not be loaded.';
    overviewReceiptsErrorEl.hidden = false;
    overviewReceiptsErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function replayDelivery(event) {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const deliveryId = target.dataset.overviewDeliveryReplay;
  if (deliveryId === undefined) return;
  overviewDeliveriesErrorEl.hidden = true;
  overviewDeliveriesErrorEl.textContent = '';
  overviewDeliveriesStatusEl.dataset.state = 'saving';
  overviewDeliveriesStatusEl.textContent = 'Replaying alert delivery...';
  try {
    const response = await fetch(
      `/workbench/overview/alerts/outbox/${encodeURIComponent(deliveryId)}/replay`,
      { method: 'POST', headers: { accept: 'application/json' } },
    );
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'overview alert replay failed');
    await loadDeliveries();
  } catch (error) {
    overviewDeliveriesStatusEl.dataset.state = 'error';
    overviewDeliveriesStatusEl.textContent = 'Alert delivery could not be replayed.';
    overviewDeliveriesErrorEl.hidden = false;
    overviewDeliveriesErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function loadClusterOverview() {
  overviewClusterErrorEl.hidden = true;
  overviewClusterErrorEl.textContent = '';
  overviewClusterStatusEl.dataset.state = 'loading';
  overviewClusterStatusEl.textContent = 'Loading cluster overview...';
  try {
    const response = await fetch('/workbench/overview/cluster', {
      headers: { accept: 'application/json' },
    });
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'cluster overview request failed');
    renderClusterOverview(body.results ?? null);
  } catch (error) {
    overviewClusterCardsEl.replaceChildren();
    overviewClusterNodesEl.replaceChildren();
    overviewClusterStatusEl.dataset.state = 'error';
    overviewClusterStatusEl.textContent = 'Cluster overview could not be loaded.';
    overviewClusterErrorEl.hidden = false;
    overviewClusterErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function loadOverview() {
  overviewErrorEl.hidden = true;
  overviewErrorEl.textContent = '';
  overviewStatusEl.dataset.state = 'loading';
  overviewStatusEl.textContent = 'Loading overview...';
  try {
    const response = await fetch('/workbench/overview', { headers: { accept: 'application/json' } });
    const body = await readResponseBody(response);
    if (!response.ok) throw responseError(response, body, 'overview request failed');
    renderOverview(body.results ?? null);
  } catch (error) {
    overviewCardsEl.replaceChildren();
    overviewStatusEl.dataset.state = 'error';
    overviewStatusEl.textContent = 'Overview could not be loaded.';
    overviewErrorEl.hidden = false;
    overviewErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

const AWS_APPROVAL_STATES = ['pending', 'approved', 'completed', 'failed', 'rejected', 'expired'];
const AWS_EMPTY_COUNTS = {
  pending: 0,
  approved: 0,
  completed: 0,
  failed: 0,
  rejected: 0,
  expired: 0,
  total: 0,
};

function approvalTimestamp(value) {
  return typeof value === 'number' ? new Date(value).toISOString() : '-';
}

function approvalHistoryText(history) {
  if (!Array.isArray(history) || history.length === 0) return '-';
  return history
    .map((entry) => {
      const actor = entry.actor === null || entry.actor === undefined ? 'system' : entry.actor;
      const note =
        entry.reason === null || entry.reason === undefined ? '' : ` (${entry.reason})`;
      return `${entry.event} ${approvalTimestamp(entry.at)} ${actor}${note}`;
    })
    .join(' | ');
}

function approvalGrantsText(approval) {
  const approvals = Array.isArray(approval.approvals) ? approval.approvals : [];
  const quorum = typeof approval.quorum === 'number' ? approval.quorum : 1;
  if (approvals.length === 0) return `0/${quorum}`;
  const entries = approvals.map((grant) => {
    const note = grant.reason === null || grant.reason === undefined ? '' : ` (${grant.reason})`;
    return `${grant.actor}${note}`;
  });
  return `${approvals.length}/${quorum}: ${entries.join(', ')}`;
}

function awsAuditText(audit) {
  if (audit === null || typeof audit !== 'object') return 'Audit: unavailable';
  const entries = typeof audit.entries === 'number' ? audit.entries : 0;
  const head = audit.head;
  const headText =
    head !== null &&
    typeof head === 'object' &&
    typeof head.seq === 'number' &&
    typeof head.digest === 'string'
      ? `head #${head.seq} ${head.digest.slice(0, 12)}`
      : 'head -';
  const verdict = audit.valid === true ? 'chain verified' : 'chain broken';
  return `Audit: ${entries} entries | ${headText} | ${verdict}`;
}

function awsConnectorPolicyText(connector) {
  if (connector.approval !== 'required') return '-';
  const parts = [];
  if (typeof connector.approvalQuorum === 'number') {
    parts.push(`quorum ${connector.approvalQuorum}`);
  }
  if (Array.isArray(connector.approvalApprovers) && connector.approvalApprovers.length > 0) {
    parts.push(`approvers ${connector.approvalApprovers.length}`);
  }
  if (Array.isArray(connector.approvalGroups) && connector.approvalGroups.length > 0) {
    parts.push(`groups ${connector.approvalGroups.join(', ')}`);
  }
  if (typeof connector.approvalTtlMs === 'number') {
    parts.push(`ttl ${connector.approvalTtlMs}ms`);
  }
  return parts.length === 0 ? 'node defaults' : parts.join(', ');
}

function awsApprovalOutcome(approval) {
  if (approval.result !== null && approval.result !== undefined) {
    const suffix = approval.result.degraded === true ? ' (degraded)' : '';
    return `applied ${approval.result.applied}${suffix}`;
  }
  if (approval.error !== null && approval.error !== undefined) {
    return `${approval.error.code}: ${approval.error.detail}`;
  }
  if (approval.decisionReason !== null && approval.decisionReason !== undefined) {
    return approval.decisionReason;
  }
  if (approval.reason !== null && approval.reason !== undefined) return approval.reason;
  return '-';
}

function renderAwsApprovalDistribution(counts) {
  const total = typeof counts.total === 'number' ? counts.total : 0;
  awsApprovalDistributionEl.replaceChildren(
    ...AWS_APPROVAL_STATES.map((state) => {
      const value = typeof counts[state] === 'number' ? counts[state] : 0;
      const item = document.createElement('li');
      item.className = 'aws-distribution-row';
      item.dataset.state = state;
      const label = document.createElement('span');
      label.className = 'aws-distribution-state';
      label.textContent = state;
      const meter = document.createElement('progress');
      meter.max = total === 0 ? 1 : total;
      meter.value = value;
      meter.setAttribute('aria-label', `${state} push approvals`);
      const count = document.createElement('span');
      count.className = 'aws-distribution-count';
      count.textContent = String(value);
      item.append(label, meter, count);
      return item;
    }),
  );
}

function awsDecisionButton(approvalId, decision, label) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'aws-decision-button';
  button.dataset.awsDecision = decision;
  button.dataset.awsApprovalId = approvalId;
  button.textContent = label;
  button.setAttribute('aria-label', `${label} AWS push approval ${approvalId}`);
  return button;
}

function renderAwsApprovalRows(approvals) {
  if (approvals.length === 0) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 14;
    cell.textContent = 'No AWS push approvals.';
    row.append(cell);
    awsApprovalsBodyEl.replaceChildren(row);
    return;
  }
  awsApprovalsBodyEl.replaceChildren(
    ...approvals.map((approval) => {
      const row = document.createElement('tr');
      row.dataset.approvalState = approval.state;
      const cells = [
        approval.approvalId,
        approval.connectorId,
        approval.connectorKind,
        approval.state,
        String(approval.itemCount),
        approval.requestedBy,
        approvalTimestamp(approval.requestedAt),
        approvalTimestamp(approval.expiresAt),
        approvalGrantsText(approval),
        Array.isArray(approval.groups) && approval.groups.length > 0
          ? approval.groups.join(', ')
          : '-',
        approval.decidedBy ?? '-',
        awsApprovalOutcome(approval),
      ];
      for (let index = 0; index < cells.length; index += 1) {
        const cell = document.createElement('td');
        cell.textContent = cells[index];
        if (index === 8) cell.className = 'aws-grants';
        row.append(cell);
      }
      const historyCell = document.createElement('td');
      historyCell.className = 'aws-history';
      historyCell.textContent = approvalHistoryText(approval.history);
      row.append(historyCell);
      const actions = document.createElement('td');
      if (approval.state === 'pending') {
        const group = document.createElement('div');
        group.className = 'aws-actions';
        group.append(
          awsDecisionButton(approval.approvalId, 'approve', 'Approve'),
          awsDecisionButton(approval.approvalId, 'reject', 'Reject'),
        );
        actions.append(group);
      } else {
        actions.textContent = '-';
      }
      row.append(actions);
      return row;
    }),
  );
}

async function decideAwsApproval(approvalId, decision) {
  awsErrorEl.hidden = true;
  awsErrorEl.textContent = '';
  awsStatusEl.dataset.state = 'loading';
  awsStatusEl.textContent = `${decision === 'approve' ? 'Approving' : 'Rejecting'} push approval ${approvalId}...`;
  const note = awsDecisionReasonEl.value.trim();
  try {
    const response = await fetch(
      `/workbench/aws/push-approvals/${encodeURIComponent(approvalId)}/${decision}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(note.length === 0 ? {} : { reason: note }),
      },
    );
    const body = await response.json();
    if (!response.ok) {
      throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    }
    await requestAwsLoad('loud');
    if (awsStatusEl.dataset.state === 'ready') {
      awsDecisionReasonEl.value = '';
      awsStatusEl.dataset.state = 'ready';
      awsStatusEl.textContent = `Push approval ${approvalId} ${decision === 'approve' ? 'approved' : 'rejected'}.`;
    }
  } catch (error) {
    awsStatusEl.dataset.state = 'error';
    awsStatusEl.textContent = 'AWS push approval decision failed.';
    awsErrorEl.hidden = false;
    awsErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

let awsLoadActive = false;
let awsPendingLoad = null;
let awsLoadChain = Promise.resolve();

function requestAwsLoad(mode) {
  if (mode === 'loud') awsPendingLoad = 'loud';
  else if (awsPendingLoad !== 'loud') awsPendingLoad = 'silent';
  if (awsLoadActive) return awsLoadChain;
  awsLoadActive = true;
  awsLoadChain = (async () => {
    try {
      while (awsPendingLoad !== null) {
        const next = awsPendingLoad;
        awsPendingLoad = null;
        await loadAwsConnectors(next !== 'loud');
      }
    } finally {
      awsLoadActive = false;
    }
  })();
  return awsLoadChain;
}

async function loadAwsConnectors(silent = false) {
  if (!silent) {
    awsErrorEl.hidden = true;
    awsErrorEl.textContent = '';
    awsStatusEl.dataset.state = 'loading';
    awsStatusEl.textContent = 'Loading AWS connectors...';
  }
  try {
    const state = awsApprovalStateEl.value;
    const approvalsQuery = state === '' ? '' : `?state=${encodeURIComponent(state)}`;
    const action = awsAuditActionEl.value;
    const auditQuery = action === '' ? '' : `?action=${encodeURIComponent(action)}`;
    const [connectorResponse, approvalResponse, auditResponse] = await Promise.all([
      fetch('/workbench/aws/connectors', { headers: { accept: 'application/json' } }),
      fetch(`/workbench/aws/push-approvals${approvalsQuery}`, {
        headers: { accept: 'application/json' },
      }),
      fetch(`/workbench/aws/connector-audit${auditQuery}`, {
        headers: { accept: 'application/json' },
      }),
    ]);
    const connectorBody = await connectorResponse.json();
    if (!connectorResponse.ok) {
      throw new Error(`${connectorBody.code}: ${connectorBody.detail ?? connectorBody.title}`);
    }
    const approvalBody = await approvalResponse.json();
    if (!approvalResponse.ok) {
      throw new Error(`${approvalBody.code}: ${approvalBody.detail ?? approvalBody.title}`);
    }
    const auditBody = await auditResponse.json();
    if (!auditResponse.ok) {
      throw new Error(`${auditBody.code}: ${auditBody.detail ?? auditBody.title}`);
    }
    const connectorResults = connectorBody.results ?? {};
    const approvalResults = approvalBody.results ?? {};
    const auditResults = auditBody.results ?? {};
    const available = connectorResults.available === true;
    const connectors = Array.isArray(connectorResults.connectors) ? connectorResults.connectors : [];
    const approvals = Array.isArray(approvalResults.approvals) ? approvalResults.approvals : [];
    const entries = Array.isArray(auditResults.entries) ? auditResults.entries : [];
    const counts = approvalResults.counts ?? AWS_EMPTY_COUNTS;
    renderAwsApprovalDistribution(counts);
    renderExtensionTable(
      awsConnectorsBodyEl,
      connectors.map((connector) => [
        connector.id,
        connector.kind,
        connector.location,
        connector.credentialsRef,
        String(connector.priority),
        connector.approval,
        awsConnectorPolicyText(connector),
        Array.isArray(connector.capabilities) && connector.capabilities.length > 0
          ? connector.capabilities.join(', ')
          : '-',
      ]),
      'No AWS connectors registered.',
      8,
    );
    renderAwsApprovalRows(approvals);
    renderConnectorAuditRows(
      awsAuditHistoryBodyEl,
      entries,
      'No AWS connector audit entries.',
    );
    if (available) {
      awsSummaryEl.textContent = `Connectors ${connectors.length} | push approvals ${counts.total} (pending ${counts.pending}, approved ${counts.approved}, completed ${counts.completed}, failed ${counts.failed}, rejected ${counts.rejected}, expired ${counts.expired})`;
    } else {
      awsSummaryEl.textContent = 'AWS connector plane is not configured on this node.';
    }
    awsAuditEl.textContent = available
      ? awsAuditText(connectorResults.audit)
      : 'Audit: unavailable';
    awsConnectorAuditEl.textContent = available
      ? `Connector audit: ${auditChainText(connectorResults.connectorAudit)}`
      : 'Connector audit: unavailable';
    if (!silent) {
      if (available) {
        awsStatusEl.dataset.state = 'ready';
        awsStatusEl.textContent = `AWS connectors refreshed: ${connectors.length} connectors, ${approvals.length} push approvals shown.`;
      } else {
        awsStatusEl.dataset.state = 'ready';
        awsStatusEl.textContent = 'AWS connector plane is not configured on this node.';
      }
    }
  } catch (error) {
    if (silent) return;
    awsStatusEl.dataset.state = 'error';
    awsStatusEl.textContent = 'AWS connectors observation failed.';
    awsErrorEl.hidden = false;
    awsErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

let awsLiveAbort = null;
let awsLiveEventId = null;

function setAwsLiveState(state, text) {
  awsLiveStateEl.dataset.state = state;
  awsLiveStateEl.textContent = text;
}

function handleAwsStreamFrame(frame) {
  let eventName = 'message';
  let eventId = null;
  for (const rawLine of frame.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith('event:')) eventName = line.slice(6).trim();
    else if (line.startsWith('id:')) eventId = line.slice(3).trim();
  }
  if (eventId !== null && eventId.length > 0) awsLiveEventId = eventId;
  if (eventName === 'change' || eventName === 'replay' || eventName === 'resync') {
    void requestAwsLoad('silent');
  }
}

async function startAwsLive() {
  const controller = new AbortController();
  awsLiveAbort = controller;
  setAwsLiveState('connecting', 'Connecting');
  try {
    while (!controller.signal.aborted) {
      const headers = { accept: 'text/event-stream' };
      if (awsLiveEventId !== null) headers['last-event-id'] = awsLiveEventId;
      const response = await fetch(
        '/workbench/aws/connectors/stream?intervalMs=250&timeoutMs=120000&maxEvents=100',
        { headers, signal: controller.signal },
      );
      if (!response.ok || response.body === null) {
        const body = await readResponseBody(response);
        throw responseError(response, body, `AWS live stream failed with HTTP ${response.status}`);
      }
      setAwsLiveState('live', 'Live');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          if (frame.length > 0) handleAwsStreamFrame(frame);
          boundary = buffer.indexOf('\n\n');
        }
      }
      if (controller.signal.aborted) break;
      setAwsLiveState('reconnecting', 'Reconnecting');
      await new Promise((resolve) => {
        setTimeout(resolve, 250);
      });
    }
  } catch (error) {
    if (!controller.signal.aborted) setAwsLiveState('unavailable', 'Live unavailable');
  } finally {
    if (awsLiveAbort === controller) awsLiveAbort = null;
  }
}

const DVS_APPROVAL_STATES = ['pending', 'approved', 'rejected', 'withdrawn', 'consumed', 'expired'];
const DVS_EMPTY_COUNTS = {
  pending: 0,
  approved: 0,
  rejected: 0,
  withdrawn: 0,
  consumed: 0,
  expired: 0,
  total: 0,
};

function setDvsRefreshState(state, text) {
  dvsRefreshStateEl.dataset.state = state;
  dvsRefreshStateEl.textContent = text;
}

function auditChainText(audit) {
  if (audit === null || typeof audit !== 'object') return 'unavailable';
  const entries = typeof audit.entries === 'number' ? audit.entries : 0;
  const head = audit.head;
  const headText =
    head !== null &&
    typeof head === 'object' &&
    typeof head.seq === 'number' &&
    typeof head.hash === 'string'
      ? `head #${head.seq} ${head.hash.slice(0, 12)}`
      : 'head -';
  const verdict = audit.valid === true ? 'chain verified' : 'chain broken';
  return `${entries} entries | ${headText} | ${verdict}`;
}

function dvsConnectorPolicyText(connector) {
  if (connector.pullApproval !== 'required') return '-';
  const parts = [];
  if (typeof connector.pullApprovalQuorum === 'number') {
    parts.push(`quorum ${connector.pullApprovalQuorum}`);
  }
  if (
    Array.isArray(connector.pullApprovalApprovers) &&
    connector.pullApprovalApprovers.length > 0
  ) {
    parts.push(`approvers ${connector.pullApprovalApprovers.length}`);
  }
  if (typeof connector.pullApprovalTtlMs === 'number') {
    parts.push(`ttl ${connector.pullApprovalTtlMs}ms`);
  }
  return parts.length === 0 ? 'node defaults' : parts.join(', ');
}

function dvsApprovalOutcome(approval) {
  if (approval.state === 'consumed' && typeof approval.consumedAt === 'number') {
    return `consumed ${approvalTimestamp(approval.consumedAt)}`;
  }
  if (approval.decisionReason !== null && approval.decisionReason !== undefined) {
    return approval.decisionReason;
  }
  if (approval.reason !== null && approval.reason !== undefined) return approval.reason;
  return '-';
}

function renderDvsApprovalDistribution(counts) {
  const total = typeof counts.total === 'number' ? counts.total : 0;
  dvsApprovalDistributionEl.replaceChildren(
    ...DVS_APPROVAL_STATES.map((state) => {
      const value = typeof counts[state] === 'number' ? counts[state] : 0;
      const item = document.createElement('li');
      item.className = 'dvs-distribution-row';
      item.dataset.state = state;
      const label = document.createElement('span');
      label.className = 'dvs-distribution-state';
      label.textContent = state;
      const meter = document.createElement('progress');
      meter.max = total === 0 ? 1 : total;
      meter.value = value;
      meter.setAttribute('aria-label', `${state} pull approvals`);
      const count = document.createElement('span');
      count.className = 'dvs-distribution-count';
      count.textContent = String(value);
      item.append(label, meter, count);
      return item;
    }),
  );
}

function dvsDecisionButton(approvalId, decision, label) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'dvs-decision-button';
  button.dataset.dvsDecision = decision;
  button.dataset.dvsApprovalId = approvalId;
  button.textContent = label;
  button.setAttribute('aria-label', `${label} DVS pull approval ${approvalId}`);
  return button;
}

function renderDvsApprovalRows(approvals) {
  if (approvals.length === 0) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 13;
    cell.textContent = 'No DVS pull approvals.';
    row.append(cell);
    dvsApprovalsBodyEl.replaceChildren(row);
    return;
  }
  dvsApprovalsBodyEl.replaceChildren(
    ...approvals.map((approval) => {
      const row = document.createElement('tr');
      row.dataset.approvalState = approval.state;
      const cells = [
        approval.approvalId,
        approval.connectorId,
        approval.connectorKind,
        approval.table,
        approval.state,
        approval.requestedBy,
        approvalTimestamp(approval.requestedAt),
        approvalTimestamp(approval.expiresAt),
        approvalGrantsText(approval),
        approval.decidedBy ?? '-',
        dvsApprovalOutcome(approval),
      ];
      for (let index = 0; index < cells.length; index += 1) {
        const cell = document.createElement('td');
        cell.textContent = cells[index];
        if (index === 8) cell.className = 'dvs-grants';
        row.append(cell);
      }
      const historyCell = document.createElement('td');
      historyCell.className = 'dvs-history';
      historyCell.textContent = approvalHistoryText(approval.history);
      row.append(historyCell);
      const actions = document.createElement('td');
      if (approval.state === 'pending') {
        const group = document.createElement('div');
        group.className = 'dvs-actions';
        group.append(
          dvsDecisionButton(approval.approvalId, 'approve', 'Approve'),
          dvsDecisionButton(approval.approvalId, 'reject', 'Reject'),
        );
        actions.append(group);
      } else {
        actions.textContent = '-';
      }
      row.append(actions);
      return row;
    }),
  );
}

async function decideDvsApproval(approvalId, decision) {
  dvsErrorEl.hidden = true;
  dvsErrorEl.textContent = '';
  dvsStatusEl.dataset.state = 'loading';
  dvsStatusEl.textContent = `${decision === 'approve' ? 'Approving' : 'Rejecting'} pull approval ${approvalId}...`;
  const note = dvsDecisionReasonEl.value.trim();
  try {
    const response = await fetch(
      `/workbench/dvs/pull-approvals/${encodeURIComponent(approvalId)}/${decision}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(note.length === 0 ? {} : { reason: note }),
      },
    );
    const body = await response.json();
    if (!response.ok) {
      throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    }
    await requestDvsLoad('loud');
    if (dvsStatusEl.dataset.state === 'ready') {
      dvsDecisionReasonEl.value = '';
      dvsStatusEl.dataset.state = 'ready';
      dvsStatusEl.textContent = `Pull approval ${approvalId} ${decision === 'approve' ? 'approved' : 'rejected'}.`;
    }
  } catch (error) {
    dvsStatusEl.dataset.state = 'error';
    dvsStatusEl.textContent = 'DVS pull approval decision failed.';
    dvsErrorEl.hidden = false;
    dvsErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

let dvsLoadActive = false;
let dvsPendingLoad = null;
let dvsLoadChain = Promise.resolve();

function requestDvsLoad(mode) {
  if (mode === 'loud') dvsPendingLoad = 'loud';
  else if (dvsPendingLoad !== 'loud') dvsPendingLoad = 'silent';
  if (dvsLoadActive) return dvsLoadChain;
  dvsLoadActive = true;
  dvsLoadChain = (async () => {
    try {
      while (dvsPendingLoad !== null) {
        const next = dvsPendingLoad;
        dvsPendingLoad = null;
        await loadDvsConnectors(next !== 'loud');
      }
    } finally {
      dvsLoadActive = false;
    }
  })();
  return dvsLoadChain;
}

async function loadDvsConnectors(silent = false) {
  if (!silent) {
    dvsErrorEl.hidden = true;
    dvsErrorEl.textContent = '';
    dvsStatusEl.dataset.state = 'loading';
    dvsStatusEl.textContent = 'Loading DVS connectors...';
    setDvsRefreshState('refreshing', 'Refreshing');
  }
  try {
    const state = dvsApprovalStateEl.value;
    const approvalsQuery = state === '' ? '' : `?state=${encodeURIComponent(state)}`;
    const action = dvsAuditActionEl.value;
    const auditQuery = action === '' ? '' : `?action=${encodeURIComponent(action)}`;
    const [connectorResponse, approvalResponse, auditResponse, usageResponse, decisionResponse] =
      await Promise.all([
        fetch('/workbench/dvs/connectors', { headers: { accept: 'application/json' } }),
        fetch(`/workbench/dvs/pull-approvals${approvalsQuery}`, {
          headers: { accept: 'application/json' },
        }),
        fetch(`/workbench/dvs/connector-audit${auditQuery}`, {
          headers: { accept: 'application/json' },
        }),
        fetch('/workbench/dvs/usage', { headers: { accept: 'application/json' } }),
        fetch('/workbench/dvs/decisions', { headers: { accept: 'application/json' } }),
      ]);
    const connectorBody = await connectorResponse.json();
    if (!connectorResponse.ok) {
      throw new Error(`${connectorBody.code}: ${connectorBody.detail ?? connectorBody.title}`);
    }
    const approvalBody = await approvalResponse.json();
    if (!approvalResponse.ok) {
      throw new Error(`${approvalBody.code}: ${approvalBody.detail ?? approvalBody.title}`);
    }
    const auditBody = await auditResponse.json();
    if (!auditResponse.ok) {
      throw new Error(`${auditBody.code}: ${auditBody.detail ?? auditBody.title}`);
    }
    const usageBody = await usageResponse.json();
    if (!usageResponse.ok) {
      throw new Error(`${usageBody.code}: ${usageBody.detail ?? usageBody.title}`);
    }
    const decisionBody = await decisionResponse.json();
    if (!decisionResponse.ok) {
      throw new Error(`${decisionBody.code}: ${decisionBody.detail ?? decisionBody.title}`);
    }
    const connectorResults = connectorBody.results ?? {};
    const approvalResults = approvalBody.results ?? {};
    const auditResults = auditBody.results ?? {};
    const usageResults = usageBody.results ?? {};
    const decisionResults = decisionBody.results ?? {};
    const usage = Array.isArray(usageResults.usage) ? usageResults.usage : [];
    const decisions = Array.isArray(decisionResults.decisions) ? decisionResults.decisions : [];
    const decisionsMatched = Number(decisionResults.matched ?? decisions.length);
    const available = connectorResults.available === true;
    const connectors = Array.isArray(connectorResults.connectors) ? connectorResults.connectors : [];
    const approvals = Array.isArray(approvalResults.approvals) ? approvalResults.approvals : [];
    const entries = Array.isArray(auditResults.entries) ? auditResults.entries : [];
    const counts = approvalResults.counts ?? DVS_EMPTY_COUNTS;
    renderDvsApprovalDistribution(counts);
    renderExtensionTable(
      dvsConnectorsBodyEl,
      connectors.map((connector) => [
        connector.id,
        connector.kind,
        connector.location,
        connector.credentialsRef ?? '-',
        String(connector.priority),
        connector.pullApproval,
        dvsConnectorPolicyText(connector),
        Array.isArray(connector.capabilities) && connector.capabilities.length > 0
          ? connector.capabilities.join(', ')
          : '-',
      ]),
      'No DVS connectors registered.',
      8,
    );
    renderExtensionTable(
      dvsUsageBodyEl,
      usage.map((entry) => [
        entry.connectorId,
        String(entry.pull),
        String(entry.refusals),
        entry.lastDecisionId ?? '-',
      ]),
      'No DVS data-plane usage recorded.',
      4,
    );
    renderExtensionTable(
      dvsDecisionsBodyEl,
      decisions.map((decision) => [
        decision.decisionId,
        decision.connectorId,
        decision.kind,
        decision.table,
        String(decision.priority),
      ]),
      'No DVS pull decisions recorded.',
      5,
    );
    renderDvsApprovalRows(approvals);
    renderConnectorAuditRows(
      dvsAuditHistoryBodyEl,
      entries,
      'No DVS connector audit entries.',
    );
    if (available) {
      dvsSummaryEl.textContent = `Connectors ${connectors.length} | pull approvals ${counts.total} (pending ${counts.pending}, approved ${counts.approved}, rejected ${counts.rejected}, withdrawn ${counts.withdrawn}, consumed ${counts.consumed}, expired ${counts.expired})`;
    } else {
      dvsSummaryEl.textContent = 'DVS connector plane is not configured on this node.';
    }
    dvsAuditEl.textContent = available
      ? `Pull approval audit: ${auditChainText(connectorResults.audit)}`
      : 'Pull approval audit: unavailable';
    dvsConnectorAuditEl.textContent = available
      ? `Connector audit: ${auditChainText(connectorResults.connectorAudit)}`
      : 'Connector audit: unavailable';
    const pullTotal = usage.reduce((sum, entry) => sum + Number(entry.pull ?? 0), 0);
    const refusalTotal = usage.reduce((sum, entry) => sum + Number(entry.refusals ?? 0), 0);
    dvsUsageEl.textContent = available
      ? `Data plane: ${pullTotal} pulls, ${refusalTotal} refusals across ${usage.length} connectors | ${decisions.length} of ${decisionsMatched} decisions shown`
      : 'Data plane: unavailable';
    setDvsRefreshState('ready', 'Ready');
    if (!silent) {
      if (available) {
        dvsStatusEl.dataset.state = 'ready';
        dvsStatusEl.textContent = `DVS connectors refreshed: ${connectors.length} connectors, ${approvals.length} pull approvals shown.`;
      } else {
        dvsStatusEl.dataset.state = 'ready';
        dvsStatusEl.textContent = 'DVS connector plane is not configured on this node.';
      }
    }
  } catch (error) {
    if (silent) return;
    setDvsRefreshState('ready', 'Ready');
    dvsStatusEl.dataset.state = 'error';
    dvsStatusEl.textContent = 'DVS connectors observation failed.';
    dvsErrorEl.hidden = false;
    dvsErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

function setGcpRefreshState(state, text) {
  gcpRefreshStateEl.dataset.state = state;
  gcpRefreshStateEl.textContent = text;
}

function renderConnectorAuditRows(bodyEl, entries, emptyText) {
  if (entries.length === 0) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 6;
    cell.textContent = emptyText;
    row.append(cell);
    bodyEl.replaceChildren(row);
    return;
  }
  bodyEl.replaceChildren(
    ...[...entries].reverse().map((entry) => {
      const row = document.createElement('tr');
      const cells = [
        String(entry.seq),
        approvalTimestamp(entry.at),
        entry.action,
        entry.connectorId,
        entry.connectorKind,
        typeof entry.digest === 'string' ? entry.digest.slice(0, 12) : '-',
      ];
      for (const text of cells) {
        const cell = document.createElement('td');
        cell.textContent = text;
        row.append(cell);
      }
      return row;
    }),
  );
}

let gcpLoadActive = false;
let gcpPendingLoad = null;
let gcpLoadChain = Promise.resolve();

function requestGcpLoad(mode) {
  if (mode === 'loud') gcpPendingLoad = 'loud';
  else if (gcpPendingLoad !== 'loud') gcpPendingLoad = 'silent';
  if (gcpLoadActive) return gcpLoadChain;
  gcpLoadActive = true;
  gcpLoadChain = (async () => {
    try {
      while (gcpPendingLoad !== null) {
        const next = gcpPendingLoad;
        gcpPendingLoad = null;
        await loadGcpConnectors(next !== 'loud');
      }
    } finally {
      gcpLoadActive = false;
    }
  })();
  return gcpLoadChain;
}

const gcpHealthResults = new Map();

function renderGcpConnectorRows(connectors) {
  if (connectors.length === 0) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 7;
    cell.textContent = 'No GCP connectors registered.';
    row.append(cell);
    gcpConnectorsBodyEl.replaceChildren(row);
    return;
  }
  gcpConnectorsBodyEl.replaceChildren(
    ...connectors.map((connector) => {
      const row = document.createElement('tr');
      const cells = [
        connector.id,
        connector.kind,
        connector.location,
        connector.credentialsRef ?? '-',
        String(connector.priority),
        Array.isArray(connector.capabilities) && connector.capabilities.length > 0
          ? connector.capabilities.join(', ')
          : '-',
      ];
      for (const text of cells) {
        const cell = document.createElement('td');
        cell.textContent = text;
        row.append(cell);
      }
      const healthCell = document.createElement('td');
      healthCell.className = 'gcp-health-cell';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'gcp-health-button';
      button.dataset.gcpHealth = connector.id;
      button.textContent = 'Probe';
      button.setAttribute('aria-label', `Probe GCP connector ${connector.id} health`);
      const status = document.createElement('span');
      status.className = 'gcp-health-text';
      status.textContent = gcpHealthResults.get(connector.id) ?? '';
      healthCell.append(button, status);
      row.append(healthCell);
      return row;
    }),
  );
}

function renderGcpBindingRows(bindings) {
  if (bindings.length === 0) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 5;
    cell.textContent = 'No GCP credential bindings.';
    row.append(cell);
    gcpBindingsBodyEl.replaceChildren(row);
    return;
  }
  gcpBindingsBodyEl.replaceChildren(
    ...bindings.map((binding) => {
      const row = document.createElement('tr');
      const cells = [
        binding.binding,
        binding.kind,
        Array.isArray(binding.connectors) && binding.connectors.length > 0
          ? binding.connectors.join(', ')
          : '-',
        binding.provider,
        binding.source,
      ];
      for (const text of cells) {
        const cell = document.createElement('td');
        cell.textContent = text;
        row.append(cell);
      }
      return row;
    }),
  );
}

function renderGcpProbeHistoryRows(probes) {
  if (probes.length === 0) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 6;
    cell.textContent = 'No GCP health probes recorded.';
    row.append(cell);
    gcpProbeHistoryBodyEl.replaceChildren(row);
    return;
  }
  gcpProbeHistoryBodyEl.replaceChildren(
    ...probes.map((probe) => {
      const row = document.createElement('tr');
      const cells = [
        approvalTimestamp(probe.at),
        probe.connectorId,
        probe.connectorKind,
        probe.ok === true ? 'Healthy' : 'Unhealthy',
        String(probe.latencyMs),
        typeof probe.message === 'string' && probe.message.length > 0 ? probe.message : '-',
      ];
      for (const text of cells) {
        const cell = document.createElement('td');
        cell.textContent = text;
        row.append(cell);
      }
      return row;
    }),
  );
}

async function probeGcpConnector(button) {
  const id = button.dataset.gcpHealth;
  const status = button.parentElement.querySelector('.gcp-health-text');
  button.disabled = true;
  status.textContent = 'Probing...';
  try {
    const response = await fetch(`/workbench/gcp/connectors/${encodeURIComponent(id)}/health`, {
      headers: { accept: 'application/json' },
    });
    const body = await response.json();
    if (!response.ok) {
      throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    }
    const results = body.results ?? {};
    const text =
      results.ok === true
        ? 'Healthy'
        : `Unhealthy: ${typeof results.message === 'string' && results.message.length > 0 ? results.message : 'probe failed'}`;
    gcpHealthResults.set(id, text);
    status.textContent = text;
    void requestGcpLoad('silent');
  } catch (error) {
    const text = `Probe failed: ${error instanceof Error ? error.message : String(error)}`;
    gcpHealthResults.set(id, text);
    status.textContent = text;
  } finally {
    button.disabled = false;
  }
}

async function loadGcpConnectors(silent = false) {
  if (!silent) {
    gcpErrorEl.hidden = true;
    gcpErrorEl.textContent = '';
    gcpStatusEl.dataset.state = 'loading';
    gcpStatusEl.textContent = 'Loading GCP connectors...';
    setGcpRefreshState('refreshing', 'Refreshing');
  }
  try {
    const action = gcpAuditActionEl.value;
    const auditQuery = action === '' ? '' : `?action=${encodeURIComponent(action)}`;
    const [connectorResponse, auditResponse, credentialsResponse, probesResponse] =
      await Promise.all([
        fetch('/workbench/gcp/connectors', { headers: { accept: 'application/json' } }),
        fetch(`/workbench/gcp/connector-audit${auditQuery}`, {
          headers: { accept: 'application/json' },
        }),
        fetch('/workbench/gcp/credentials', { headers: { accept: 'application/json' } }),
        fetch('/workbench/gcp/connector-health-history', {
          headers: { accept: 'application/json' },
        }),
      ]);
    const connectorBody = await connectorResponse.json();
    if (!connectorResponse.ok) {
      throw new Error(`${connectorBody.code}: ${connectorBody.detail ?? connectorBody.title}`);
    }
    const auditBody = await auditResponse.json();
    if (!auditResponse.ok) {
      throw new Error(`${auditBody.code}: ${auditBody.detail ?? auditBody.title}`);
    }
    const credentialsBody = await credentialsResponse.json();
    if (!credentialsResponse.ok) {
      throw new Error(`${credentialsBody.code}: ${credentialsBody.detail ?? credentialsBody.title}`);
    }
    const probesBody = await probesResponse.json();
    if (!probesResponse.ok) {
      throw new Error(`${probesBody.code}: ${probesBody.detail ?? probesBody.title}`);
    }
    const connectorResults = connectorBody.results ?? {};
    const auditResults = auditBody.results ?? {};
    const credentialsResults = credentialsBody.results ?? {};
    const probesResults = probesBody.results ?? {};
    const available = connectorResults.available === true;
    const connectors = Array.isArray(connectorResults.connectors) ? connectorResults.connectors : [];
    const entries = Array.isArray(auditResults.entries) ? auditResults.entries : [];
    const auditSummary = connectorResults.connectorAudit;
    const auditTotal =
      auditSummary !== null &&
      typeof auditSummary === 'object' &&
      typeof auditSummary.entries === 'number'
        ? auditSummary.entries
        : 0;
    renderGcpConnectorRows(connectors);
    renderConnectorAuditRows(
      gcpAuditHistoryBodyEl,
      entries,
      'No GCP connector audit entries.',
    );
    renderGcpBindingRows(Array.isArray(credentialsResults.bindings) ? credentialsResults.bindings : []);
    renderGcpProbeHistoryRows(
      Array.isArray(probesResults.probes) ? probesResults.probes : [],
    );
    if (available) {
      gcpSummaryEl.textContent = `Connectors ${connectors.length} | connector audit entries ${auditTotal}`;
    } else {
      gcpSummaryEl.textContent = 'GCP connector plane is not configured on this node.';
    }
    gcpAuditEl.textContent = available
      ? `Connector audit: ${auditChainText(auditSummary)}`
      : 'Connector audit: unavailable';
    const descriptor = credentialsResults.credentials;
    gcpCredentialsEl.textContent =
      available && descriptor !== null && typeof descriptor === 'object'
        ? `Credentials: ${descriptor.source} | provider ${descriptor.provider} | expireAfterMs ${descriptor.expireAfterMs} | chain ${descriptor.chain.join(' > ')} | no secrets in config`
        : 'Credentials: unavailable';
    setGcpRefreshState('ready', 'Ready');
    if (!silent) {
      if (available) {
        gcpStatusEl.dataset.state = 'ready';
        gcpStatusEl.textContent = `GCP connectors refreshed: ${connectors.length} connectors, ${entries.length} audit entries shown.`;
      } else {
        gcpStatusEl.dataset.state = 'ready';
        gcpStatusEl.textContent = 'GCP connector plane is not configured on this node.';
      }
    }
  } catch (error) {
    if (silent) return;
    setGcpRefreshState('ready', 'Ready');
    gcpStatusEl.dataset.state = 'error';
    gcpStatusEl.textContent = 'GCP connectors observation failed.';
    gcpErrorEl.hidden = false;
    gcpErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function loadAuditArchives(silent = false) {
  if (!silent) {
    auditArchiveErrorEl.hidden = true;
    auditArchiveErrorEl.textContent = '';
    auditArchiveStatusEl.dataset.state = 'loading';
    auditArchiveStatusEl.textContent = 'Loading audit archives...';
    setAuditArchiveRefreshState('refreshing', 'Refreshing');
  }
  try {
    const response = await fetch('/workbench/audit-archives', {
      headers: { accept: 'application/json' },
    });
    const body = await response.json();
    if (!response.ok) {
      throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    }
    const results = body.results ?? {};
    const available = results.available === true;
    const archives = Array.isArray(results.archives) ? results.archives : [];
    const verified = typeof results.verified === 'number' ? results.verified : 0;
    const invalid = typeof results.invalid === 'number' ? results.invalid : 0;
    renderAuditArchiveRows(archives);
    auditArchiveSummaryEl.textContent = available
      ? `Audit archives: ${results.ok === true ? 'all verified' : 'verification failed'} | verified ${verified} | invalid ${invalid}`
      : 'Audit archives: unavailable';
    setAuditArchiveRefreshState('ready', 'Ready');
    if (!silent) {
      auditArchiveStatusEl.dataset.state = available ? 'ready' : 'idle';
      auditArchiveStatusEl.textContent = available
        ? `Audit archives refreshed: ${archives.length} chains, ${invalid} invalid.`
        : 'Audit archive verification is not configured on this node.';
    }
  } catch (error) {
    if (silent) return;
    setAuditArchiveRefreshState('ready', 'Ready');
    auditArchiveStatusEl.dataset.state = 'error';
    auditArchiveStatusEl.textContent = 'Audit archives observation failed.';
    auditArchiveErrorEl.hidden = false;
    auditArchiveErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

let auditArchiveLoadActive = false;
let auditArchivePendingLoad = null;
let auditArchiveLoadChain = Promise.resolve();

function setAuditArchiveRefreshState(state, text) {
  auditArchiveRefreshStateEl.dataset.state = state;
  auditArchiveRefreshStateEl.textContent = text;
}

function requestAuditArchiveLoad(mode) {
  if (mode === 'loud') auditArchivePendingLoad = 'loud';
  else if (auditArchivePendingLoad !== 'loud') auditArchivePendingLoad = 'silent';
  if (auditArchiveLoadActive) return auditArchiveLoadChain;
  auditArchiveLoadActive = true;
  auditArchiveLoadChain = (async () => {
    try {
      while (auditArchivePendingLoad !== null) {
        const next = auditArchivePendingLoad;
        auditArchivePendingLoad = null;
        await loadAuditArchives(next !== 'loud');
      }
    } finally {
      auditArchiveLoadActive = false;
    }
  })();
  return auditArchiveLoadChain;
}

function auditArchiveAnchorText(anchor) {
  if (anchor === null || typeof anchor !== 'object') return '-';
  if (typeof anchor.seq !== 'number' || typeof anchor.hash !== 'string') return '-';
  return `${anchor.seq} @ ${anchor.hash.slice(0, 12)}`;
}

function auditArchiveStateText(archive) {
  if (archive.valid !== true) return 'Invalid';
  return archive.present === true ? 'Verified' : 'Absent';
}

function renderAuditArchiveRows(archives) {
  if (archives.length === 0) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 8;
    cell.textContent = 'No audit archives reported.';
    row.append(cell);
    auditArchivesBodyEl.replaceChildren(row);
    return;
  }
  auditArchivesBodyEl.replaceChildren(
    ...archives.map((archive) => {
      const row = document.createElement('tr');
      const cells = [
        typeof archive.chain === 'string' && archive.chain.length > 0 ? archive.chain : '-',
        typeof archive.archiveFile === 'string' && archive.archiveFile.length > 0
          ? archive.archiveFile
          : '-',
        auditArchiveStateText(archive),
        typeof archive.checked === 'number' ? String(archive.checked) : '0',
        auditArchiveAnchorText(archive.head),
        auditArchiveAnchorText(archive.anchor),
        typeof archive.brokenAt === 'number' ? String(archive.brokenAt) : '-',
        typeof archive.reason === 'string' && archive.reason.length > 0 ? archive.reason : '-',
      ];
      for (const text of cells) {
        const cell = document.createElement('td');
        cell.textContent = text;
        row.append(cell);
      }
      return row;
    }),
  );
}

async function loadExtensions() {
  extensionsErrorEl.hidden = true;
  extensionsErrorEl.textContent = '';
  extensionsStatusEl.dataset.state = 'loading';
  extensionsStatusEl.textContent = 'Loading extensions...';
  try {
    const tenant = tenantEl.value.trim() || 'default';
    const slotId = extensionsAuditSlotEl.value;
    const [response, auditResults] = await Promise.all([
      fetch('/workbench/extensions', { headers: { 'x-nova-tenant': tenant } }),
      fetchExtensionAuditPage(slotId, null, null),
    ]);
    const body = await response.json();
    if (!response.ok) throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    const results = body.results;
    ++extensionAuditRequest;
    extensionAuditsPage = {
      audits: auditResults.audits ?? [],
      page: auditResults.page,
      slotId,
    };
    const overviewAudits = results.audits ?? [];
    lastOverviewAuditSeq =
      overviewAudits.length === 0 ? null : overviewAudits[overviewAudits.length - 1].seq;
    renderExtensions(results);
    extensionsStatusEl.dataset.state = 'ready';
    extensionsStatusEl.textContent = extensionObservationText(results, extensionLiveAbort !== null);
    await refreshExtensionHistogram(results);
  } catch (error) {
    extensionsStatusEl.dataset.state = 'error';
    extensionsStatusEl.textContent = 'Extensions observation failed.';
    extensionsErrorEl.hidden = false;
    extensionsErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

formEl.addEventListener('submit', run);
streamFormEl.addEventListener('submit', openStream);
streamResumeEl.addEventListener('click', resumeStream);
streamExportEl.addEventListener('click', exportTranscript);
extensionsAlarmExportEl.addEventListener('click', (event) => {
  event.preventDefault();
  void exportAlarmActivity();
});
compileStreamFormEl.addEventListener('submit', openCompileStream);
compileStreamResumeEl.addEventListener('click', resumeCompileStream);
compileStreamRenderEl.addEventListener('click', toggleOpenUiRender);
layoutFormEl.addEventListener('submit', runLayout);
viewFormEl.addEventListener('submit', runView);
extensionsRefreshEl.addEventListener('click', loadExtensions);
awsRefreshEl.addEventListener('click', () => {
  void requestAwsLoad('loud');
});
awsAuditActionEl.addEventListener('change', () => {
  void requestAwsLoad('loud');
});
awsApprovalStateEl.addEventListener('change', () => {
  void requestAwsLoad('loud');
});
awsApprovalsBodyEl.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const button = target.closest('button[data-aws-decision]');
  if (!(button instanceof HTMLButtonElement)) return;
  const decision = button.dataset.awsDecision;
  const approvalId = button.dataset.awsApprovalId;
  if ((decision !== 'approve' && decision !== 'reject') || typeof approvalId !== 'string') return;
  void decideAwsApproval(approvalId, decision);
});
dvsRefreshEl.addEventListener('click', () => {
  void requestDvsLoad('loud');
});
dvsAuditActionEl.addEventListener('change', () => {
  void requestDvsLoad('loud');
});
dvsApprovalStateEl.addEventListener('change', () => {
  void requestDvsLoad('loud');
});
dvsApprovalsBodyEl.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const button = target.closest('button[data-dvs-decision]');
  if (!(button instanceof HTMLButtonElement)) return;
  const decision = button.dataset.dvsDecision;
  const approvalId = button.dataset.dvsApprovalId;
  if ((decision !== 'approve' && decision !== 'reject') || typeof approvalId !== 'string') return;
  void decideDvsApproval(approvalId, decision);
});
gcpRefreshEl.addEventListener('click', () => {
  void requestGcpLoad('loud');
});
gcpAuditActionEl.addEventListener('change', () => {
  void requestGcpLoad('loud');
});
gcpConnectorsBodyEl.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof Element)) return;
  const button = target.closest('button[data-gcp-health]');
  if (!(button instanceof HTMLButtonElement)) return;
  void probeGcpConnector(button);
});
auditArchiveRefreshEl.addEventListener('click', () => {
  void requestAuditArchiveLoad('loud');
});
overviewRefreshEl.addEventListener('click', () => {
  void loadOverview();
});
overviewClusterRefreshEl.addEventListener('click', () => {
  void loadClusterOverview();
});
overviewHistoryRefreshEl.addEventListener('click', () => {
  void loadOverviewHistory();
});
overviewHistoryExportEl.addEventListener('click', () => {
  void exportOverviewHistory();
});
overviewHistoryDeleteEl.addEventListener('click', () => {
  void deleteOverviewHistory();
});
overviewHistoryPreviewEl.addEventListener('click', () => {
  void previewOverviewHistory();
});
overviewHistoryAuditRefreshEl.addEventListener('click', () => {
  void loadHistoryAudit();
});
downloadApprovalRefreshEl.addEventListener('click', () => {
  void loadDownloadApprovals();
  void loadDownloadApprovalLedgerPage(false);
  void loadDownloadApprovalNotificationPage(false);
});
downloadApprovalFilterEl.addEventListener('change', () => {
  void loadDownloadApprovals();
});
downloadApprovalRetryEl.addEventListener('click', () => {
  void retryPendingDownload();
});
downloadApprovalClearEl.addEventListener('click', () => {
  pendingDownload = null;
  renderDownloadApprovalPending();
  downloadApprovalStatusEl.dataset.state = 'idle';
  downloadApprovalStatusEl.textContent = 'Pending download cleared.';
});
downloadApprovalRowsEl.addEventListener('click', handleDownloadApprovalAction);
downloadApprovalLedgerRefreshEl.addEventListener('click', () => {
  void loadDownloadApprovalLedgerPage(false);
});
downloadApprovalLedgerActionEl.addEventListener('change', () => {
  void loadDownloadApprovalLedgerPage(false);
});
downloadApprovalLedgerMoreEl.addEventListener('click', () => {
  void loadDownloadApprovalLedgerPage(true);
});
downloadApprovalLedgerExportEl.addEventListener('click', () => {
  void exportDownloadApprovalLedger();
});
downloadApprovalNotificationsRefreshEl.addEventListener('click', () => {
  void loadDownloadApprovalNotificationPage(false);
});
downloadApprovalNotificationsSearchButtonEl.addEventListener('click', () => {
  void loadDownloadApprovalNotificationPage(false);
});
downloadApprovalNotificationsSearchEl.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  void loadDownloadApprovalNotificationPage(false);
});
downloadApprovalNotificationsSearchEl.addEventListener('search', () => {
  void loadDownloadApprovalNotificationPage(false);
});
downloadApprovalNotificationsStateEl.addEventListener('change', () => {
  void loadDownloadApprovalNotificationPage(false);
});
downloadApprovalNotificationsEventEl.addEventListener('change', () => {
  void loadDownloadApprovalNotificationPage(false);
});
downloadApprovalNotificationsKindEl.addEventListener('change', () => {
  void loadDownloadApprovalNotificationPage(false);
});
downloadApprovalNotificationsTargetEl.addEventListener('change', () => {
  void loadDownloadApprovalNotificationPage(false);
});
downloadApprovalNotificationsMoreEl.addEventListener('click', () => {
  void loadDownloadApprovalNotificationPage(true);
});
downloadApprovalNotificationsReplayDeadEl.addEventListener('click', () => {
  void replayDeadDownloadApprovalNotifications();
});
downloadApprovalNotificationsPurgeEl.addEventListener('click', () => {
  void purgeDownloadApprovalNotifications();
});
downloadApprovalNotificationsRowsEl.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const viewButton = target.closest('button[data-download-approval-notification-view]');
  if (viewButton !== null) {
    const deliveryId = viewButton.dataset.downloadApprovalNotificationView;
    if (deliveryId !== undefined && deliveryId !== '') {
      downloadApprovalNotificationSelectedId = deliveryId;
      renderDownloadApprovalNotificationDetail();
    }
    return;
  }
  const cancelButton = target.closest('button[data-download-approval-notification-cancel]');
  if (cancelButton !== null) {
    const deliveryId = cancelButton.dataset.downloadApprovalNotificationCancel;
    if (deliveryId !== undefined && deliveryId !== '') {
      void cancelDownloadApprovalNotification(deliveryId);
    }
    return;
  }
  const button = target.closest('button[data-download-approval-notification-replay]');
  if (button === null) return;
  const deliveryId = button.dataset.downloadApprovalNotificationReplay;
  if (deliveryId === undefined || deliveryId === '') return;
  void replayDownloadApprovalNotification(deliveryId);
});
downloadApprovalNotificationDetailCloseEl.addEventListener('click', () => {
  downloadApprovalNotificationSelectedId = null;
  renderDownloadApprovalNotificationDetail();
});
overviewHistoryOlderEl.addEventListener('click', () => {
  void loadOlderHistory();
});
overviewHistoryRangeEl.addEventListener('change', () => {
  if (historyCache !== null) renderHistory(historyCache);
});
overviewHistoryStepEl.addEventListener('change', () => {
  historyWindow = null;
  historyForceRaw = false;
  historyDrilldown = false;
  overviewHistoryResetZoomEl.disabled = true;
  void loadOverviewHistory();
});
overviewHistoryAggregateEl.addEventListener('change', () => {
  void loadOverviewHistory();
});
overviewHistoryResetZoomEl.addEventListener('click', () => {
  historyWindow = null;
  historyForceRaw = false;
  historyDrilldown = false;
  overviewHistoryResetZoomEl.disabled = true;
  void loadOverviewHistory();
});
overviewHistoryLimitEl.addEventListener('change', () => {
  void loadOverviewHistory();
});
overviewHistoryScopeEl.addEventListener('change', () => {
  historyWindow = null;
  historyForceRaw = false;
  historyDrilldown = false;
  overviewHistoryResetZoomEl.disabled = true;
  void loadOverviewHistory();
});
overviewHistoryViewSaveEl.addEventListener('click', () => {
  void saveCurrentView();
});
overviewHistoryViewsRefreshEl.addEventListener('click', () => {
  void loadSavedViews();
});
overviewHistoryViewsScopeEl.addEventListener('change', () => {
  void loadSavedViews();
});
overviewHistoryViewAuditRefreshEl.addEventListener('click', () => {
  void loadViewAudit();
});
overviewHistoryViewRowsEl.addEventListener('click', handleSavedViewAction);
overviewAlertsRefreshEl.addEventListener('click', () => {
  void loadOverviewAlerts();
});
overviewAlertFormEl.addEventListener('submit', addAlertRule);
overviewAlertRowsEl.addEventListener('click', removeAlertRule);
overviewReceiversRefreshEl.addEventListener('click', () => {
  void loadReceivers();
});
overviewReceiverFormatEl.addEventListener('change', syncReceiverFormatFields);
syncReceiverFormatFields();
overviewReceiverFormEl.addEventListener('submit', addReceiver);
overviewReceiverRowsEl.addEventListener('click', rotateReceiver);
overviewReceiverAuditApplyEl.addEventListener('click', () => {
  void loadReceiverAudit();
  void loadAuditSink();
});
overviewReceiverAuditResetEl.addEventListener('click', () => {
  overviewReceiverAuditActionEl.value = '';
  overviewReceiverAuditReceiverEl.value = '';
  overviewReceiverAuditSilenceEl.value = '';
  overviewReceiverAuditActorEl.value = '';
  void loadReceiverAudit();
  void loadAuditSink();
});
overviewReceiverAuditOlderEl.addEventListener('click', () => {
  if (receiverAuditNextBefore === null) return;
  void loadReceiverAudit({ append: true });
});
overviewReceiverRowsEl.addEventListener('click', removeReceiver);
overviewSilencesRefreshEl.addEventListener('click', () => {
  void loadSilences();
});
overviewSilenceFormEl.addEventListener('submit', addSilence);
overviewSilenceRowsEl.addEventListener('click', extendSilence);
overviewSilenceRowsEl.addEventListener('click', removeSilence);
overviewDeliveriesRefreshEl.addEventListener('click', () => {
  void loadDeliveries();
});
overviewReceiptsRefreshEl.addEventListener('click', () => {
  void loadReceipts();
});
overviewDeliveryRowsEl.addEventListener('click', replayDelivery);
for (const control of [
  overviewClusterFilterEl,
  overviewClusterSortEl,
  overviewClusterDirectionEl,
]) {
  control.addEventListener('input', () => {
    renderClusterNodes();
  });
  control.addEventListener('change', () => {
    renderClusterNodes();
  });
}
storageRefreshEl.addEventListener('click', () => {
  void loadStorage();
  void loadStorageActivityMetrics();
});
storageLiveEl.addEventListener('click', toggleStorageLive);
storageActivityTypeEl.addEventListener('change', () => {
  void loadStorageActivityHistory();
});
storageActivitySubjectEl.addEventListener('change', () => {
  void loadStorageActivityHistory();
});
storageActivityPatternEl.addEventListener('change', () => {
  void loadStorageActivityHistory();
});
storageActivityTopicEl.addEventListener('change', () => {
  void loadStorageActivityHistory();
});
storageActivityExportEl.addEventListener('click', () => {
  void exportStorageActivity();
});
storageActionFormEl.addEventListener('submit', runStorageAction);
storageApprovalStateEl.addEventListener('change', () => {
  void loadStorage();
});
storageApprovalOperationEl.addEventListener('change', () => {
  void loadStorage();
});
storageApprovalSearchEl.addEventListener('change', () => {
  void loadStorage();
});
storageApprovalSweepEl.addEventListener('click', () => {
  void sweepSnapshotApprovals();
});
storageApprovalOlderEl.addEventListener('click', () => {
  void loadOlderStorageApprovals();
});
storageApprovalsEl.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const approvalId = target.dataset.snapshotApprovalId;
  const decision = target.dataset.snapshotDecision;
  if (approvalId === undefined || decision === undefined) return;
  void decideSnapshotApproval(approvalId, decision);
});
storageOutboxStateEl.addEventListener('change', () => {
  void loadStorage();
});
storageOutboxFlushEl.addEventListener('click', () => {
  void flushSnapshotDeliveryOutbox();
});
storageOutboxOlderEl.addEventListener('click', () => {
  void loadOlderStorageDeliveries();
});
storageOutboxEl.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const deliveryId = target.dataset.outboxDeliveryId;
  if (deliveryId === undefined) return;
  void replaySnapshotDelivery(deliveryId);
});
storageSchedulesBodyEl.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const scheduleId = target.dataset.scheduleToggleId;
  const action = target.dataset.scheduleToggleAction;
  if (scheduleId === undefined || action === undefined) return;
  void toggleSnapshotSchedule(scheduleId, action);
});
storageScheduleJobsEl.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const cancelId = target.dataset.scheduleCancelId;
  const cancelSchedule = target.dataset.scheduleCancelSchedule;
  if (cancelId !== undefined && cancelSchedule !== undefined) {
    void cancelSnapshotScheduleRetry(cancelSchedule, cancelId);
    return;
  }
  const jobId = target.dataset.scheduleJobId;
  const scheduleId = target.dataset.scheduleJobSchedule;
  if (jobId === undefined || scheduleId === undefined) return;
  void retrySnapshotScheduleJob(scheduleId, jobId);
});
extensionsAlarmFilterActivityEl.addEventListener('change', () => {
  void resetAlarmActivityPage();
});
extensionsAlarmFilterKindEl.addEventListener('change', () => {
  void resetAlarmActivityPage();
});
extensionsAlarmLoadOlderEl.addEventListener('click', () => {
  void loadOlderAlarmActivity();
});
extensionsActionFormEl.addEventListener('submit', runExtensionAction);
extensionsLiveEl.addEventListener('click', toggleExtensionLive);
extensionsActivityZoomInEl.addEventListener('click', () => {
  changeActivityZoom(Math.min(ACTIVITY_MAX_ZOOM, activityZoom * 2));
});
extensionsActivityZoomOutEl.addEventListener('click', () => {
  changeActivityZoom(Math.max(1, activityZoom / 2));
});
extensionsActivityZoomResetEl.addEventListener('click', () => {
  changeActivityZoom(1);
});
extensionsActivityPanLeftEl.addEventListener('click', () => {
  panActivityTimeline(-1);
});
extensionsActivityPanRightEl.addEventListener('click', () => {
  panActivityTimeline(1);
});
extensionsLeaseZoomInEl.addEventListener('click', () => {
  changeLeaseZoom(Math.min(LEASE_MAX_ZOOM, leaseZoom * 2));
});
extensionsLeaseZoomOutEl.addEventListener('click', () => {
  changeLeaseZoom(Math.max(1, leaseZoom / 2));
});
extensionsLeaseZoomResetEl.addEventListener('click', () => {
  changeLeaseZoom(1);
});
extensionsLeasePanLeftEl.addEventListener('click', () => {
  panLeaseTimeline(-1);
});
extensionsLeasePanRightEl.addEventListener('click', () => {
  panLeaseTimeline(1);
});
extensionsAuditSlotEl.addEventListener('change', () => {
  void showExtensionAuditPage(extensionsAuditSlotEl.value, null, null);
});
extensionsAuditsOlderEl.addEventListener('click', () => {
  const state = extensionAuditsPage;
  if (state === null || state.page.olderCursor === null) return;
  void showExtensionAuditPage(state.slotId, state.page.olderCursor, null);
});
extensionsAuditsNewerEl.addEventListener('click', () => {
  const state = extensionAuditsPage;
  if (state === null || state.page.newerCursor === null) return;
  void showExtensionAuditPage(state.slotId, null, state.page.newerCursor);
});
extensionsApprovalsEl.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const approvalId = target.dataset.approvalId;
  const decision = target.dataset.decision;
  if (approvalId === undefined || decision === undefined) return;
  void decideExtensionApproval(approvalId, decision);
});

const runsRefreshEl = document.querySelector('#runs-refresh');
const runsFollowEl = document.querySelector('#runs-follow');
const runsFollowStatusEl = document.querySelector('#runs-follow-status');
const runsStatusEl = document.querySelector('#runs-status');
const runsErrorEl = document.querySelector('#runs-error');
const runsMetricsEl = document.querySelector('#runs-metrics');
const runsBodyEl = document.querySelector('#runs-body');
const runsBeginFormEl = document.querySelector('#runs-begin-form');
const runsBeginIdEl = document.querySelector('#runs-begin-id');
const runsBeginStepsEl = document.querySelector('#runs-begin-steps');
const runsStepFormEl = document.querySelector('#runs-step-form');
const runsStepIdEl = document.querySelector('#runs-step-id');
const runsStepNameEl = document.querySelector('#runs-step-name');
const runsStepStatusEl = document.querySelector('#runs-step-status');
const runsStepReasonEl = document.querySelector('#runs-step-reason');
const runsStepDetailEl = document.querySelector('#runs-step-detail');
const runsCompleteFormEl = document.querySelector('#runs-complete-form');
const runsCompleteIdEl = document.querySelector('#runs-complete-id');
const runsCompleteStatusEl = document.querySelector('#runs-complete-status');
const runsCompleteReasonEl = document.querySelector('#runs-complete-reason');
const runsCompleteDetailEl = document.querySelector('#runs-complete-detail');
const runsReplayFormEl = document.querySelector('#runs-replay-form');
const runsReplayIdEl = document.querySelector('#runs-replay-id');
const runsReplayAfterEl = document.querySelector('#runs-replay-after');
const runsReplayStatusEl = document.querySelector('#runs-replay-status');
const runsEventsEl = document.querySelector('#runs-events');
const ledgerStatusEl = document.querySelector('#ledger-status');
const ledgerBodyEl = document.querySelector('#ledger-body');
const ledgerHeadFormEl = document.querySelector('#ledger-head-form');
const ledgerHeadTargetEl = document.querySelector('#ledger-head-target');
const ledgerHeadKeyEl = document.querySelector('#ledger-head-key');
const ledgerHeadEl = document.querySelector('#ledger-head');
const ledgerCommitFormEl = document.querySelector('#ledger-commit-form');
const ledgerCommitTargetEl = document.querySelector('#ledger-commit-target');
const ledgerCommitKeyEl = document.querySelector('#ledger-commit-key');
const ledgerCommitShaEl = document.querySelector('#ledger-commit-sha');
const ledgerCommitSizeEl = document.querySelector('#ledger-commit-size');
const ledgerCommitGenerationEl = document.querySelector('#ledger-commit-generation');
const ledgerCommitCreateEl = document.querySelector('#ledger-commit-create');
const replicationRefreshEl = document.querySelector('#replication-refresh');
const replicationLiveEl = document.querySelector('#replication-live');
const replicationSyncNowEl = document.querySelector('#replication-sync-now');
const replicationPeersRefreshEl = document.querySelector('#replication-peers-refresh');
const replicationPeersStatusEl = document.querySelector('#replication-peers-status');
const replicationSyncEl = document.querySelector('#replication-sync');
const replicationSyncStatusEl = document.querySelector('#replication-sync-status');
const replicationPeersEl = document.querySelector('#replication-peers');
const replicationStatusEl = document.querySelector('#replication-status');
const replicationErrorEl = document.querySelector('#replication-error');
const replicationSummaryEl = document.querySelector('#replication-summary');
const replicationConflictsEl = document.querySelector('#replication-conflicts');
const replicationResolveStatusEl = document.querySelector('#replication-resolve-status');
const replicationResolutionsEl = document.querySelector('#replication-resolutions');
const replicationRecordsBodyEl = document.querySelector('#replication-records-body');

function appendTextCell(row, text) {
  const cell = document.createElement('td');
  cell.textContent = text;
  row.append(cell);
}

function renderEmptyRow(body, columns, message) {
  const row = document.createElement('tr');
  const cell = document.createElement('td');
  cell.colSpan = columns;
  cell.textContent = message;
  row.append(cell);
  body.replaceChildren(row);
}

async function readResponseBody(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function responseError(response, body, fallback) {
  const code =
    body !== null && typeof body === 'object' && typeof body.code === 'string'
      ? body.code
      : `HTTP ${response.status}`;
  const detail =
    body !== null && typeof body === 'object' && typeof body.detail === 'string'
      ? body.detail
      : fallback;
  return new Error(`${code}: ${detail}`);
}

function renderRunsTable(runs) {
  if (!Array.isArray(runs) || runs.length === 0) {
    renderEmptyRow(runsBodyEl, 6, 'No tracked runs.');
    return;
  }
  const rows = runs.map((run) => {
    const row = document.createElement('tr');
    const steps = Array.isArray(run.steps) ? run.steps : [];
    const done = steps.filter((step) => step.status === 'succeeded').length;
    appendTextCell(row, String(run.runId));
    appendTextCell(row, String(run.status));
    appendTextCell(row, run.reason === null ? '-' : String(run.reason));
    appendTextCell(row, `${done}/${steps.length} done`);
    appendTextCell(row, String(run.startedAt));
    appendTextCell(row, run.finishedAt === null ? '-' : String(run.finishedAt));
    return row;
  });
  runsBodyEl.replaceChildren(...rows);
}

function renderReplicationRecords(records) {
  if (!Array.isArray(records) || records.length === 0) {
    renderEmptyRow(replicationRecordsBodyEl, 7, 'No replicated records.');
    return;
  }
  const rows = records.map((entry) => {
    const row = document.createElement('tr');
    appendTextCell(row, String(entry.target));
    appendTextCell(row, String(entry.key));
    appendTextCell(row, entry.deleted ? 'tombstone' : 'live');
    appendTextCell(row, entry.sha256 === null ? '-' : String(entry.sha256));
    appendTextCell(row, String(entry.size));
    appendTextCell(row, String(entry.origin));
    appendTextCell(row, String(entry.stamp));
    return row;
  });
  replicationRecordsBodyEl.replaceChildren(...rows);
}

function renderReplicationConflicts(conflicts) {
  if (!Array.isArray(conflicts) || conflicts.length === 0) {
    const item = document.createElement('li');
    item.textContent = 'No active conflicts.';
    replicationConflictsEl.replaceChildren(item);
    return;
  }
  const items = conflicts.map((conflict) => {
    const item = document.createElement('li');
    const description = document.createElement('p');
    const winner = conflict.winner.deleted ? 'tombstone' : conflict.winner.sha256;
    const loser = conflict.loser.deleted ? 'tombstone' : conflict.loser.sha256;
    description.textContent = `${conflict.id} | ${conflict.target}/${conflict.key} | rule ${conflict.rule} | winner ${conflict.winner.origin} ${conflict.winner.stamp} ${winner} | loser ${conflict.loser.origin} ${conflict.loser.stamp} ${loser}`;
    item.append(description);
    for (const [decision, label] of [
      ['winner', 'Keep winner'],
      ['loser', 'Adopt loser'],
    ]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = `${label} for ${conflict.id}`;
      button.dataset.conflictId = String(conflict.id);
      button.dataset.decision = decision;
      item.append(button);
    }
    return item;
  });
  replicationConflictsEl.replaceChildren(...items);
}

function renderReplicationResolutions(resolutions) {
  if (!Array.isArray(resolutions) || resolutions.length === 0) {
    const item = document.createElement('li');
    item.textContent = 'No resolutions recorded.';
    replicationResolutionsEl.replaceChildren(item);
    return;
  }
  const items = resolutions.map((entry) => {
    const item = document.createElement('li');
    item.textContent = `${entry.id} | ${entry.target}/${entry.key} | ${entry.decision} | ${entry.resolvedBy ?? 'unattributed'} | ${entry.resolvedAt}`;
    return item;
  });
  replicationResolutionsEl.replaceChildren(...items);
}

let replicationLoadSequence = 0;
let replicationLiveAbort = null;

async function loadReplication() {
  const sequence = ++replicationLoadSequence;
  const tenant = tenantEl.value.trim() || 'default';
  const headers = { 'x-nova-tenant': tenant };
  replicationErrorEl.hidden = true;
  replicationErrorEl.textContent = '';
  replicationStatusEl.dataset.state = 'loading';
  replicationStatusEl.textContent = 'Loading replication...';
  try {
    const [recordsResponse, conflictsResponse, resolutionsResponse, syncResponse, peersResponse] = await Promise.all([
      fetch('/cluster/replication/records?limit=50', { headers }),
      fetch('/cluster/replication/conflicts?limit=50', { headers }),
      fetch('/cluster/replication/resolutions?limit=50', { headers }),
      fetch('/cluster/replication/sync', { headers }),
      fetch('/cluster/replication/peers', { headers }),
    ]);
    const [recordsBody, conflictsBody, resolutionsBody, syncBody, peersBody] = await Promise.all([
      readResponseBody(recordsResponse),
      readResponseBody(conflictsResponse),
      readResponseBody(resolutionsResponse),
      readResponseBody(syncResponse),
      readResponseBody(peersResponse),
    ]);
    if (sequence !== replicationLoadSequence) return;
    if (
      recordsResponse.status === 404 &&
      recordsBody?.detail === 'cluster replication is not configured'
    ) {
      renderReplicationRecords([]);
      renderReplicationConflicts([]);
      renderReplicationResolutions([]);
      replicationSummaryEl.textContent = '';
      replicationLiveEl.hidden = true;
      replicationSyncNowEl.hidden = true;
      replicationSyncStatusEl.textContent = '';
      replicationSyncEl.textContent = 'Replication sync is not configured.';
      replicationPeersEl.textContent = 'Peer discovery is not configured.';
      replicationPeersRefreshEl.hidden = true;
      replicationPeersStatusEl.textContent = '';
      replicationStatusEl.dataset.state = 'idle';
      replicationStatusEl.textContent = 'Cluster replication is not configured.';
      return;
    }
    if (!recordsResponse.ok) {
      throw responseError(
        recordsResponse,
        recordsBody,
        `replication records failed with HTTP ${recordsResponse.status}`,
      );
    }
    if (!conflictsResponse.ok) {
      throw responseError(
        conflictsResponse,
        conflictsBody,
        `replication conflicts failed with HTTP ${conflictsResponse.status}`,
      );
    }
    if (!resolutionsResponse.ok) {
      throw responseError(
        resolutionsResponse,
        resolutionsBody,
        `replication resolutions failed with HTTP ${resolutionsResponse.status}`,
      );
    }
    const records = recordsBody?.results ?? {};
    const conflicts = conflictsBody?.results ?? {};
    const resolutions = resolutionsBody?.results ?? {};
    renderReplicationSync(syncResponse, syncBody);
    renderReplicationDirectory(peersResponse, peersBody);
    presentReplicationObservation(records, conflicts, resolutions);
  } catch (error) {
    replicationStatusEl.dataset.state = 'error';
    replicationStatusEl.textContent = 'Replication observation failed.';
    replicationErrorEl.hidden = false;
    replicationErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

function presentReplicationObservation(records, conflicts, resolutions) {
  renderReplicationRecords(records.records);
  renderReplicationConflicts(conflicts.conflicts);
  renderReplicationResolutions(resolutions.resolutions);
  replicationSummaryEl.textContent = `Replication observed: ${records.total ?? 0} record(s), ${conflicts.total ?? 0} active conflict(s), ${resolutions.total ?? 0} resolution(s).`;
  replicationStatusEl.dataset.state = 'ready';
  replicationStatusEl.textContent =
    replicationLiveAbort !== null
      ? `Replication live: ${records.total ?? 0} record(s), ${conflicts.total ?? 0} active conflict(s).`
      : 'Replication loaded.';
  replicationLiveEl.hidden = false;
}

function renderReplicationSyncStatus(status) {
  if (status === null || status === undefined) {
    replicationSyncEl.textContent = 'Replication sync is not configured.';
    replicationSyncNowEl.hidden = true;
    replicationSyncStatusEl.textContent = '';
    return;
  }
  const peers = Array.isArray(status.peers) ? status.peers : [];
  const parts = peers.map((peer) => {
    const name = String(peer.peerId ?? 'peer');
    const health = String(peer.state ?? 'unknown');
    const cursor =
      peer.pullCursor === null || peer.pullCursor === undefined ? 'none' : String(peer.pullCursor);
    return `${name} ${health} (pulled ${Number(peer.pulled ?? 0)}, pushed ${Number(peer.pushed ?? 0)}, conflicts ${Number(peer.conflicts ?? 0)}, cursor ${cursor})`;
  });
  const interval =
    status.intervalMs === null || status.intervalMs === undefined
      ? 'manual'
      : `${status.intervalMs} ms`;
  replicationSyncEl.textContent = `Sync ${String(status.nodeId ?? 'node')}: ${parts.length === 0 ? 'no peers' : parts.join('; ')}; interval ${interval}.`;
  replicationSyncNowEl.hidden = false;
}

function renderReplicationSync(response, body) {
  if (response.ok) {
    renderReplicationSyncStatus(body?.results ?? {});
    return;
  }
  if (
    response.status === 404 &&
    body?.detail === 'cluster replication sync is not configured'
  ) {
    renderReplicationSyncStatus(null);
    return;
  }
  replicationSyncEl.textContent = `Replication sync status unavailable (HTTP ${response.status}).`;
  replicationSyncNowEl.hidden = true;
}

function renderReplicationDirectory(response, body) {
  if (response.ok) {
    replicationPeersRefreshEl.hidden = false;
    replicationPeersStatusEl.textContent = '';
    const results = body?.results ?? {};
    const configured = Array.isArray(results.configured) ? results.configured : [];
    const discovered = Array.isArray(results.discovered) ? results.discovered : [];
    const discoveredText =
      discovered.length === 0
        ? 'none'
        : discovered
            .map((entry) => {
              const via = Array.isArray(entry.via) ? entry.via.join(', ') : 'unknown';
              return `${String(entry.peerId ?? 'peer')} via ${via}`;
            })
            .join('; ');
    const refreshed =
      results.refreshedAt === null || results.refreshedAt === undefined
        ? 'never'
        : String(results.refreshedAt);
    const stale = results.stale === true ? ' (stale)' : '';
    const failures =
      typeof results.consecutiveFailures === 'number' && results.consecutiveFailures > 0
        ? `; consecutive failures ${results.consecutiveFailures}`
        : '';
    const seeds = Array.isArray(results.seeds)
      ? results.seeds
          .map((seed) => {
            const id = String(seed?.peerId ?? 'peer');
            const seedFailures =
              typeof seed?.consecutiveFailures === 'number' && seed.consecutiveFailures > 0
                ? ` failing (${seed.consecutiveFailures})`
                : ' ok';
            const skipped = seed?.skipped === true ? ' [skipped]' : '';
            return `${id}${seedFailures}${skipped}`;
          })
          .join(', ')
      : '';
    const seedsText = seeds.length > 0 ? `; seeds ${seeds}` : '';
    replicationPeersEl.textContent = `Peer directory: ${configured.length} configured, discovered ${discoveredText}; refreshed ${refreshed}${stale}${failures}${seedsText}.`;
    return;
  }
  if (response.status === 404 && body?.detail === 'cluster replication sync is not configured') {
    replicationPeersEl.textContent = 'Peer discovery is not configured.';
    replicationPeersRefreshEl.hidden = true;
    return;
  }
  replicationPeersEl.textContent = `Peer discovery unavailable (HTTP ${response.status}).`;
  replicationPeersRefreshEl.hidden = true;
}

async function triggerReplicationPeersRefresh() {
  replicationPeersStatusEl.textContent = 'Refreshing peer directory...';
  replicationPeersRefreshEl.disabled = true;
  try {
    const tenant = tenantEl.value.trim() || 'default';
    const headers = { 'x-nova-tenant': tenant };
    const response = await fetch('/cluster/replication/peers/refresh', {
      method: 'POST',
      headers,
    });
    const body = await readResponseBody(response);
    if (!response.ok) {
      throw responseError(
        response,
        body,
        `replication peer refresh failed with HTTP ${response.status}`,
      );
    }
    renderReplicationDirectory(response, body);
    replicationPeersStatusEl.textContent = 'Peer directory refreshed.';
  } catch (error) {
    replicationPeersStatusEl.textContent = 'Peer refresh failed.';
    replicationErrorEl.hidden = false;
    replicationErrorEl.textContent = error instanceof Error ? error.message : String(error);
  } finally {
    replicationPeersRefreshEl.disabled = false;
  }
}

async function triggerReplicationSync() {
  replicationSyncStatusEl.textContent = 'Synchronizing...';
  replicationSyncNowEl.disabled = true;
  try {
    const tenant = tenantEl.value.trim() || 'default';
    const headers = { 'x-nova-tenant': tenant };
    const response = await fetch('/cluster/replication/sync/tick', {
      method: 'POST',
      headers,
    });
    const body = await readResponseBody(response);
    if (!response.ok) {
      throw responseError(response, body, `replication sync failed with HTTP ${response.status}`);
    }
    await loadReplication();
    replicationSyncStatusEl.textContent = 'Sync completed.';
  } catch (error) {
    replicationSyncStatusEl.textContent = 'Sync failed.';
    replicationErrorEl.hidden = false;
    replicationErrorEl.textContent = error instanceof Error ? error.message : String(error);
  } finally {
    replicationSyncNowEl.disabled = false;
  }
}

function setReplicationLive(active) {
  replicationLiveEl.setAttribute('aria-pressed', active ? 'true' : 'false');
  replicationLiveEl.textContent = active ? 'Stop live' : 'Live updates';
}

function toggleReplicationLive() {
  if (replicationLiveAbort !== null) {
    replicationLiveAbort.abort();
    replicationLiveAbort = null;
    setReplicationLive(false);
    return;
  }
  void startReplicationLive();
}

async function startReplicationLive() {
  const tenant = tenantEl.value.trim() || 'default';
  const controller = new AbortController();
  replicationLiveAbort = controller;
  setReplicationLive(true);
  replicationErrorEl.hidden = true;
  replicationErrorEl.textContent = '';
  try {
    while (!controller.signal.aborted) {
      const response = await fetch(
        '/cluster/replication/stream?intervalMs=250&timeoutMs=120000&maxEvents=100&limit=50',
        {
          headers: { 'x-nova-tenant': tenant, accept: 'text/event-stream' },
          signal: controller.signal,
        },
      );
      if (!response.ok || response.body === null) {
        const body = await readResponseBody(response);
        throw responseError(response, body, `replication stream failed with HTTP ${response.status}`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const payload = sseFramePayload(frame);
          if (payload !== null && typeof payload === 'object' && payload.overview !== undefined) {
            const overview = payload.overview;
            const records = overview.records ?? {};
            const conflicts = overview.conflicts ?? {};
            const resolutions = overview.resolutions ?? {};
            renderReplicationSyncStatus(overview.sync ?? null);
            presentReplicationObservation(records, conflicts, resolutions);
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      replicationStatusEl.dataset.state = 'error';
      replicationStatusEl.textContent = 'Replication live stream failed.';
      replicationErrorEl.hidden = false;
      replicationErrorEl.textContent = error instanceof Error ? error.message : String(error);
    }
  } finally {
    if (replicationLiveAbort === controller) {
      replicationLiveAbort = null;
      setReplicationLive(false);
    }
  }
}

async function resolveReplicationConflict(conflictId, decision) {
  replicationErrorEl.hidden = true;
  replicationErrorEl.textContent = '';
  replicationResolveStatusEl.textContent = `Resolving ${conflictId} (${decision})...`;
  try {
    const tenant = tenantEl.value.trim() || 'default';
    const principal = storagePrincipalEl.value.trim();
    const headers = { 'content-type': 'application/json', 'x-nova-tenant': tenant };
    if (principal.length > 0) headers['x-nova-principal'] = principal;
    const response = await fetch(
      `/cluster/replication/conflicts/${encodeURIComponent(conflictId)}/resolve`,
      { method: 'POST', headers, body: JSON.stringify({ decision }) },
    );
    const body = await readResponseBody(response);
    if (!response.ok) {
      throw responseError(response, body, `replication resolve failed with HTTP ${response.status}`);
    }
    await loadReplication();
    replicationResolveStatusEl.textContent = `Recorded ${decision} for ${conflictId}.`;
  } catch (error) {
    replicationResolveStatusEl.textContent = 'Resolution failed.';
    replicationErrorEl.hidden = false;
    replicationErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

function renderLedgerTable(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    renderEmptyRow(ledgerBodyEl, 6, 'No object writes tracked.');
    return;
  }
  const rows = entries.map((entry) => {
    const row = document.createElement('tr');
    appendTextCell(row, String(entry.target));
    appendTextCell(row, String(entry.key));
    appendTextCell(row, String(entry.generation));
    appendTextCell(row, String(entry.size));
    appendTextCell(row, String(entry.etag));
    appendTextCell(row, String(entry.updatedAt));
    return row;
  });
  ledgerBodyEl.replaceChildren(...rows);
}

function renderRunEvents(events) {
  if (!Array.isArray(events) || events.length === 0) {
    const item = document.createElement('li');
    item.textContent = 'No run events.';
    runsEventsEl.replaceChildren(item);
    return;
  }
  const items = events.map((event) => {
    const item = document.createElement('li');
    const step = event.step === null ? '-' : String(event.step);
    const status = event.stepStatus ?? event.runStatus ?? '-';
    const reason = event.reason === null ? '-' : String(event.reason);
    item.textContent = `${String(event.seq)} | ${String(event.type)} | ${step} | ${String(status)} | ${reason}`;
    return item;
  });
  runsEventsEl.replaceChildren(...items);
}

function runMetricsLabel(metrics) {
  if (metrics === null || typeof metrics !== 'object') {
    return 'Run metrics: unavailable.';
  }
  const runs = metrics.runs ?? {};
  const steps = metrics.steps ?? {};
  return `Run metrics: ${metrics.events ?? 0} events; runs running ${runs.running ?? 0}, succeeded ${runs.succeeded ?? 0}, failed ${runs.failed ?? 0}, cancelled ${runs.cancelled ?? 0}; steps pending ${steps.pending ?? 0}, running ${steps.running ?? 0}, succeeded ${steps.succeeded ?? 0}, failed ${steps.failed ?? 0}, skipped ${steps.skipped ?? 0}, cancelled ${steps.cancelled ?? 0}.`;
}

let runsLoadSequence = 0;

async function loadRuns() {
  const sequence = ++runsLoadSequence;
  const tenant = tenantEl.value.trim() || 'default';
  const headers = { 'x-nova-tenant': tenant };
  runsErrorEl.hidden = true;
  runsErrorEl.textContent = '';
  runsStatusEl.dataset.state = 'loading';
  runsStatusEl.textContent = 'Loading runs...';
  ledgerStatusEl.dataset.state = 'loading';
  ledgerStatusEl.textContent = 'Loading ledger...';
  try {
    const [runsResponse, metricsResponse, ledgerResponse] = await Promise.all([
      fetch('/snapshots/runs/progress', { headers }),
      fetch('/snapshots/runs/progress/metrics', { headers }),
      fetch('/storage/object-ledger?limit=50', { headers }),
    ]);
    const [runsBody, metricsBody, ledgerBody] = await Promise.all([
      readResponseBody(runsResponse),
      readResponseBody(metricsResponse),
      readResponseBody(ledgerResponse),
    ]);
    if (sequence !== runsLoadSequence) return;
    if (runsResponse.status === 404 && runsBody?.detail === 'run progress is not configured') {
      renderRunsTable([]);
      runsMetricsEl.textContent = 'Run metrics: unavailable.';
      runsStatusEl.dataset.state = 'idle';
      runsStatusEl.textContent = 'Run progress is not configured.';
    } else if (!runsResponse.ok) {
      throw responseError(runsResponse, runsBody, `run list failed with HTTP ${runsResponse.status}`);
    } else {
      const results = runsBody?.results ?? {};
      renderRunsTable(results.runs);
      runsStatusEl.dataset.state = 'ready';
      runsStatusEl.textContent = `Runs observed: ${results.total ?? 0} tracked.`;
    }
    if (metricsResponse.ok) {
      runsMetricsEl.textContent = runMetricsLabel(metricsBody?.results ?? null);
    } else {
      runsMetricsEl.textContent = 'Run metrics: unavailable.';
    }
    if (
      ledgerResponse.status === 404 &&
      ledgerBody?.detail === 'storage write ledger is not configured'
    ) {
      renderLedgerTable([]);
      ledgerStatusEl.dataset.state = 'idle';
      ledgerStatusEl.textContent = 'Object write ledger is not configured.';
    } else if (!ledgerResponse.ok) {
      throw responseError(ledgerResponse, ledgerBody, `ledger list failed with HTTP ${ledgerResponse.status}`);
    } else {
      const results = ledgerBody?.results ?? {};
      renderLedgerTable(results.entries);
      ledgerStatusEl.dataset.state = 'ready';
      ledgerStatusEl.textContent = `Ledger observed: ${results.total ?? 0} object(s).`;
    }
  } catch (error) {
    runsStatusEl.dataset.state = 'error';
    runsStatusEl.textContent = 'Runs observation failed.';
    runsErrorEl.hidden = false;
    runsErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

let runsFollowAbort = null;
let runsFollowLastSeq = 0;
let runsFollowEvents = [];

function sseFramePayload(frame) {
  const data = [];
  for (const rawLine of frame.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
  }
  if (data.length === 0) return null;
  return JSON.parse(data.join('\n'));
}

function acceptRunStreamEvent(event) {
  if (typeof event !== 'object' || event === null || typeof event.seq !== 'number') return;
  if (event.seq <= runsFollowLastSeq) return;
  runsFollowLastSeq = event.seq;
  runsFollowEvents = [...runsFollowEvents, event];
  renderRunEvents(runsFollowEvents);
  runsFollowStatusEl.textContent = `Live follow connected; ${runsFollowEvents.length} event(s), last seq ${runsFollowLastSeq}.`;
  void loadRuns();
}

async function startRunsFollow() {
  if (runsFollowAbort !== null) {
    runsFollowAbort.abort();
    return;
  }
  const controller = new AbortController();
  runsFollowAbort = controller;
  const tenant = tenantEl.value.trim() || 'default';
  runsFollowEl.textContent = 'Stop live follow';
  runsFollowEl.setAttribute('aria-pressed', 'true');
  runsFollowStatusEl.dataset.state = 'loading';
  runsFollowStatusEl.textContent = 'Live follow connecting...';
  try {
    const response = await fetch(`/snapshots/runs/progress/stream?afterSeq=${runsFollowLastSeq}`, {
      headers: { 'x-nova-tenant': tenant, accept: 'text/event-stream' },
      signal: controller.signal,
    });
    if (!response.ok || response.body === null) {
      const body = await readResponseBody(response);
      throw responseError(response, body, `run stream failed with HTTP ${response.status}`);
    }
    runsFollowStatusEl.dataset.state = 'ready';
    runsFollowStatusEl.textContent = 'Live follow connected.';
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const event = sseFramePayload(frame);
        if (event !== null) acceptRunStreamEvent(event);
        boundary = buffer.indexOf('\n\n');
      }
    }
    if (!controller.signal.aborted) {
      runsFollowStatusEl.dataset.state = 'idle';
      runsFollowStatusEl.textContent = 'Live follow ended.';
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      runsFollowStatusEl.dataset.state = 'error';
      runsFollowStatusEl.textContent = 'Live follow failed.';
      reportRunsError(error);
    }
  } finally {
    if (runsFollowAbort === controller) {
      runsFollowAbort = null;
      runsFollowEl.textContent = 'Follow live events';
      runsFollowEl.setAttribute('aria-pressed', 'false');
      if (controller.signal.aborted) {
        runsFollowStatusEl.dataset.state = 'idle';
        runsFollowStatusEl.textContent = 'Live follow stopped.';
      }
    }
  }
}

function reportRunsError(error) {
  runsStatusEl.dataset.state = 'error';
  runsStatusEl.textContent = 'Run action failed.';
  runsErrorEl.hidden = false;
  runsErrorEl.textContent = error instanceof Error ? error.message : String(error);
}

function reportLedgerError(error) {
  ledgerStatusEl.dataset.state = 'error';
  ledgerStatusEl.textContent = 'Ledger action failed.';
  runsErrorEl.hidden = false;
  runsErrorEl.textContent = error instanceof Error ? error.message : String(error);
}

async function postJsonResults(path, body, tenant) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-nova-tenant': tenant },
    body: JSON.stringify(body),
  });
  const payload = await readResponseBody(response);
  if (!response.ok) {
    throw responseError(response, payload, `request failed with HTTP ${response.status}`);
  }
  return payload?.results ?? {};
}

function stepReasonValue(select) {
  return select.value === '' ? null : select.value;
}

function stepDetailValue(input) {
  const trimmed = input.value.trim();
  return trimmed === '' ? null : trimmed;
}

async function handleRunBegin(event) {
  event.preventDefault();
  const tenant = tenantEl.value.trim() || 'default';
  const runId = runsBeginIdEl.value.trim();
  const steps = runsBeginStepsEl.value
    .split(',')
    .map((step) => step.trim())
    .filter((step) => step.length > 0);
  runsErrorEl.hidden = true;
  try {
    if (runId.length === 0 || steps.length === 0) {
      throw new Error('Run id and at least one step are required.');
    }
    await postJsonResults('/snapshots/runs/progress', { runId, steps }, tenant);
    await loadRuns();
    runsStatusEl.dataset.state = 'ready';
    runsStatusEl.textContent = `Run ${runId} started.`;
  } catch (error) {
    reportRunsError(error);
  }
}

async function handleRunStep(event) {
  event.preventDefault();
  const tenant = tenantEl.value.trim() || 'default';
  const runId = runsStepIdEl.value.trim();
  const step = runsStepNameEl.value.trim();
  const status = runsStepStatusEl.value;
  runsErrorEl.hidden = true;
  try {
    if (runId.length === 0 || step.length === 0) {
      throw new Error('Run id and step are required.');
    }
    await postJsonResults(
      `/snapshots/runs/progress/${encodeURIComponent(runId)}/steps`,
      {
        step,
        status,
        reason: stepReasonValue(runsStepReasonEl),
        detail: stepDetailValue(runsStepDetailEl),
      },
      tenant,
    );
    await loadRuns();
    runsStatusEl.dataset.state = 'ready';
    runsStatusEl.textContent = `Step ${step} recorded as ${status}.`;
  } catch (error) {
    reportRunsError(error);
  }
}

async function handleRunComplete(event) {
  event.preventDefault();
  const tenant = tenantEl.value.trim() || 'default';
  const runId = runsCompleteIdEl.value.trim();
  const status = runsCompleteStatusEl.value;
  runsErrorEl.hidden = true;
  try {
    if (runId.length === 0) {
      throw new Error('Run id is required.');
    }
    await postJsonResults(
      `/snapshots/runs/progress/${encodeURIComponent(runId)}/complete`,
      {
        status,
        reason: stepReasonValue(runsCompleteReasonEl),
        detail: stepDetailValue(runsCompleteDetailEl),
      },
      tenant,
    );
    await loadRuns();
    runsStatusEl.dataset.state = 'ready';
    runsStatusEl.textContent = `Run ${runId} completed.`;
  } catch (error) {
    reportRunsError(error);
  }
}

async function handleRunReplay(event) {
  event.preventDefault();
  const tenant = tenantEl.value.trim() || 'default';
  const runId = runsReplayIdEl.value.trim();
  const afterText = runsReplayAfterEl.value.trim();
  runsErrorEl.hidden = true;
  try {
    if (runId.length === 0) {
      throw new Error('Run id is required.');
    }
    if (!/^[0-9]+$/.test(afterText)) {
      throw new Error('After sequence must be a non-negative integer.');
    }
    const response = await fetch(
      `/snapshots/runs/progress/${encodeURIComponent(runId)}?afterSeq=${afterText}`,
      { headers: { 'x-nova-tenant': tenant } },
    );
    const payload = await readResponseBody(response);
    if (!response.ok) {
      throw responseError(response, payload, `replay failed with HTTP ${response.status}`);
    }
    const results = payload?.results ?? {};
    const events = results.events ?? [];
    renderRunEvents(events);
    runsReplayStatusEl.textContent = `Run ${runId}: ${events.length} event(s) after seq ${afterText}.`;
  } catch (error) {
    reportRunsError(error);
  }
}

async function handleLedgerHead(event) {
  event.preventDefault();
  const tenant = tenantEl.value.trim() || 'default';
  const target = ledgerHeadTargetEl.value.trim();
  const key = ledgerHeadKeyEl.value.trim();
  runsErrorEl.hidden = true;
  try {
    if (target.length === 0 || key.length === 0) {
      throw new Error('Target and key are required.');
    }
    const response = await fetch(
      `/storage/object-ledger/head?target=${encodeURIComponent(target)}&key=${encodeURIComponent(key)}`,
      { headers: { 'x-nova-tenant': tenant } },
    );
    const payload = await readResponseBody(response);
    if (!response.ok) {
      throw responseError(response, payload, `object lookup failed with HTTP ${response.status}`);
    }
    const entry = payload?.results?.entry ?? null;
    if (entry === null) {
      ledgerHeadEl.textContent = `Object ${target}/${key} is not tracked.`;
    } else {
      ledgerHeadEl.textContent = `Object ${target}/${key}: generation ${entry.generation}, size ${entry.size}, etag ${entry.etag}, updated ${entry.updatedAt}.`;
    }
    ledgerStatusEl.dataset.state = 'ready';
    ledgerStatusEl.textContent = 'Object lookup completed.';
  } catch (error) {
    reportLedgerError(error);
  }
}

async function handleLedgerCommit(event) {
  event.preventDefault();
  const tenant = tenantEl.value.trim() || 'default';
  const target = ledgerCommitTargetEl.value.trim();
  const key = ledgerCommitKeyEl.value.trim();
  const sha256 = ledgerCommitShaEl.value.trim();
  const sizeText = ledgerCommitSizeEl.value.trim();
  const generationText = ledgerCommitGenerationEl.value.trim();
  const createOnly = ledgerCommitCreateEl.checked;
  runsErrorEl.hidden = true;
  try {
    if (target.length === 0 || key.length === 0 || sha256.length === 0) {
      throw new Error('Target, key and SHA-256 are required.');
    }
    if (!/^[0-9]+$/.test(sizeText)) {
      throw new Error('Size must be a non-negative integer.');
    }
    if (createOnly && generationText.length > 0) {
      throw new Error('Cannot combine create-only with an expected generation.');
    }
    const operation = { target, key, sha256, size: Number(sizeText) };
    if (createOnly) {
      operation.ifNoneMatch = true;
    } else if (generationText.length > 0) {
      if (!/^[0-9]+$/.test(generationText)) {
        throw new Error('Expected generation must be a non-negative integer.');
      }
      operation.expectedGeneration = Number(generationText);
    }
    const results = await postJsonResults(
      '/storage/object-ledger/commit',
      { ops: [operation] },
      tenant,
    );
    const committed = Array.isArray(results.committed) ? results.committed : [];
    const first = committed[0] ?? null;
    await loadRuns();
    ledgerStatusEl.dataset.state = 'ready';
    ledgerStatusEl.textContent = `Committed ${committed.length} object(s); ledger holds ${results.entries ?? 0}.`;
    if (first !== null) {
      ledgerHeadEl.textContent = `Object ${target}/${key}: generation ${first.generation}, size ${first.size}, etag ${first.etag}, updated ${first.updatedAt}.`;
    }
  } catch (error) {
    reportLedgerError(error);
  }
}

runsFollowEl.addEventListener('click', () => {
  void startRunsFollow();
});

runsRefreshEl.addEventListener('click', () => {
  void loadRuns();
});
runsBeginFormEl.addEventListener('submit', (event) => {
  void handleRunBegin(event);
});
runsStepFormEl.addEventListener('submit', (event) => {
  void handleRunStep(event);
});
runsCompleteFormEl.addEventListener('submit', (event) => {
  void handleRunComplete(event);
});
runsReplayFormEl.addEventListener('submit', (event) => {
  void handleRunReplay(event);
});
ledgerHeadFormEl.addEventListener('submit', (event) => {
  void handleLedgerHead(event);
});
ledgerCommitFormEl.addEventListener('submit', (event) => {
  void handleLedgerCommit(event);
});
replicationRefreshEl.addEventListener('click', () => {
  void loadReplication();
});
replicationLiveEl.addEventListener('click', () => {
  toggleReplicationLive();
});
replicationSyncNowEl.addEventListener('click', () => {
  void triggerReplicationSync();
});
replicationPeersRefreshEl.addEventListener('click', () => {
  void triggerReplicationPeersRefresh();
});
replicationConflictsEl.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const button = target.closest('button[data-conflict-id][data-decision]');
  if (button === null) return;
  const conflictId = button.dataset.conflictId;
  const decision = button.dataset.decision;
  if (conflictId === undefined || decision === undefined) return;
  void resolveReplicationConflict(conflictId, decision);
});

loadManifest()
  .then(() => {
    document.documentElement.dataset.workbench = 'ready';
  })
  .catch((error) => {
    statusEl.dataset.state = 'error';
    statusEl.textContent = 'View could not be rendered.';
    showError(error instanceof Error ? error.message : String(error));
  });

renderStorageActivity();
void loadOverview();
void loadSavedViews();
void loadDownloadApprovals();
void loadDownloadApprovalLedgerPage(false);
void loadDownloadApprovalNotificationPage(false);
void loadViewAudit();
void loadHistoryAudit();
void loadOverviewAlerts();
void loadReceivers();
void loadSilences();
void loadDeliveries();
void loadStorage();
void loadStorageActivityMetrics();
void loadExtensions();
void requestAwsLoad('loud');
void startAwsLive();
void requestDvsLoad('loud');
setInterval(() => {
  void requestDvsLoad('silent');
}, 5000);
void requestGcpLoad('loud');
setInterval(() => {
  void requestGcpLoad('silent');
}, 5000);
void requestAuditArchiveLoad('loud');
setInterval(() => {
  void requestAuditArchiveLoad('silent');
}, 10000);
void loadRuns();
void loadReplication();

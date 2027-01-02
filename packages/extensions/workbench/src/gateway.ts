import type { IncomingMessage } from 'node:http';
import { join } from 'node:path';
import type { TransportRequirements, WorkbenchConfig } from '@agentix-e/novadb-specs';
import { NovaError } from './errors.ts';
import { UI_ASSET_PATHS, UI_SECURITY_HEADERS, loadUiAsset } from './assets.ts';
import {
  filterWorkbenchAwsConnectorAudit,
  filterWorkbenchAwsPushApprovals,
  isWorkbenchAwsStreamEventId,
  parseWorkbenchAwsConnectorAuditQuery,
  parseWorkbenchAwsConnectorListQuery,
  parseWorkbenchAwsPushApprovalDecisionBody,
  parseWorkbenchAwsPushApprovalQuery,
  summarizeWorkbenchAwsPushApprovals,
  workbenchAwsConnectorPlaneDigest,
  type WorkbenchAwsConnectorAuditObservation,
  type WorkbenchAwsConnectorPlaneObservation,
  type WorkbenchAwsConnectorPlaneSource,
  type WorkbenchAwsPushApprovalAuditObservation,
  type WorkbenchAwsPushApprovalControl,
  type WorkbenchAwsPushApprovalDecision,
  type WorkbenchAwsStreamJournal,
} from './aws-connectors.ts';
import {
  parseWorkbenchAuditArchiveQuery,
  summarizeWorkbenchAuditArchives,
  type WorkbenchAuditArchivePlaneObservation,
  type WorkbenchAuditArchivePlaneSource,
} from './audit-archives.ts';
import type {
  WorkbenchAwsStreamSignal,
  WorkbenchAwsStreamSignalSource,
} from './aws-stream-signals.ts';
import {
  MAX_WORKBENCH_DVS_USAGE,
  filterWorkbenchDvsConnectorAudit,
  filterWorkbenchDvsDecisions,
  filterWorkbenchDvsPullApprovals,
  parseWorkbenchDvsConnectorAuditQuery,
  parseWorkbenchDvsConnectorListQuery,
  parseWorkbenchDvsDecisionQuery,
  parseWorkbenchDvsPullApprovalDecisionBody,
  parseWorkbenchDvsPullApprovalQuery,
  summarizeWorkbenchDvsPullApprovals,
  type WorkbenchDvsAuditObservation,
  type WorkbenchDvsConnectorPlaneObservation,
  type WorkbenchDvsConnectorPlaneSource,
  type WorkbenchDvsPullApprovalControl,
  type WorkbenchDvsPullApprovalDecision,
} from './dvs-connectors.ts';
import {
  filterWorkbenchGcpConnectorAudit,
  filterWorkbenchGcpHealthProbes,
  isWorkbenchGcpConnectorId,
  parseWorkbenchGcpConnectorAuditQuery,
  parseWorkbenchGcpConnectorListQuery,
  parseWorkbenchGcpHealthProbeQuery,
  type WorkbenchGcpAuditObservation,
  type WorkbenchGcpConnectorHealthProbe,
  type WorkbenchGcpConnectorPlaneObservation,
  type WorkbenchGcpConnectorPlaneSource,
} from './gcp-connectors.ts';
import {
  WORKBENCH_DOWNLOAD_APPROVAL_HEADER,
  filterWorkbenchDownloadApprovals,
  isWorkbenchDownloadApprovalId,
  parseWorkbenchDownloadApprovalDecision,
  parseWorkbenchDownloadApprovalListQuery,
  parseWorkbenchDownloadApprovalWithdrawal,
  workbenchDownloadApprovalFingerprint,
  workbenchDownloadApprovalPolicyFor,
  workbenchDownloadApprovalSubject,
  type WorkbenchDownloadApproval,
  type WorkbenchDownloadApprovalDecision,
  type WorkbenchDownloadApprovalKind,
  type WorkbenchDownloadApprovalPolicy,
} from './download-approvals.ts';
import {
  MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TARGET_ID_LENGTH,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SIGNATURE_HEADER,
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_TIMESTAMP_HEADER,
  isWorkbenchDownloadApprovalNotificationDeliveryId,
  isWorkbenchDownloadApprovalNotificationTargetId,
  parseWorkbenchDownloadApprovalNotificationListQuery,
  type WorkbenchDownloadApprovalNotificationEntry,
  type WorkbenchDownloadApprovalNotificationListPage,
  type WorkbenchDownloadApprovalNotificationListQuery,
  type WorkbenchDownloadApprovalNotificationReceipt,
} from './download-approval-notifications.ts';
import {
  parseWorkbenchDownloadApprovalNotifyAuditQuery,
  type WorkbenchDownloadApprovalNotifyAuditPage,
  type WorkbenchDownloadApprovalNotifyAuditQuery,
} from './download-approval-notify-audit.ts';
import {
  WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_EXPORT_CONTENT_TYPE,
  buildWorkbenchDownloadApprovalLedger,
  buildWorkbenchDownloadApprovalLedgerExport,
  filterWorkbenchDownloadApprovalLedger,
  parseWorkbenchDownloadApprovalLedgerFilters,
  parseWorkbenchDownloadApprovalLedgerQuery,
  selectWorkbenchDownloadApprovalLedger,
  workbenchDownloadApprovalLedgerExportFilename,
} from './download-approval-ledger.ts';
import { formatSseFrame } from './agui.ts';
import {
  WORKBENCH_EXTENSION_LIFECYCLE_ACTIONS,
  type WorkbenchExtensionLifecycleAction,
  type WorkbenchExtensionLifecycleControl,
} from './extension-lifecycle.ts';
import {
  DEFAULT_WORKBENCH_OVERVIEW_HISTORY_LIMIT,
  MAX_WORKBENCH_OVERVIEW_HISTORY_LIMIT,
  MAX_WORKBENCH_OVERVIEW_HISTORY_STEP_MS,
  MIN_WORKBENCH_OVERVIEW_HISTORY_STEP_MS,
  WORKBENCH_OVERVIEW_HISTORY_AGGREGATES,
  WORKBENCH_OVERVIEW_HISTORY_QUANTILE_MODES,
  summarizeWorkbenchOverview,
  type WorkbenchClusterHistory,
  type WorkbenchClusterOverview,
  type WorkbenchOverviewHistory,
  type WorkbenchOverviewHistoryAggregate,
  type WorkbenchOverviewHistoryQuantileMode,
  type WorkbenchOverviewHistoryQuery,
  type WorkbenchOverviewMetrics,
} from './overview.ts';
import {
  WORKBENCH_OVERVIEW_HISTORY_EXPORT_CONTENT_TYPE,
  parseWorkbenchOverviewHistoryDeleteRange,
  parseWorkbenchOverviewHistoryDryRun,
  parseWorkbenchOverviewHistoryExportRange,
  workbenchOverviewHistoryExportFilename,
  type WorkbenchOverviewHistoryRange,
} from './overview-history-retention.ts';
import {
  parseWorkbenchOverviewHistoryAuditQuery,
  type WorkbenchOverviewHistoryAuditEvent,
  type WorkbenchOverviewHistoryAuditPage,
  type WorkbenchOverviewHistoryAuditQuery,
  type WorkbenchOverviewHistoryAuditRecordInput,
} from './overview-history-audit.ts';
import {
  evaluateWorkbenchOverviewAlerts,
  parseWorkbenchOverviewAlertRules,
  type WorkbenchOverviewAlertReport,
  type WorkbenchOverviewAlertRule,
} from './overview-alerts.ts';
import {
  isWorkbenchOverviewAlertSilenceId,
  isWorkbenchOverviewAlertSilenceOwnedBy,
  parseWorkbenchOverviewAlertSilence,
  parseWorkbenchOverviewAlertSilenceUpdate,
  type WorkbenchOverviewAlertSilence,
} from './overview-alert-notifications.ts';
import {
  isWorkbenchOverviewAlertReceiverName,
} from './overview-alert-routing.ts';
import {
  filterWorkbenchOverviewHistoryViews,
  isWorkbenchOverviewHistoryViewName,
  parseWorkbenchOverviewHistoryViewSave,
  parseWorkbenchOverviewHistoryViewScope,
  type WorkbenchOverviewHistoryView,
} from './overview-history-views.ts';
import type {
  WorkbenchOverviewHistoryViewAuditPage,
  WorkbenchOverviewHistoryViewAuditQuery,
} from './overview-history-view-audit.ts';
import { parseWorkbenchOverviewHistoryViewAuditQuery } from './overview-history-view-audit.ts';
import {
  parseWorkbenchOverviewAlertAuditQuery,
  type WorkbenchOverviewAlertAuditPage,
  type WorkbenchOverviewAlertAuditQuery,
} from './overview-alert-audit.ts';
import type { WorkbenchOverviewAlertAuditSinkView } from './overview-alert-audit-sink.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_RECEIPT_SIGNATURE_HEADER,
  WORKBENCH_OVERVIEW_ALERT_RECEIPT_TIMESTAMP_HEADER,
  type WorkbenchOverviewAlertReceipt,
} from './overview-alert-receipts.ts';
import type {
  WorkbenchOverviewAlertManagementView,
  WorkbenchOverviewAlertReceiverView,
} from './overview-alert-management.ts';
import { WorkbenchService, type WorkbenchActionExecutionRequest } from './service.ts';
import { WORKBENCH_STATE_FILENAME } from './state.ts';
import { EXTENSION_REPLAY_STORE_FILENAME, ExtensionReplayStore } from './replay-store.ts';
import type { WorkbenchQueryEngine } from './support/engine.ts';
import { parseDataSortQuery } from './sort.ts';
import { parseWindowQuery } from './window.ts';
import {
  DEFAULT_EXTENSION_HISTOGRAM_BUCKET_MS,
  DEFAULT_EXTENSION_OBSERVATION_LIMIT,
  DEFAULT_EXTENSION_STREAM_HEARTBEAT_MS,
  DEFAULT_EXTENSION_STREAM_INTERVAL_MS,
  DEFAULT_EXTENSION_STREAM_MAX_EVENTS,
  DEFAULT_EXTENSION_STREAM_TIMEOUT_MS,
  ExtensionAlarmReplayLog,
  ExtensionObservationReplayLog,
  MAX_EXTENSION_HISTOGRAM_BUCKET_MS,
  MAX_EXTENSION_OBSERVATION_LIMIT,
  MAX_EXTENSION_STREAM_HEARTBEAT_MS,
  MAX_EXTENSION_STREAM_INTERVAL_MS,
  MAX_EXTENSION_STREAM_MAX_EVENTS,
  MAX_EXTENSION_STREAM_TIMEOUT_MS,
  MIN_EXTENSION_HISTOGRAM_BUCKET_MS,
  MIN_EXTENSION_STREAM_HEARTBEAT_MS,
  MIN_EXTENSION_STREAM_INTERVAL_MS,
  MIN_EXTENSION_STREAM_TIMEOUT_MS,
  WORKBENCH_EXTENSION_ALARM_ACTIVITY_ACTIONS,
  WORKBENCH_EXTENSION_ALARM_ACTIVITY_KINDS,
  WORKBENCH_EXTENSION_APPROVAL_STATES,
  extensionObservationDelta,
  extensionObservationHistogram,
  extensionObservationOverview,
  extensionObservationStreamSnapshot,
  extensionSlotDetail,
  filterExtensionAlarmActivity,
  formatExtensionAlarmEventId,
  isExtensionAlarmEventId,
  isExtensionObservationEventId,
  pageExtensionAlarmActivity,
  pageExtensionAudits,
  isWorkbenchExtensionApprovalState,
  parseExtensionAlarmEventId,
  parseWorkbenchExtensionApprovalDecision,
  sliceExtensionApprovals,
  renderWorkbenchExtensionAlarmActivityExport,
  sliceExtensionEvents,
  type WorkbenchExtensionAlarmActivityExportFormat,
  type WorkbenchExtensionAlarmActivityFilter,
  type WorkbenchExtensionAlarmActivityPageQuery,
  type WorkbenchExtensionApprovalControl,
  type WorkbenchExtensionAuditPageQuery,
  type WorkbenchExtensionAuditPageSource,
  type WorkbenchExtensionAlarmEvent,
  type WorkbenchExtensionAlarmEventSource,
  type WorkbenchExtensionObservation,
  type WorkbenchExtensionObservationSource,
  type WorkbenchExtensionTimeWindow,
  projectExtensionAlarmEvent,
} from './observability.ts';

/** Request context handed to Workbench route handlers by the host gateway. */
export interface WorkbenchHttpContext {
  readonly method: string;
  readonly pathname: string;
  readonly url: URL;
  readonly headers: IncomingMessage['headers'];
  readonly tenant: string;
  readonly principal: string;
  readonly body: unknown;
  readonly idempotencyKey: string | undefined;
}

/** Raw (non-envelope) reply emitted by a Workbench route. */
export interface WorkbenchRawReply {
  readonly status: number;
  readonly contentType: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: string;
}

/** Minimal response surface used by long-lived streaming replies. */
export interface WorkbenchStreamResponse {
  writeHead(status: number, headers: Readonly<Record<string, string>>): unknown;
  write(chunk: string): boolean;
  end(): void;
  on(event: 'close', listener: () => void): unknown;
  flushHeaders?(): void;
}

/** Reply shape understood by the host gateway envelope writer. */
export interface WorkbenchHttpReply {
  readonly status: number;
  readonly results?: unknown;
  readonly applied: number;
  readonly duplicate?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
  readonly raw?: WorkbenchRawReply;
  readonly stream?: (res: WorkbenchStreamResponse) => void;
}

/** Static asset loader registered by the extension for a same-origin path. */
export type WorkbenchAssetLoader = () => {
  readonly contentType: string;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
} | null;

/** Internal control-plane invocation issued for a forwarded view action. */
export interface WorkbenchControlInvocation {
  readonly method: string;
  readonly pathname: string;
  readonly tenant: string;
  readonly principal: string;
  readonly roles: readonly string[];
  readonly headers: IncomingMessage['headers'];
  readonly body: unknown;
}

/** Envelope returned by an executed control-plane target. */
export interface WorkbenchControlReply {
  readonly status: number;
  readonly results?: unknown;
}

/** Host services the Workbench extension needs from the composition root. */
export interface WorkbenchGatewayHost {
  add(
    method: string,
    pattern: string,
    handler: (
      params: Record<string, string>,
      ctx: WorkbenchHttpContext,
    ) => WorkbenchHttpReply | Promise<WorkbenchHttpReply>,
  ): void;
  addStaticAsset(pathname: string, load: WorkbenchAssetLoader): void;
  readonly engine: WorkbenchQueryEngine;
  lsn(): number;
  invoke?(invocation: WorkbenchControlInvocation): WorkbenchControlReply | Promise<WorkbenchControlReply>;
}

export interface WorkbenchGatewayOptions {
  readonly workbench: WorkbenchConfig;
  readonly dataDir: string;
  /**
   * Optional host reader for extension lifecycle, approval, rollout, lease and
   * release-watcher state. The Workbench extension never imports the node
   * package, so the composition root projects that state through this source.
   */
  readonly extensionObservation?: WorkbenchExtensionObservationSource;
  /**
   * Optional host reader for the AWS connector plane: registered connectors and
   * their push approvals. The Workbench extension never imports the AWS
   * extension package, so the composition root projects that state through
   * this source. Without it both AWS routes answer `available: false`.
   */
  readonly awsConnectorPlane?: WorkbenchAwsConnectorPlaneSource;
  /**
   * Optional host control for inline AWS push approval decisions. The
   * composition root wires it to the AWS gateway; without it the decision
   * routes answer `503 E_VIEW_BACKEND_UNAVAILABLE`.
   */
  readonly awsPushApprovalControl?: WorkbenchAwsPushApprovalControl;
  /**
   * Optional host journal for the AWS connector observation stream. With it
   * the stream records every ready, change and resync frame and answers a
   * reconnecting client's `Last-Event-ID` with the frames it missed; the
   * composition root backs the journal with a file under the node data
   * directory so replay works across restarts and across processes. Without
   * it a resume attempt answers a `resync` frame with the current snapshot.
   */
  readonly awsStreamJournal?: WorkbenchAwsStreamJournal;
  /**
   * Optional cross-process push source for the AWS connector observation
   * stream. The composition root watches the connector registry and approval
   * ledger files and publishes one signal per observed change; a live stream
   * wakes immediately, re-reads the connector plane and emits a `change` frame
   * when the digest moved, instead of waiting for the next poll tick. The poll
   * interval stays as the fallback when no signal arrives. Without a source the
   * stream only polls.
   */
  readonly awsStreamSignals?: WorkbenchAwsStreamSignalSource;
  /**
   * Roles allowed to approve or reject AWS push approvals, read from the
   * `x-novadb-roles` request header. An empty or absent list permits any
   * caller; otherwise callers without one of these roles receive
   * `403 E_VIEW_FORBIDDEN` on both decision routes.
   */
  readonly awsPushApprovalRoles?: readonly string[];
  /**
   * Optional host reader for the DVS connector plane: registered connectors,
   * their pull approval policy and pending or settled pull approvals. The
   * Workbench extension never imports the DVS extension package, so the
   * composition root projects that state through this source. Without it both
   * DVS routes answer `available: false`.
   */
  readonly dvsConnectorPlane?: WorkbenchDvsConnectorPlaneSource;
  /**
   * Optional host control for inline DVS pull approval decisions. The
   * composition root wires it to the live pull approval ledger; without it the
   * decision routes answer `503 E_VIEW_BACKEND_UNAVAILABLE`.
   */
  readonly dvsPullApprovalControl?: WorkbenchDvsPullApprovalControl;
  /**
   * Roles allowed to approve or reject DVS pull approvals, read from the
   * `x-novadb-roles` request header. An empty or absent list permits any
   * caller; otherwise callers without one of these roles receive
   * `403 E_VIEW_FORBIDDEN` on both decision routes.
   */
  readonly dvsPullApprovalRoles?: readonly string[];
  /**
   * Optional host reader for the GCP connector plane: registered connectors,
   * their hash-chain audit summary and retained connector mutation entries.
   * The Workbench extension never imports the GCP extension package, so the
   * composition root projects that state through this source. Without it both
   * GCP routes answer `available: false`.
   */
  readonly gcpConnectorPlane?: WorkbenchGcpConnectorPlaneSource;
  /**
   * Optional host probe for one GCP connector's health through its live
   * driver. The Workbench extension never imports the GCP extension package,
   * so the composition root projects the probe through this control. Without
   * it the health route answers `503 E_VIEW_BACKEND_UNAVAILABLE`.
   */
  readonly gcpConnectorHealthProbe?: WorkbenchGcpConnectorHealthProbe;
  /**
   * Optional host reader for immutable audit archive verification. The
   * composition root verifies every append-only audit archive under the data
   * directory and projects the report through this source; without it, or when
   * it answers `null`, the audit archive route answers `available: false`.
   */
  readonly auditArchivePlane?: WorkbenchAuditArchivePlaneSource;
  /**
   * Optional host control for the Workbench approval routes. The composition
   * root wires it to the lifecycle surface; without it the approval routes
   * answer `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE`.
   */
  readonly extensionControl?: WorkbenchExtensionApprovalControl;
  /**
   * Optional host control for the Workbench lifecycle action routes. The
   * composition root wires it to the same lifecycle surface as the control
   * API; without it the action routes answer
   * `503 E_EXTENSION_LIFECYCLE_UNAVAILABLE`.
   */
  readonly extensionLifecycleControl?: WorkbenchExtensionLifecycleControl;
  /**
   * Optional host reader for durable upgrade audit pages. When absent, or when
   * it answers `null`, the Workbench pages its bounded observation window.
   */
  readonly extensionAuditPage?: WorkbenchExtensionAuditPageSource;
  /**
   * Optional host push source for extension alarm lifecycle events. The
   * composition root wires it to the node alarm stream; each pushed event is
   * forwarded as an `alarm` SSE frame and immediately refreshes the
   * observation, so the Workbench alarm timeline follows the push channel
   * instead of waiting for the next poll tick. Without a source the stream
   * keeps polling.
   */
  readonly extensionAlarmEvents?: WorkbenchExtensionAlarmEventSource;
  /**
   * Optional host reader for the unified node metrics snapshot projected into
   * the bounded overview shown on the reference page. The Workbench package
   * never imports the node metrics modules; the composition root supplies the
   * snapshot through this structural source.
   */
  readonly overview?: () => WorkbenchOverviewMetrics;
  /**
   * Optional host collector for the cluster-scoped overview. The composition
   * root fans out to configured replication peers and returns a bounded
   * observation; without it the cluster route answers `null`.
   */
  readonly clusterOverview?: () => Promise<WorkbenchClusterOverview> | WorkbenchClusterOverview;
  /**
   * Optional host collector for the merged cluster overview history. The
   * composition root fans out to configured replication peers and merges
   * their validated histories; without it the cluster history route answers
   * `null`.
   */
  readonly clusterHistory?: (
    query: WorkbenchOverviewHistoryQuery,
  ) => Promise<WorkbenchClusterHistory> | WorkbenchClusterHistory;
  /**
   * Optional host reader for the bounded overview history. The composition
   * root records samples whenever the local overview is read; without it the
   * history route answers `null`.
   */
  readonly overviewHistory?: (query: WorkbenchOverviewHistoryQuery) => WorkbenchOverviewHistory;
  /**
   * Optional host renderer for the portable overview history export. It
   * receives the validated inclusive range and the export timestamp and answers
   * the schema 1 JSON document; without it
   * `GET /workbench/overview/history/export` answers `null`.
   */
  readonly overviewHistoryExport?: (
    range: WorkbenchOverviewHistoryRange,
    exportedAt: number,
  ) => string;
  /**
   * Optional host retention hook deleting retained samples inside an inclusive
   * range and answering how many were removed. Without it
   * `DELETE /workbench/overview/history` answers 422 `E_VIEW_BAD_INPUT`.
   */
  readonly overviewHistoryRetain?: (range: WorkbenchOverviewHistoryRange) => number;
  /**
   * Roles allowed to delete overview history samples. An empty or absent list
   * permits any caller; otherwise the caller must present one of these roles
   * in `x-novadb-roles`.
   */
  readonly overviewHistoryRetainRoles?: readonly string[];
  /**
   * Optional host preview hook counting retained samples inside an inclusive
   * range without mutating the ring. Without it a dry run of
   * `DELETE /workbench/overview/history` answers 422 `E_VIEW_BAD_INPUT`.
   */
  readonly overviewHistoryPreview?: (range: WorkbenchOverviewHistoryRange) => number;
  /**
   * Optional host recorder appending one history retention audit event and
   * answering the stored event. Without it deletions and dry runs are not
   * audited and the audit listing answers `null`.
   */
  readonly recordOverviewHistoryAudit?: (
    input: WorkbenchOverviewHistoryAuditRecordInput,
    now: number,
  ) => WorkbenchOverviewHistoryAuditEvent;
  /**
   * Optional host reader for the history retention audit trail. Without it
   * `GET /workbench/overview/history/audit` answers `null`.
   */
  readonly overviewHistoryAudit?: (
    query: WorkbenchOverviewHistoryAuditQuery,
  ) => WorkbenchOverviewHistoryAuditPage | null;
  /**
   * Optional host reader for saved overview history views. Without it
   * `GET /workbench/overview/history/views` answers `null`.
   */
  readonly overviewHistoryViews?: () => readonly WorkbenchOverviewHistoryView[];
  /**
   * Roles allowed to save or remove shared overview history views and to
   * replace or delete shared views they do not own. An empty or absent list
   * permits any caller; otherwise the caller must present one of these roles
   * in `x-novadb-roles` or own the view. Private views always require their
   * owner and never require a role.
   */
  readonly overviewHistoryViewRoles?: readonly string[];
  /**
   * Optional host writer creating or replacing one named overview history
   * view on behalf of `actor`. Without it
   * `PUT /workbench/overview/history/views/:name` answers 422
   * `E_VIEW_BAD_INPUT`.
   */
  readonly saveOverviewHistoryView?: (
    name: string,
    body: unknown,
    actor: string,
  ) => WorkbenchOverviewHistoryView;
  /**
   * Optional host remover deleting one named overview history view on behalf
   * of `actor`. Without it `DELETE /workbench/overview/history/views/:name`
   * answers 422 `E_VIEW_BAD_INPUT`.
   */
  readonly removeOverviewHistoryView?: (name: string, actor: string) => boolean;
  /**
   * Optional host reader for the saved view mutation audit trail. Without it
   * `GET /workbench/overview/history/views/audit` answers `null`.
   */
  readonly overviewHistoryViewAudit?: (
    query: WorkbenchOverviewHistoryViewAuditQuery,
  ) => WorkbenchOverviewHistoryViewAuditPage | null;
  /**
   * Optional host reader for persisted overview alert rules. Without it the
   * alert report route answers `null`, mirroring the other overview sources.
   */
  readonly overviewAlertRules?: () => readonly WorkbenchOverviewAlertRule[];
  /**
   * Optional host writer replacing the persisted overview alert rules. Without
   * it `PUT /workbench/overview/alerts` answers 422 `E_VIEW_BAD_INPUT`.
   */
  readonly saveOverviewAlertRules?: (rules: readonly WorkbenchOverviewAlertRule[]) => void;
  /**
   * Optional host evaluator advancing stateful alert rules against the latest
   * overview. When provided it answers `GET /workbench/overview/alerts`
   * directly; otherwise the gateway falls back to a stateless evaluation.
   */
  readonly evaluateOverviewAlerts?: () => WorkbenchOverviewAlertReport | null;
  /**
   * Optional host reader for active overview alert silences. Without it
   * `GET /workbench/overview/alerts/silences` answers `null`.
   */
  readonly overviewAlertSilences?: (now: number) => readonly WorkbenchOverviewAlertSilence[];
  /**
   * Optional host writer appending one silence; without it
   * `POST /workbench/overview/alerts/silences` answers 422 `E_VIEW_BAD_INPUT`.
   * The acting principal is forwarded so the host can audit the mutation.
   */
  readonly addOverviewAlertSilence?: (
    silence: WorkbenchOverviewAlertSilence,
    now: number,
    actor: string,
  ) => readonly WorkbenchOverviewAlertSilence[];
  /**
   * Optional host remover deleting one silence; without it
   * `DELETE /workbench/overview/alerts/silences/:silenceId` answers 422. The
   * acting principal is forwarded so the host can audit the mutation.
   */
  readonly removeOverviewAlertSilence?: (
    silenceId: string,
    now: number,
    actor: string,
  ) => boolean;
  /**
   * Roles allowed to create and delete overview alert silences, read from
   * the `x-novadb-roles` request header. An empty or absent list permits any
   * caller; otherwise a caller without one of these roles is rejected with
   * 403 `E_VIEW_FORBIDDEN` on both silence mutations.
   */
  readonly overviewAlertSilenceRoles?: readonly string[];
  /**
   * Roles allowed to create, replace and remove runtime overview alert
   * receivers. An empty or absent list permits any caller; otherwise the
   * caller must present one of these roles in `x-novadb-roles`.
   */
  readonly overviewAlertReceiverRoles?: readonly string[];
  /**
   * Roles allowed to read overview alert rules, silences, receiver inventory
   * and delivery ledger and to replay dead deliveries. An empty or absent
   * list leaves reads open; otherwise a caller without one of these roles is
   * rejected with 403 `E_VIEW_FORBIDDEN`.
   */
  readonly overviewAlertReadRoles?: readonly string[];
  /**
   * Whether a silence creator may edit or delete the silences they created
   * even without one of `overviewAlertSilenceRoles`. Owner actions never
   * apply to legacy silences whose creator is empty.
   */
  readonly overviewAlertSilenceOwnerActions?: boolean;
  /**
   * Optional host writer replacing one existing silence (matched by the
   * updated silence's identifier). Without it
   * `PATCH /workbench/overview/alerts/silences/:silenceId` answers 422
   * `E_VIEW_BAD_INPUT`; returning `null` answers 404 `E_VIEW_NOT_FOUND`.
   */
  readonly updateOverviewAlertSilence?: (
    silence: WorkbenchOverviewAlertSilence,
    now: number,
    actor: string,
  ) => WorkbenchOverviewAlertSilence | null;
  /**
   * Optional host writer creating one runtime alert receiver and returning
   * its sanitized view together with the refreshed management view. The
   * acting principal is recorded in the receiver audit trail. Without it
   * `POST /workbench/overview/alerts/receivers` answers 422
   * `E_VIEW_BAD_INPUT`.
   */
  readonly createOverviewAlertReceiver?: (
    body: unknown,
    actor: string,
  ) => {
    readonly receiver: WorkbenchOverviewAlertReceiverView;
    readonly management: WorkbenchOverviewAlertManagementView;
  };
  /**
   * Optional host writer replacing the runtime alert receiver named in the
   * path, returning the sanitized view and refreshed management view, or
   * `null` when no receiver carries that name. Without it `PUT` answers 422
   * `E_VIEW_BAD_INPUT`.
   */
  readonly replaceOverviewAlertReceiver?: (
    name: string,
    body: unknown,
    actor: string,
  ) => {
    readonly receiver: WorkbenchOverviewAlertReceiverView;
    readonly management: WorkbenchOverviewAlertManagementView;
  } | null;
  /**
   * Optional host writer removing the runtime alert receiver named in the
   * path and returning the refreshed management view, or `null` when no
   * receiver carries that name. Without it `DELETE` answers 422
   * `E_VIEW_BAD_INPUT`.
   */
  readonly removeOverviewAlertReceiver?: (
    name: string,
    actor: string,
  ) => WorkbenchOverviewAlertManagementView | null;
  /**
   * Optional host writer rotating the HMAC signing secret of the runtime
   * receiver named in the path. It returns the new secret exactly once
   * together with the ISO end of the window in which the replaced secret is
   * still accepted, the sanitized receiver view and the refreshed management
   * view, or `null` when no receiver carries that name. Without it
   * `POST /workbench/overview/alerts/receivers/:name/rotate-secret` answers
   * 422 `E_VIEW_BAD_INPUT`.
   */
  readonly rotateOverviewAlertReceiverSecret?: (
    name: string,
    body: unknown,
    actor: string,
  ) => {
    readonly secret: string;
    readonly expiresAt: string;
    readonly receiver: WorkbenchOverviewAlertReceiverView;
    readonly management: WorkbenchOverviewAlertManagementView;
  } | null;
  /**
   * Optional host reader for the sanitized receiver mutation and delivery
   * replay audit trail, most recent first, filtered and cursor-paginated by
   * the validated query. Without it `GET /workbench/overview/alerts/audit`
   * answers `null`.
   */
  readonly overviewAlertAudit?: (
    query: WorkbenchOverviewAlertAuditQuery,
  ) => WorkbenchOverviewAlertAuditPage | null;
  /**
   * Optional host reader for the external append-only audit sink state:
   * sanitized endpoint, pending, delivered, dropped and failure counters and
   * the last attempt outcome, never the bearer token or HMAC secret. Without
   * it `GET /workbench/overview/alerts/audit/sink` answers `null`.
   */
  readonly overviewAlertAuditSink?: () => WorkbenchOverviewAlertAuditSinkView | null;
  /**
   * Optional host reader for the sanitized alert management view: receiver
   * inventory with secrets reduced to flags, route node count, inhibition
   * count and root grouping settings. Without it
   * `GET /workbench/overview/alerts/receivers` answers `null`.
   */
  readonly overviewAlertManagement?: () => WorkbenchOverviewAlertManagementView | null;
  /**
   * Optional host reader for the outbound alert delivery ledger. Without it
   * `GET /workbench/overview/alerts/outbox` answers `null`.
   */
  readonly overviewAlertDeliveries?: (
    state: WorkbenchOverviewAlertOutboxFilter,
  ) => WorkbenchOverviewAlertOutboxView | null;
  /**
   * Optional host replay of one dead delivery; without it
   * `POST /workbench/overview/alerts/outbox/:deliveryId/replay` answers 422.
   */
  readonly replayOverviewAlertDelivery?: (
    deliveryId: string,
    actor: string,
  ) => WorkbenchOverviewAlertDeliveryView | null;
  /**
   * Optional host recorder for signed inbound delivery receipts. The route
   * forwards the receipt timestamp and signature headers, the parsed request
   * body and the node clock to the host, which authenticates the receiver,
   * records the receipt and answers the stored receipt. Without it
   * `POST /workbench/overview/alerts/receipts` answers 422 `E_VIEW_BAD_INPUT`.
   */
  readonly recordOverviewAlertReceipt?: (
    headers: WorkbenchOverviewAlertReceiptHeaders,
    body: unknown,
    now: number,
  ) => WorkbenchOverviewAlertReceiptOutcome;
  /**
   * Optional host reader for recorded delivery receipts, most recent first.
   * Without it `GET /workbench/overview/alerts/receipts` answers `null`.
   */
  readonly overviewAlertReceipts?: () => readonly WorkbenchOverviewAlertReceipt[] | null;
  /**
   * Optional download approval interceptor. When present, the overview
   * history export, the extension alarm activity export, the decision ledger
   * export and the transcript export answer `202` with a pending approval
   * instead of the file unless the caller holds one of `bypassRoles`; a caller
   * retries with the approved identifier in the `x-novadb-download-approval`
   * header and redeems that approval exactly once for the download it was
   * requested for. The requester may withdraw a pending approval before any
   * download redeems it. Without this option the download routes behave as if
   * approvals were disabled.
   */
  readonly downloadApproval?: WorkbenchDownloadApprovalGatewayOptions;
}

/** Host hooks backing the download approval notification delivery routes. */
export interface WorkbenchDownloadApprovalNotificationsGatewayOptions {
  /** Return one newest-first page of retained notification deliveries. */
  readonly list: (
    query: WorkbenchDownloadApprovalNotificationListQuery,
  ) => WorkbenchDownloadApprovalNotificationListPage;
  /** Return a dead delivery to pending, or `null` when the identifier is unknown. */
  readonly replay: (
    deliveryId: string,
  ) => WorkbenchDownloadApprovalNotificationEntry | null;
  /** Cancel one pending delivery, or return `null` when the identifier is unknown. */
  readonly cancel: (
    deliveryId: string,
  ) => WorkbenchDownloadApprovalNotificationEntry | null;
  /** Remove terminal deliveries, optionally scoped to one target, and return the count. */
  readonly purge: (target: string | null) => number;
  /** Replay every dead delivery, optionally scoped to one target, and return the count. */
  readonly replayDead: (target: string | null) => number;
  /** Flush due deliveries before the listing is served. */
  readonly flush?: () => void | Promise<void>;
  /**
   * Record one signed inbound receipt for a delivered notification. The route
   * forwards the receipt timestamp and signature headers, the request body and
   * the delivery identifier from the path; the host authenticates the target
   * with its signing secret and answers the stored receipt. Without it
   * `POST /workbench/download-approvals/notifications/:deliveryId/receipt`
   * answers 422 `E_VIEW_BAD_INPUT`.
   */
  readonly receipt?: (
    deliveryId: string,
    headers: WorkbenchDownloadApprovalReceiptHeaders,
    body: unknown,
  ) => WorkbenchDownloadApprovalReceiptOutcome;
  /**
   * Rotate the HMAC signing secret of the notification target named in the
   * `target` query on behalf of `actor`, returning the new secret exactly
   * once with the ISO end of the window in which the replaced secret is still
   * co-signed and accepted, or `null` when the target is not configured. The
   * body optionally carries `windowMs` and an operator-supplied `secret`.
   * Without it `POST /workbench/download-approvals/notifications/rotate-secret`
   * answers 422 `E_VIEW_BAD_INPUT`.
   */
  readonly rotateSecret?: (
    target: string,
    body: unknown,
    actor: string,
  ) => {
    readonly target: string;
    readonly secret: string;
    readonly expiresAt: string;
  } | null;
  /**
   * Optional host reader for the signing-secret rotation audit trail, most
   * recent first, filtered and cursor-paginated by the validated query.
   * Without it `GET /workbench/download-approvals/notifications/rotations`
   * answers `null`.
   */
  readonly rotationAudit?: (
    query: WorkbenchDownloadApprovalNotifyAuditQuery,
  ) => WorkbenchDownloadApprovalNotifyAuditPage | null;
}

/** Receipt authentication headers forwarded from an inbound notification receipt. */
export interface WorkbenchDownloadApprovalReceiptHeaders {
  readonly timestamp: string | undefined;
  readonly signature: string | undefined;
}

/** Recorded receipt returned by the notification receipt route. */
export interface WorkbenchDownloadApprovalReceiptOutcome {
  readonly receipt: WorkbenchDownloadApprovalNotificationReceipt;
  readonly duplicate: boolean;
}

/** Host hooks and role gates backing the download approval interceptor. */
export interface WorkbenchDownloadApprovalGatewayOptions {
  /** Roles allowed to download without an approval; empty bypasses nobody. */
  readonly bypassRoles: readonly string[];
  /** Roles allowed to decide approvals; empty permits any caller. */
  readonly approverRoles: readonly string[];
  /** Roles allowed to list approvals; empty permits any caller. */
  readonly readRoles: readonly string[];
  /** Resolved per-kind policy overrides; kinds without a policy use the node defaults. */
  readonly policies: readonly WorkbenchDownloadApprovalPolicy[];
  /**
   * Optional outbox view backing the approval notification routes. Without it
   * `GET /workbench/download-approvals/notifications` answers `null` and the
   * replay, cancel, replay-dead and purge routes answer 422 `E_VIEW_BAD_INPUT`.
   */
  readonly notifications?: WorkbenchDownloadApprovalNotificationsGatewayOptions;
  /** Pending and recorded approvals, most recent first. */
  readonly list: () => readonly WorkbenchDownloadApproval[];
  /** Open (or reuse) the pending approval of one download. */
  readonly request: (
    kind: WorkbenchDownloadApprovalKind,
    fingerprint: string,
    subject: string,
    actor: string,
  ) => WorkbenchDownloadApproval;
  /** Approve or reject one approval on behalf of `actor`. */
  readonly decide: (
    approvalId: string,
    decision: WorkbenchDownloadApprovalDecision,
    reason: string | null,
    actor: string,
  ) => WorkbenchDownloadApproval;
  /** Redeem one approved approval for the exact download it authorizes. */
  readonly authorize: (
    approvalId: string,
    kind: WorkbenchDownloadApprovalKind,
    fingerprint: string,
  ) => WorkbenchDownloadApproval;
  /** Withdraw one pending approval on behalf of its requester. */
  readonly withdraw: (
    approvalId: string,
    reason: string | null,
    actor: string,
  ) => WorkbenchDownloadApproval;
}

/** Receipt authentication headers forwarded from an inbound request. */
export interface WorkbenchOverviewAlertReceiptHeaders {
  readonly timestamp: string | undefined;
  readonly signature: string | undefined;
}

/** Recorded receipt returned by the receipt route. */
export interface WorkbenchOverviewAlertReceiptOutcome {
  readonly receipt: WorkbenchOverviewAlertReceipt;
  readonly duplicate: boolean;
}

/** Listing filters accepted by the alert delivery ledger route. */
export type WorkbenchOverviewAlertOutboxFilter =
  | 'all'
  | 'pending'
  | 'delivered'
  | 'dead'
  | 'suppressed';

/** One alert delivery entry as exposed by the Workbench route. */
export interface WorkbenchOverviewAlertDeliveryView {
  readonly deliveryId: string;
  readonly ruleId: string | null;
  readonly event: string;
  readonly state: string;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly body: string;
  readonly createdAt: number;
  readonly nextAttemptAt: number | null;
  readonly lastAttemptAt: number | null;
  readonly lastStatus: number | null;
  readonly lastError: string | null;
  readonly deliveredAt: number | null;
  readonly receiver: string;
  readonly suppressedBy: string | null;
  readonly groupKey: string | null;
  readonly alertCount: number;
}

/** Delivery ledger page returned by the Workbench route. */
export interface WorkbenchOverviewAlertOutboxView {
  readonly entries: readonly WorkbenchOverviewAlertDeliveryView[];
  readonly counts: {
    readonly pending: number;
    readonly delivered: number;
    readonly dead: number;
    readonly suppressed: number;
  };
}

export interface WorkbenchGateway {
  readonly capability: 'workbench';
  readonly service: WorkbenchService | null;
  register(host: WorkbenchGatewayHost): void;
  dataPlaneOperation(method: string, pathname: string): string | null;
}

const NO_QUERY_KEYS: ReadonlySet<string> = new Set();
const DOWNLOAD_APPROVAL_LIST_QUERY_KEYS: ReadonlySet<string> = new Set([
  'state',
  'kind',
  'requestedBy',
  'limit',
  'offset',
]);
const DOWNLOAD_APPROVAL_LEDGER_QUERY_KEYS: ReadonlySet<string> = new Set([
  'action',
  'actor',
  'kind',
  'approvalId',
  'limit',
  'before',
]);
const DOWNLOAD_APPROVAL_LEDGER_EXPORT_QUERY_KEYS: ReadonlySet<string> = new Set([
  'action',
  'actor',
  'kind',
  'approvalId',
]);
const DOWNLOAD_APPROVAL_NOTIFICATION_QUERY_KEYS: ReadonlySet<string> = new Set([
  'state',
  'approvalId',
  'event',
  'kind',
  'target',
  'q',
  'limit',
  'offset',
]);
const DOWNLOAD_APPROVAL_NOTIFICATION_TARGET_QUERY_KEYS: ReadonlySet<string> = new Set(['target']);
const DOWNLOAD_APPROVAL_NOTIFICATION_ROTATION_QUERY_KEYS: ReadonlySet<string> = new Set([
  'limit',
  'before',
  'target',
  'actor',
  'source',
]);

const OVERVIEW_ALERT_OUTBOX_FILTERS: ReadonlySet<string> = new Set([
  'all',
  'pending',
  'delivered',
  'dead',
  'suppressed',
]);
const OVERVIEW_ALERT_DELIVERY_ID_PATTERN = /^d[1-9][0-9]{0,9}$/;

const EXTENSION_LIFECYCLE_ACTION_PATH = new RegExp(
  `^/workbench/extensions/slots/[^/]+/(?:${WORKBENCH_EXTENSION_LIFECYCLE_ACTIONS.join('|')})$`,
);

function headerValue(header: string | string[] | undefined): string | undefined {
  return header as string | undefined;
}

function checkQueryKeys(url: URL, allowed: ReadonlySet<string>): void {
  for (const name of url.searchParams.keys()) {
    if (!allowed.has(name)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${name} is not supported here`);
    }
  }
}

function parseBoundedInt(url: URL, name: string, fallback: number, min: number, max: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  if (!/^[0-9]+$/.test(raw)) {
    throw new NovaError('E_VIEW_BAD_INPUT', `${name} must be an integer between ${min} and ${max}`);
  }
  const value = Number(raw);
  if (value < min || value > max) {
    throw new NovaError('E_VIEW_BAD_INPUT', `${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

/** Parse an optional non-negative safe-integer epoch-millisecond bound. */
/** Parse an optional non-negative safe-integer sequence cursor. */
function parseOptionalCursor(url: URL, name: 'before' | 'after'): number | null {
  const raw = url.searchParams.get(name);
  if (raw === null) return null;
  const label = name === 'before' ? 'a positive integer' : 'a non-negative integer';
  if (!/^[0-9]+$/.test(raw)) {
    throw new NovaError('E_VIEW_BAD_INPUT', `${name} must be ${label}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || (name === 'before' && value < 1)) {
    throw new NovaError('E_VIEW_BAD_INPUT', `${name} must be ${label}`);
  }
  return value;
}

function parseOptionalEpoch(url: URL, name: string): number | null {
  const raw = url.searchParams.get(name);
  if (raw === null) return null;
  if (!/^[0-9]+$/.test(raw)) {
    throw new NovaError('E_VIEW_BAD_INPUT', `${name} must be an epoch millisecond timestamp`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new NovaError('E_VIEW_BAD_INPUT', `${name} must be an epoch millisecond timestamp`);
  }
  return value;
}

function parseCapabilityParam(url: URL, name: string): readonly string[] | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null) return undefined;
  return raw.split(',').map((entry) => entry.trim());
}

function parseRolesHeader(headers: IncomingMessage['headers']): readonly string[] {
  const roleHeader = headerValue(headers['x-novadb-roles']);
  return roleHeader === undefined
    ? []
    : roleHeader
        .split(',')
        .map((role) => role.trim())
        .filter((role) => role.length > 0);
}

function hasAllowedRole(
  headers: IncomingMessage['headers'],
  allowed: readonly string[],
): boolean {
  if (allowed.length === 0) return true;
  const roles = parseRolesHeader(headers ?? {});
  return roles.some((role) => allowed.includes(role));
}

function requireRoles(
  headers: IncomingMessage['headers'],
  allowed: readonly string[],
  action: string,
): void {
  if (hasAllowedRole(headers, allowed)) return;
  throw new NovaError(
    'E_VIEW_FORBIDDEN',
    `${action} requires one of the roles: ${allowed.join(', ')}`,
  );
}

function requireSilenceRole(
  headers: IncomingMessage['headers'],
  allowed: readonly string[],
): void {
  requireRoles(headers, allowed, 'creating or removing alert silences');
}

/**
 * Create the Workbench extension gateway. The composition root decides whether
 * the `workbench` capability is enabled and registers the returned routes.
 */
export function createWorkbenchGateway(options: WorkbenchGatewayOptions): WorkbenchGateway {
  let service: WorkbenchService | null = null;
  return {
    capability: 'workbench',
    get service(): WorkbenchService | null {
      return service;
    },
    register(host: WorkbenchGatewayHost): void {
      const workbench = new WorkbenchService(host.engine, {
        linkMaxHops: options.workbench.link.maxHops,
        linkChannels: options.workbench.link.channels,
        transports: options.workbench.transports,
        auditEnabled: options.workbench.audit.enabled,
        supportedMajors: options.workbench.supportedMajors,
        allowThirdPartyRenderers: options.workbench.allowThirdPartyRenderers,
        rendererDefaultPriority: options.workbench.rendererDefaultPriority,
        actionForwarding: options.workbench.actionForwarding,
        copy: options.workbench.copy,
        statePath: join(options.dataDir, WORKBENCH_STATE_FILENAME),
        persistenceEnabled: options.workbench.persistence.enabled,
        ...(host.invoke === undefined
          ? {}
          : {
              controlPlane: {
                execute(request: WorkbenchActionExecutionRequest): Promise<WorkbenchControlReply> {
                  const invocation = host.invoke!;
                  return Promise.resolve(
                    invocation({
                      method: request.target.method,
                      pathname: request.target.endpoint,
                      tenant: request.tenant,
                      principal: request.principal,
                      roles: request.roles,
                      headers: request.headers as IncomingMessage['headers'],
                      body: request.payload,
                    }),
                  );
                },
              },
            }),
      });
      service = workbench;
      const lsn = (): number => host.lsn();
      const downloadApproval = options.downloadApproval;
      const downloadApprovalNotifications = (
        ctx: WorkbenchHttpContext,
        action: string,
      ): WorkbenchDownloadApprovalNotificationsGatewayOptions => {
        if (downloadApproval === undefined) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'download approvals are not configured on this node',
          );
        }
        const notifications = downloadApproval.notifications;
        if (notifications === undefined) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'download approval notifications are not configured on this node',
          );
        }
        requireRoles(ctx.headers, downloadApproval.approverRoles, action);
        return notifications;
      };
      const notificationTargetQuery = (ctx: WorkbenchHttpContext): string | null => {
        const raw = ctx.url.searchParams.get('target');
        if (raw === null) return null;
        if (!isWorkbenchDownloadApprovalNotificationTargetId(raw)) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            `query.target must be a lower-case notification target identifier of 1..${MAX_WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_TARGET_ID_LENGTH} characters`,
          );
        }
        return raw;
      };
      const guardDownload = (
        kind: WorkbenchDownloadApprovalKind,
        ctx: WorkbenchHttpContext,
      ): WorkbenchHttpReply | null => {
        if (downloadApproval === undefined) return null;
        if (
          downloadApproval.bypassRoles.length > 0 &&
          hasAllowedRole(ctx.headers, downloadApproval.bypassRoles)
        ) {
          return null;
        }
        const fingerprint = workbenchDownloadApprovalFingerprint(kind, ctx.url.searchParams);
        const rawId = headerValue(ctx.headers[WORKBENCH_DOWNLOAD_APPROVAL_HEADER]);
        if (rawId === undefined) {
          const subject = workbenchDownloadApprovalSubject(kind, ctx.url.searchParams);
          const approval = downloadApproval.request(kind, fingerprint, subject, ctx.principal);
          return { status: 202, results: { approval }, applied: lsn() };
        }
        const approvalId = rawId.trim();
        if (!isWorkbenchDownloadApprovalId(approvalId)) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            `${WORKBENCH_DOWNLOAD_APPROVAL_HEADER} must carry a download approval identifier`,
          );
        }
        downloadApproval.authorize(approvalId, kind, fingerprint);
        return null;
      };
      host.add('GET', '/workbench/download-approvals', (_params, ctx) => {
        checkQueryKeys(ctx.url, DOWNLOAD_APPROVAL_LIST_QUERY_KEYS);
        if (downloadApproval === undefined) {
          return { status: 200, results: null, applied: lsn() };
        }
        requireRoles(ctx.headers, downloadApproval.readRoles, 'reading download approvals');
        const query = parseWorkbenchDownloadApprovalListQuery({
          state: ctx.url.searchParams.get('state'),
          kind: ctx.url.searchParams.get('kind'),
          requestedBy: ctx.url.searchParams.get('requestedBy'),
          limit: ctx.url.searchParams.get('limit'),
          offset: ctx.url.searchParams.get('offset'),
        });
        const page = filterWorkbenchDownloadApprovals(downloadApproval.list(), query);
        return {
          status: 200,
          results: {
            approvals: page.approvals,
            total: page.total,
            limit: page.limit,
            offset: page.offset,
          },
          applied: lsn(),
        };
      });
      host.add('GET', '/workbench/download-approvals/notifications', async (_params, ctx) => {
        checkQueryKeys(ctx.url, DOWNLOAD_APPROVAL_NOTIFICATION_QUERY_KEYS);
        if (downloadApproval === undefined) {
          return { status: 200, results: null, applied: lsn() };
        }
        requireRoles(ctx.headers, downloadApproval.readRoles, 'reading download approvals');
        const notifications = downloadApproval.notifications;
        if (notifications === undefined) {
          return { status: 200, results: null, applied: lsn() };
        }
        const query = parseWorkbenchDownloadApprovalNotificationListQuery({
          state: ctx.url.searchParams.get('state'),
          approvalId: ctx.url.searchParams.get('approvalId'),
          event: ctx.url.searchParams.get('event'),
          kind: ctx.url.searchParams.get('kind'),
          target: ctx.url.searchParams.get('target'),
          q: ctx.url.searchParams.get('q'),
          limit: ctx.url.searchParams.get('limit'),
          offset: ctx.url.searchParams.get('offset'),
        });
        await notifications.flush?.();
        return {
          status: 200,
          results: notifications.list(query),
          applied: lsn(),
        };
      });
      host.add('GET', '/workbench/download-approvals/notifications/rotations', (_params, ctx) => {
        checkQueryKeys(ctx.url, DOWNLOAD_APPROVAL_NOTIFICATION_ROTATION_QUERY_KEYS);
        if (downloadApproval === undefined) {
          return { status: 200, results: null, applied: lsn() };
        }
        requireRoles(
          ctx.headers,
          downloadApproval.readRoles,
          'reading download approval notifications',
        );
        const notifications = downloadApproval.notifications;
        if (notifications === undefined) {
          return { status: 200, results: null, applied: lsn() };
        }
        const query = parseWorkbenchDownloadApprovalNotifyAuditQuery({
          limit: ctx.url.searchParams.get('limit'),
          before: ctx.url.searchParams.get('before'),
          target: ctx.url.searchParams.get('target'),
          actor: ctx.url.searchParams.get('actor'),
          source: ctx.url.searchParams.get('source'),
        });
        const rotationAudit = notifications.rotationAudit;
        return {
          status: 200,
          results: rotationAudit === undefined ? null : rotationAudit(query),
          applied: lsn(),
        };
      });
      host.add(
        'POST',
        '/workbench/download-approvals/notifications/:deliveryId/replay',
        (params, ctx) => {
          checkQueryKeys(ctx.url, NO_QUERY_KEYS);
          const notifications = downloadApprovalNotifications(
            ctx,
            'replaying download approval notifications',
          );
          const deliveryId = params.deliveryId!;
          if (!isWorkbenchDownloadApprovalNotificationDeliveryId(deliveryId)) {
            throw new NovaError(
              'E_VIEW_BAD_INPUT',
              'deliveryId must be a valid download approval notification delivery identifier',
            );
          }
          const entry = notifications.replay(deliveryId);
          if (entry === null) {
            throw new NovaError(
              'E_VIEW_NOT_FOUND',
              `download approval notification ${deliveryId} does not exist`,
              { deliveryId },
            );
          }
          return { status: 200, results: { entry }, applied: lsn() };
        },
      );
      host.add(
        'POST',
        '/workbench/download-approvals/notifications/:deliveryId/cancel',
        (params, ctx) => {
          checkQueryKeys(ctx.url, NO_QUERY_KEYS);
          const notifications = downloadApprovalNotifications(
            ctx,
            'cancelling download approval notifications',
          );
          const deliveryId = params.deliveryId!;
          if (!isWorkbenchDownloadApprovalNotificationDeliveryId(deliveryId)) {
            throw new NovaError(
              'E_VIEW_BAD_INPUT',
              'deliveryId must be a valid download approval notification delivery identifier',
            );
          }
          const entry = notifications.cancel(deliveryId);
          if (entry === null) {
            throw new NovaError(
              'E_VIEW_NOT_FOUND',
              `download approval notification ${deliveryId} does not exist`,
              { deliveryId },
            );
          }
          return { status: 200, results: { entry }, applied: lsn() };
        },
      );
      host.add(
        'POST',
        '/workbench/download-approvals/notifications/replay-dead',
        (_params, ctx) => {
          checkQueryKeys(ctx.url, DOWNLOAD_APPROVAL_NOTIFICATION_TARGET_QUERY_KEYS);
          const notifications = downloadApprovalNotifications(
            ctx,
            'replaying dead download approval notifications',
          );
          const target = notificationTargetQuery(ctx);
          const replayed = notifications.replayDead(target);
          return { status: 200, results: { replayed }, applied: lsn() };
        },
      );
      host.add(
        'POST',
        '/workbench/download-approvals/notifications/:deliveryId/receipt',
        (params, ctx) => {
          checkQueryKeys(ctx.url, NO_QUERY_KEYS);
          if (downloadApproval === undefined) {
            throw new NovaError(
              'E_VIEW_BAD_INPUT',
              'download approvals are not configured on this node',
            );
          }
          const recordReceipt = downloadApproval.notifications?.receipt;
          if (recordReceipt === undefined) {
            throw new NovaError(
              'E_VIEW_BAD_INPUT',
              'download approval notification receipts are not accepted on this node',
            );
          }
          const deliveryId = params.deliveryId!;
          if (!isWorkbenchDownloadApprovalNotificationDeliveryId(deliveryId)) {
            throw new NovaError(
              'E_VIEW_BAD_INPUT',
              'deliveryId must be a valid download approval notification delivery identifier',
            );
          }
          const headers = ctx.headers;
          const outcome = recordReceipt(
            deliveryId,
            {
              timestamp: headerValue(
                headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_TIMESTAMP_HEADER],
              ),
              signature: headerValue(
                headers[WORKBENCH_DOWNLOAD_APPROVAL_NOTIFICATION_RECEIPT_SIGNATURE_HEADER],
              ),
            },
            ctx.body,
          );
          return {
            status: outcome.duplicate ? 200 : 201,
            results: { receipt: outcome.receipt, duplicate: outcome.duplicate },
            applied: lsn(),
          };
        },
      );
      host.add('POST', '/workbench/download-approvals/notifications/rotate-secret', (_params, ctx) => {
        checkQueryKeys(ctx.url, DOWNLOAD_APPROVAL_NOTIFICATION_TARGET_QUERY_KEYS);
        const notifications = downloadApprovalNotifications(
          ctx,
          'rotating download approval notification secrets',
        );
        const target = notificationTargetQuery(ctx);
        if (target === null) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'query.target is required to rotate a notification secret',
          );
        }
        const rotateSecret = notifications.rotateSecret;
        if (rotateSecret === undefined) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'download approval notification secrets are not rotatable on this node',
          );
        }
        const rotated = rotateSecret(target, ctx.body, ctx.principal);
        if (rotated === null) {
          throw new NovaError(
            'E_VIEW_NOT_FOUND',
            `download approval notification target ${target} is not configured`,
            { target },
          );
        }
        return { status: 200, results: rotated, applied: lsn() };
      });
      host.add('POST', '/workbench/download-approvals/notifications/purge', (_params, ctx) => {
        checkQueryKeys(ctx.url, DOWNLOAD_APPROVAL_NOTIFICATION_TARGET_QUERY_KEYS);
        const notifications = downloadApprovalNotifications(
          ctx,
          'purging download approval notifications',
        );
        const target = notificationTargetQuery(ctx);
        const removed = notifications.purge(target);
        return { status: 200, results: { removed }, applied: lsn() };
      });
      host.add('GET', '/workbench/download-approvals/decisions', (_params, ctx) => {
        checkQueryKeys(ctx.url, DOWNLOAD_APPROVAL_LEDGER_QUERY_KEYS);
        if (downloadApproval === undefined) {
          return { status: 200, results: null, applied: lsn() };
        }
        requireRoles(ctx.headers, downloadApproval.readRoles, 'reading download approvals');
        const query = parseWorkbenchDownloadApprovalLedgerQuery({
          action: ctx.url.searchParams.get('action'),
          actor: ctx.url.searchParams.get('actor'),
          kind: ctx.url.searchParams.get('kind'),
          approvalId: ctx.url.searchParams.get('approvalId'),
          limit: ctx.url.searchParams.get('limit'),
          before: ctx.url.searchParams.get('before'),
        });
        return {
          status: 200,
          results: filterWorkbenchDownloadApprovalLedger(
            buildWorkbenchDownloadApprovalLedger(downloadApproval.list()),
            query,
          ),
          applied: lsn(),
        };
      });
      host.add('GET', '/workbench/download-approvals/decisions/export', (_params, ctx) => {
        checkQueryKeys(ctx.url, DOWNLOAD_APPROVAL_LEDGER_EXPORT_QUERY_KEYS);
        if (downloadApproval === undefined) {
          return { status: 200, results: null, applied: lsn() };
        }
        requireRoles(ctx.headers, downloadApproval.readRoles, 'reading download approvals');
        const filters = parseWorkbenchDownloadApprovalLedgerFilters({
          action: ctx.url.searchParams.get('action'),
          actor: ctx.url.searchParams.get('actor'),
          kind: ctx.url.searchParams.get('kind'),
          approvalId: ctx.url.searchParams.get('approvalId'),
        });
        const pending = guardDownload('download-approval-export', ctx);
        if (pending !== null) return pending;
        const exportedAt = Date.now();
        const entries = selectWorkbenchDownloadApprovalLedger(
          buildWorkbenchDownloadApprovalLedger(downloadApproval.list()),
          filters,
        );
        return {
          status: 200,
          results: null,
          applied: lsn(),
          raw: {
            status: 200,
            contentType: WORKBENCH_DOWNLOAD_APPROVAL_LEDGER_EXPORT_CONTENT_TYPE,
            headers: {
              'content-disposition': `attachment; filename="${workbenchDownloadApprovalLedgerExportFilename(exportedAt)}"`,
              'x-workbench-transport': 'http',
            },
            body: buildWorkbenchDownloadApprovalLedgerExport(entries, exportedAt),
          },
        };
      });
      const decideDownloadApproval = (
        approvalId: string,
        decision: WorkbenchDownloadApprovalDecision,
        ctx: WorkbenchHttpContext,
      ): WorkbenchHttpReply => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        if (downloadApproval === undefined) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'download approvals are not configured on this node',
          );
        }
        const approvalKind =
          downloadApproval.list().find((entry) => entry.approvalId === approvalId)?.kind ?? null;
        const policy =
          approvalKind === null
            ? null
            : workbenchDownloadApprovalPolicyFor(downloadApproval.policies, approvalKind);
        requireRoles(
          ctx.headers,
          policy === null ? downloadApproval.approverRoles : policy.approverRoles,
          'deciding download approvals',
        );
        const input = parseWorkbenchDownloadApprovalDecision(ctx.body, decision);
        const approval = downloadApproval.decide(approvalId, decision, input.reason, ctx.principal);
        return { status: 200, results: { approval }, applied: lsn() };
      };
      host.add('POST', '/workbench/download-approvals/:approvalId/approve', (params, ctx) =>
        decideDownloadApproval(params.approvalId!, 'approve', ctx),
      );
      host.add('POST', '/workbench/download-approvals/:approvalId/reject', (params, ctx) =>
        decideDownloadApproval(params.approvalId!, 'reject', ctx),
      );
      host.add('POST', '/workbench/download-approvals/:approvalId/withdraw', (params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        if (downloadApproval === undefined) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'download approvals are not configured on this node',
          );
        }
        const input = parseWorkbenchDownloadApprovalWithdrawal(ctx.body);
        const approval = downloadApproval.withdraw(params.approvalId!, input.reason, ctx.principal);
        return { status: 200, results: { approval }, applied: lsn() };
      });
      for (const pathname of UI_ASSET_PATHS) {
        host.addStaticAsset(pathname, () => {
          const asset = loadUiAsset(pathname)!;
          return { contentType: asset.contentType, body: asset.body, headers: UI_SECURITY_HEADERS };
        });
      }

      host.add('GET', '/workbench/capabilities', () => ({
        status: 200,
        results: workbench.capabilities(),
        applied: lsn(),
      }));

      const readOverview = options.overview;
      host.add('GET', '/workbench/overview', () => ({
        status: 200,
        results: readOverview === undefined ? null : summarizeWorkbenchOverview(readOverview()),
        applied: lsn(),
      }));
      const readClusterOverview = options.clusterOverview;
      host.add('GET', '/workbench/overview/cluster', async () => ({
        status: 200,
        results:
          readClusterOverview === undefined
            ? null
            : await readClusterOverview(),
        applied: lsn(),
      }));
      const readOverviewHistoryViews = options.overviewHistoryViews;
      const saveOverviewHistoryView = options.saveOverviewHistoryView;
      const removeOverviewHistoryView = options.removeOverviewHistoryView;
      const readOverviewHistoryViewAudit = options.overviewHistoryViewAudit;
      const historyViewRoles = options.overviewHistoryViewRoles ?? [];
      const requireHistoryViewName = (name: string): void => {
        if (!isWorkbenchOverviewHistoryViewName(name)) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'name must be a non-empty string of at most 64 printable characters without surrounding whitespace',
          );
        }
      };
      const requireHistoryViewRole = (
        ctx: WorkbenchHttpContext,
        owner: string,
        action: string,
      ): void => {
        if (historyViewRoles.length === 0) return;
        if (hasAllowedRole(ctx.headers ?? {}, historyViewRoles)) return;
        if (owner !== '' && owner === ctx.principal) return;
        throw new NovaError(
          'E_VIEW_FORBIDDEN',
          `${action} requires one of the roles: ${historyViewRoles.join(', ')}`,
        );
      };
      host.add('GET', '/workbench/overview/history/views', (_params, ctx) => {
        checkQueryKeys(ctx.url, new Set(['scope']));
        const scope = parseWorkbenchOverviewHistoryViewScope(ctx.url.searchParams.get('scope'));
        return {
          status: 200,
          results:
            readOverviewHistoryViews === undefined
              ? null
              : {
                  views: filterWorkbenchOverviewHistoryViews(
                    readOverviewHistoryViews(),
                    ctx.principal ?? '',
                    scope,
                  ),
                },
          applied: lsn(),
        };
      });
      host.add('GET', '/workbench/overview/history/views/audit', (_params, ctx) => {
        checkQueryKeys(ctx.url, new Set(['limit', 'before']));
        const query = parseWorkbenchOverviewHistoryViewAuditQuery({
          limit: ctx.url.searchParams.get('limit'),
          before: ctx.url.searchParams.get('before'),
        });
        return {
          status: 200,
          results:
            readOverviewHistoryViewAudit === undefined ? null : readOverviewHistoryViewAudit(query),
          applied: lsn(),
        };
      });
      host.add('PUT', '/workbench/overview/history/views/:name', (params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        if (saveOverviewHistoryView === undefined) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'overview history views are not writable on this node',
          );
        }
        const name = params.name!;
        requireHistoryViewName(name);
        const save = parseWorkbenchOverviewHistoryViewSave(ctx.body);
        const existing = readOverviewHistoryViews?.().find((view) => view.name === name);
        const targetVisibility =
          save.visibility ?? (existing === undefined ? 'shared' : existing.visibility);
        if (targetVisibility === 'shared') {
          requireHistoryViewRole(
            ctx,
            existing === undefined ? '' : existing.owner,
            'saving shared overview history views',
          );
        }
        return {
          status: 200,
          results: { view: saveOverviewHistoryView(name, ctx.body, ctx.principal ?? '') },
          applied: lsn(),
        };
      });
      host.add('DELETE', '/workbench/overview/history/views/:name', (params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        if (removeOverviewHistoryView === undefined) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'overview history views are not writable on this node',
          );
        }
        const name = params.name!;
        requireHistoryViewName(name);
        const existing = readOverviewHistoryViews?.().find((view) => view.name === name);
        if (existing !== undefined) {
          if (existing.visibility === 'private') {
            if (existing.owner !== (ctx.principal ?? '')) {
              throw new NovaError('E_VIEW_FORBIDDEN', `overview history view ${name} is private`, {
                name,
              });
            }
          } else {
            requireHistoryViewRole(ctx, existing.owner, 'removing shared overview history views');
          }
        }
        if (!removeOverviewHistoryView(name, ctx.principal ?? '')) {
          throw new NovaError('E_VIEW_NOT_FOUND', `overview history view ${name} does not exist`, {
            name,
          });
        }
        return { status: 200, results: { removed: true, name }, applied: lsn() };
      });
      const parseHistoryQuery = (url: URL): WorkbenchOverviewHistoryQuery => {
        checkQueryKeys(
          url,
          new Set(['limit', 'since', 'until', 'step', 'aggregate', 'quantiles', 'before']),
        );
        const limit = parseBoundedInt(
          url,
          'limit',
          DEFAULT_WORKBENCH_OVERVIEW_HISTORY_LIMIT,
          1,
          MAX_WORKBENCH_OVERVIEW_HISTORY_LIMIT,
        );
        const since = parseOptionalEpoch(url, 'since');
        const until = parseOptionalEpoch(url, 'until');
        const before = parseOptionalEpoch(url, 'before');
        const step =
          url.searchParams.get('step') === null
            ? null
            : parseBoundedInt(
                url,
                'step',
                MIN_WORKBENCH_OVERVIEW_HISTORY_STEP_MS,
                MIN_WORKBENCH_OVERVIEW_HISTORY_STEP_MS,
                MAX_WORKBENCH_OVERVIEW_HISTORY_STEP_MS,
              );
        const rawAggregate = url.searchParams.get('aggregate');
        if (
          rawAggregate !== null &&
          !(WORKBENCH_OVERVIEW_HISTORY_AGGREGATES as readonly string[]).includes(rawAggregate)
        ) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            `aggregate must be one of ${WORKBENCH_OVERVIEW_HISTORY_AGGREGATES.join(', ')}`,
          );
        }
        const aggregate: WorkbenchOverviewHistoryAggregate =
          rawAggregate === null ? 'last' : (rawAggregate as WorkbenchOverviewHistoryAggregate);
        const rawQuantiles = url.searchParams.get('quantiles');
        if (
          rawQuantiles !== null &&
          !(WORKBENCH_OVERVIEW_HISTORY_QUANTILE_MODES as readonly string[]).includes(rawQuantiles)
        ) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            `quantiles must be one of ${WORKBENCH_OVERVIEW_HISTORY_QUANTILE_MODES.join(', ')}`,
          );
        }
        const quantiles: WorkbenchOverviewHistoryQuantileMode =
          rawQuantiles === null
            ? 'exact'
            : (rawQuantiles as WorkbenchOverviewHistoryQuantileMode);
        if (since !== null && until !== null && since > until) {
          throw new NovaError('E_VIEW_BAD_INPUT', 'since must not be greater than until');
        }
        return { limit, since, until, step, aggregate, quantiles, before };
      };
      const readClusterHistory = options.clusterHistory;
      host.add('GET', '/workbench/overview/history/cluster', async (_params, ctx) => {
        const query = parseHistoryQuery(ctx.url);
        return {
          status: 200,
          results:
            readClusterHistory === undefined ? null : await readClusterHistory(query),
          applied: lsn(),
        };
      });
      const readOverviewHistory = options.overviewHistory;
      host.add('GET', '/workbench/overview/history', (_params, ctx) => {
        const query = parseHistoryQuery(ctx.url);
        return {
          status: 200,
          results: readOverviewHistory === undefined ? null : readOverviewHistory(query),
          applied: lsn(),
        };
      });
      const exportOverviewHistory = options.overviewHistoryExport;
      host.add('GET', '/workbench/overview/history/export', (_params, ctx) => {
        checkQueryKeys(ctx.url, new Set(['since', 'until']));
        const range = parseWorkbenchOverviewHistoryExportRange(ctx.url);
        if (exportOverviewHistory === undefined) {
          return { status: 200, results: null, applied: lsn() };
        }
        const pending = guardDownload('overview-history-export', ctx);
        if (pending !== null) return pending;
        const exportedAt = Date.now();
        return {
          status: 200,
          results: null,
          applied: lsn(),
          raw: {
            status: 200,
            contentType: WORKBENCH_OVERVIEW_HISTORY_EXPORT_CONTENT_TYPE,
            headers: {
              'content-disposition': `attachment; filename="${workbenchOverviewHistoryExportFilename(exportedAt)}"`,
              'x-workbench-transport': 'http',
            },
            body: exportOverviewHistory(range, exportedAt),
          },
        };
      });
      const readHistoryAudit = options.overviewHistoryAudit;
      host.add('GET', '/workbench/overview/history/audit', (_params, ctx) => {
        checkQueryKeys(ctx.url, new Set(['limit', 'before']));
        const query = parseWorkbenchOverviewHistoryAuditQuery({
          limit: ctx.url.searchParams.get('limit'),
          before: ctx.url.searchParams.get('before'),
        });
        return {
          status: 200,
          results: readHistoryAudit === undefined ? null : readHistoryAudit(query),
          applied: lsn(),
        };
      });
      const retainOverviewHistory = options.overviewHistoryRetain;
      const previewOverviewHistory = options.overviewHistoryPreview;
      const recordHistoryAudit = options.recordOverviewHistoryAudit;
      host.add('DELETE', '/workbench/overview/history', (_params, ctx) => {
        checkQueryKeys(ctx.url, new Set(['since', 'until', 'dryRun']));
        requireRoles(
          ctx.headers,
          options.overviewHistoryRetainRoles ?? [],
          'deleting overview history samples',
        );
        const range = parseWorkbenchOverviewHistoryDeleteRange(ctx.url);
        const dryRun = parseWorkbenchOverviewHistoryDryRun(ctx.url);
        const retentionHook = dryRun ? previewOverviewHistory : retainOverviewHistory;
        if (retentionHook === undefined) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'overview history is not removable on this node',
          );
        }
        const removed = retentionHook(range);
        const audit =
          recordHistoryAudit === undefined
            ? undefined
            : recordHistoryAudit(
                {
                  action: dryRun ? 'history.previewed' : 'history.deleted',
                  actor: ctx.principal ?? '',
                  range,
                  removed,
                },
                Date.now(),
              );
        return {
          status: 200,
          results: { removed, range, dryRun, ...(audit === undefined ? {} : { audit }) },
          applied: lsn(),
        };
      });

      const readOverviewAlertRules = options.overviewAlertRules;
      const evaluateOverviewAlerts = options.evaluateOverviewAlerts;
      const alertReadRoles = options.overviewAlertReadRoles ?? [];
      const requireAlertRead = (headers: IncomingMessage['headers']): void => {
        requireRoles(headers, alertReadRoles, 'reading overview alert state');
      };
      host.add('GET', '/workbench/overview/alerts', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        requireAlertRead(ctx.headers);
        const source = options.overview;
        const results =
          evaluateOverviewAlerts !== undefined
            ? evaluateOverviewAlerts()
            : source === undefined || readOverviewAlertRules === undefined
              ? null
              : evaluateWorkbenchOverviewAlerts(
                  readOverviewAlertRules(),
                  summarizeWorkbenchOverview(source()),
                  Date.now(),
                );
        return { status: 200, results, applied: lsn() };
      });
      host.add('PUT', '/workbench/overview/alerts', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        const saveOverviewAlertRules = options.saveOverviewAlertRules;
        if (saveOverviewAlertRules === undefined) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'overview alert rules are not writable on this node',
          );
        }
        const rules = parseWorkbenchOverviewAlertRules(ctx.body);
        saveOverviewAlertRules(rules);
        return { status: 200, results: { rules, count: rules.length }, applied: lsn() };
      });

      const readOverviewAlertSilences = options.overviewAlertSilences;
      host.add('GET', '/workbench/overview/alerts/silences', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        requireAlertRead(ctx.headers);
        const silences =
          readOverviewAlertSilences === undefined
            ? null
            : readOverviewAlertSilences(Date.now());
        return {
          status: 200,
          results: silences === null ? null : { silences, count: silences.length },
          applied: lsn(),
        };
      });
      const silenceRoles = options.overviewAlertSilenceRoles ?? [];
      const silenceOwnerActions = options.overviewAlertSilenceOwnerActions === true;
      const authorizeSilenceMutation = (
        ctx: WorkbenchHttpContext,
        target: WorkbenchOverviewAlertSilence | null,
      ): void => {
        const principal = ctx.principal ?? '';
        const ownerAllowed =
          silenceOwnerActions &&
          target !== null &&
          isWorkbenchOverviewAlertSilenceOwnedBy(target, principal);
        if (!ownerAllowed) requireSilenceRole(ctx.headers, silenceRoles);
      };
      host.add('POST', '/workbench/overview/alerts/silences', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        requireSilenceRole(ctx.headers, silenceRoles);
        const addSilence = options.addOverviewAlertSilence;
        if (addSilence === undefined) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'overview alert silences are not writable on this node',
          );
        }
        const now = Date.now();
        const actor = ctx.principal ?? '';
        const silence = parseWorkbenchOverviewAlertSilence(ctx.body, now, actor);
        const silences = addSilence(silence, now, actor);
        return {
          status: 201,
          results: { silence, silences, count: silences.length },
          applied: lsn(),
        };
      });
      host.add('PATCH', '/workbench/overview/alerts/silences/:silenceId', (params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        const updateSilence = options.updateOverviewAlertSilence;
        if (updateSilence === undefined || readOverviewAlertSilences === undefined) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'overview alert silences are not writable on this node',
          );
        }
        const silenceId = params.silenceId!;
        if (!isWorkbenchOverviewAlertSilenceId(silenceId)) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'silenceId must be a valid silence identifier',
          );
        }
        const now = Date.now();
        const existing =
          readOverviewAlertSilences(now).find((silence) => silence.id === silenceId) ?? null;
        authorizeSilenceMutation(ctx, existing);
        if (existing === null) {
          throw new NovaError('E_VIEW_NOT_FOUND', `silence ${silenceId} is not configured`, {
            silenceId,
          });
        }
        const updated = parseWorkbenchOverviewAlertSilenceUpdate(ctx.body, existing);
        const stored = updateSilence(updated, now, ctx.principal ?? '');
        if (stored === null) {
          throw new NovaError('E_VIEW_NOT_FOUND', `silence ${silenceId} is not configured`, {
            silenceId,
          });
        }
        const silences = readOverviewAlertSilences(now);
        return {
          status: 200,
          results: { silence: stored, silences, count: silences.length },
          applied: lsn(),
        };
      });
      host.add('DELETE', '/workbench/overview/alerts/silences/:silenceId', (params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        const removeSilence = options.removeOverviewAlertSilence;
        if (removeSilence === undefined) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'overview alert silences are not writable on this node',
          );
        }
        const silenceId = params.silenceId!;
        if (!isWorkbenchOverviewAlertSilenceId(silenceId)) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'silenceId must be a valid silence identifier',
          );
        }
        const now = Date.now();
        const listed =
          readOverviewAlertSilences === undefined ? null : readOverviewAlertSilences(now);
        const target = listed === null
          ? null
          : listed.find((silence) => silence.id === silenceId) ?? null;
        authorizeSilenceMutation(ctx, target);
        if (!removeSilence(silenceId, now, ctx.principal ?? '')) {
          throw new NovaError('E_VIEW_NOT_FOUND', `silence ${silenceId} is not configured`, {
            silenceId,
          });
        }
        return { status: 200, results: { removed: true, silenceId }, applied: lsn() };
      });
      const readOverviewAlertManagement = options.overviewAlertManagement;
      host.add('GET', '/workbench/overview/alerts/receivers', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        requireAlertRead(ctx.headers);
        return {
          status: 200,
          results: readOverviewAlertManagement === undefined ? null : readOverviewAlertManagement(),
          applied: lsn(),
        };
      });
      const receiverRoles = options.overviewAlertReceiverRoles ?? [];
      const createOverviewAlertReceiver = options.createOverviewAlertReceiver;
      host.add('POST', '/workbench/overview/alerts/receivers', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        requireRoles(ctx.headers, receiverRoles, 'changing overview alert receivers');
        if (createOverviewAlertReceiver === undefined) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'overview alert receivers are not writable on this node',
          );
        }
        return {
          status: 201,
          results: createOverviewAlertReceiver(ctx.body, ctx.principal),
          applied: lsn(),
        };
      });
      const replaceOverviewAlertReceiver = options.replaceOverviewAlertReceiver;
      host.add('PUT', '/workbench/overview/alerts/receivers/:name', (params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        requireRoles(ctx.headers, receiverRoles, 'changing overview alert receivers');
        if (replaceOverviewAlertReceiver === undefined) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'overview alert receivers are not writable on this node',
          );
        }
        const name = params.name!;
        if (!isWorkbenchOverviewAlertReceiverName(name)) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'name must be a lowercase receiver name of at most 32 characters',
          );
        }
        const replaced = replaceOverviewAlertReceiver(name, ctx.body, ctx.principal);
        if (replaced === null) {
          throw new NovaError('E_VIEW_NOT_FOUND', `alert receiver ${name} is not configured`, {
            name,
          });
        }
        return { status: 200, results: replaced, applied: lsn() };
      });
      const removeOverviewAlertReceiver = options.removeOverviewAlertReceiver;
      host.add('DELETE', '/workbench/overview/alerts/receivers/:name', (params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        requireRoles(ctx.headers, receiverRoles, 'changing overview alert receivers');
        if (removeOverviewAlertReceiver === undefined) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'overview alert receivers are not writable on this node',
          );
        }
        const name = params.name!;
        if (!isWorkbenchOverviewAlertReceiverName(name)) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'name must be a lowercase receiver name of at most 32 characters',
          );
        }
        const management = removeOverviewAlertReceiver(name, ctx.principal);
        if (management === null) {
          throw new NovaError('E_VIEW_NOT_FOUND', `alert receiver ${name} is not configured`, {
            name,
          });
        }
        return {
          status: 200,
          results: { removed: true, name, management },
          applied: lsn(),
        };
      });
      const rotateOverviewAlertReceiverSecret = options.rotateOverviewAlertReceiverSecret;
      host.add(
        'POST',
        '/workbench/overview/alerts/receivers/:name/rotate-secret',
        (params, ctx) => {
          checkQueryKeys(ctx.url, NO_QUERY_KEYS);
          requireRoles(ctx.headers, receiverRoles, 'changing overview alert receivers');
          if (rotateOverviewAlertReceiverSecret === undefined) {
            throw new NovaError(
              'E_VIEW_BAD_INPUT',
              'overview alert receivers are not writable on this node',
            );
          }
          const name = params.name!;
          if (!isWorkbenchOverviewAlertReceiverName(name)) {
            throw new NovaError(
              'E_VIEW_BAD_INPUT',
              'name must be a lowercase receiver name of at most 32 characters',
            );
          }
          const rotated = rotateOverviewAlertReceiverSecret(name, ctx.body, ctx.principal);
          if (rotated === null) {
            throw new NovaError('E_VIEW_NOT_FOUND', `alert receiver ${name} is not configured`, {
              name,
            });
          }
          return { status: 200, results: rotated, applied: lsn() };
        },
      );
      const readOverviewAlertAudit = options.overviewAlertAudit;
      host.add('GET', '/workbench/overview/alerts/audit', (_params, ctx) => {
        checkQueryKeys(
          ctx.url,
          new Set(['limit', 'before', 'action', 'receiver', 'silenceId', 'actor', 'since', 'until']),
        );
        requireAlertRead(ctx.headers);
        const query = parseWorkbenchOverviewAlertAuditQuery({
          limit: ctx.url.searchParams.get('limit'),
          before: ctx.url.searchParams.get('before'),
          action: ctx.url.searchParams.get('action'),
          receiver: ctx.url.searchParams.get('receiver'),
          silenceId: ctx.url.searchParams.get('silenceId'),
          actor: ctx.url.searchParams.get('actor'),
          since: ctx.url.searchParams.get('since'),
          until: ctx.url.searchParams.get('until'),
        });
        const page =
          readOverviewAlertAudit === undefined ? null : readOverviewAlertAudit(query);
        return {
          status: 200,
          results: page,
          applied: lsn(),
        };
      });
      const readOverviewAlertAuditSink = options.overviewAlertAuditSink;
      host.add('GET', '/workbench/overview/alerts/audit/sink', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        requireAlertRead(ctx.headers);
        return {
          status: 200,
          results:
            readOverviewAlertAuditSink === undefined ? null : readOverviewAlertAuditSink(),
          applied: lsn(),
        };
      });
      const readOverviewAlertDeliveries = options.overviewAlertDeliveries;
      host.add('GET', '/workbench/overview/alerts/outbox', (_params, ctx) => {
        checkQueryKeys(ctx.url, new Set(['state']));
        requireAlertRead(ctx.headers);
        const rawState = ctx.url.searchParams.get('state');
        let state: WorkbenchOverviewAlertOutboxFilter = 'all';
        if (rawState !== null) {
          if (!OVERVIEW_ALERT_OUTBOX_FILTERS.has(rawState)) {
            throw new NovaError(
              'E_VIEW_BAD_INPUT',
              `state must be one of ${[...OVERVIEW_ALERT_OUTBOX_FILTERS].join(', ')}`,
            );
          }
          state = rawState as WorkbenchOverviewAlertOutboxFilter;
        }
        return {
          status: 200,
          results:
            readOverviewAlertDeliveries === undefined
              ? null
              : readOverviewAlertDeliveries(state),
          applied: lsn(),
        };
      });
      host.add(
        'POST',
        '/workbench/overview/alerts/outbox/:deliveryId/replay',
        (params, ctx) => {
          checkQueryKeys(ctx.url, NO_QUERY_KEYS);
          requireAlertRead(ctx.headers);
          const replayDelivery = options.replayOverviewAlertDelivery;
          if (replayDelivery === undefined) {
            throw new NovaError(
              'E_VIEW_BAD_INPUT',
              'overview alert notifications are not configured on this node',
            );
          }
          const deliveryId = params.deliveryId!;
          if (!OVERVIEW_ALERT_DELIVERY_ID_PATTERN.test(deliveryId)) {
            throw new NovaError(
              'E_VIEW_BAD_INPUT',
              'deliveryId must be a valid alert delivery identifier',
            );
          }
          const entry = replayDelivery(deliveryId, ctx.principal);
          if (entry === null) {
            throw new NovaError('E_VIEW_NOT_FOUND', `alert delivery ${deliveryId} does not exist`, {
              deliveryId,
            });
          }
          return { status: 200, results: { entry }, applied: lsn() };
        },
      );

      const recordOverviewAlertReceipt = options.recordOverviewAlertReceipt;
      host.add('POST', '/workbench/overview/alerts/receipts', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        if (recordOverviewAlertReceipt === undefined) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'overview alert receipts are not accepted on this node',
          );
        }
        const headers = ctx.headers ?? {};
        const result = recordOverviewAlertReceipt(
          {
            timestamp: headerValue(headers[WORKBENCH_OVERVIEW_ALERT_RECEIPT_TIMESTAMP_HEADER]),
            signature: headerValue(headers[WORKBENCH_OVERVIEW_ALERT_RECEIPT_SIGNATURE_HEADER]),
          },
          ctx.body,
          Date.now(),
        );
        return { status: result.duplicate ? 200 : 201, results: result, applied: lsn() };
      });
      const readOverviewAlertReceipts = options.overviewAlertReceipts;
      host.add('GET', '/workbench/overview/alerts/receipts', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        requireAlertRead(ctx.headers);
        return {
          status: 200,
          results: readOverviewAlertReceipts === undefined ? null : readOverviewAlertReceipts(),
          applied: lsn(),
        };
      });

      const readExtensionObservation = (): WorkbenchExtensionObservation | null =>
        options.extensionObservation === undefined ? null : options.extensionObservation();
      const extensionReplay = new ExtensionObservationReplayLog();
      const alarmReplay = new ExtensionAlarmReplayLog();
      const replayStore = new ExtensionReplayStore(
        join(options.dataDir, EXTENSION_REPLAY_STORE_FILENAME),
      );
      const restoredReplay = replayStore.load();
      if (restoredReplay !== null) {
        alarmReplay.restore(restoredReplay.alarms);
        extensionReplay.restore(restoredReplay.observations);
      }
      const persistReplay = (): void => {
        replayStore.save({
          alarms: alarmReplay.exportState(),
          observations: extensionReplay.exportState(),
        });
      };
      const extensionLimit = (url: URL): number =>
        parseBoundedInt(url, 'limit', DEFAULT_EXTENSION_OBSERVATION_LIMIT, 1, MAX_EXTENSION_OBSERVATION_LIMIT);
      const extensionTimeWindow = (url: URL): WorkbenchExtensionTimeWindow | undefined => {
        const since = parseOptionalEpoch(url, 'since');
        const until = parseOptionalEpoch(url, 'until');
        if (since === null && until === null) return undefined;
        if (since !== null && until !== null && since > until) {
          throw new NovaError('E_VIEW_BAD_INPUT', 'since must not be after until');
        }
        return { since, until };
      };
      const extensionAlarmActivityFilter = (
        url: URL,
      ): WorkbenchExtensionAlarmActivityFilter => {
        const activity = url.searchParams.get('activity');
        if (
          activity !== null &&
          !(WORKBENCH_EXTENSION_ALARM_ACTIVITY_ACTIONS as readonly string[]).includes(activity)
        ) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            `activity must be one of ${WORKBENCH_EXTENSION_ALARM_ACTIVITY_ACTIONS.join(', ')}`,
          );
        }
        const kind = url.searchParams.get('kind');
        if (
          kind !== null &&
          !(WORKBENCH_EXTENSION_ALARM_ACTIVITY_KINDS as readonly string[]).includes(kind)
        ) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            `kind must be one of ${WORKBENCH_EXTENSION_ALARM_ACTIVITY_KINDS.join(', ')}`,
          );
        }
        const single = (name: string): string | undefined => {
          const raw = url.searchParams.get(name);
          if (raw === null) return undefined;
          if (raw.length === 0) {
            throw new NovaError('E_VIEW_BAD_INPUT', `${name} must be a non-empty string`);
          }
          return raw;
        };
        const slotId = single('slotId');
        const approvalId = single('approvalId');
        const actor = single('actor');
        const timeWindow = extensionTimeWindow(url);
        return {
          ...(activity === null ? {} : { activity }),
          ...(kind === null ? {} : { kind }),
          ...(slotId === undefined ? {} : { slotId }),
          ...(approvalId === undefined ? {} : { approvalId }),
          ...(actor === undefined ? {} : { actor }),
          ...(timeWindow === undefined ? {} : { window: timeWindow }),
        };
      };

      const readAwsConnectorPlane = (): WorkbenchAwsConnectorPlaneObservation | null =>
        options.awsConnectorPlane === undefined ? null : options.awsConnectorPlane();
      const emptyAwsAudit: WorkbenchAwsPushApprovalAuditObservation = Object.freeze({
        entries: 0,
        head: null,
        anchor: null,
        valid: true,
      });
      const emptyAwsConnectorAudit: WorkbenchAwsConnectorAuditObservation = Object.freeze({
        entries: 0,
        head: null,
        anchor: null,
        valid: true,
      });

      host.add('GET', '/workbench/aws/connectors', (_params, ctx) => {
        parseWorkbenchAwsConnectorListQuery(ctx.url);
        const plane = readAwsConnectorPlane();
        return {
          status: 200,
          results: {
            available: plane !== null,
            connectors: plane === null ? [] : [...plane.connectors],
            audit: plane === null ? emptyAwsAudit : plane.audit,
            connectorAudit: plane === null ? emptyAwsConnectorAudit : plane.connectorAudit,
          },
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/aws/connector-audit', (_params, ctx) => {
        const query = parseWorkbenchAwsConnectorAuditQuery(ctx.url);
        const plane = readAwsConnectorPlane();
        const page =
          plane === null
            ? { entries: [], matched: 0, nextAfter: null }
            : filterWorkbenchAwsConnectorAudit(plane.connectorEntries, query);
        return {
          status: 200,
          results: {
            available: plane !== null,
            entries: page.entries,
            matched: page.matched,
            nextAfter: page.nextAfter,
          },
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/aws/push-approvals', (_params, ctx) => {
        const query = parseWorkbenchAwsPushApprovalQuery(ctx.url);
        const plane = readAwsConnectorPlane();
        const approvals = plane === null ? [] : plane.approvals;
        return {
          status: 200,
          results: {
            available: plane !== null,
            approvals: filterWorkbenchAwsPushApprovals(approvals, query),
            counts: summarizeWorkbenchAwsPushApprovals(approvals, query.connectorId),
          },
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/aws/connectors/stream', (_params, ctx) => {
        checkQueryKeys(ctx.url, new Set(['intervalMs', 'timeoutMs', 'maxEvents', 'heartbeatMs']));
        const intervalMs = parseBoundedInt(
          ctx.url,
          'intervalMs',
          DEFAULT_EXTENSION_STREAM_INTERVAL_MS,
          MIN_EXTENSION_STREAM_INTERVAL_MS,
          MAX_EXTENSION_STREAM_INTERVAL_MS,
        );
        const timeoutMs = parseBoundedInt(
          ctx.url,
          'timeoutMs',
          DEFAULT_EXTENSION_STREAM_TIMEOUT_MS,
          MIN_EXTENSION_STREAM_TIMEOUT_MS,
          MAX_EXTENSION_STREAM_TIMEOUT_MS,
        );
        const maxEvents = parseBoundedInt(
          ctx.url,
          'maxEvents',
          DEFAULT_EXTENSION_STREAM_MAX_EVENTS,
          1,
          MAX_EXTENSION_STREAM_MAX_EVENTS,
        );
        const heartbeatMs = parseBoundedInt(
          ctx.url,
          'heartbeatMs',
          DEFAULT_EXTENSION_STREAM_HEARTBEAT_MS,
          MIN_EXTENSION_STREAM_HEARTBEAT_MS,
          MAX_EXTENSION_STREAM_HEARTBEAT_MS,
        );
        const lastEventId = headerValue(ctx.headers['last-event-id']);
        if (lastEventId !== undefined && !isWorkbenchAwsStreamEventId(lastEventId)) {
          throw new NovaError(
            'E_RESUME_UNAVAILABLE',
            `resume marker ${JSON.stringify(lastEventId)} is not a valid AWS connector stream digest`,
            { lastEventId },
          );
        }
        if (options.awsConnectorPlane === undefined) {
          throw new NovaError(
            'E_VIEW_BACKEND_UNAVAILABLE',
            'AWS connector observation is not configured on this node',
          );
        }
        const source = options.awsConnectorPlane;
        return {
          status: 200,
          applied: lsn(),
          results: null,
          stream: (res: WorkbenchStreamResponse) => {
            res.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-store',
              'x-workbench-transport': 'sse',
              'x-accel-buffering': 'no',
            });
            res.flushHeaders?.();
            let closed = false;
            let emitted = 0;
            let lastWriteAt = Date.now();
            let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
            let pollTimer: ReturnType<typeof setTimeout> | null = null;
            let detachSignals: (() => void) | null = null;
            const clearPoll = (): void => {
              if (pollTimer !== null) {
                clearTimeout(pollTimer);
                pollTimer = null;
              }
            };
            const clearTimers = (): void => {
              if (heartbeatTimer !== null) {
                clearTimeout(heartbeatTimer);
                heartbeatTimer = null;
              }
              clearPoll();
            };
            const detachSignalSource = (): void => {
              const detach = detachSignals;
              detachSignals = null;
              if (detach === null) return;
              try {
                detach();
              } catch {
                // Detaching a host subscription must never disturb stream shutdown.
              }
            };
            const writeFrame = (event: string, id: string | null, data: unknown): void => {
              lastWriteAt = Date.now();
              const idLine = id === null ? '' : `id: ${id}\n`;
              res.write(`${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
            };
            const finish = (reason: string): void => {
              if (closed) return;
              closed = true;
              clearTimers();
              detachSignalSource();
              writeFrame('closed', null, { reason });
              res.end();
            };
            res.on('close', () => {
              closed = true;
              clearTimers();
              detachSignalSource();
            });
            const scheduleHeartbeat = (): void => {
              heartbeatTimer = setTimeout(() => {
                if (Date.now() - lastWriteAt >= heartbeatMs) {
                  res.write(': heartbeat\n\n');
                  lastWriteAt = Date.now();
                }
                scheduleHeartbeat();
              }, heartbeatMs);
            };
            let initialDigest: string;
            try {
              initialDigest = workbenchAwsConnectorPlaneDigest(source());
            } catch {
              finish('source_error');
              return;
            }
            let digest = initialDigest;
            const journal = options.awsStreamJournal;
            if (lastEventId === undefined) {
              journal?.append('ready', digest);
              writeFrame('ready', digest, { digest });
              emitted += 1;
              if (emitted >= maxEvents) {
                finish('max_events');
                return;
              }
            } else {
              const replay = journal?.replayAfter(lastEventId) ?? null;
              if (replay === null || replay.kind !== 'replayed') {
                journal?.append('resync', digest);
                writeFrame('resync', digest, {
                  digest,
                  reason: replay === null ? 'journal_unavailable' : 'unknown_event',
                });
                emitted += 1;
                if (emitted >= maxEvents) {
                  finish('max_events');
                  return;
                }
              } else {
                for (const entry of replay.entries) {
                  writeFrame('replay', entry.digest, {
                    event: entry.event,
                    digest: entry.digest,
                    at: entry.at,
                  });
                  emitted += 1;
                  if (emitted >= maxEvents) {
                    finish('max_events');
                    return;
                  }
                }
                writeFrame('ready', digest, { digest, replayed: replay.entries.length });
                emitted += 1;
                if (emitted >= maxEvents) {
                  finish('max_events');
                  return;
                }
              }
            }
            scheduleHeartbeat();
            const deadline = Date.now() + timeoutMs;
            const refresh = (): void => {
              if (closed) return;
              let next: string;
              try {
                next = workbenchAwsConnectorPlaneDigest(source());
              } catch {
                finish('source_error');
                return;
              }
              if (next === digest) return;
              digest = next;
              journal?.append('change', next);
              writeFrame('change', next, { digest: next });
              emitted += 1;
              if (emitted >= maxEvents) finish('max_events');
            };
            const armPoll = (): void => {
              clearPoll();
              const remaining = deadline - Date.now();
              if (remaining <= 0) {
                finish('timeout');
                return;
              }
              pollTimer = setTimeout(() => {
                pollTimer = null;
                refresh();
                if (!closed) armPoll();
              }, Math.min(intervalMs, remaining));
            };
            const wake = (signal: WorkbenchAwsStreamSignal): void => {
              try {
                refresh();
                if (!closed) armPoll();
              } finally {
                signal.release();
              }
            };
            if (options.awsStreamSignals !== undefined) {
              try {
                detachSignals = options.awsStreamSignals.subscribe(wake);
              } catch {
                finish('source_error');
                return;
              }
            }
            armPoll();
          },
        };
      });

      const decideAwsPushApproval = async (
        approvalId: string,
        decision: WorkbenchAwsPushApprovalDecision,
        ctx: WorkbenchHttpContext,
      ): Promise<WorkbenchHttpReply> => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        requireRoles(
          ctx.headers,
          options.awsPushApprovalRoles ?? [],
          decision === 'approve' ? 'approving AWS push approvals' : 'rejecting AWS push approvals',
        );
        const control = options.awsPushApprovalControl;
        if (control === undefined) {
          throw new NovaError(
            'E_VIEW_BACKEND_UNAVAILABLE',
            'AWS push approval control is not configured on this node',
          );
        }
        const reason = parseWorkbenchAwsPushApprovalDecisionBody(ctx.body);
        const approval = await Promise.resolve(
          control[decision](approvalId, reason, ctx.principal),
        );
        return { status: 200, results: { approval }, applied: lsn() };
      };
      host.add('POST', '/workbench/aws/push-approvals/:approvalId/approve', (params, ctx) =>
        decideAwsPushApproval(params.approvalId!, 'approve', ctx),
      );
      host.add('POST', '/workbench/aws/push-approvals/:approvalId/reject', (params, ctx) =>
        decideAwsPushApproval(params.approvalId!, 'reject', ctx),
      );

      const readDvsConnectorPlane = (): WorkbenchDvsConnectorPlaneObservation | null =>
        options.dvsConnectorPlane === undefined ? null : options.dvsConnectorPlane();
      const emptyDvsAudit: WorkbenchDvsAuditObservation = Object.freeze({
        entries: 0,
        head: null,
        anchor: null,
        valid: true,
      });

      host.add('GET', '/workbench/dvs/connectors', (_params, ctx) => {
        parseWorkbenchDvsConnectorListQuery(ctx.url);
        const plane = readDvsConnectorPlane();
        return {
          status: 200,
          results: {
            available: plane !== null,
            connectors: plane === null ? [] : [...plane.connectors],
            connectorAudit: plane === null ? emptyDvsAudit : plane.connectorAudit,
            audit: plane === null ? emptyDvsAudit : plane.audit,
          },
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/dvs/connector-audit', (_params, ctx) => {
        const query = parseWorkbenchDvsConnectorAuditQuery(ctx.url);
        const plane = readDvsConnectorPlane();
        const page =
          plane === null
            ? { entries: [], matched: 0, nextAfter: null }
            : filterWorkbenchDvsConnectorAudit(plane.connectorEntries, query);
        return {
          status: 200,
          results: {
            available: plane !== null,
            entries: page.entries,
            matched: page.matched,
            nextAfter: page.nextAfter,
          },
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/dvs/pull-approvals', (_params, ctx) => {
        const query = parseWorkbenchDvsPullApprovalQuery(ctx.url);
        const plane = readDvsConnectorPlane();
        const approvals = plane === null ? [] : plane.approvals;
        return {
          status: 200,
          results: {
            available: plane !== null,
            approvals: filterWorkbenchDvsPullApprovals(approvals, query),
            counts: summarizeWorkbenchDvsPullApprovals(approvals, query),
          },
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/dvs/usage', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        const plane = readDvsConnectorPlane();
        return {
          status: 200,
          results: {
            available: plane !== null,
            usage: plane === null ? [] : plane.usage.slice(0, MAX_WORKBENCH_DVS_USAGE),
          },
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/dvs/decisions', (_params, ctx) => {
        const query = parseWorkbenchDvsDecisionQuery(ctx.url);
        const plane = readDvsConnectorPlane();
        const page =
          plane === null
            ? { decisions: [], matched: 0 }
            : filterWorkbenchDvsDecisions(plane.decisions, query);
        return {
          status: 200,
          results: {
            available: plane !== null,
            decisions: page.decisions,
            matched: page.matched,
          },
          applied: lsn(),
        };
      });

      const decideDvsPullApproval = async (
        approvalId: string,
        decision: WorkbenchDvsPullApprovalDecision,
        ctx: WorkbenchHttpContext,
      ): Promise<WorkbenchHttpReply> => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        requireRoles(
          ctx.headers,
          options.dvsPullApprovalRoles ?? [],
          decision === 'approve' ? 'approving DVS pull approvals' : 'rejecting DVS pull approvals',
        );
        const control = options.dvsPullApprovalControl;
        if (control === undefined) {
          throw new NovaError(
            'E_VIEW_BACKEND_UNAVAILABLE',
            'DVS pull approval control is not configured on this node',
          );
        }
        const reason = parseWorkbenchDvsPullApprovalDecisionBody(ctx.body);
        const approval = await Promise.resolve(
          control[decision](approvalId, reason, ctx.principal),
        );
        return { status: 200, results: { approval }, applied: lsn() };
      };
      host.add('POST', '/workbench/dvs/pull-approvals/:approvalId/approve', (params, ctx) =>
        decideDvsPullApproval(params.approvalId!, 'approve', ctx),
      );
      host.add('POST', '/workbench/dvs/pull-approvals/:approvalId/reject', (params, ctx) =>
        decideDvsPullApproval(params.approvalId!, 'reject', ctx),
      );

      const readGcpConnectorPlane = (): WorkbenchGcpConnectorPlaneObservation | null =>
        options.gcpConnectorPlane === undefined ? null : options.gcpConnectorPlane();
      const emptyGcpAudit: WorkbenchGcpAuditObservation = Object.freeze({
        entries: 0,
        head: null,
        anchor: null,
        valid: true,
      });

      host.add('GET', '/workbench/gcp/connectors', (_params, ctx) => {
        parseWorkbenchGcpConnectorListQuery(ctx.url);
        const plane = readGcpConnectorPlane();
        return {
          status: 200,
          results: {
            available: plane !== null,
            connectors: plane === null ? [] : [...plane.connectors],
            connectorAudit: plane === null ? emptyGcpAudit : plane.audit,
          },
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/gcp/connector-audit', (_params, ctx) => {
        const query = parseWorkbenchGcpConnectorAuditQuery(ctx.url);
        const plane = readGcpConnectorPlane();
        const page =
          plane === null
            ? { entries: [], matched: 0, nextAfter: null }
            : filterWorkbenchGcpConnectorAudit(plane.entries, query);
        return {
          status: 200,
          results: {
            available: plane !== null,
            entries: page.entries,
            matched: page.matched,
            nextAfter: page.nextAfter,
          },
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/gcp/credentials', (_params, ctx) => {
        parseWorkbenchGcpConnectorListQuery(ctx.url);
        const plane = readGcpConnectorPlane();
        return {
          status: 200,
          results: {
            available: plane !== null,
            credentials: plane === null ? null : plane.credentials,
            bindings: plane === null ? [] : [...plane.bindings],
          },
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/gcp/connector-health-history', (_params, ctx) => {
        const query = parseWorkbenchGcpHealthProbeQuery(ctx.url);
        const plane = readGcpConnectorPlane();
        const page =
          plane === null ? { probes: [], matched: 0 } : filterWorkbenchGcpHealthProbes(plane.probes, query);
        return {
          status: 200,
          results: {
            available: plane !== null,
            probes: page.probes,
            matched: page.matched,
          },
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/gcp/connectors/:id/health', async (params, ctx) => {
        parseWorkbenchGcpConnectorListQuery(ctx.url);
        const id = params.id!;
        if (!isWorkbenchGcpConnectorId(id)) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            'connector id must match the GCP connector id grammar',
          );
        }
        const probe = options.gcpConnectorHealthProbe;
        if (probe === undefined) {
          throw new NovaError(
            'E_VIEW_BACKEND_UNAVAILABLE',
            'GCP connector health probe is not configured on this node',
          );
        }
        const health = await probe(id);
        return {
          status: 200,
          results: {
            id,
            ok: health.ok,
            capabilities: [...health.capabilities],
            message: health.message,
          },
          applied: lsn(),
        };
      });

      const readAuditArchivePlane = (): WorkbenchAuditArchivePlaneObservation | null =>
        options.auditArchivePlane === undefined ? null : options.auditArchivePlane();

      host.add('GET', '/workbench/audit-archives', (_params, ctx) => {
        parseWorkbenchAuditArchiveQuery(ctx.url);
        const plane = readAuditArchivePlane();
        const archives = plane === null ? [] : [...plane.archives];
        const summary =
          plane === null
            ? { ok: false, verified: 0, invalid: 0 }
            : summarizeWorkbenchAuditArchives(archives);
        return {
          status: 200,
          results: {
            available: plane !== null,
            ok: summary.ok,
            verified: summary.verified,
            invalid: summary.invalid,
            archives,
          },
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/extensions', (_params, ctx) => {
        checkQueryKeys(ctx.url, new Set(['limit', 'since', 'until']));
        const limit = extensionLimit(ctx.url);
        const timeWindow = extensionTimeWindow(ctx.url);
        return {
          status: 200,
          results: extensionObservationOverview(readExtensionObservation(), limit, timeWindow),
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/extensions/histogram', (_params, ctx) => {
        checkQueryKeys(ctx.url, new Set(['bucketMs', 'since', 'until', 'slotId']));
        const bucketMs = parseBoundedInt(
          ctx.url,
          'bucketMs',
          DEFAULT_EXTENSION_HISTOGRAM_BUCKET_MS,
          MIN_EXTENSION_HISTOGRAM_BUCKET_MS,
          MAX_EXTENSION_HISTOGRAM_BUCKET_MS,
        );
        const timeWindow = extensionTimeWindow(ctx.url);
        const slotId = ctx.url.searchParams.get('slotId');
        if (slotId === '') {
          throw new NovaError('E_VIEW_BAD_INPUT', 'slotId must be a non-empty string');
        }
        return {
          status: 200,
          results: extensionObservationHistogram(readExtensionObservation(), {
            bucketMs,
            ...(timeWindow !== undefined && timeWindow.since !== null
              ? { since: timeWindow.since }
              : {}),
            ...(timeWindow !== undefined && timeWindow.until !== null
              ? { until: timeWindow.until }
              : {}),
            ...(slotId === null ? {} : { slotId }),
          }),
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/extensions/slots/:slotId', (params, ctx) => {
        checkQueryKeys(ctx.url, new Set(['limit']));
        const limit = extensionLimit(ctx.url);
        const observation = readExtensionObservation();
        const detail = extensionSlotDetail(observation, params.slotId!);
        if (detail.slot === null) {
          throw new NovaError('E_NOT_FOUND', `extension slot ${params.slotId!} is not observed`, {
            slotId: params.slotId!,
          });
        }
        return {
          status: 200,
          results: {
            available: observation !== null,
            slot: detail.slot,
            events: detail.events.slice(-limit),
            approvals: detail.approvals.slice(-limit),
            lease: detail.lease,
            rollout: detail.rollout,
            audits: detail.audits.slice(-limit),
          },
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/extensions/approvals', (_params, ctx) => {
        checkQueryKeys(ctx.url, new Set(['state', 'limit', 'since', 'until']));
        const limit = extensionLimit(ctx.url);
        const timeWindow = extensionTimeWindow(ctx.url);
        const state = ctx.url.searchParams.get('state');
        if (state !== null && !isWorkbenchExtensionApprovalState(state)) {
          throw new NovaError(
            'E_VIEW_BAD_INPUT',
            `state must be one of ${WORKBENCH_EXTENSION_APPROVAL_STATES.join(', ')}`,
          );
        }
        const observation = readExtensionObservation();
        return {
          status: 200,
          results: {
            available: observation !== null,
            approvals: sliceExtensionApprovals(observation, limit, state ?? undefined, timeWindow),
          },
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/extensions/events', (_params, ctx) => {
        checkQueryKeys(ctx.url, new Set(['limit', 'since', 'until']));
        const limit = extensionLimit(ctx.url);
        const timeWindow = extensionTimeWindow(ctx.url);
        const observation = readExtensionObservation();
        return {
          status: 200,
          results: {
            available: observation !== null,
            events: sliceExtensionEvents(observation, limit, timeWindow),
          },
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/extensions/audits', (_params, ctx) => {
        checkQueryKeys(ctx.url, new Set(['limit', 'slotId', 'since', 'until', 'before', 'after']));
        const limit = extensionLimit(ctx.url);
        const timeWindow = extensionTimeWindow(ctx.url);
        const slotId = ctx.url.searchParams.get('slotId');
        if (slotId === '') {
          throw new NovaError('E_VIEW_BAD_INPUT', 'slotId must be a non-empty string');
        }
        const before = parseOptionalCursor(ctx.url, 'before');
        const after = parseOptionalCursor(ctx.url, 'after');
        if (before !== null && after !== null && after >= before) {
          throw new NovaError('E_VIEW_BAD_INPUT', 'after must be less than before');
        }
        const observation = readExtensionObservation();
        const query: WorkbenchExtensionAuditPageQuery = {
          limit,
          ...(slotId === null ? {} : { slotId }),
          ...(timeWindow === undefined ? {} : { window: timeWindow }),
          ...(before === null ? {} : { before }),
          ...(after === null ? {} : { after }),
        };
        const page =
          observation === null || options.extensionAuditPage === undefined
            ? pageExtensionAudits(observation, query)
            : options.extensionAuditPage(query) ?? pageExtensionAudits(observation, query);
        return {
          status: 200,
          results: {
            available: observation !== null,
            audits: page.audits,
            page: {
              limit: page.limit,
              total: page.total,
              before: page.before,
              after: page.after,
              hasOlder: page.hasOlder,
              hasNewer: page.hasNewer,
              olderCursor: page.olderCursor,
              newerCursor: page.newerCursor,
            },
          },
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/extensions/alarm-activity', (_params, ctx) => {
        checkQueryKeys(
          ctx.url,
          new Set([
            'limit',
            'before',
            'after',
            'activity',
            'kind',
            'slotId',
            'approvalId',
            'actor',
            'since',
            'until',
          ]),
        );
        const limit = extensionLimit(ctx.url);
        const before = parseOptionalCursor(ctx.url, 'before');
        const after = parseOptionalCursor(ctx.url, 'after');
        if (before !== null && after !== null && after >= before) {
          throw new NovaError('E_VIEW_BAD_INPUT', 'after must be less than before');
        }
        const filter = extensionAlarmActivityFilter(ctx.url);
        const observation = readExtensionObservation();
        const query: WorkbenchExtensionAlarmActivityPageQuery = {
          limit,
          ...filter,
          ...(before === null ? {} : { before }),
          ...(after === null ? {} : { after }),
        };
        const page = pageExtensionAlarmActivity(observation, query);
        return {
          status: 200,
          results: {
            available: observation !== null,
            activity: page.activity,
            page: {
              limit: page.limit,
              total: page.total,
              before: page.before,
              after: page.after,
              hasOlder: page.hasOlder,
              hasNewer: page.hasNewer,
              olderCursor: page.olderCursor,
              newerCursor: page.newerCursor,
            },
          },
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/extensions/alarm-activity/export', (_params, ctx) => {
        checkQueryKeys(
          ctx.url,
          new Set(['format', 'activity', 'kind', 'slotId', 'approvalId', 'actor', 'since', 'until']),
        );
        const formatRaw = ctx.url.searchParams.get('format') ?? 'csv';
        if (formatRaw !== 'csv' && formatRaw !== 'ndjson') {
          throw new NovaError('E_VIEW_BAD_INPUT', 'format must be csv or ndjson');
        }
        const format: WorkbenchExtensionAlarmActivityExportFormat = formatRaw;
        const filter = extensionAlarmActivityFilter(ctx.url);
        const pending = guardDownload('alarm-activity-export', ctx);
        if (pending !== null) return pending;
        const observation = readExtensionObservation();
        const body = renderWorkbenchExtensionAlarmActivityExport(
          filterExtensionAlarmActivity(observation, filter),
          format,
        );
        return {
          status: 200,
          applied: lsn(),
          results: null,
          raw: {
            status: 200,
            contentType:
              format === 'csv'
                ? 'text/csv; charset=utf-8'
                : 'application/x-ndjson; charset=utf-8',
            headers: {
              'content-disposition': `attachment; filename="extension-alarm-activity.${format}"`,
              'x-workbench-transport': 'http',
            },
            body,
          },
        };
      });

      host.add('GET', '/workbench/extensions/stream', (_params, ctx) => {
        checkQueryKeys(
          ctx.url,
          new Set(['limit', 'intervalMs', 'timeoutMs', 'maxEvents', 'delta', 'heartbeatMs']),
        );
        const limit = extensionLimit(ctx.url);
        const intervalMs = parseBoundedInt(
          ctx.url,
          'intervalMs',
          DEFAULT_EXTENSION_STREAM_INTERVAL_MS,
          MIN_EXTENSION_STREAM_INTERVAL_MS,
          MAX_EXTENSION_STREAM_INTERVAL_MS,
        );
        const timeoutMs = parseBoundedInt(
          ctx.url,
          'timeoutMs',
          DEFAULT_EXTENSION_STREAM_TIMEOUT_MS,
          MIN_EXTENSION_STREAM_TIMEOUT_MS,
          MAX_EXTENSION_STREAM_TIMEOUT_MS,
        );
        const maxEvents = parseBoundedInt(
          ctx.url,
          'maxEvents',
          DEFAULT_EXTENSION_STREAM_MAX_EVENTS,
          1,
          MAX_EXTENSION_STREAM_MAX_EVENTS,
        );
        const heartbeatMs = parseBoundedInt(
          ctx.url,
          'heartbeatMs',
          DEFAULT_EXTENSION_STREAM_HEARTBEAT_MS,
          MIN_EXTENSION_STREAM_HEARTBEAT_MS,
          MAX_EXTENSION_STREAM_HEARTBEAT_MS,
        );
        const deltaRaw = ctx.url.searchParams.get('delta');
        if (deltaRaw !== null && deltaRaw !== 'true' && deltaRaw !== 'false') {
          throw new NovaError('E_VIEW_BAD_INPUT', "delta must be 'true' or 'false'");
        }
        const deltaEnabled = deltaRaw === 'true';
        const lastEventId = headerValue(ctx.headers['last-event-id']);
        let alarmResume: number | null = null;
        if (lastEventId !== undefined && !isExtensionObservationEventId(lastEventId)) {
          if (!isExtensionAlarmEventId(lastEventId)) {
            throw new NovaError(
              'E_RESUME_UNAVAILABLE',
              `resume marker ${JSON.stringify(lastEventId)} is not a valid observation digest or alarm event id`,
              { lastEventId },
            );
          }
          const parsed = parseExtensionAlarmEventId(lastEventId);
          if (parsed === null) {
            throw new NovaError(
              'E_RESUME_UNAVAILABLE',
              `resume marker ${JSON.stringify(lastEventId)} is not a valid alarm event id`,
              { lastEventId },
            );
          }
          alarmResume = parsed;
        }
        const initialObservation = readExtensionObservation();
        extensionReplay.record(initialObservation);
        persistReplay();
        const initial = extensionObservationStreamSnapshot(initialObservation, limit);
        return {
          status: 200,
          applied: lsn(),
          results: null,
          stream: (res: WorkbenchStreamResponse) => {
            res.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-store',
              'x-workbench-transport': 'sse',
              'x-accel-buffering': 'no',
            });
            res.flushHeaders?.();
            let digest = initial.digest;
            let overview = initial.overview;
            let emitted = 0;
            let closed = false;
            let lastWriteAt = Date.now();
            let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
            const clearHeartbeat = (): void => {
              if (heartbeatTimer !== null) {
                clearTimeout(heartbeatTimer);
                heartbeatTimer = null;
              }
            };
            const writeFrame = (event: string, id: string | null, data: unknown): void => {
              lastWriteAt = Date.now();
              const idLine = id === null ? '' : `id: ${id}\n`;
              res.write(`${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
            };
            const finish = (reason: string): void => {
              closed = true;
              clearHeartbeat();
              detachAlarms();
              writeFrame('closed', null, { reason });
              res.end();
            };
            const emitSnapshot = (snapshot: typeof initial): void => {
              emitted += 1;
              digest = snapshot.digest;
              overview = snapshot.overview;
              writeFrame('snapshot', snapshot.digest, {
                digest: snapshot.digest,
                overview: snapshot.overview,
              });
            };
            const emitDelta = (snapshot: typeof initial): void => {
              const delta = extensionObservationDelta({ digest, overview }, snapshot);
              if (delta === null) return;
              emitted += 1;
              digest = snapshot.digest;
              overview = snapshot.overview;
              writeFrame('delta', snapshot.digest, delta);
            };
            let detachAlarmEvents: (() => void) | null = null;
            const detachAlarms = (): void => {
              const detach = detachAlarmEvents;
              detachAlarmEvents = null;
              if (detach === null) return;
              try {
                detach();
              } catch {
                // Detaching a host subscription must never disturb stream shutdown.
              }
            };
            const emitAlarm = (input: WorkbenchExtensionAlarmEvent): void => {
              if (closed) return;
              let projected: WorkbenchExtensionAlarmEvent;
              try {
                projected = projectExtensionAlarmEvent(input);
              } catch {
                finish('source_error');
                return;
              }
              const record = alarmReplay.push(projected);
              persistReplay();
              emitted += 1;
              writeFrame('alarm', formatExtensionAlarmEventId(record.sequence), record.event);
              if (emitted >= maxEvents) {
                finish('max_events');
                return;
              }
              let observation: WorkbenchExtensionObservation | null;
              try {
                observation = readExtensionObservation();
                extensionReplay.record(observation);
                persistReplay();
              } catch {
                finish('source_error');
                return;
              }
              const snapshot = extensionObservationStreamSnapshot(observation, limit);
              if (snapshot.digest !== digest) {
                if (deltaEnabled) emitDelta(snapshot);
                else emitSnapshot(snapshot);
              }
              if (emitted >= maxEvents) finish('max_events');
            };
            res.on('close', () => {
              closed = true;
              clearHeartbeat();
              detachAlarms();
            });
            const scheduleHeartbeat = (): void => {
              heartbeatTimer = setTimeout(() => {
                if (Date.now() - lastWriteAt >= heartbeatMs) {
                  res.write(': heartbeat\n\n');
                  lastWriteAt = Date.now();
                }
                scheduleHeartbeat();
              }, heartbeatMs);
            };
            scheduleHeartbeat();
            if (lastEventId === undefined) {
              emitSnapshot(initial);
              if (emitted >= maxEvents) {
                finish('max_events');
                return;
              }
            } else if (alarmResume !== null) {
              const missed = alarmReplay.since(alarmResume);
              if (missed !== null) {
                for (const record of missed) {
                  emitted += 1;
                  writeFrame(
                    'alarm',
                    formatExtensionAlarmEventId(record.sequence),
                    record.event,
                  );
                  if (emitted >= maxEvents) {
                    finish('max_events');
                    return;
                  }
                }
              }
              // A resumed alarm marker always re-synchronizes the observation
              // baseline; an evicted or unknown marker degrades to a snapshot.
              emitSnapshot(initial);
              if (emitted >= maxEvents) {
                finish('max_events');
                return;
              }
            } else if (lastEventId !== initial.digest) {
              const chain = deltaEnabled ? extensionReplay.since(lastEventId) : null;
              if (chain === null) {
                emitSnapshot(initial);
                if (emitted >= maxEvents) {
                  finish('max_events');
                  return;
                }
              } else {
                const base = extensionObservationStreamSnapshot(chain[0]!.observation, limit);
                digest = base.digest;
                overview = base.overview;
                for (const record of chain.slice(1)) {
                  emitDelta(extensionObservationStreamSnapshot(record.observation, limit));
                  if (emitted >= maxEvents) {
                    finish('max_events');
                    return;
                  }
                }
              }
            }
            if (options.extensionAlarmEvents !== undefined) {
              try {
                detachAlarmEvents = options.extensionAlarmEvents.subscribe(emitAlarm);
              } catch {
                finish('source_error');
                return;
              }
            }
            const deadline = Date.now() + timeoutMs;
            const schedule = (): void => {
              const remaining = deadline - Date.now();
              if (remaining <= 0) {
                finish('timeout');
                return;
              }
              setTimeout(() => {
                if (closed) return;
                let observation: WorkbenchExtensionObservation | null;
                try {
                  observation = readExtensionObservation();
                  extensionReplay.record(observation);
                  persistReplay();
                } catch {
                  finish('source_error');
                  return;
                }
                const snapshot = extensionObservationStreamSnapshot(observation, limit);
                if (snapshot.digest !== digest) {
                  if (deltaEnabled) emitDelta(snapshot);
                  else emitSnapshot(snapshot);
                }
                if (emitted >= maxEvents) {
                  finish('max_events');
                  return;
                }
                schedule();
              }, Math.min(intervalMs, remaining));
            };
            schedule();
          },
        };
      });

      host.add('POST', '/workbench/extensions/approvals/:approvalId/approve', async (params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        const decision = parseWorkbenchExtensionApprovalDecision(ctx.body);
        if (options.extensionControl === undefined) {
          throw new NovaError(
            'E_EXTENSION_LIFECYCLE_UNAVAILABLE',
            'extension approval control is not configured on this node',
          );
        }
        const results = await Promise.resolve(
          options.extensionControl.approve(params.approvalId!, decision, ctx.principal),
        );
        return { status: 200, results, applied: lsn() };
      });

      host.add('POST', '/workbench/extensions/approvals/:approvalId/reject', async (params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        const decision = parseWorkbenchExtensionApprovalDecision(ctx.body);
        if (options.extensionControl === undefined) {
          throw new NovaError(
            'E_EXTENSION_LIFECYCLE_UNAVAILABLE',
            'extension approval control is not configured on this node',
          );
        }
        const results = await Promise.resolve(
          options.extensionControl.reject(params.approvalId!, decision, ctx.principal),
        );
        return { status: 200, results, applied: lsn() };
      });

      const lifecycleControl = options.extensionLifecycleControl;
      const runLifecycleAction = async (
        action: WorkbenchExtensionLifecycleAction,
        params: Record<string, string>,
        ctx: WorkbenchHttpContext,
      ): Promise<WorkbenchHttpReply> => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        if (lifecycleControl === undefined) {
          throw new NovaError(
            'E_EXTENSION_LIFECYCLE_UNAVAILABLE',
            'extension lifecycle control is not configured on this node',
          );
        }
        const outcome = await Promise.resolve(
          lifecycleControl.act(params.slotId!, action, ctx.body, ctx.principal),
        );
        return {
          status: outcome.status === 'pending' ? 202 : 200,
          results: outcome.results,
          applied: lsn(),
        };
      };
      for (const action of WORKBENCH_EXTENSION_LIFECYCLE_ACTIONS) {
        host.add('POST', `/workbench/extensions/slots/:slotId/${action}`, (params, ctx) =>
          runLifecycleAction(action, params, ctx),
        );
      }

      host.add('GET', '/workbench/renderers', () => ({
        status: 200,
        results: { renderers: workbench.renderers() },
        applied: lsn(),
      }));

      host.add('POST', '/workbench/renderers', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        return {
          status: 201,
          results: workbench.registerRenderer(ctx.body),
          applied: lsn(),
        };
      });

      host.add('DELETE', '/workbench/renderers/:name', (params, ctx) => {
        checkQueryKeys(ctx.url, new Set(['force']));
        const forceRaw = ctx.url.searchParams.get('force');
        if (forceRaw !== null && forceRaw !== 'true' && forceRaw !== 'false') {
          throw new NovaError('E_VIEW_BAD_INPUT', "force must be 'true' or 'false'");
        }
        return {
          status: 200,
          results: workbench.removeRenderer(params.name!, forceRaw === 'true'),
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/charts/contract', () => ({
        status: 200,
        results: workbench.chartContract(),
        applied: lsn(),
      }));

      host.add('POST', '/workbench/charts/compile', (_params, ctx) => {
        const compiled = workbench.compileChart(ctx.tenant, ctx.body);
        return {
          status: 200,
          results: { view: compiled.view, numericProps: compiled.numericProps },
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/data/:queryRef', (params, ctx) => {
        checkQueryKeys(ctx.url, new Set(['sort', 'order']));
        const sort = parseDataSortQuery((name) => ctx.url.searchParams.get(name));
        return {
          status: 200,
          results: workbench.getData(ctx.tenant, params.queryRef!, sort),
          applied: lsn(),
        };
      });

      host.add('DELETE', '/workbench/data/:queryRef', (params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        return {
          status: 200,
          results: workbench.evictData(ctx.tenant, params.queryRef!),
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/views', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        return {
          status: 200,
          results: { views: workbench.listViews(ctx.tenant) },
          applied: lsn(),
        };
      });

      host.add('POST', '/workbench/views', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        return {
          status: 201,
          results: { view: workbench.storeDescriptor(ctx.tenant, ctx.body) },
          applied: lsn(),
        };
      });

      host.add('DELETE', '/workbench/views/:viewId', (params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        return {
          status: 200,
          results: workbench.deleteView(ctx.tenant, params.viewId!),
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/views/:viewId', (params, ctx) => {
        checkQueryKeys(ctx.url, new Set(['require', 'prefer', 'mode', 'field', 'cursor', 'limit', 'locale']));
        const required = parseCapabilityParam(ctx.url, 'require');
        const preferred = parseCapabilityParam(ctx.url, 'prefer');
        const mode = ctx.url.searchParams.get('mode');
        if (mode !== null && mode !== 'strict' && mode !== 'degrade') {
          throw new NovaError('E_RENDER_CAPABILITY_MALFORMED', "mode must be 'strict' or 'degrade'");
        }
        const roles = parseRolesHeader(ctx.headers);
        const window = parseWindowQuery((name) => ctx.url.searchParams.get(name));
        const locale = ctx.url.searchParams.get('locale');
        return {
          status: 200,
          results: workbench.getView(
            ctx.tenant,
            params.viewId!,
            {
              ...(required === undefined ? {} : { require: required }),
              ...(preferred === undefined ? {} : { prefer: preferred }),
              ...(mode === null ? {} : { mode }),
            },
            roles,
            {
              ...(window === undefined ? {} : { window }),
              ...(locale === null ? {} : { locale }),
            },
          ),
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/adapters', () => ({
        status: 200,
        results: { adapters: workbench.adapters() },
        applied: lsn(),
      }));

      host.add('POST', '/workbench/compile', (_params, ctx) => ({
        status: 200,
        results: workbench.compileView(ctx.tenant, ctx.body),
        applied: lsn(),
      }));

      host.add('GET', '/workbench/compile/stream', (_params, ctx) => {
        checkQueryKeys(ctx.url, new Set(['viewId', 'adapter']));
        const viewId = ctx.url.searchParams.get('viewId');
        if (viewId === null || viewId.length === 0) {
          throw new NovaError('E_VIEW_BAD_INPUT', 'viewId query parameter is required');
        }
        const adapter = ctx.url.searchParams.get('adapter');
        if (adapter === null || adapter.length === 0) {
          throw new NovaError('E_VIEW_BAD_INPUT', 'adapter query parameter is required');
        }
        const lastEventId = headerValue(ctx.headers['last-event-id']);
        const compiled = workbench.compileStream(
          ctx.tenant,
          viewId,
          adapter,
          lastEventId === undefined ? {} : { lastEventId },
        );
        return {
          status: 200,
          applied: lsn(),
          results: null,
          stream: async (res: WorkbenchStreamResponse) => {
            res.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-store',
              'x-workbench-adapter': compiled.adapter,
            });
            for (const event of compiled.events) {
              res.write(formatSseFrame(event));
              await new Promise<void>((resolve) => {
                setImmediate(resolve);
              });
            }
            res.end();
          },
        };
      });

      host.add('POST', '/workbench/layouts', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        return {
          status: 201,
          results: workbench.createLayout(ctx.tenant, ctx.body),
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/layouts/:layoutId', (params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        return {
          status: 200,
          results: workbench.getLayout(ctx.tenant, params.layoutId!, parseRolesHeader(ctx.headers)),
          applied: lsn(),
        };
      });

      host.add('POST', '/workbench/actions', async (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        return {
          status: 200,
          results: await workbench.executeAction(ctx.tenant, ctx.body, parseRolesHeader(ctx.headers), {
            principal: ctx.principal,
            headers: ctx.headers,
          }),
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/ui/manifest', () => ({
        status: 200,
        results: workbench.manifest(),
        applied: lsn(),
      }));

      host.add('GET', '/workbench/transports', (_params, ctx) => {
        checkQueryKeys(ctx.url, new Set(['accept', 'require', 'prefer', 'mode']));
        const accept = parseCapabilityParam(ctx.url, 'accept');
        const required = parseCapabilityParam(ctx.url, 'require');
        const preferred = parseCapabilityParam(ctx.url, 'prefer');
        const mode = ctx.url.searchParams.get('mode');
        if (mode !== null && mode !== 'strict' && mode !== 'degrade') {
          throw new NovaError('E_TRANSPORT_MALFORMED', "mode must be 'strict' or 'degrade'");
        }
        const decision = workbench.negotiateTransport({
          ...(accept === undefined ? {} : { accept }),
          ...(required === undefined ? {} : { require: required }),
          ...(preferred === undefined ? {} : { prefer: preferred }),
          ...(mode === null ? {} : { mode }),
        });
        return {
          status: 200,
          results: {
            transport: decision.transport,
            considered: decision.considered,
            ...(decision.degraded === undefined ? {} : { degraded: decision.degraded }),
            catalog: workbench.transportCatalog(),
          },
          applied: lsn(),
        };
      });

      host.add('GET', '/workbench/link', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        return { status: 200, results: workbench.linkSnapshot(ctx.tenant), applied: lsn() };
      });

      host.add('POST', '/workbench/link', (_params, ctx) => ({
        status: 200,
        results: workbench.linkPublish(ctx.tenant, ctx.body),
        applied: lsn(),
      }));

      host.add('POST', '/workbench/link/rebase', (_params, ctx) => ({
        status: 200,
        results: workbench.linkRebase(ctx.tenant, ctx.body),
        applied: lsn(),
      }));

      host.add('GET', '/workbench/audit', (_params, ctx) => {
        checkQueryKeys(ctx.url, NO_QUERY_KEYS);
        return { status: 200, results: workbench.audit(ctx.tenant), applied: lsn() };
      });

      host.add('POST', '/workbench/replay', (_params, ctx) => ({
        status: 200,
        results: workbench.replay(ctx.tenant),
        applied: lsn(),
      }));

      host.add('GET', '/workbench/stream', (_params, ctx) => {
        checkQueryKeys(
          ctx.url,
          new Set(['viewId', 'transport', 'accept', 'require', 'prefer', 'mode', 'follow', 'maxEvents', 'timeoutMs']),
        );
        const viewId = ctx.url.searchParams.get('viewId');
        if (viewId === null || viewId.length === 0) {
          throw new NovaError('E_VIEW_BAD_INPUT', 'viewId query parameter is required');
        }
        const accept = parseCapabilityParam(ctx.url, 'accept');
        const transportName = ctx.url.searchParams.get('transport');
        const required = parseCapabilityParam(ctx.url, 'require');
        const preferred = parseCapabilityParam(ctx.url, 'prefer');
        const mode = ctx.url.searchParams.get('mode');
        if (mode !== null && mode !== 'strict' && mode !== 'degrade') {
          throw new NovaError('E_TRANSPORT_MALFORMED', "mode must be 'strict' or 'degrade'");
        }
        const followRaw = ctx.url.searchParams.get('follow');
        if (followRaw !== null && followRaw !== 'true' && followRaw !== 'false') {
          throw new NovaError('E_VIEW_BAD_INPUT', "follow must be 'true' or 'false'");
        }
        const follow = followRaw === 'true';
        if (
          !follow &&
          (ctx.url.searchParams.has('maxEvents') || ctx.url.searchParams.has('timeoutMs'))
        ) {
          throw new NovaError('E_VIEW_BAD_INPUT', 'maxEvents and timeoutMs require follow=true');
        }
        const effectiveAccept = accept ?? (transportName === null ? undefined : [transportName]);
        const lastEventId = headerValue(ctx.headers['last-event-id']);
        const requirements: TransportRequirements = {
          ...(effectiveAccept === undefined ? {} : { accept: effectiveAccept }),
          ...(required === undefined ? {} : { require: required }),
          ...(preferred === undefined ? {} : { prefer: preferred }),
          ...(mode === null ? {} : { mode }),
        };
        const roles = parseRolesHeader(ctx.headers);
        if (follow) {
          const maxEvents = parseBoundedInt(ctx.url, 'maxEvents', 10, 1, 100);
          const timeoutMs = parseBoundedInt(ctx.url, 'timeoutMs', 30000, 1, 120000);
          return {
            status: 200,
            applied: lsn(),
            results: null,
            stream: (res: WorkbenchStreamResponse) => {
              let started = false;
              const open = (): void => {
                if (started) return;
                started = true;
                res.writeHead(200, {
                  'content-type': 'text/event-stream; charset=utf-8',
                  'cache-control': 'no-store',
                  'x-workbench-transport': 'sse',
                });
              };
              workbench.follow(
                ctx.tenant,
                viewId,
                roles,
                {
                  requirements,
                  maxEvents,
                  timeoutMs,
                  ...(lastEventId === undefined ? {} : { lastEventId }),
                },
                {
                  write(chunk) {
                    open();
                    res.write(chunk);
                  },
                  end() {
                    open();
                    res.end();
                  },
                  onClose(listener) {
                    res.on('close', listener);
                  },
                },
              );
            },
          };
        }
        return {
          status: 200,
          applied: lsn(),
          results: null,
          raw: {
            status: 200,
            contentType: 'text/event-stream; charset=utf-8',
            headers: { 'cache-control': 'no-store', 'x-workbench-transport': 'sse' },
            body: workbench.stream(ctx.tenant, viewId, roles, {
              requirements,
              ...(lastEventId === undefined ? {} : { lastEventId }),
            }),
          },
        };
      });

      host.add('GET', '/workbench/transcript', (_params, ctx) => {
        checkQueryKeys(ctx.url, new Set(['viewId']));
        const viewId = ctx.url.searchParams.get('viewId');
        if (viewId === null || viewId.length === 0) {
          throw new NovaError('E_VIEW_BAD_INPUT', 'viewId query parameter is required');
        }
        const body = workbench.transcript(ctx.tenant, viewId, parseRolesHeader(ctx.headers));
        const pending = guardDownload('transcript-export', ctx);
        if (pending !== null) return pending;
        const safeId = viewId.replace(/[^A-Za-z0-9._-]/g, '_');
        return {
          status: 200,
          applied: lsn(),
          results: null,
          raw: {
            status: 200,
            contentType: 'text/markdown; charset=utf-8',
            headers: {
              'cache-control': 'no-store',
              'content-disposition': `attachment; filename="workbench-transcript-${safeId}.md"`,
            },
            body,
          },
        };
      });
    },
    dataPlaneOperation(method: string, pathname: string): string | null {
      if (
        method === 'POST' &&
        (/^\/workbench\/extensions\/approvals\/[^/]+\/(approve|reject)$/.test(pathname) ||
          /^\/workbench\/download-approvals\/[^/]+\/(approve|reject|withdraw)$/.test(pathname) ||
          /^\/workbench\/download-approvals\/notifications\/[^/]+\/(replay|cancel)$/.test(
            pathname,
          ) ||
          /^\/workbench\/download-approvals\/notifications\/(replay-dead|purge|rotate-secret)$/.test(
            pathname,
          ) ||
          EXTENSION_LIFECYCLE_ACTION_PATH.test(pathname))
      ) {
        return 'novadb.table:write';
      }
      if (pathname === '/workbench/charts/compile') return 'novadb.query:execute';
      if (pathname === '/workbench' || pathname.startsWith('/workbench/')) return 'novadb.view:read';
      return null;
    },
  };
}

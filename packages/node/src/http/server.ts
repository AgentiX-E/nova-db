import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chainDigest } from '@agentix-e/db-node/audit';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type {
  BatchMutation,
  Envelope,
  ItemKey,
  JobRecord,
  JsonValue,
  TableDefinition,
  TransactionResult,
  UserConfig,
  WriteCondition,
} from '@agentix-e/novadb-specs';
import { canonicalJson, envelope, isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';
import {
  Engine,
  type CreateTableInput,
  type GraphStoreGraphEdit,
  type IdempotencyContext,
  type JobListQuery,
  type OperationResult,
  type ScanQuery,
  type TableChange,
} from '../store/engine.ts';
import { createPgServer, type PgServer } from '../pg/server.ts';
import {
  FederationOutboundState,
  RemoteGraphClient,
  ServiceFederationClient,
  queryWithServiceFederation,
  resolveRemoteUpdateDataset,
} from '../service/federation.ts';
import { createMqsAuthzPrimitives } from '../mqs-authz.ts';
import {
  MONITOR_COLUMNAR_DIR,
  MONITOR_INDEX_SNAPSHOT_DIR,
  MonitorIndexSnapshotStore,
} from './monitor-index-snapshots.ts';
import { Router } from './router.ts';
import {
  ObjectStoreRegistry,
  parseObjectStoreLocation,
  validateStorageTierBackendPriority,
  type ObjectStoreResolveRequest,
} from './storage-registry.ts';
import { createDefaultObjectStoreRegistry } from './storage-backends.ts';
import { StorageTierCatalog } from './storage-tiers.ts';
import {
  decodeSnapshotChunk,
  encodeSnapshotChunk,
  parseSnapshotCodecOptions,
  type SnapshotCodecOptions,
} from './storage-snapshot-codec.ts';
import {
  STORAGE_SNAPSHOTS_FILE,
  SnapshotCatalog,
  buildSnapshotDocument,
  formatSnapshotLocation,
  parseSnapshotDocument,
  parseSnapshotsCreateBody,
  planSnapshotRestore,
  resolveSnapshotTarget,
  snapshotRetentionSeconds,
  splitSnapshotChunks,
  type SnapshotChunkRecord,
  type SnapshotCreateRequest,
  type SnapshotDescriptor,
} from './storage-snapshots.ts';
import {
  DEFAULT_SNAPSHOT_CHUNKING,
  chunkSnapshotDocument,
  snapshotChunkReferenceKey,
  snapshotContentKey,
} from './storage-snapshot-dedup.ts';
import {
  isSnapshotLocked,
  nextSnapshotLockUntil,
  parseSnapshotLockBody,
} from './storage-snapshot-lock.ts';
import {
  MAX_SNAPSHOT_SCHEDULE_CATCHUP_RUNS,
  SNAPSHOT_SCHEDULES_FILE,
  SnapshotScheduleCatalog,
  applySnapshotRetention,
  describeSnapshotScheduleFailure,
  evaluateSnapshotScheduleConcurrency,
  evaluateSnapshotScheduleActiveDeadline,
  evaluateSnapshotScheduleMissedRuns,
  evaluateSnapshotScheduleStartingDeadline,
  parseSnapshotRetentionBody,
  parseSnapshotScheduleCreateBody,
  parseSnapshotSchedulePatchBody,
  parseSnapshotScheduleJobsQuery,
  parseSnapshotScheduleRetryCancelQuery,
  parseSnapshotSchedulesOptions,
  type SnapshotSchedule,
  type SnapshotScheduleJobTrigger,
  type SnapshotScheduleRunError,
  type SnapshotScheduleRunOutcome,
  type SnapshotScheduleRunResult,
  type SnapshotSchedulesOptions,
} from './storage-snapshot-schedules.ts';
import {
  SNAPSHOT_SCHEDULE_RUN_LEASE_DIRECTORY,
  SnapshotScheduleRunLeaseStore,
  snapshotScheduleRunLeaseFile,
  type SnapshotScheduleRunLease,
} from './snapshot-schedule-runs.ts';
import { readExtensionLedgerLease } from './extension-ledger-lease.ts';
import {
  SNAPSHOT_SCHEDULE_RUN_ABANDON_REASON,
  SNAPSHOT_SCHEDULE_RUN_CANCEL_QUERY_KEYS,
  SNAPSHOT_SCHEDULE_RUN_COMPACT_QUERY_KEYS,
  SNAPSHOT_SCHEDULE_RUN_ID_PATTERN,
  SNAPSHOT_SCHEDULE_RUN_LEASE_LOST_REASON,
  SNAPSHOT_SCHEDULE_RUN_LEDGER_FILE,
  MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_LIMIT,
  SNAPSHOT_SCHEDULE_RUN_REPLACED_REASON,
  SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_ALREADY_SCHEDULED,
  SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_CATCHUP,
  SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_SCHEDULE_MISSING,
  SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_SCHEDULE_PAUSED,
  SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_TRIGGER,
  SNAPSHOT_SCHEDULE_RUN_SCHEDULE_REMOVED_REASON,
  SnapshotScheduleRunLedger,
  parseSnapshotScheduleRunCancelQuery,
  parseSnapshotScheduleRunCompactQuery,
  parseSnapshotScheduleRunLedgerOptions,
  parseSnapshotScheduleRunLedgerQuery,
  parseSnapshotScheduleRunLedgerSummaryQuery,
  type SnapshotScheduleRunCompletion,
  type SnapshotScheduleRunLedgerOptions,
  type SnapshotScheduleRunRecord,
  type SnapshotScheduleRunRequeue,
} from './snapshot-schedule-run-ledger.ts';
import {
  assertSnapshotPitrTarget,
  describeSnapshotPitrFailure,
  parseSnapshotRestoreBody,
  planSnapshotPointInTime,
} from './storage-snapshot-pitr.ts';
import {
  MAX_SNAPSHOT_APPROVALS,
  SNAPSHOT_APPROVALS_FILE,
  SNAPSHOT_APPROVAL_CALLBACK_KEY_ID_HEADER,
  SNAPSHOT_APPROVAL_CALLBACK_NONCE_HEADER,
  SNAPSHOT_APPROVAL_CALLBACK_SIGNATURE_HEADER,
  SNAPSHOT_APPROVAL_CALLBACK_TIMESTAMP_HEADER,
  SNAPSHOT_APPROVAL_ID_PATTERN,
  SNAPSHOT_APPROVAL_LIST_STATES,
  SNAPSHOT_APPROVAL_OPERATIONS,
  SNAPSHOT_APPROVAL_OUTBOX_PRIORITIES,
  SNAPSHOT_APPROVAL_SEARCH_MAX_LENGTH,
  SnapshotApprovalCatalog,
  SnapshotApprovalCallbackVerifier,
  assertSnapshotApprovalDecider,
  dispatchSnapshotApprovalNotification,
  parseSnapshotApprovalDecideBody,
  parseSnapshotApprovalsOptions,
  snapshotApprovalFailure,
  type ResolvedSnapshotApprovalNotifyOptions,
  type ResolvedSnapshotApprovalOutboxOptions,
  type SnapshotApprovalDecisionAction,
  type SnapshotApprovalDecisionBody,
  type SnapshotApprovalNotification,
  type SnapshotApprovalNotifyEvent,
  type SnapshotApprovalOperation,
  type SnapshotApprovalOutcome,
  type SnapshotApprovalPageQuery,
  type SnapshotApprovalRecord,
  type SnapshotApprovalSettlement,
  type SnapshotApprovalState,
  type SnapshotApprovalsOptions,
  type SnapshotRecycleFailure,
} from './storage-snapshot-approvals.ts';
import {
  EMPTY_SNAPSHOT_APPROVAL_OUTBOX_METRICS,
  MAX_SNAPSHOT_APPROVAL_OUTBOX_ENTRIES,
  SNAPSHOT_APPROVAL_OUTBOX_FILE,
  SNAPSHOT_APPROVAL_OUTBOX_ID_PATTERN,
  SNAPSHOT_APPROVAL_OUTBOX_LIST_STATES,
  SnapshotApprovalOutbox,
  attemptSnapshotApprovalDelivery,
  enqueueSnapshotApprovalEventToEndpoints,
  flushDueSnapshotApprovalOutbox,
  flushSnapshotApprovalOutbox,
  replaySnapshotApprovalOutboxDelivery,
  type SnapshotApprovalOutboxEndpointConcurrency,
  type SnapshotApprovalOutboxEndpointState,
  type SnapshotApprovalOutboxFlushResult,
  type SnapshotApprovalOutboxListState,
  type SnapshotApprovalOutboxPriority,
  type SnapshotApprovalOutboxQuery,
  type SnapshotApprovalOutboxQueuedDelivery,
} from './storage-snapshot-approval-outbox.ts';
import { readWalFile } from '../store/wal.ts';
import { uploadStorageObject } from './storage-abort.ts';
import {
  STORAGE_UPLOADS_FILE,
  UploadCatalog,
  abortUploadSession,
  completeUploadSession,
  createUploadSession,
  getUploadSession,
  listUploadSessions,
  parseStorageUploadsOptions,
  parseUploadPartMediaType,
  recycleUploadSessions,
  storeUploadPart,
  type StorageUploadsOptions,
} from './storage-uploads.ts';
import {
  DEFAULT_STORAGE_EVENT_CAPACITY,
  DEFAULT_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES,
  STORAGE_EVENT_EXPORT_QUERY_KEYS,
  STORAGE_EVENT_HISTORY_QUERY_KEYS,
  STORAGE_EVENT_METRICS_QUERY_KEYS,
  STORAGE_EVENT_STREAM_QUERY_KEYS,
  STORAGE_EVENTS_FILE,
  StorageEventLog,
  formatStorageEventMetricsPrometheus,
  parseStorageEventExportRequest,
  parseStorageEventHistoryRequest,
  parseStorageEventMetricsFormat,
  parseStorageEventStreamRequest,
  pipeStorageEventExport,
  pipeStorageEventStream,
  validateStorageEventStreamQueueMaxBytes,
} from './storage-events.ts';
import {
  CLUSTER_CLOCK_FILE,
  CLUSTER_WATERMARK_FILE,
  CausalWatermark,
  ClusterClock,
  formatClusterClockStamp,
  parseClusterClockObserveBody,
  parseClusterClockOptions,
  parseClusterClockStamp,
  parseClusterWatermarkWaitBody,
  type ClusterClockOptions,
} from './cluster-clock.ts';
import {
  CLUSTER_SESSIONS_FILE,
  CLUSTER_SESSION_ID_PATTERN,
  ClusterSessionLedger,
  parseClusterSessionAdvanceBody,
  parseClusterSessionAwaitBody,
  parseClusterSessionCreateBody,
  parseClusterSessionOptions,
  parseClusterSessionTokenAwaitBody,
  type ClusterSessionOptions,
} from './cluster-session.ts';
import {
  CLUSTER_REPLICATION_CHANGES_QUERY_KEYS,
  CLUSTER_REPLICATION_CONFLICT_QUERY_KEYS,
  CLUSTER_REPLICATION_FILE,
  CLUSTER_REPLICATION_LIST_QUERY_KEYS,
  ClusterReplicationLedger,
  parseClusterReplicationChangesQuery,
  parseClusterReplicationConflictId,
  parseClusterReplicationConflictQuery,
  parseClusterReplicationListQuery,
  parseClusterReplicationMergeBody,
  parseClusterReplicationOptions,
  parseClusterReplicationResolveBody,
  parseClusterReplicationWriteBody,
  type ClusterReplicationOptions,
} from './cluster-replication.ts';
import {
  CLUSTER_REPLICATION_SYNC_FILE,
  CLUSTER_REPLICATION_SYNC_TICK_QUERY_KEYS,
  ClusterReplicationSync,
  parseClusterReplicationSyncOptions,
  parseClusterReplicationSyncTickQuery,
  type ClusterReplicationSyncOptions,
} from './cluster-replication-sync.ts';
import { ClusterReplicationPeerDirectory } from './cluster-replication-peers.ts';
import { collectWorkbenchClusterHistory } from './workbench-cluster-history.ts';
import { collectWorkbenchClusterOverview } from './workbench-cluster-overview.ts';
import {
  WORKBENCH_OVERVIEW_HISTORY_FILE,
  WorkbenchOverviewHistoryStore,
  WorkbenchOverviewSampler,
} from './workbench-overview-history.ts';
import {
  WORKBENCH_OVERVIEW_HISTORY_VIEWS_FILE,
  WorkbenchOverviewHistoryViewStore,
} from './workbench-overview-history-views.ts';
import {
  WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_FILE,
  WorkbenchOverviewHistoryViewAuditStore,
} from './workbench-overview-history-view-audit.ts';
import {
  WORKBENCH_OVERVIEW_HISTORY_AUDIT_FILE,
  WorkbenchOverviewHistoryAuditStore,
} from './workbench-overview-history-audit.ts';
import {
  WORKBENCH_DOWNLOAD_APPROVAL_FILE,
  WorkbenchDownloadApprovalStore,
  parseWorkbenchDownloadApprovalOptions,
  resolveWorkbenchDownloadApprovalDeliveryInterval,
  type WorkbenchDownloadApprovalOptions,
} from './workbench-download-approvals.ts';
import {
  WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_FILE,
  WorkbenchDownloadApprovalOutbox,
} from './workbench-download-approval-outbox.ts';
import {
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_ROTATIONS_FILE,
  WorkbenchDownloadApprovalNotifySecretRotationStore,
  applyWorkbenchDownloadApprovalNotifySecretRotations,
} from './workbench-download-approval-notify-rotations.ts';
import {
  WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_FILE,
  WorkbenchDownloadApprovalNotifyAuditStore,
} from './workbench-download-approval-notify-audit.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_RULES_FILE,
  WorkbenchOverviewAlertStore,
} from './workbench-overview-alerts.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_STATE_FILE,
  WorkbenchOverviewAlertStateStore,
} from './workbench-overview-alert-state.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_SILENCES_FILE,
  WorkbenchOverviewAlertSilenceStore,
} from './workbench-overview-alert-silences.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE,
  WorkbenchOverviewAlertOutbox,
  parseWorkbenchOverviewAlertNotifyOptions,
  type WorkbenchOverviewAlertNotifyInput,
} from './workbench-overview-alert-outbox.ts';
import {
  WorkbenchOverviewAlertScheduler,
  parseWorkbenchOverviewAlertDeliveryIntervalMs,
} from './workbench-overview-alert-scheduler.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_RECEIVERS_FILE,
  WorkbenchOverviewAlertReceiverStore,
} from './workbench-overview-alert-receivers.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_AUDIT_FILE,
  WorkbenchOverviewAlertAuditStore,
} from './workbench-overview-alert-audit.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_FILE,
  WorkbenchOverviewAlertAuditSink,
  parseWorkbenchOverviewAlertAuditSinkOptions,
} from './workbench-overview-alert-audit-sink.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_ROTATIONS_FILE,
  WorkbenchOverviewAlertSecretRotationStore,
} from './workbench-overview-alert-rotations.ts';
import {
  WORKBENCH_OVERVIEW_ALERT_RECEIPTS_FILE,
  WorkbenchOverviewAlertReceiptStore,
  verifyWorkbenchOverviewAlertReceiptRequest,
} from './workbench-overview-alert-receipts.ts';
import {
  parseWorkbenchOverviewAlertRoles,
  parseWorkbenchOverviewAlertSilenceRoles,
} from './workbench-overview-alert-silence-roles.ts';
import {
  CLUSTER_REPLICATION_METRICS_QUERY_KEYS,
  collectClusterReplicationMetrics,
  formatClusterReplicationMetricsPrometheus,
  parseClusterReplicationMetricsFormat,
} from './cluster-replication-metrics.ts';
import {
  GLOBAL_METRICS_QUERY_KEYS,
  collectGlobalMetrics,
  formatGlobalMetricsPrometheus,
  parseGlobalMetricsFormat,
  type GlobalMetricsSnapshot,
} from './metrics.ts';
import { collectExtensionMetrics } from './extension-metrics.ts';
import { HttpRequestMetrics } from './request-metrics.ts';
import { QueryMetrics } from './query-metrics.ts';
import { QUERY_LANGS } from '../store/query.ts';
import {
  CLUSTER_REPLICATION_STREAM_QUERY_KEYS,
  parseClusterReplicationStreamRequest,
  pipeClusterReplicationStream,
  readClusterReplicationStreamSnapshot,
} from './cluster-replication-stream.ts';
import {
  STORAGE_WRITE_LEDGER_FILE,
  STORAGE_WRITE_LEDGER_LIST_QUERY_KEYS,
  STORAGE_WRITE_LEDGER_HEAD_QUERY_KEYS,
  ObjectWriteLedger,
  parseStorageWriteLedgerOptions,
  parseStorageWriteLedgerListQuery,
  parseStorageWriteLedgerHeadQuery,
  parseStorageWriteCommitBody,
  type StorageWriteLedgerOptions,
} from './storage-write-ledger.ts';
import {
  RUN_PROGRESS_FILE,
  RUN_PROGRESS_ID_PATTERN,
  RUN_PROGRESS_QUERY_KEYS,
  RunProgressJournal,
  formatRunProgressMetricsPrometheus,
  parseRunProgressOptions,
  parseRunProgressBeginBody,
  parseRunProgressStepBody,
  parseRunProgressCompleteBody,
  parseRunProgressQuery,
  parseRunProgressMetricsQuery,
  type RunProgressOptions,
} from './run-progress.ts';
import {
  RUN_PROGRESS_STREAM_QUERY_KEYS,
  parseRunProgressStreamRequest,
  pipeRunProgressStream,
} from './run-progress-stream.ts';
import {
  STORAGE_FLEET_ACTIVITY_QUERY_KEYS,
  STORAGE_FLEET_JOBS_QUERY_KEYS,
  STORAGE_FLEET_REPLICATION_FILE,
  STORAGE_FLEET_STREAM_QUERY_KEYS,
  STORAGE_FLEET_TICK_QUERY_KEYS,
  StorageFleetReplicator,
  parseStorageFleetActivityQuery,
  parseStorageFleetIngestBody,
  parseStorageFleetJobsQuery,
  parseStorageFleetReplicationOptions,
  parseStorageFleetStreamQuery,
  parseStorageFleetTickQuery,
  pipeStorageFleetStream,
  type StorageFleetReplicationOptions,
} from './storage-fleet-replication.ts';
import { executeControlPlaneRoute, resolveControlPlaneRoute } from './control-plane.ts';
import {
  MAX_WORKBENCH_OVERVIEW_HISTORY_LIMIT,
  buildWorkbenchOverviewAlertManagementView,
  buildWorkbenchOverviewAlertNotification,
  generateWorkbenchDownloadApprovalNotificationSecret,
  parseWorkbenchDownloadApprovalNotificationOperatorSecret,
  workbenchDownloadApprovalNotificationSecretFingerprint,
  workbenchOverviewAlertReceiptAuditInput,
  workbenchOverviewAlertReplayAuditInput,
  workbenchOverviewAlertSilenceMutationAuditInput,
  buildWorkbenchOverviewAlertReceiverView,
  buildWorkbenchOverviewAlertRepeatNotification,
  createWorkbenchGateway,
  parseWorkbenchDownloadApprovalNotificationSecretRotationWindowMs,
  parseWorkbenchOverviewAlertSecretRotationWindowMs,
  workbenchOverviewAlertReceiverChangedFields,
  isWorkbenchOverviewAlertInhibited,
  isWorkbenchOverviewAlertReceiverReferenced,
  isWorkbenchOverviewAlertSilenced,
  selectWorkbenchOverviewAlertDeliveryTargets,
  workbenchOverviewAlertLabels,
  summarizeWorkbenchOverview,
  WorkbenchOverviewAlertTracker,
  type WorkbenchAssetLoader,
  type WorkbenchDownloadApproval,
  type WorkbenchDownloadApprovalDecision,
  type WorkbenchDownloadApprovalKind,
  type WorkbenchDownloadApprovalNotificationEvent,
  type WorkbenchDownloadApprovalNotificationListQuery,
  type WorkbenchOverviewAlertAuditAction,
  type WorkbenchOverviewAlertAuditReceiverField,
  type WorkbenchOverviewAlertAuditSinkInput,
  type WorkbenchOverviewAlertLabels,
  type WorkbenchOverviewAlertSilence,
  type WorkbenchOverviewAlertSilenceAuditAction,
  type WorkbenchOverviewAlertNotification,
  type WorkbenchExtensionLifecycleAction,
  type WorkbenchExtensionLifecycleControl,
  type WorkbenchExtensionLifecycleControlResult,
  type WorkbenchHttpContext,
} from '@agentix-e/novadb-extension-workbench';
import {
  createAiGateway,
  type AiHttpContext,
  type AiPlaneOptions,
} from '@agentix-e/novadb-extension-ai';
import {
  MetricsIndex,
  createMonitorGateway,
  type ColumnarMetricsTable,
  type MetricsQuerySource,
  type MonitorHttpContext,
} from '@agentix-e/novadb-extension-monitor';
import { createAwsGateway, type AwsHttpContext } from '@agentix-e/novadb-extension-aws';
import { createGcpGateway, type GcpGatewayOptions, type GcpHttpContext } from '@agentix-e/novadb-extension-gcp';
import {
  MQS_STATE_FILENAME,
  createMqsGateway,
  createMqsKafkaListener,
  type MqsHttpContext,
} from '@agentix-e/novadb-extension-mqs';
import {
  createVirtualizationGateway,
  type VirtualizationGatewayOptions,
  type VirtualizationHttpContext,
} from '@agentix-e/novadb-extension-dvs';
import {
  assertProjectionEpoch,
  assertedProjectionDigest,
  buildOntologyDocument,
  buildProjectionSnapshot,
  compileModel,
  declareIds,
  enumerateBridges,
  evaluateProjectionEntail,
  evaluateProjectionQuery,
  evaluateProjectionTraverse,
  evaluateProjectionValidate,
  GROUNDING_MODEL_TABLE,
  groundMentions,
  modelView,
  parseGroundingDocument,
  parseNTriples,
  rebindDocument,
  resolveOntologyEntailment,
  resolveTerm,
  validateSparqlUpdateEntailment,
  type CompiledGroundingModel,
  type GroundingDocument,
  type GroundingTableDefinition,
  type RdfTriple,
  type SparqlResult,
} from '../ontology/index.ts';
import { OntologyLearningService } from '../service/ontology-learning.ts';
import {
  SPARQL_PROTOCOL_ROUTE,
  SPARQL_PROTOCOL_ROUTE_HEADER,
  createGraphStoreMultipartStream,
  isGraphStoreMultipart,
  isSparqlProtocolPath,
  renderGraphStoreGraph,
  renderRdfDataset,
  renderSparqlResult,
  renderSparqlServiceDescription,
  resolveGraphStoreTarget,
  type ResolvedGraphStorePart,
  resolveGraphStoreWrite,
  resolveSparqlQueryRequest,
  resolveSparqlUpdateRequest,
  sparqlProtocolOperation,
} from './sparql-protocol.ts';
import { createSparqlGraphLoader } from './sparql-loader.ts';
import {
  DEFAULT_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS,
  parseExtensionApprovalAlarmAckBody,
  parseExtensionApprovalAlarmActivityExportQuery,
  parseExtensionApprovalAlarmActivityQuery,
  parseExtensionApprovalAlarmSnoozeBody,
  renderExtensionApprovalAlarmActivityExport,
} from './extension-approvals.ts';
import { EXTENSION_APPROVAL_ALARM_OUTBOX_FILE } from './extension-alarm-outbox.ts';
import {
  DEFAULT_EXTENSION_APPROVAL_ALARM_FOLLOW_INTERVAL_MS,
  DEFAULT_EXTENSION_APPROVAL_ALARM_RETENTION_MS,
  EXTENSION_APPROVAL_ALARM_EXPORT_QUERY_KEYS,
  EXTENSION_APPROVAL_ALARM_JOURNAL_FILE,
  EXTENSION_APPROVAL_ALARM_REPLAY_QUERY_KEYS,
  EXTENSION_APPROVAL_ALARM_STREAM_QUERY_KEYS,
  exportExtensionApprovalAlarmEvents,
  parseExtensionApprovalAlarmExportQuery,
  parseExtensionApprovalAlarmReplayQuery,
  parseExtensionApprovalAlarmStreamOptions,
  pipeExtensionApprovalAlarmStream,
  replayExtensionApprovalAlarmPage,
  type ExtensionApprovalAlarmEvent,
} from './extension-alarm-stream.ts';
import type { ExtensionApprovalAlarmReplicationConfig } from './extension-alarm-replication.ts';
import {
  EXTENSION_ALARM_SUBSCRIBERS_FILE,
  EXTENSION_ALARM_SUBSCRIBER_EVENTS_QUERY_KEYS,
  EXTENSION_ALARM_SUBSCRIBER_LEASE_QUERY_KEYS,
  EXTENSION_ALARM_SUBSCRIBER_LIST_QUERY_KEYS,
  parseExtensionAlarmSubscriberEpoch,
  parseExtensionAlarmSubscriberLeaseOwner,
  parseExtensionAlarmSubscriberLimit,
  type ExtensionApprovalAlarmSubscriberQuotaInput,
} from './extension-alarm-subscribers.ts';
import {
  DEFAULT_EXTENSION_ALARM_ARCHIVE_RETENTION_MS,
  DEFAULT_EXTENSION_ALARM_MAINTENANCE_INTERVAL_MS,
  EXTENSION_ALARM_ARCHIVE_DIRECTORY,
  EXTENSION_ALARM_ARCHIVE_QUERY_KEYS,
  parseExtensionApprovalAlarmArchiveQuery,
  type ExtensionAlarmArchiveCompression,
} from './extension-alarm-archive.ts';
import {
  EXTENSION_APPROVAL_FILE,
  EXTENSION_LIFECYCLE_CHECKPOINT_FILE,
  EXTENSION_LIFECYCLE_QUERY_KEYS,
  EXTENSION_LIFECYCLE_ROOT_DIRECTORY,
  ExtensionLifecycleSurface,
  parseExtensionLifecycleEventLimit,
  parseExtensionLifecycleSettings,
  type ExtensionLifecycleOutcome,
  type ExtensionLifecycleSettings,
  type ExtensionLifecycleSnapshot,
} from './extension-lifecycle.ts';
import { observeExtensionAuditPage, observeExtensionLifecycle } from './extension-observation.ts';
import { observeAwsConnectorPlaneFiles } from './workbench-aws-connectors.ts';
import {
  observeDvsConnectorPlaneFiles,
  projectDvsPullApproval,
} from './workbench-dvs-connectors.ts';
import { observeGcpConnectorPlaneFiles } from './workbench-gcp-connectors.ts';
import { observeWorkbenchAuditArchives } from './workbench-audit-archives.ts';
import { EXTENSION_ROLLOUT_FILE } from './extension-rollout-ledger.ts';
import { EXTENSION_RELEASE_FREEZE_WINDOWS_FILE } from './release-freeze-windows.ts';
import { EXTENSION_RELEASE_SIGNING_REVOCATIONS_FILE } from './release-signing-keys.ts';
import {
  EXTENSION_AUDIT_QUERY_KEYS,
  EXTENSION_RELEASE_GATE_FILE,
  EXTENSION_RELEASE_HISTORY_FILE,
  EXTENSION_UPGRADE_AUDIT_FILE,
  EXTENSION_UPGRADE_LEASE_FILE,
  ExtensionUpgradeSurface,
  parseExtensionAuditCursor,
  parseExtensionAuditLimit,
  parseExtensionReleaseOptions,
  parseExtensionReleaseRefreshBody,
  type ExtensionReleaseOptions,
  type ExtensionUpgradePorts,
} from './extension-upgrades.ts';
import {
  AWS_CONNECTOR_APPROVAL_FILE,
  AwsConnectorPushApprovalStore,
} from './aws-connector-approvals.ts';
import {
  AWS_CONNECTOR_REGISTRY_FILE,
  AwsConnectorRegistryStore,
} from './aws-connector-registry.ts';
import {
  GCP_CONNECTOR_REGISTRY_FILE,
  GCP_CREDENTIALS_FILE,
  GCP_HEALTH_PROBES_FILE,
  GcpConnectorRegistryStore,
  GcpCredentialsStore,
  GcpHealthHistoryStore,
} from './gcp-connector-registry.ts';
import {
  DVS_CONNECTOR_REGISTRY_FILE,
  DvsConnectorRegistryStore,
} from './dvs-connector-registry.ts';
import { DVS_DATA_PLANE_FILE, DvsDataPlaneStore } from './dvs-data-plane.ts';
import {
  DVS_PULL_APPROVAL_FILE,
  DvsPullApprovalStore,
} from './dvs-pull-approvals.ts';
import {
  WORKBENCH_AWS_STREAM_JOURNAL_FILE,
  WorkbenchAwsStreamJournalStore,
} from './workbench-aws-stream.ts';
import { WorkbenchAwsStreamSignalWatcher } from './workbench-aws-signals.ts';

const BASE_CAPABILITIES: readonly string[] = [
  'tables',
  'items',
  'batch-write',
  'range-scan',
  'idempotency',
  'persistent-wal',
  'jobs',
  'views',
  'transactions',
  'read-barrier',
  'cluster',
  'runtime',
  'queries',
  'manifests',
  'tenancy',
  'storage',
];

const TENANT_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PRINCIPAL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.@-]{0,47}$/;
const IAM_PRINCIPAL_PATTERN =
  /^arn:aws:iam::\d{12}:(?:root|(?:user|role)\/[A-Za-z0-9+=,.@_-]+(?:\/[A-Za-z0-9+=,.@_-]+)*)$/;
const IF_MATCH_PATTERN = /^"?v?(\d+)"?$/;
const TABLE_QUERY_KEYS = new Set(['include']);
const RAW_REQUEST_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'application/x-protobuf',
  'application/openmetrics-text',
  'text/plain',
  'application/octet-stream',
  'application/sparql-query',
  'application/sparql-update',
  'text/turtle',
  'application/n-triples',
  'application/rdf+xml',
  'application/trig',
  'application/n-quads',
  'multipart/form-data',
  'multipart/related',
  'multipart/mixed',
]);
const ITEMS_QUERY_KEYS = new Set(['partitionValue', 'sortFrom', 'sortTo', 'order', 'cursor', 'limit']);
const LIST_TABLES_QUERY_KEYS = new Set(['cursor', 'limit']);
const ITEM_QUERY_KEYS = new Set(['sortKey']);
const NO_QUERY_KEYS: ReadonlySet<string> = new Set();
const SNAPSHOT_APPROVAL_LIST_QUERY_KEYS: ReadonlySet<string> = new Set([
  'state',
  'limit',
  'operation',
  'q',
  'before',
]);
const SNAPSHOT_APPROVAL_OUTBOX_QUERY_KEYS: ReadonlySet<string> = new Set([
  'state',
  'priority',
  'limit',
  'before',
]);
const FREEZE_WINDOW_ARCHIVE_QUERY_KEYS: ReadonlySet<string> = new Set(['archivedBy', 'reason']);
const VIEW_LIST_QUERY_KEYS = new Set(['cursor', 'limit']);
const CANDIDATES_QUERY_KEYS = new Set(['cursor', 'limit']);
const JOBS_QUERY_KEYS = new Set(['cursor', 'limit', 'state', 'kind']);
const CLUSTER_QUERY_KEYS = new Set(['include']);
const BINDING_DELETE_QUERY_KEYS = new Set(['bindingId']);
const AUDIT_QUERY_KEYS = new Set(['writer']);
const APPROVAL_ALARM_ACTIVITY_QUERY_KEYS = new Set([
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
]);
const APPROVAL_ALARM_ACTIVITY_EXPORT_QUERY_KEYS = new Set([
  'format',
  'activity',
  'kind',
  'slotId',
  'approvalId',
  'actor',
  'since',
  'until',
]);
const CONSISTENCY_LEVELS: readonly string[] = ['EVENTUAL', 'STRONG', 'READ_YOUR_WRITES'];
const CLUSTER_INCLUDES: readonly string[] = [
  'topology',
  'balance',
  'liveness',
  'pools',
  'manifests',
  'views',
  'jobs',
  'groups',
  'federation',
  'dl',
  'drift',
  'capacity',
];

interface RequestContext {
  readonly method: string;
  readonly pathname: string;
  readonly url: URL;
  readonly headers: IncomingMessage['headers'];
  readonly tenant: string;
  readonly principal: string;
  readonly body: unknown;
  readonly bodyDigest?: string;
  readonly multipartParts?: readonly ResolvedGraphStorePart[];
  readonly idempotencyKey: string | undefined;
  readonly remoteAddress: string | undefined;
  readonly secure: boolean;
  readonly signal?: AbortSignal;
}

interface RawReply {
  readonly status: number;
  readonly contentType: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: string;
}

interface Reply {
  readonly status: number;
  readonly raw?: RawReply;
  readonly stream?: (res: ServerResponse) => Promise<void>;
  readonly applied: number;
  readonly results?: unknown;
  readonly duplicate?: boolean;
  readonly headers?: Readonly<Record<string, string>>;
  readonly barrier?: string;
  readonly projection?: string;
  readonly shutdown?: boolean;
  readonly extraChecks?: Readonly<Record<string, unknown>>;
  readonly explainExtra?: Readonly<Record<string, unknown>>;
  readonly via?: string;
}

export interface NovaServer {
  readonly config: UserConfig;
  readonly engine: Engine;
  readonly server: Server;
  readonly pg: PgServer | null;
  listen(): Promise<{
    host: string;
    port: number;
    pg?: { readonly host: string; readonly port: number };
    kafka?: {
      readonly host: string;
      readonly port: number;
      readonly tls?: { readonly host: string; readonly port: number };
    };
  }>;
  close(): Promise<void>;
}

function tableView(definition: TableDefinition): Record<string, unknown> {
  return {
    tableName: definition.name,
    state: 'ACTIVE',
    key: definition.key,
    indexes: definition.indexes,
    analyticsPolicy: definition.analyticsPolicy,
    createdAtLsn: definition.createdAtLsn,
    ...(definition.billingMode === undefined ? {} : { billingMode: definition.billingMode }),
    ...(definition.rcu === undefined ? {} : { rcu: definition.rcu }),
    ...(definition.wcu === undefined ? {} : { wcu: definition.wcu }),
    ...(definition.lifecycleRule === undefined ? {} : { lifecycleRule: definition.lifecycleRule }),
    ...(definition.archive === undefined ? {} : { archive: definition.archive }),
    links: { items: `/tables/${definition.name}/items` },
  };
}

/**
 * Resolve a table-level `archive` override before it reaches the engine: a
 * valid declaration is arbitrated against the object store registry for the
 * `archive` tier and the selected backend is echoed as the read-only
 * `archive.backendId`. Declarations with unknown fields or a client-supplied
 * `backendId` are rejected before any arbitration could freeze the registry.
 */
function resolveTableArchiveBody(body: unknown, registry: ObjectStoreRegistry): unknown {
  if (!isPlainObject(body)) return body;
  const archive = body['archive'];
  if (!isPlainObject(archive)) return body;
  const keys = Object.keys(archive);
  if (keys.includes('backendId')) {
    throw new NovaError('E_VALIDATION_FAILED', 'archive.backendId is read-only');
  }
  for (const key of keys) {
    if (key !== 'location' && key !== 'backendPriority') return body;
  }
  const location = archive['location'];
  if (typeof location !== 'string') return body;
  parseObjectStoreLocation(location, 'archive.location');
  const backendPriority =
    archive['backendPriority'] === undefined
      ? undefined
      : validateStorageTierBackendPriority(archive['backendPriority'], 'archive.backendPriority');
  const resolution = registry.resolve({ tier: 'archive', location }, backendPriority ?? []);
  return { ...body, archive: { ...archive, backendId: resolution.selected } };
}

function requestDigest(method: string, pathname: string, search: string, body: unknown): string {
  return chainDigest(`${method}\n${pathname}\n${search}\n${canonicalJson(body)}`);
}

function headerValue(header: string | string[] | undefined): string | undefined {
  // Node joins duplicate custom request headers into a single string.
  return header as string | undefined;
}

function idemContext(ctx: RequestContext): IdempotencyContext | undefined {
  if (ctx.idempotencyKey === undefined) return undefined;
  if (ctx.idempotencyKey.length === 0 || ctx.idempotencyKey.length > 128) {
    throw new NovaError('E_VALIDATION_FAILED', 'Idempotency-Key must be 1..128 characters');
  }
  return {
    scope: `tenant:${ctx.tenant}`,
    key: ctx.idempotencyKey,
    digest: requestDigest(ctx.method, ctx.pathname, ctx.url.search, ctx.bodyDigest ?? ctx.body),
  };
}

type InsertTableChange = Extract<TableChange, { kind: 'insert' }>;

function isInsertOnly(changes: readonly TableChange[]): changes is readonly InsertTableChange[] {
  return changes.every((change) => change.kind === 'insert');
}

function parseIfMatch(header: string | string[] | undefined): number | undefined {
  const value = headerValue(header);
  if (value === undefined) return undefined;
  const match = IF_MATCH_PATTERN.exec(value.trim());
  if (match === null) {
    throw new NovaError('E_VALIDATION_FAILED', 'If-Match must carry a version such as "v3"');
  }
  return Number(match[1]);
}

function parseIfNoneMatch(header: string | string[] | undefined): boolean {
  const value = headerValue(header);
  if (value === undefined) return false;
  if (value.trim() !== '*') {
    throw new NovaError('E_VALIDATION_FAILED', 'If-None-Match only accepts *');
  }
  return true;
}

function parseTenant(header: string | string[] | undefined): string {
  const value = headerValue(header);
  if (value === undefined) return 'default';
  if (!TENANT_PATTERN.test(value)) {
    throw new NovaError('E_VALIDATION_FAILED', 'X-Nova-Tenant must match [a-z0-9][a-z0-9-]{0,31}');
  }
  return value;
}

function parseLimitParam(url: URL): number | undefined {
  const raw = url.searchParams.get('limit');
  if (raw === null) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new NovaError('E_VALIDATION_FAILED', 'limit must be a positive integer');
  }
  return Number(raw);
}

function rejectUnknownKeys(value: Record<string, unknown>, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new NovaError('E_VALIDATION_FAILED', `${what}.${key} is not a supported field`);
    }
  }
}

function requireObjectBody(body: unknown): Record<string, unknown> {
  if (!isPlainObject(body)) {
    throw new NovaError('E_VALIDATION_FAILED', 'request body must be a JSON object');
  }
  return body;
}

function requireEmptyBody(body: unknown): void {
  if (body === undefined) return;
  const record = requireObjectBody(body);
  rejectUnknownKeys(record, [], 'body');
}

function projectionBody(
  body: unknown,
  allowed: readonly string[],
): Record<string, unknown> {
  if (body === undefined) return {};
  if (!isPlainObject(body)) {
    throw new NovaError('E_ONTOLOGY_BAD_QUERY', 'request body must be a JSON object');
  }
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      throw new NovaError('E_ONTOLOGY_BAD_QUERY', `body.${key} is not a supported field`);
    }
  }
  return body;
}

function parseProjectionEpoch(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
    throw new NovaError('E_ONTOLOGY_BAD_QUERY', 'epoch must be a non-negative integer');
  }
  return raw;
}

function parseProjectionData(raw: unknown): readonly RdfTriple[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new NovaError('E_ONTOLOGY_BAD_QUERY', 'data must be an array of N-Triples statements');
  }
  const triples: RdfTriple[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') {
      throw new NovaError('E_ONTOLOGY_BAD_QUERY', 'data entries must be N-Triples strings');
    }
    let parsed: RdfTriple[];
    try {
      parsed = parseNTriples(entry);
    } catch {
      throw new NovaError('E_ONTOLOGY_BAD_QUERY', 'data entry is not valid N-Triples');
    }
    if (parsed.length !== 1) {
      throw new NovaError('E_ONTOLOGY_BAD_QUERY', 'each data entry must hold exactly one triple');
    }
    triples.push(parsed[0]!);
  }
  return triples;
}

function itemPathKey(table: TableDefinition, pathKey: string, url: URL): ItemKey {
  const sortKey = url.searchParams.get('sortKey');
  if (table.key.sortKey !== undefined) {
    if (sortKey === null || sortKey.length === 0) {
      throw new NovaError('E_VALIDATION_FAILED', 'sortKey query parameter is required for this table');
    }
    return { partitionKey: pathKey, sortKey };
  }
  if (sortKey !== null) {
    throw new NovaError('E_VALIDATION_FAILED', 'this table has no sort key');
  }
  return { partitionKey: pathKey };
}

function checkQueryKeys(url: URL, allowed: ReadonlySet<string>): void {
  for (const name of url.searchParams.keys()) {
    if (!allowed.has(name)) {
      throw new NovaError('E_VALIDATION_FAILED', `query parameter ${name} is not supported here`);
    }
  }
}

async function readBody(req: IncomingMessage, maxBytes: number, raw = false): Promise<unknown> {
  const declared = req.headers['content-length'];
  if (declared !== undefined && Number(declared) > maxBytes) {
    throw new NovaError('E_PAYLOAD_TOO_LARGE', `request body exceeds ${maxBytes} bytes`);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > maxBytes) {
      throw new NovaError('E_PAYLOAD_TOO_LARGE', `request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buffer);
  }
  if (total === 0) return undefined;
  const contentType = headerValue(req.headers['content-type']);
  const mediaType = contentType === undefined ? '' : contentType.split(';')[0]!.trim().toLowerCase();
  if (raw || RAW_REQUEST_MEDIA_TYPES.has(mediaType)) {
    return Buffer.concat(chunks);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (contentType !== undefined && contentType.toLowerCase().startsWith('application/x-www-form-urlencoded')) {
    const form: Record<string, string | string[]> = {};
    for (const [key, value] of new URLSearchParams(text)) {
      const existing = form[key];
      if (existing === undefined) form[key] = value;
      else if (Array.isArray(existing)) existing.push(value);
      else form[key] = [existing, value];
    }
    return form;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new NovaError('E_BAD_JSON', 'request body is not valid JSON');
  }
}

interface MultipartBodyResult {
  readonly parts: readonly ResolvedGraphStorePart[];
  readonly digest: string;
}

async function readGraphStoreMultipart(
  req: IncomingMessage,
  url: URL,
  contentType: string | undefined,
  maxBytes: number,
): Promise<MultipartBodyResult> {
  const declared = req.headers['content-length'];
  if (declared !== undefined && Number(declared) > maxBytes) {
    throw new NovaError('E_PAYLOAD_TOO_LARGE', `request body exceeds ${maxBytes} bytes`);
  }
  const parser = createGraphStoreMultipartStream(contentType, url);
  const hash = createHash('sha256');
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > maxBytes) {
      throw new NovaError('E_PAYLOAD_TOO_LARGE', `request body exceeds ${maxBytes} bytes`);
    }
    hash.update(buffer);
    parser.push(buffer);
  }
  return { parts: parser.finish(), digest: hash.digest('hex') };
}

function resolvePrincipal(config: UserConfig, headers: IncomingMessage['headers']): string {
  if (config.auth.mode === 'none') {
    const principal = headerValue(headers['x-novadb-principal']) ?? headerValue(headers['x-nova-principal']);
    if (principal === undefined) return 'root@platform';
    if (!PRINCIPAL_PATTERN.test(principal) && !IAM_PRINCIPAL_PATTERN.test(principal)) {
      throw new NovaError('E_VALIDATION_FAILED', 'X-Nova-Principal is malformed');
    }
    return principal;
  }
  const header = headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    throw new NovaError('E_UNAUTHORIZED', 'Bearer token is required');
  }
  const presented = createHash('sha256').update(header.slice('Bearer '.length)).digest();
  let matched: string | null = null;
  for (const entry of config.auth.tokens) {
    const separator = entry.indexOf(':');
    const principal = separator > 0 ? entry.slice(0, separator) : 'root@platform';
    const token = separator > 0 ? entry.slice(separator + 1) : entry;
    const expected = createHash('sha256').update(token).digest();
    if (timingSafeEqual(presented, expected)) {
      matched = principal;
    }
  }
  if (matched === null) {
    throw new NovaError('E_UNAUTHORIZED', 'Bearer token is not recognized');
  }
  return matched;
}

function dataPlaneOperation(
  method: string,
  pathname: string,
  ontologyEnabled: boolean,
  contentType: string | undefined,
): string | null {
  if (pathname === '/queries') return 'novadb.query:execute';
  if (pathname === '/sparql/graph' && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    return 'novadb.table:write';
  }
  if (
    pathname === '/sparql' &&
    method === 'POST' &&
    contentType !== undefined &&
    contentType.split(';')[0]!.trim().toLowerCase() === 'application/sparql-update'
  ) {
    return 'novadb.table:write';
  }
  if (isSparqlProtocolPath(pathname)) return 'novadb.query:execute';
  if (ontologyEnabled) {
    if (pathname === '/v1/ontology/query') return 'novadb.ontology.projection:query';
    if (pathname === '/v1/ontology/reasoning/entail') return 'novadb.ontology.projection:entail';
    if (pathname === '/v1/ontology/reasoning/validate') return 'novadb.ontology.projection:validate';
    if (pathname === '/v1/ontology/reasoning/traverse') return 'novadb.ontology.projection:query';
    if (pathname === '/v1/ontology/documents/current') return 'novadb.ontology.document:read';
    if (pathname === '/v1/ontology/grounding/ground') return 'novadb.ontology.grounding:ground';
    if (pathname === '/v1/ontology/grounding/resolve') return 'novadb.ontology.grounding:resolve';
    if (pathname === '/v1/ontology/grounding/bridges') return 'novadb.ontology.grounding:read';
  }
  if (pathname === '/views' || pathname.startsWith('/views/')) {
    return method === 'GET' ? 'novadb.view:read' : 'novadb.table:write';
  }
  if (pathname === '/snapshots' || pathname.startsWith('/snapshots/')) {
    return method === 'GET' ? 'novadb.table:read' : 'novadb.table:write';
  }
  if (
    pathname === '/tables' ||
    pathname.startsWith('/tables/') ||
    pathname === '/manifests' ||
    pathname.startsWith('/manifests/') ||
    pathname === '/jobs' ||
    pathname.startsWith('/jobs/') ||
    pathname === '/transactions'
  ) {
    return method === 'GET' ? 'novadb.table:read' : 'novadb.table:write';
  }
  return null;
}

function writeProblem(
  res: ServerResponse,
  error: NovaError,
  routeHeaders: Readonly<Record<string, string>>,
): void {
  const body = Buffer.from(JSON.stringify(error.toProblem()), 'utf8');
  const retryAfter = error.context?.retryAfterSeconds;
  const headers = (error as { readonly headers?: unknown }).headers;
  const extraHeaders: Record<string, string> = {};
  if (typeof headers === 'object' && headers !== null && !Array.isArray(headers)) {
    for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
      if (typeof value === 'string') extraHeaders[name] = value;
    }
  }
  res.writeHead(error.status, {
    ...routeHeaders,
    'content-type': 'application/problem+json; charset=utf-8',
    'content-length': String(body.length),
    ...extraHeaders,
    ...(typeof retryAfter === 'number' ? { 'retry-after': String(retryAfter) } : {}),
  });
  res.end(body);
}

function writeOpenAiError(
  res: ServerResponse,
  formatted: { readonly status: number; readonly body: Record<string, unknown> },
): void {
  const body = Buffer.from(JSON.stringify(formatted.body), 'utf8');
  res.writeHead(formatted.status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
  });
  res.end(body);
}

function writeEnvelope(res: ServerResponse, reply: Reply, capabilities: readonly string[]): void {
  if (reply.raw !== undefined) {
    const body = Buffer.from(reply.raw.body, 'utf8');
    res.writeHead(reply.raw.status, {
      'content-type': reply.raw.contentType,
      'content-length': String(body.length),
      ...(reply.raw.headers ?? {}),
    });
    res.end(body);
    return;
  }
  if (reply.status === 204) {
    const headers: Record<string, string> = { ...reply.headers };
    headers['x-nova-applied'] = String(reply.applied);
    res.writeHead(204, headers);
    res.end();
    return;
  }
  const body: Envelope = envelope(reply.results, {
    applied: reply.applied,
    idempotentDuplicate: reply.duplicate ?? false,
    capabilities,
    ...(reply.barrier === undefined ? {} : { readBarrier: reply.barrier }),
    ...(reply.via === undefined ? {} : { via: reply.via }),
    ...(reply.projection === undefined ? {} : { projection: reply.projection }),
    ...(reply.extraChecks === undefined ? {} : { extraChecks: reply.extraChecks }),
    ...(reply.explainExtra === undefined ? {} : { explainExtra: reply.explainExtra }),
  });
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(reply.status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(payload.length),
    ...reply.headers,
  });
  res.end(payload);
}

function parseBatchBody(body: Record<string, unknown>): {
  mutations: BatchMutation[];
  conditions: WriteCondition[];
} {
  rejectUnknownKeys(body, ['items', 'conditions'], 'body');
  if (!Array.isArray(body.items)) {
    throw new NovaError('E_VALIDATION_FAILED', 'body.items must be a non-empty array');
  }
  const mutations: BatchMutation[] = body.items.map((raw, index) => {
    const item = requireObjectBody(raw);
    rejectUnknownKeys(item, ['key', 'op', 'value'], `items[${index}]`);
    const op = item.op ?? 'PUT';
    if (op !== 'PUT' && op !== 'DELETE') {
      throw new NovaError('E_VALIDATION_FAILED', `items[${index}].op must be PUT or DELETE`);
    }
    if (op === 'PUT') {
      if (!('value' in item)) {
        throw new NovaError('E_VALIDATION_FAILED', `items[${index}].value is required for PUT`);
      }
      return { op, key: item.key as ItemKey, value: item.value as JsonValue };
    }
    if ('value' in item) {
      throw new NovaError('E_VALIDATION_FAILED', `items[${index}].value must be absent for DELETE`);
    }
    return { op, key: item.key as ItemKey };
  });
  const rawConditions = body.conditions ?? [];
  if (!Array.isArray(rawConditions)) {
    throw new NovaError('E_VALIDATION_FAILED', 'body.conditions must be an array');
  }
  const conditions: WriteCondition[] = rawConditions.map((raw, index) => {
    const condition = requireObjectBody(raw);
    rejectUnknownKeys(condition, ['key', 'kind', 'version'], `conditions[${index}]`);
    const kind = condition.kind;
    if (kind !== 'NOT_EXISTS' && kind !== 'EXISTS' && kind !== 'VERSION_EQ') {
      throw new NovaError('E_VALIDATION_FAILED', `conditions[${index}].kind is not supported`);
    }
    return {
      key: condition.key as ItemKey,
      kind,
      ...(kind === 'VERSION_EQ' ? { version: condition.version as number } : {}),
    };
  });
  return { mutations, conditions };
}

function parseClusterIncludes(url: URL): ReadonlySet<string> {
  const selected = new Set<string>();
  for (const value of url.searchParams.getAll('include')) {
    for (const token of value.split(',')) {
      if (token === 'all') {
        for (const name of CLUSTER_INCLUDES) selected.add(name);
        continue;
      }
      if (!CLUSTER_INCLUDES.includes(token)) {
        throw new NovaError('E_VALIDATION_FAILED', `include token ${token} is not supported`);
      }
      selected.add(token);
    }
  }
  return selected;
}

export interface NovaServerOptions {
  readonly ai?: AiPlaneOptions;
  /**
   * GCP extension gateway options: upstream REST endpoint override (emulators
   * and tests), request timeout, injected bearer token source and a
   * driver/credential extension hook. Omitted keeps the official GCP hosts
   * without an access token. The connector registry persists under `dataDir`
   * in `gcp-connectors.json` unless a persistence override is supplied.
   */
  readonly gcp?: GcpGatewayOptions;
  /**
   * Virtualization extension options: connector driver overrides, an injected
   * peer token source and the peer request timeout. Omitting them keeps the
   * built-in `novadb` HTTP driver with a five second timeout and no
   * authorization header.
   */
  readonly virtualization?: VirtualizationGatewayOptions;
  /**
   * Pluggable object store registry backing the `/admin/storage` control
   * routes. Registrations stay open until the first resolution freezes the
   * registry; omitting this option registers the built-in `memory` and `file`
   * backends, while other schemes answer `E_NO_BACKEND` until an extension
   * contributes them.
   */
  readonly objectStoreRegistry?: ObjectStoreRegistry;
  /**
   * Declared storage tiers backing `GET /admin/storage/tiers`. Omitting this
   * option builds the catalog from `config.storage.tiers`; when that is absent
   * the four built-in local tiers apply.
   */
  readonly storageTiers?: StorageTierCatalog;
  /**
   * Codec applied to chunks of newly captured archive snapshots: optional
   * `gzip` compression and optional application-layer `aes-256-gcm`
   * encryption with a base64-encoded 32-byte key. Chunks keep their codec
   * metadata in the snapshot descriptor and are decoded according to that
   * descriptor on restore, so the configured key only needs to be present on
   * nodes that restore encrypted snapshots. Defaults to identity compression
   * without encryption.
   */
  readonly snapshotCodec?: SnapshotCodecOptions;
  /**
   * Multipart resumable upload sessions under `/admin/storage/uploads`:
   * session lifetime in milliseconds (default 24 hours, bounded to 1 second
   * through 7 days). Parts and sessions persist across restarts under
   * `dataDir`.
   */
  readonly storageUploads?: StorageUploadsOptions;
  /**
   * Storage activity journal backing `GET /snapshots/events`,
   * `GET /snapshots/events/history`, `GET /snapshots/events/export` and
   * `GET /snapshots/events/metrics`: per-tenant retained record count
   * (default 256, bounded to 4096), optional age bound in milliseconds
   * (`0` or omitted keeps capacity-only retention), optional global byte
   * budget across tenants (256..1073741824, `0` disables), optional
   * background sweep interval (1000..3600000 ms, `0` disables, requires a
   * positive `maxAgeMs`) and optional default byte bound for backpressured
   * stream queues (`0` keeps only the frame-count bound, otherwise
   * 256..4194304). Records persist under `dataDir` in `storage-events.json`
   * so sequences and replay windows survive restarts.
   */
  readonly storageEvents?: {
    readonly capacity?: number | undefined;
    readonly maxAgeMs?: number | undefined;
    readonly maxBytes?: number | undefined;
    readonly pruneIntervalMs?: number | undefined;
    readonly queueMaxBytes?: number | undefined;
  };
  /**
   * Scheduled archive snapshot capture and retention scheduling: optional
   * clock returning epoch milliseconds for deterministic tests and an optional
   * background tick interval (default 30 seconds, `null` disables the timer;
   * `POST /snapshots/schedules/tick` always runs due schedules on demand).
   */
  readonly snapshotSchedules?: SnapshotSchedulesOptions;
  /**
   * Durable ledger of in-flight and finished snapshot schedule runs. Every
   * run opens a `running` record that is closed with `captured`, `failed`,
   * `replaced` or `lease_lost`; runs left behind by a dead process are
   * recovered as `abandoned` on startup and on ticks. Optional `stateFile`
   * overrides the state document `snapshot-schedule-run-ledger.json` under
   * `dataDir` and `capacity` bounds retained records (`10` to `4096`, default
   * `256`). Reads and recovery are served by
   * `GET /snapshots/schedules/runs` and
   * `POST /snapshots/schedules/runs/recover`.
   */
  readonly snapshotScheduleRunLedger?: SnapshotScheduleRunLedgerOptions;
  /**
   * Cross-node replication of the storage activity journal and the snapshot
   * schedule job ledger: `sources` names the peer nodes pulled in order on
   * every round, each through `GET /snapshots/events/history`,
   * `GET /snapshots/schedules` and `GET /snapshots/schedules/:id/jobs`.
   * Optional `intervalMs` sets the background pull interval (default 2
   * seconds, `null` disables the timer); `stateFile` overrides the state
   * document `storage-fleet-replication.json` under `dataDir`. Omit this
   * option to disable replication and answer `404` on `/snapshots/fleet`
   * routes.
   */
  readonly storageFleetReplication?: StorageFleetReplicationOptions;
  /**
   * Cluster-wide hybrid logical clock and causal watermark served by
   * `GET /cluster/clock`, `POST /cluster/clock/observe`,
   * `GET /cluster/watermark` and `POST /cluster/watermark/wait`. `nodeId` is
   * required and embeds every local stamp; optional `stateFile` and
   * `watermarkStateFile` override the state documents under `dataDir` and
   * `now` injects the physical clock for deterministic tests. Omit this
   * option to disable the routes (they answer `404`). When fleet replication
   * is configured the peer clock observed by every pull or push ingestion
   * also feeds the clock and the causal watermark.
   */
  readonly clusterClock?: ClusterClockOptions;
  /**
   * Causally consistent session tokens served by `POST /cluster/sessions`,
   * `GET /cluster/sessions`, `GET` and `DELETE /cluster/sessions/:id`,
   * `POST /cluster/sessions/:id/advance`, `POST /cluster/sessions/:id/await`
   * and `POST /cluster/sessions/token/await`. A session records a causal
   * floor stamped by the cluster clock; awaiting it (or awaiting a presented
   * token) resolves when the unified watermark covers that floor. Optional
   * `stateFile` overrides `cluster-sessions.json` under `dataDir`, `capacity`
   * and `ttlMs` bound retention and lifetime, and `now` injects the physical
   * clock. Requires `clusterClock`; omit this option to disable the routes
   * (they answer `404`).
   */
  readonly clusterSessions?: ClusterSessionOptions;
  /**
   * Bidirectional object-manifest replication register served by
   * `POST /cluster/replication/records`, `GET /cluster/replication/records`,
   * `GET /cluster/replication/export`, `GET /cluster/replication/changes`,
   * `POST /cluster/replication/merge`, `GET /cluster/replication/conflicts`,
   * `POST /cluster/replication/conflicts/:id/resolve`,
   * `GET /cluster/replication/resolutions`,
   * `GET /cluster/replication/stream` and
   * `GET /cluster/replication/metrics`. Local writes are stamped by the
   * cluster clock and merge folds peer exports into one register with
   * deterministic conflict resolution: causal overwrites resolve silently,
   * concurrent differing payloads are recorded and resolved by stamp (or by
   * payload digest when a corrupted pair reuses one stamp). A reviewer can
   * settle one active conflict by keeping the deterministic winner or adopting
   * the loser payload as a fresh local version; every decision is appended to
   * a bounded resolution audit log. Optional `stateFile` overrides
   * `cluster-replication.json` under `dataDir`, `capacity` and
   * `conflictCapacity` bound retention and `now` injects the clock used for
   * conflict and resolution timestamps. `GET /cluster/replication/changes`
   * pages entries by monotonic revision behind a per-process `epoch` and
   * `GET /cluster/replication/metrics` exports register, synchronizer and
   * directory counters as JSON or Prometheus text. Evicting an entry advances
   * the retained floor, so a change cursor below it is rejected with `410`
   * `E_CLUSTER_REPLICATION_CURSOR_EXPIRED` carrying the current cursor and
   * epoch. The unified `GET /metrics` endpoint composes this export with the
   * storage event and run progress exports into one Prometheus document.
   * Requires `clusterClock`; omit this option to disable the routes (they
   * answer `404`).
   */
  readonly clusterReplication?: ClusterReplicationOptions;
  /**
   * Background synchronization of the cluster replication register served by
   * `GET /cluster/replication/sync` and `POST /cluster/replication/sync/tick`.
   * Each round pushes the local export to every configured peer in merge-sized
   * chunks and then pulls the peer export into the local ledger. Peers may be
   * limited to `push` or `pull`, and each peer keeps independent health with
   * exponential backoff for failed rounds; a forced tick contacts peers still
   * inside their backoff window. Optional `stateFile` overrides
   * `cluster-replication-sync.json` under `dataDir`, `intervalMs` sets the
   * background cadence (`null` disables scheduled rounds), `backoffBaseMs`,
   * `backoffMaxMs` and `timeoutMs` tune retries and `fetch`/`now` inject the
   * transport and clock. Pulls consume the peer change feed incrementally and
   * persist their cursor; `GET /cluster/replication/peers` and
   * `POST /cluster/replication/peers/refresh` expose the observational peer
   * directory, which refreshes itself on `intervalMs` as well. Requires
   * `clusterReplication` (and therefore `clusterClock`); omit this option to
   * disable the routes (they answer `404`).
   */
  readonly clusterReplicationSync?: ClusterReplicationSyncOptions;
  /**
   * Cross-process conditional-write ledger for stored objects served by
   * `GET /storage/object-ledger`, `GET /storage/object-ledger/head` and
   * `POST /storage/object-ledger/commit`. Each committed write owns a
   * monotonic per-object generation and content ETag; conditional commits
   * check `ifMatch`, `ifNoneMatch` and `expectedGeneration` under a
   * cross-process lock and settle atomically. Optional `stateFile` overrides
   * the document under `dataDir`; `capacity`, `now`, `lockTimeoutMs` and
   * `lockStaleMs` tune retention, clock injection and lock timing. Omit this
   * option to disable the routes (they answer `404`).
   */
  readonly storageWriteLedger?: StorageWriteLedgerOptions;
  /**
   * Durable step-level run progress journal served by
   * `POST /snapshots/runs/progress`, `POST /snapshots/runs/progress/:runId/steps`,
   * `POST /snapshots/runs/progress/:runId/complete`,
   * `GET /snapshots/runs/progress/:runId` and
   * `GET /snapshots/runs/progress/metrics`. Every transition records a typed
   * reason and a globally sequenced event for incremental replay. Optional
   * `stateFile` overrides the document under `dataDir`; `capacity`, `now`,
   * `lockTimeoutMs` and `lockStaleMs` tune retention, clock injection and lock
   * timing. Omit this option to disable the routes (they answer `404`).
   */
  readonly runProgress?: RunProgressOptions;
  /**
   * Human-in-the-loop approval gates for destructive snapshot operations.
   * `operations` names which of `restore`, `delete` and `recycle` open a
   * pending approval record and answer `202` instead of executing
   * immediately; approving the record executes the bound operation once.
   * Optional `ttlMs` bounds the pending lifetime (`null` disables expiry),
   * `approvers` narrows who may decide, `forbidSelfApproval` blocks the
   * requester from deciding and `now` injects the clock. Pending approvals
   * persist under `dataDir`.
   */
  readonly snapshotApprovals?: SnapshotApprovalsOptions;
  /**
   * Optional outbound webhook configuration receiving Workbench overview
   * alert notifications. Accepts either the single-webhook shape (`url` with
   * optional token, secret and budgets) or the grouped shape (`receivers`
   * with optional `routes` and `inhibitions`). When set, every transition
   * into `firing` or back to `inactive` is queued per selected receiver in
   * `dataDir/workbench-overview-alert-outbox.json` and delivered with bounded
   * retries, exponential backoff, dead-letter replay and optional per-receiver
   * bearer token or HMAC-SHA256 signing. Inhibitions suppress firing events
   * while a source rule is firing, and receivers with a repeat interval
   * re-notify sustained firing rules. Receivers may request a `slack`
   * delivery format for chat-compatible `{ text }` payloads, `pagerduty` or
   * `opsgenie` on-call formats keyed by the receiver token, or `email` for
   * plain-text SMTP mail configured through the receiver `email` object, and
   * a retry jitter ceiling to spread retry bursts.
   */
  readonly overviewAlertNotify?: WorkbenchOverviewAlertNotifyInput;
  /**
   * Optional interval in milliseconds for a background delivery scheduler
   * that flushes due alert batches, repeats and retries without waiting for an
   * overview read. Requires `overviewAlertNotify`; an integer in 10..3600000.
   */
  readonly overviewAlertDeliveryIntervalMs?: number;
  /**
   * Optional external append-only audit sink receiving every Workbench
   * overview alert audit event (receiver mutations, secret rotations,
   * delivery replays, inbound receipts and silence lifecycle changes) in
   * ascending sequence order. Batches post to `url` with an idempotency
   * header, optional bearer token and optional HMAC-SHA256 signature; failed
   * attempts keep the batch pending with exponential backoff and the backlog
   * persists under `dataDir` across restarts. Delivery state is exposed by
   * `GET /workbench/overview/alerts/audit/sink`. Omit this option to disable
   * external shipping.
   */
  readonly overviewAlertAuditSink?: WorkbenchOverviewAlertAuditSinkInput;
  /**
   * Optional roles permitted to create, edit and delete overview alert
   * silences, read from the `x-novadb-roles` request header. Absent leaves
   * silence mutations open to any caller; a present list must name 1..8
   * distinct printable role names and callers without one of them are
   * rejected with 403 `E_VIEW_FORBIDDEN`.
   */
  readonly overviewAlertSilenceRoles?: readonly string[];
  /**
   * Whether a silence creator (matching `x-novadb-principal`) may edit or
   * delete the silences they created without holding one of
   * `overviewAlertSilenceRoles`. Defaults to `false`; legacy silences without
   * a creator never qualify.
   */
  readonly overviewAlertSilenceOwnerActions?: boolean;
  /**
   * Optional roles permitted to create, replace and remove runtime alert
   * receivers. Absent leaves receiver management open to any caller.
   */
  readonly overviewAlertReceiverRoles?: readonly string[];
  /**
   * Optional roles permitted to read alert rules, silences, receivers and
   * deliveries (and to replay dead deliveries). Absent leaves reads open.
   */
  readonly overviewAlertReadRoles?: readonly string[];
  /**
   * Optional roles permitted to save and remove shared overview history
   * views, read from the `x-novadb-roles` request header. A caller that owns
   * the view may always replace or delete it; private views only ever belong
   * to their owner. Absent leaves shared view mutations open to any caller.
   */
  readonly overviewHistoryViewRoles?: readonly string[];
  /**
   * Optional roles permitted to delete retained overview history samples
   * through `DELETE /workbench/overview/history`, read from the
   * `x-novadb-roles` request header. Absent leaves range deletion open to any
   * caller.
   */
  readonly overviewHistoryRetainRoles?: readonly string[];
  /**
   * Optional roles permitted to approve or reject AWS push approvals through
   * `POST /workbench/aws/push-approvals/:approvalId/approve` and `/reject`,
   * read from the `x-novadb-roles` request header. Absent leaves both decision
   * routes open to any caller; a present list must name 1..8 distinct printable
   * role names and callers without one of them receive `403 E_VIEW_FORBIDDEN`.
   */
  readonly awsPushApprovalRoles?: readonly string[];
  /**
   * Optional roles permitted to approve or reject DVS pull approvals through
   * `POST /workbench/dvs/pull-approvals/:approvalId/approve` and `/reject`,
   * read from the `x-novadb-roles` request header. Absent leaves both decision
   * routes open to any caller; a present list must name 1..8 distinct printable
   * role names and callers without one of them receive `403 E_VIEW_FORBIDDEN`.
   */
  readonly dvsPullApprovalRoles?: readonly string[];
  /**
   * Optional download approval interceptor for the Workbench download routes
   * (`GET /workbench/overview/history/export`,
   * `GET /workbench/extensions/alarm-activity/export` and
   * `GET /workbench/transcript`). When enabled, a caller without one of
   * `bypassRoles` receives `202` with a pending approval instead of the file;
   * a second person approves or rejects it through
   * `POST /workbench/download-approvals/:approvalId/approve` or `/reject`, and
   * the approved identifier is presented in `x-novadb-download-approval` to
   * redeem it exactly once for the same download. Approvals persist under
   * `dataDir` in `workbench-download-approvals.json`. Omit this option to
   * disable the interceptor.
   */
  readonly workbenchDownloadApproval?: WorkbenchDownloadApprovalOptions;
  /**
   * Optional interval in milliseconds for a background scheduler that flushes
   * due download approval notification deliveries and retries without waiting
   * for a request. Requires `workbenchDownloadApproval.notify`; an integer in
   * 10..3600000, defaulting to 5000 when notifications are configured.
   */
  readonly workbenchDownloadApprovalDeliveryIntervalMs?: number;
  /** Optional tuning for the monitor metrics-index snapshot store. */
  readonly monitorIndexSnapshots?: {
    readonly debounceMs?: number | undefined;
    readonly readDirs?: readonly string[] | undefined;
    readonly columnar?: boolean | undefined;
  };
  /**
   * Host ports that make extension upgrade control real. Without them the
   * server omits the `extension-upgrade` capability and every
   * `/control/extensions` route answers `503 E_UPGRADE_UNAVAILABLE`.
   */
  readonly extensionUpgrades?: ExtensionUpgradePorts;
  /**
   * Declarative extension releases: a JSON manifest whose declared slot
   * versions are applied through the extension-upgrade surface. Requires
   * `extensionUpgrades` ports and is validated before the engine opens.
   */
  readonly extensionReleases?: ExtensionReleaseOptions;
  /**
   * Extension lifecycle control: install, load, start, stop, unload, restart,
   * uninstall and rolling update over the upstream lifecycle manager. An
   * optional approval gate can require human or external-system approval before
   * any action runs; pending approvals are decided through the
   * `/control/extensions/lifecycle/approvals` routes. Without this option the
   * server omits the `extension-lifecycle` capability and every
   * `/control/extensions/lifecycle` route answers `503
   * E_EXTENSION_LIFECYCLE_UNAVAILABLE`.
   */
  readonly extensionLifecycle?: ExtensionLifecycleSettings;
  /**
   * Cross-node extension alarm coordination: share one sequence ledger between
   * writers and replicate remote nodes' alarm streams into this node. Requires
   * `extensionLifecycle` and is ignored without it.
   */
  readonly extensionAlarmFederation?: ExtensionAlarmFederationOptions;
  /**
   * Tiered alarm archive and background disk maintenance: reclaimed events are
   * archived under `dataDir` before the journal is pruned and expired archive
   * segments are removed on the maintenance interval. Requires
   * `extensionLifecycle` and is ignored without it.
   */
  readonly extensionAlarmArchive?: ExtensionAlarmArchiveOptions;
  /**
   * Push-based alarm journal watching: the node follows its alarm journal with
   * `fs.watch` so external writers are reflected without waiting for the poll
   * interval. Enabled by default; `{ enabled: false }` keeps polling only.
   */
  readonly extensionAlarmWatch?: ExtensionAlarmWatchOptions;
  /**
   * Durable named alarm subscribers and per-tenant quotas. Enabled by default
   * with a registry file under `dataDir` and the built-in tenant limits;
   * `{ enabled: false }` keeps cursors, overrides and usage in memory only.
   */
  readonly extensionAlarmSubscribers?: ExtensionAlarmSubscribersOptions;
}

/** Named alarm subscriber registry bounds for one server instance. */
export interface ExtensionAlarmSubscribersOptions {
  /** Set `false` to keep cursors, quotas and usage in memory only; defaults to durable storage. */
  readonly enabled?: boolean;
  /** Default per-tenant subscriber limits before any per-tenant override. */
  readonly quota?: ExtensionApprovalAlarmSubscriberQuotaInput;
  /** Visibility timeout for read pages, in milliseconds; omitted keeps stateless peeks. */
  readonly ackWaitMs?: number;
}

/** Push-based alarm journal watching bounds for one server instance. */
export interface ExtensionAlarmWatchOptions {
  /** Set `false` to disable journal watching and keep polling only; defaults to enabled. */
  readonly enabled?: boolean;
  /** Debounce window coalescing journal change events, in milliseconds; defaults to 10. */
  readonly debounceMs?: number;
  /** Delay before retrying a failed watcher, in milliseconds; defaults to 1000. */
  readonly retryMs?: number;
}

/** Shared alarm sequencing and remote alarm replication for one node. */
export interface ExtensionAlarmFederationOptions {
  /** Shared sequence ledger file; omitted keeps local per-stream numbering. */
  readonly sequenceLedgerFile?: string;
  /** Remote alarm streams replicated into this node; omitted disables replication. */
  readonly replication?: ExtensionApprovalAlarmReplicationConfig;
}

/** Tiered alarm archive bounds for one server instance. */
export interface ExtensionAlarmArchiveOptions {
  /** Set `false` to disable tiered alarm archival and background maintenance; defaults to enabled. */
  readonly enabled?: boolean;
  /** Oldest age an archived segment stays on disk, in milliseconds; defaults to seven days. */
  readonly retentionMs?: number;
  /** Interval between background maintenance runs, in milliseconds; defaults to thirty seconds. */
  readonly intervalMs?: number;
  /** Segment encoding: `'gzip'` (default) writes `.jsonl.gz`; `'none'` writes plain `.jsonl`. */
  readonly compression?: ExtensionAlarmArchiveCompression;
  /** Gzip level (1..9) used when `compression` is `'gzip'`; defaults to 6. */
  readonly compressionLevel?: number;
  /**
   * AES-256-GCM key protecting new archive segments at rest, as a 32-byte
   * `Uint8Array` or 64 hexadecimal characters; omitted writes plain segments.
   */
  readonly encryptionKey?: Uint8Array | string;
  /** Symmetric jitter ratio in [0, 1] applied to maintenance delays; defaults to 0.2. */
  readonly jitterRatio?: number;
  /** Ceiling in milliseconds for exponential backoff after failed maintenance runs; defaults to 300000. */
  readonly backoffMaxMs?: number;
}

type WorkbenchLifecycleRunner = (
  lifecycle: ExtensionLifecycleSurface,
  slotId: string,
  body: unknown,
  actor: string | undefined,
) => Promise<ExtensionLifecycleOutcome<ExtensionLifecycleSnapshot>>;

const WORKBENCH_LIFECYCLE_RUNNERS: Record<
  Exclude<WorkbenchExtensionLifecycleAction, 'rolling-update'>,
  WorkbenchLifecycleRunner
> = {
  install: (lifecycle, slotId, body, actor) => lifecycle.install(slotId, body, actor),
  load: (lifecycle, slotId, body, actor) => lifecycle.load(slotId, body, actor),
  start: (lifecycle, slotId, body, actor) => lifecycle.start(slotId, body, actor),
  stop: (lifecycle, slotId, body, actor) => lifecycle.stop(slotId, body, actor),
  unload: (lifecycle, slotId, body, actor) => lifecycle.unload(slotId, body, actor),
  restart: (lifecycle, slotId, body, actor) => lifecycle.restart(slotId, body, actor),
  uninstall: (lifecycle, slotId, body, actor) => lifecycle.uninstall(slotId, body, actor),
};

/**
 * Bridge the Workbench action routes to the lifecycle surface so a Workbench
 * action runs through the same validation, approval gate and error catalogue
 * as the control API. Pending approvals answer `202` with the approval record;
 * completed actions answer `200` with the snapshot or rollout.
 */
function createWorkbenchLifecycleControl(
  lifecycle: ExtensionLifecycleSurface,
): WorkbenchExtensionLifecycleControl {
  return {
    async act(
      slotId: string,
      action: WorkbenchExtensionLifecycleAction,
      body: unknown,
      actor?: string,
    ): Promise<WorkbenchExtensionLifecycleControlResult> {
      if (action === 'rolling-update') {
        const outcome = await lifecycle.rollingUpdate(slotId, body, actor);
        return outcome.status === 'pending'
          ? { status: 'pending', results: { approval: outcome.approval } }
          : { status: 'completed', results: { rollout: outcome.value } };
      }
      const outcome = await WORKBENCH_LIFECYCLE_RUNNERS[action](lifecycle, slotId, body, actor);
      return outcome.status === 'pending'
        ? { status: 'pending', results: { approval: outcome.approval } }
        : { status: 'completed', results: { snapshot: outcome.value } };
    },
  };
}

/**
 * Create a NovaDB HTTP gateway over the single-node engine.
 * Every success is a five-key envelope; every failure is problem+json.
 */
export function createNovaServer(config: UserConfig, options: NovaServerOptions = {}): NovaServer {
  if (
    options.objectStoreRegistry !== undefined &&
    !(options.objectStoreRegistry instanceof ObjectStoreRegistry)
  ) {
    throw new ConfigError('objectStoreRegistry', 'must be an ObjectStoreRegistry');
  }
  const objectStoreRegistry = options.objectStoreRegistry ?? createDefaultObjectStoreRegistry();
  if (options.storageTiers !== undefined && !(options.storageTiers instanceof StorageTierCatalog)) {
    throw new ConfigError('storageTiers', 'must be a StorageTierCatalog');
  }
  const storageTiers = options.storageTiers ?? new StorageTierCatalog(config.storage.tiers);
  const snapshotCodec = parseSnapshotCodecOptions(options.snapshotCodec);
  const extensionReleases = parseExtensionReleaseOptions(options.extensionReleases);
  if (extensionReleases !== null && options.extensionUpgrades === undefined) {
    throw new ConfigError('extensionReleases', 'requires extensionUpgrades ports on this server');
  }
  const extensionLifecycleSettings =
    options.extensionLifecycle === undefined
      ? null
      : parseExtensionLifecycleSettings(
          options.extensionLifecycle,
          join(config.dataDir, EXTENSION_LIFECYCLE_ROOT_DIRECTORY),
        );
  const extensionUpgrades =
    options.extensionUpgrades === undefined
      ? null
      : new ExtensionUpgradeSurface(options.extensionUpgrades, {
          auditFile: join(config.dataDir, EXTENSION_UPGRADE_AUDIT_FILE),
          leaseFile: join(config.dataDir, EXTENSION_UPGRADE_LEASE_FILE),
          releaseHistoryFile: join(config.dataDir, EXTENSION_RELEASE_HISTORY_FILE),
          releaseGateFile: join(config.dataDir, EXTENSION_RELEASE_GATE_FILE),
          releaseFreezeWindowsFile: join(config.dataDir, EXTENSION_RELEASE_FREEZE_WINDOWS_FILE),
          releaseSigningRevocationsFile: join(
            config.dataDir,
            EXTENSION_RELEASE_SIGNING_REVOCATIONS_FILE,
          ),
          ...(extensionReleases === null
            ? {}
            : {
                releaseManifest: extensionReleases.manifest,
                ...(extensionReleases.pollMs === undefined
                  ? {}
                  : { releasePollMs: extensionReleases.pollMs }),
                ...(extensionReleases.gate === undefined
                  ? {}
                  : { releaseGate: extensionReleases.gate }),
                ...(extensionReleases.reminder === undefined
                  ? {}
                  : { releaseGateReminder: extensionReleases.reminder }),
                ...(extensionReleases.escalation === undefined
                  ? {}
                  : { releaseGateEscalation: extensionReleases.escalation }),
                ...(extensionReleases.webhook === undefined
                  ? {}
                  : { releaseGateWebhook: extensionReleases.webhook }),
                ...(extensionReleases.webhookSigning === undefined
                  ? {}
                  : { releaseGateWebhookSigning: extensionReleases.webhookSigning }),
                ...(extensionReleases.callbackToken === undefined
                  ? {}
                  : { releaseGateCallbackToken: extensionReleases.callbackToken }),
                ...(extensionReleases.retry === undefined
                  ? {}
                  : { releaseGateRetry: extensionReleases.retry }),
                ...(extensionReleases.deadLetterRedrive === undefined
                  ? {}
                  : { releaseGateDeadLetterRedrive: extensionReleases.deadLetterRedrive }),
                ...(extensionReleases.signatureTolerance === undefined
                  ? {}
                  : { releaseGateSignatureTolerance: extensionReleases.signatureTolerance }),
                ...(extensionReleases.lease === undefined
                  ? {}
                  : { releaseGateLease: extensionReleases.lease }),
                ...(extensionReleases.notify === undefined
                  ? {}
                  : { releaseGateNotify: extensionReleases.notify }),
                ...(extensionReleases.quorum === undefined
                  ? {}
                  : { releaseGateQuorum: extensionReleases.quorum }),
              }),
        });
  const storageUploads = parseStorageUploadsOptions(options.storageUploads);
  const snapshotSchedules = parseSnapshotSchedulesOptions(options.snapshotSchedules);
  const snapshotRunLedger = parseSnapshotScheduleRunLedgerOptions(
    options.snapshotScheduleRunLedger,
  );
  const overviewAlertDeliveryIntervalMs =
    options.overviewAlertDeliveryIntervalMs === undefined
      ? null
      : parseWorkbenchOverviewAlertDeliveryIntervalMs(options.overviewAlertDeliveryIntervalMs);
  const overviewAlertAuditSinkConfig =
    options.overviewAlertAuditSink === undefined
      ? null
      : parseWorkbenchOverviewAlertAuditSinkOptions(options.overviewAlertAuditSink);
  const overviewAlertSilenceRoles = parseWorkbenchOverviewAlertSilenceRoles(
    options.overviewAlertSilenceRoles,
  );
  const overviewAlertReceiverRoles = parseWorkbenchOverviewAlertRoles(
    options.overviewAlertReceiverRoles,
    'overviewAlertReceiverRoles',
  );
  const overviewAlertReadRoles = parseWorkbenchOverviewAlertRoles(
    options.overviewAlertReadRoles,
    'overviewAlertReadRoles',
  );
  const overviewHistoryViewRoles = parseWorkbenchOverviewAlertRoles(
    options.overviewHistoryViewRoles,
    'overviewHistoryViewRoles',
  );
  const overviewHistoryRetainRoles = parseWorkbenchOverviewAlertRoles(
    options.overviewHistoryRetainRoles,
    'overviewHistoryRetainRoles',
  );
  const awsPushApprovalRoles = parseWorkbenchOverviewAlertRoles(
    options.awsPushApprovalRoles,
    'awsPushApprovalRoles',
  );
  const dvsPullApprovalRoles = parseWorkbenchOverviewAlertRoles(
    options.dvsPullApprovalRoles,
    'dvsPullApprovalRoles',
  );
  const workbenchDownloadApproval = parseWorkbenchDownloadApprovalOptions(
    options.workbenchDownloadApproval,
  );
  const workbenchDownloadApprovalDeliveryInterval = resolveWorkbenchDownloadApprovalDeliveryInterval(
    options.workbenchDownloadApprovalDeliveryIntervalMs,
    workbenchDownloadApproval,
  );
  const rawOverviewAlertSilenceOwnerActions: unknown =
    options.overviewAlertSilenceOwnerActions;
  if (
    rawOverviewAlertSilenceOwnerActions !== undefined &&
    typeof rawOverviewAlertSilenceOwnerActions !== 'boolean'
  ) {
    throw new ConfigError(
      'overviewAlertSilenceOwnerActions',
      'must be a boolean',
    );
  }
  const overviewAlertSilenceOwnerActions = rawOverviewAlertSilenceOwnerActions ?? false;
  if (
    overviewAlertDeliveryIntervalMs !== null &&
    options.overviewAlertNotify === undefined
  ) {
    throw new ConfigError(
      'overviewAlertDeliveryIntervalMs',
      'requires overviewAlertNotify to be configured',
    );
  }
  const scheduleRunLeaseDirectory = join(config.dataDir, SNAPSHOT_SCHEDULE_RUN_LEASE_DIRECTORY);
  const storageFleetReplication = parseStorageFleetReplicationOptions(
    options.storageFleetReplication,
  );
  const clusterClockOptions = parseClusterClockOptions(options.clusterClock);
  const clusterClock =
    clusterClockOptions === null
      ? null
      : new ClusterClock({
          nodeId: clusterClockOptions.nodeId,
          stateFile:
            clusterClockOptions.stateFile ?? join(config.dataDir, CLUSTER_CLOCK_FILE),
          ...(clusterClockOptions.now === null ? {} : { now: clusterClockOptions.now }),
        });
  const causalWatermark =
    clusterClock === null || clusterClockOptions === null
      ? null
      : new CausalWatermark({
          clock: clusterClock,
          stateFile:
            clusterClockOptions.watermarkStateFile ??
            join(config.dataDir, CLUSTER_WATERMARK_FILE),
        });
  const clusterSessionsOptions = parseClusterSessionOptions(options.clusterSessions);
  if (
    clusterSessionsOptions !== null &&
    (clusterClock === null || causalWatermark === null)
  ) {
    throw new ConfigError('clusterSessions', 'requires clusterClock');
  }
  const clusterSessions =
    clusterSessionsOptions === null || clusterClock === null || causalWatermark === null
      ? null
      : new ClusterSessionLedger({
          clock: clusterClock,
          watermark: causalWatermark,
          stateFile:
            clusterSessionsOptions.stateFile ?? join(config.dataDir, CLUSTER_SESSIONS_FILE),
          capacity: clusterSessionsOptions.capacity,
          ttlMs: clusterSessionsOptions.ttlMs,
          ...(clusterSessionsOptions.now === null ? {} : { now: clusterSessionsOptions.now }),
        });
  const clusterReplicationOptions = parseClusterReplicationOptions(options.clusterReplication);
  if (clusterReplicationOptions !== null && clusterClock === null) {
    throw new ConfigError('clusterReplication', 'requires clusterClock');
  }
  const clusterReplication =
    clusterReplicationOptions === null || clusterClock === null
      ? null
      : new ClusterReplicationLedger({
          clock: clusterClock,
          stateFile:
            clusterReplicationOptions.stateFile ??
            join(config.dataDir, CLUSTER_REPLICATION_FILE),
          capacity: clusterReplicationOptions.capacity,
          conflictCapacity: clusterReplicationOptions.conflictCapacity,
          ...(clusterReplicationOptions.now === null ? {} : { now: clusterReplicationOptions.now }),
        });
  const clusterReplicationSyncOptions = parseClusterReplicationSyncOptions(
    options.clusterReplicationSync,
  );
  if (
    clusterReplicationSyncOptions !== null &&
    (clusterReplication === null || clusterClock === null)
  ) {
    throw new ConfigError('clusterReplicationSync', 'requires clusterReplication');
  }
  const clusterReplicationSync =
    clusterReplicationSyncOptions === null ||
    clusterReplication === null ||
    clusterClock === null
      ? null
      : new ClusterReplicationSync({
          ...clusterReplicationSyncOptions,
          ledger: clusterReplication,
          stateFile:
            clusterReplicationSyncOptions.stateFile ??
            join(config.dataDir, CLUSTER_REPLICATION_SYNC_FILE),
        });
  const clusterReplicationDirectory =
    clusterReplicationSyncOptions === null || clusterReplication === null
      ? null
      : new ClusterReplicationPeerDirectory({
          nodeId: clusterReplication.nodeId,
          peers: clusterReplicationSyncOptions.peers,
          timeoutMs: clusterReplicationSyncOptions.timeoutMs,
          now: clusterReplicationSyncOptions.now,
          refreshIntervalMs: clusterReplicationSyncOptions.intervalMs,
          ...(clusterReplicationSyncOptions.fetch === undefined
            ? {}
            : { fetch: clusterReplicationSyncOptions.fetch }),
        });
  const fleetReplicator =
    storageFleetReplication === null
      ? null
      : new StorageFleetReplicator({
          ...storageFleetReplication,
          stateFile:
            storageFleetReplication.stateFile ??
            join(config.dataDir, STORAGE_FLEET_REPLICATION_FILE),
          ...(clusterClock === null || causalWatermark === null
            ? {}
            : {
                onRemoteClock: (sourceId: string, clock: string) => {
                  const stamp = parseClusterClockStamp(clock);
                  if (stamp !== null) {
                    causalWatermark.observePeer(sourceId, stamp);
                    clusterClock.observe(stamp);
                  }
                  storageFleetReplication.onRemoteClock?.(sourceId, clock);
                },
              }),
        });
  const snapshotApprovals = parseSnapshotApprovalsOptions(options.snapshotApprovals);
  const storageWriteLedgerOptions = parseStorageWriteLedgerOptions(options.storageWriteLedger);
  const objectWriteLedger =
    storageWriteLedgerOptions === null
      ? null
      : new ObjectWriteLedger({
          file:
            storageWriteLedgerOptions.stateFile ??
            join(config.dataDir, STORAGE_WRITE_LEDGER_FILE),
          capacity: storageWriteLedgerOptions.capacity,
          ...(storageWriteLedgerOptions.now === null ? {} : { now: storageWriteLedgerOptions.now }),
          lockTimeoutMs: storageWriteLedgerOptions.lockTimeoutMs,
          lockStaleMs: storageWriteLedgerOptions.lockStaleMs,
        });
  const runProgressOptions = parseRunProgressOptions(options.runProgress);
  const runProgress =
    runProgressOptions === null
      ? null
      : new RunProgressJournal({
          file: runProgressOptions.stateFile ?? join(config.dataDir, RUN_PROGRESS_FILE),
          capacity: runProgressOptions.capacity,
          ...(runProgressOptions.now === null ? {} : { now: runProgressOptions.now }),
          lockTimeoutMs: runProgressOptions.lockTimeoutMs,
          lockStaleMs: runProgressOptions.lockStaleMs,
        });
  const snapshotNow = snapshotSchedules.nowMs;
  const storageEventCapacity =
    options.storageEvents?.capacity ??
    config.limits.storageEventCapacity ??
    DEFAULT_STORAGE_EVENT_CAPACITY;
  const storageEventMaxAgeMs =
    options.storageEvents?.maxAgeMs ?? config.limits.storageEventMaxAgeMs ?? 0;
  const storageEventMaxBytes =
    options.storageEvents?.maxBytes ?? config.limits.storageEventMaxBytes ?? 0;
  const storageEventPruneIntervalMs =
    options.storageEvents?.pruneIntervalMs ?? config.limits.storageEventPruneIntervalMs ?? 0;
  const storageEventStreamQueueMaxBytes = validateStorageEventStreamQueueMaxBytes(
    options.storageEvents?.queueMaxBytes ??
      config.limits.storageEventStreamQueueMaxBytes ??
      DEFAULT_STORAGE_EVENT_STREAM_QUEUE_MAX_BYTES,
    'storageEvents.queueMaxBytes',
  );
  const storageEvents = new StorageEventLog({
    file: join(config.dataDir, STORAGE_EVENTS_FILE),
    now: () => new Date(snapshotNow()).toISOString(),
    capacity: storageEventCapacity,
    ...(storageEventMaxAgeMs === 0 ? {} : { maxAgeMs: storageEventMaxAgeMs }),
    ...(storageEventMaxBytes === 0 ? {} : { maxBytes: storageEventMaxBytes }),
    ...(storageEventPruneIntervalMs === 0
      ? {}
      : { pruneIntervalMs: storageEventPruneIntervalMs }),
  });
  const snapshotCatalog = new SnapshotCatalog({
    file: join(config.dataDir, STORAGE_SNAPSHOTS_FILE),
    now: () => new Date(snapshotNow()).toISOString(),
  });
  const scheduleCatalog = new SnapshotScheduleCatalog({
    file: join(config.dataDir, SNAPSHOT_SCHEDULES_FILE),
    random: snapshotSchedules.random,
  });
  const scheduleRunLeases = new SnapshotScheduleRunLeaseStore({
    directory: scheduleRunLeaseDirectory,
    holderId: snapshotSchedules.runLease.holderId,
    leaseMs: snapshotSchedules.runLease.leaseMs,
    heartbeatMs: snapshotSchedules.runLease.heartbeatMs,
    now: snapshotNow,
  });
  const scheduleRunLedger = new SnapshotScheduleRunLedger({
    file: snapshotRunLedger.stateFile ?? join(config.dataDir, SNAPSHOT_SCHEDULE_RUN_LEDGER_FILE),
    capacity: snapshotRunLedger.capacity,
    retentionMs: snapshotRunLedger.retentionMs,
    now: snapshotNow,
  });
  const approvalCatalog = new SnapshotApprovalCatalog({
    file: join(config.dataDir, SNAPSHOT_APPROVALS_FILE),
    nowMs: snapshotApprovals.nowMs,
    requiredApprovals: snapshotApprovals.requiredApprovals,
    reminderLeadMs: snapshotApprovals.remindBeforeMs,
  });
  const approvalOutbox =
    snapshotApprovals.notify === null || snapshotApprovals.outbox === null
      ? null
      : new SnapshotApprovalOutbox({
          file: join(config.dataDir, SNAPSHOT_APPROVAL_OUTBOX_FILE),
          nowMs: snapshotApprovals.nowMs,
          claimLeaseMs: snapshotApprovals.outbox.claimLeaseMs,
        });
  const approvalOutboxRuntime =
    approvalOutbox === null ||
    snapshotApprovals.notify === null ||
    snapshotApprovals.outbox === null
      ? null
      : {
          outbox: approvalOutbox,
          notify: snapshotApprovals.notify,
          policy: snapshotApprovals.outbox,
        };
  const uploadCatalog = new UploadCatalog({
    file: join(config.dataDir, STORAGE_UPLOADS_FILE),
  });
  const engine = Engine.open({
    dataDir: config.dataDir,
    fsync: config.storage.fsync,
    limits: config.limits,
  });
  const loadSnapshotDocument = async (descriptor: SnapshotDescriptor, tenant: string) => {
    const snapshotId = descriptor.snapshotId;
    if (descriptor.encryption === 'aes-256-gcm' && snapshotCodec.encryptionKey === null) {
      throw new NovaError(
        'E_SNAPSHOT_KEY_UNAVAILABLE',
        `snapshot ${snapshotId} is encrypted and no snapshot encryption key is configured`,
        { snapshotId },
      );
    }
    const backend = objectStoreRegistry.backend(descriptor.backendId);
    if (backend === null) {
      throw new NovaError(
        'E_SNAPSHOT_BACKEND_UNAVAILABLE',
        `object store backend ${descriptor.backendId} is not registered`,
        { snapshotId, backendId: descriptor.backendId },
      );
    }
    const definition = engine.getTable(descriptor.table, tenant);
    const encryptionKey = snapshotCodec.encryptionKey;
    const tempDir = mkdtempSync(join(tmpdir(), 'novadb-snapshot-read-'));
    let documentText: string;
    try {
      const pieces: Buffer[] = [];
      for (let position = 0; position < descriptor.chunks.length; position += 1) {
        const chunk = descriptor.chunks[position]!;
        const targetPath = join(tempDir, `read-${position}.json`);
        try {
          await backend.download(chunk.key, targetPath);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new NovaError(
            'E_SNAPSHOT_READ_FAILED',
            `snapshot chunk ${chunk.index} download failed: ${detail}`,
            { snapshotId, chunk: chunk.index },
          );
        }
        let data: Buffer;
        try {
          data = readFileSync(targetPath);
        } catch {
          throw new NovaError(
            'E_SNAPSHOT_CORRUPT',
            `snapshot chunk ${chunk.index} is missing after download`,
            { snapshotId, chunk: chunk.index },
          );
        }
        if (data.length !== chunk.bytes) {
          throw new NovaError(
            'E_SNAPSHOT_CORRUPT',
            `snapshot chunk ${chunk.index} size does not match the descriptor`,
            { snapshotId, chunk: chunk.index },
          );
        }
        const digest = createHash('sha256').update(data).digest('hex');
        if (digest !== chunk.sha256) {
          throw new NovaError(
            'E_SNAPSHOT_CORRUPT',
            `snapshot chunk ${chunk.index} digest does not match the descriptor`,
            { snapshotId, chunk: chunk.index },
          );
        }
        pieces.push(
          decodeSnapshotChunk(data, {
            snapshotId,
            index: chunk.index,
            compression: descriptor.compression,
            encryption: descriptor.encryption,
            iv: chunk.iv ?? null,
            tag: chunk.tag ?? null,
            encryptionKey,
          }),
        );
      }
      documentText = Buffer.concat(pieces).toString('utf8');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
    const document = parseSnapshotDocument(documentText);
    if (
      document.lsn !== descriptor.lsn ||
      document.revision !== descriptor.revision ||
      document.table.name !== descriptor.table
    ) {
      throw new NovaError(
        'E_SNAPSHOT_CORRUPT',
        'snapshot document identity does not match the descriptor',
        { snapshotId },
      );
    }
    if (canonicalJson(document.table.key) !== canonicalJson(definition.key)) {
      throw new NovaError(
        'E_SNAPSHOT_DEFINITION_MISMATCH',
        `snapshot key schema does not match table ${descriptor.table}`,
        { snapshotId, table: descriptor.table },
      );
    }
    return { document, definition };
  };
  type SnapshotCaptureDeadline = {
    readonly deadlineSeconds: number;
    readonly startedAtMs: number;
    readonly now: () => number;
  };
  type SnapshotCaptureCancel = {
    readonly signal: AbortSignal;
    readonly reason: () => string;
  };
  type UploadDeadlineOutcome =
    | { readonly status: 'done' }
    | { readonly status: 'failed'; readonly error: unknown }
    | { readonly status: 'timeout' }
    | { readonly status: 'cancelled' };
  const captureSnapshot = async (
    tenant: string,
    request: SnapshotCreateRequest,
    deadline: SnapshotCaptureDeadline | null = null,
    cancel: SnapshotCaptureCancel | null = null,
  ) => {
    const currentLsn = engine.lsn;
    if (request.lsn !== currentLsn) {
      throw new NovaError(
        'E_SNAPSHOT_LSN_MISMATCH',
        `requested lsn ${request.lsn} does not match applied lsn ${currentLsn}`,
        { requested: request.lsn, applied: currentLsn },
      );
    }
    const definition = engine.getTable(request.table, tenant);
    const entries = engine.readAll(request.table, tenant);
    const revision = engine.tableRevision(request.table, tenant);
    const target = resolveSnapshotTarget(definition, objectStoreRegistry, storageTiers);
    const document = buildSnapshotDocument(definition, entries, request.lsn, revision);
    let parentSnapshotId: string | null;
    if (request.parentSnapshotId === null) {
      parentSnapshotId = null;
    } else if (request.parentSnapshotId !== undefined) {
      const parent = snapshotCatalog.active(tenant, request.parentSnapshotId);
      if (parent === null || parent.table !== definition.name) {
        throw new NovaError(
          'E_SNAPSHOT_PARENT_INVALID',
          `parent snapshot ${request.parentSnapshotId} is not an active snapshot of table ${definition.name}`,
          { snapshotId: request.parentSnapshotId, table: definition.name },
        );
      }
      parentSnapshotId = parent.snapshotId;
    } else {
      parentSnapshotId =
        snapshotCatalog.latestActive(tenant, definition.name)?.snapshotId ?? null;
    }
    const { snapshotId, sequence } = snapshotCatalog.nextSnapshotId();
    const location = formatSnapshotLocation(target.parsed, snapshotId);
    const documentBytes = Buffer.from(document, 'utf8');
    const chunks =
      request.chunking === 'cdc'
        ? chunkSnapshotDocument(documentBytes)
        : splitSnapshotChunks(documentBytes, request.chunks!);
    const tempDir = mkdtempSync(join(tmpdir(), 'novadb-snapshot-'));
    const records: SnapshotChunkRecord[] = [];
    const uploadedKeys = new Set<string>();
    let reusedChunks = 0;
    const runExpired = (): boolean =>
      deadline !== null &&
      evaluateSnapshotScheduleActiveDeadline(
        deadline.deadlineSeconds,
        deadline.startedAtMs,
        deadline.now(),
      );
    const timeoutError = (): NovaError =>
      new NovaError(
        'E_SNAPSHOT_SCHEDULE_RUN_TIMEOUT',
        `snapshot capture exceeded its active deadline of ${deadline!.deadlineSeconds} s before snapshot ${snapshotId} was committed`,
      );
    const cancelError = (): NovaError =>
      new NovaError(
        'E_SNAPSHOT_SCHEDULE_RUN_CANCELLED',
        `snapshot capture cancelled before snapshot ${snapshotId} was committed: ${cancel!.reason()}`,
      );
    const rollbackUploaded = async (): Promise<void> => {
      for (const uploaded of uploadedKeys) {
        try {
          await target.backend.delete(uploaded);
        } catch {
          // Best-effort rollback of chunks uploaded by this request only.
        }
      }
    };
    const runChunkUpload = (
      sourcePath: string,
      key: string,
      remainingMs: number | null,
      cancelSignal: SnapshotCaptureCancel | null,
    ): Promise<UploadDeadlineOutcome> => {
      const controller = new AbortController();
      const upload = uploadStorageObject(target.backend, sourcePath, key, controller.signal);
      return new Promise((resolve) => {
        let settled = false;
        let aborted = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let onCancel: (() => void) | null = null;
        const finish = (outcome: UploadDeadlineOutcome): void => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          if (onCancel !== null) cancelSignal!.signal.removeEventListener('abort', onCancel);
          resolve(outcome);
        };
        const settleLate = (): void => {
          if (!aborted) return;
          void target.backend.delete(key).catch(() => {});
        };
        if (remainingMs !== null) {
          timer = setTimeout(() => {
            aborted = true;
            controller.abort(timeoutError());
            finish({ status: 'timeout' });
          }, Math.max(0, remainingMs));
        }
        if (cancelSignal !== null) {
          onCancel = () => {
            aborted = true;
            const error = cancelError();
            controller.abort(error);
            finish({ status: 'cancelled' });
          };
          cancelSignal.signal.addEventListener('abort', onCancel, { once: true });
        }
        upload.then(
          () => {
            settleLate();
            finish({ status: 'done' });
          },
          (error) => {
            settleLate();
            finish({ status: 'failed', error });
          },
        );
      });
    };
    try {
      for (let index = 0; index < chunks.length; index += 1) {
        if (runExpired()) {
          await rollbackUploaded();
          throw timeoutError();
        }
        const encoded = encodeSnapshotChunk(chunks[index]!, snapshotCodec, snapshotId, index);
        const sha256 = createHash('sha256').update(encoded.data).digest('hex');
        const key = snapshotContentKey(target.parsed, sha256);
        const reused =
          snapshotCatalog.hasObject(target.backendId, key) || uploadedKeys.has(key);
        if (reused) {
          reusedChunks += 1;
        } else {
          const sourcePath = join(tempDir, `chunk-${index}.json`);
          writeFileSync(sourcePath, encoded.data);
          try {
            if (deadline === null && cancel === null) {
              await target.backend.upload(sourcePath, key);
            } else {
              const remainingMs =
                deadline === null
                  ? null
                  : deadline.startedAtMs + deadline.deadlineSeconds * 1000 - deadline.now();
              const outcome = await runChunkUpload(sourcePath, key, remainingMs, cancel);
              if (outcome.status === 'timeout') throw timeoutError();
              if (outcome.status === 'cancelled') throw cancelError();
              if (outcome.status === 'failed') throw outcome.error;
            }
          } catch (error) {
            await rollbackUploaded();
            if (
              error instanceof NovaError &&
              (error.code === 'E_SNAPSHOT_SCHEDULE_RUN_TIMEOUT' ||
                error.code === 'E_SNAPSHOT_SCHEDULE_RUN_CANCELLED')
            ) {
              throw error;
            }
            const detail = error instanceof Error ? error.message : String(error);
            throw new NovaError(
              'E_SNAPSHOT_WRITE_FAILED',
              `snapshot chunk ${index} upload failed: ${detail}`,
              { snapshotId, chunk: index },
            );
          }
          uploadedKeys.add(key);
        }
        records.push(
          Object.freeze({
            index,
            key,
            bytes: encoded.data.length,
            sha256,
            ...(encoded.iv === null ? {} : { iv: encoded.iv }),
            ...(encoded.tag === null ? {} : { tag: encoded.tag }),
          }),
        );
      }
      if (runExpired()) {
        await rollbackUploaded();
        throw timeoutError();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
    const descriptor: SnapshotDescriptor = Object.freeze({
      snapshotId,
      tenant,
      table: definition.name,
      lsn: request.lsn,
      revision,
      location,
      backendId: target.backendId,
      fencingToken: `${sequence}:${request.lsn}`,
      compression: snapshotCodec.compression,
      encryption: snapshotCodec.encryption,
      chunking: request.chunking,
      parentSnapshotId,
      reusedChunks,
      lockedUntil: null,
      chunks: Object.freeze(records),
      bytes: records.reduce((total, chunk) => total + chunk.bytes, 0),
      createdAt: snapshotCatalog.timestamp(),
      retentionSeconds: snapshotRetentionSeconds(definition),
    });
    snapshotCatalog.add(descriptor);
    storageEvents.record({
      type: 'snapshot.created',
      tenant,
      subjectId: snapshotId,
      summary: `Snapshot ${snapshotId} captured for table ${definition.name} at LSN ${request.lsn} (${descriptor.chunks.length} chunks, ${descriptor.bytes} bytes)`,
    });
    return {
      snapshotId,
      location,
      applied: request.lsn,
      chunking: request.chunking,
      parentSnapshotId,
      chunks: records.length,
      uploadedChunks: records.length - reusedChunks,
      reusedChunks,
      bytes: descriptor.bytes,
    };
  };
  interface ActiveScheduleRun {
    readonly runId: string;
    readonly tenant: string;
    readonly scheduleId: string;
    readonly startedAtMs: number;
    readonly trigger: SnapshotScheduleJobTrigger;
    readonly retryOf: string | null;
    readonly cancelController: AbortController;
    readonly finished: Promise<void>;
    replaced: boolean;
    cancelled: boolean;
    cancelReason: string | null;
  }
  const activeScheduleRuns = new Map<string, Set<ActiveScheduleRun>>();
  const recordAutoPause = (schedule: SnapshotSchedule, threshold: number): void => {
    storageEvents.record({
      type: 'schedule.paused',
      tenant: schedule.tenant,
      subjectId: schedule.scheduleId,
      summary: `Schedule ${schedule.scheduleId} auto-paused after ${schedule.missedRunCount} missed runs reached its threshold of ${threshold}`,
    });
  };
  const performScheduleRun = async (
    current: SnapshotSchedule,
    nowMs: number,
    trigger: SnapshotScheduleJobTrigger,
    retryOf: string | null,
    scheduledForMs?: number,
  ): Promise<SnapshotScheduleRunResult | null> => {
    const leaseOutcome = scheduleRunLeases.acquire(current.tenant, current.scheduleId);
    if (!leaseOutcome.acquired) {
      if (trigger === 'manual' || trigger === 'retry') {
        throw new NovaError(
          'E_SNAPSHOT_SCHEDULE_RUN_IN_PROGRESS',
          `snapshot schedule ${current.scheduleId} is running on node ${leaseOutcome.holderId}`,
          { holderId: leaseOutcome.holderId, remainingMs: leaseOutcome.remainingMs },
        );
      }
      storageEvents.record({
        type: 'schedule.run_skipped',
        tenant: current.tenant,
        subjectId: current.scheduleId,
        summary: `Schedule ${current.scheduleId} ${trigger} run skipped; run lease is held by ${leaseOutcome.holderId} for another ${leaseOutcome.remainingMs} ms`,
      });
      return null;
    }
    try {
      return await executeScheduleRun(
        current,
        nowMs,
        trigger,
        retryOf,
        scheduledForMs,
        leaseOutcome.lease,
      );
    } finally {
      leaseOutcome.lease.release();
    }
  };
  const executeScheduleRun = async (
    current: SnapshotSchedule,
    nowMs: number,
    trigger: SnapshotScheduleJobTrigger,
    retryOf: string | null,
    scheduledForMs: number | undefined,
    runLease: SnapshotScheduleRunLease,
  ): Promise<SnapshotScheduleRunResult | null> => {
    const key = `${current.tenant}\0${current.scheduleId}`;
    const active = activeScheduleRuns.get(key);
    const decision = evaluateSnapshotScheduleConcurrency(
      current.concurrencyPolicy,
      active?.size ?? 0,
    );
    if (decision === 'skip') {
      if (trigger === 'manual' || trigger === 'retry') {
        throw new NovaError(
          'E_SNAPSHOT_SCHEDULE_RUN_IN_PROGRESS',
          `snapshot schedule ${current.scheduleId} already has an active run`,
        );
      }
      if (trigger === 'schedule' || trigger === 'catchup') {
        const rescheduled = scheduleCatalog.rescheduleSkippedRun(
          current.tenant,
          current.scheduleId,
          nowMs,
        )!;
        storageEvents.record({
          type: 'schedule.run_skipped',
          tenant: current.tenant,
          subjectId: current.scheduleId,
          summary: `Schedule ${current.scheduleId} run skipped under concurrency policy forbid; next run at ${rescheduled.nextRunAt}`,
        });
      } else {
        storageEvents.record({
          type: 'schedule.run_skipped',
          tenant: current.tenant,
          subjectId: current.scheduleId,
          summary: `Schedule ${current.scheduleId} automatic retry skipped under concurrency policy forbid`,
        });
      }
      return null;
    }
    const runs = active ?? new Set<ActiveScheduleRun>();
    if (active === undefined) activeScheduleRuns.set(key, runs);
    if (decision === 'replace') {
      for (const old of runs) {
        old.replaced = true;
        scheduleRunLedger.completeRun(old.runId, {
          status: 'replaced',
          reason: SNAPSHOT_SCHEDULE_RUN_REPLACED_REASON,
          finishedAtMs: snapshotNow(),
        });
        storageEvents.record({
          type: 'schedule.run_replaced',
          tenant: current.tenant,
          subjectId: current.scheduleId,
          summary: `Schedule ${current.scheduleId} run ${old.runId} was replaced by a newer ${trigger} trigger`,
        });
      }
      runs.clear();
    }
    const started = scheduleRunLedger.startRun({
      tenant: current.tenant,
      scheduleId: current.scheduleId,
      table: current.table,
      trigger,
      retryOf,
      scheduledForMs: scheduledForMs ?? null,
      holderId: runLease.holderId,
      startedAtMs: nowMs,
    });
    let settleRun!: () => void;
    const finished = new Promise<void>((resolve) => {
      settleRun = resolve;
    });
    const token: ActiveScheduleRun = {
      runId: started.runId,
      tenant: current.tenant,
      scheduleId: current.scheduleId,
      startedAtMs: nowMs,
      trigger,
      retryOf,
      cancelController: new AbortController(),
      finished,
      replaced: false,
      cancelled: false,
      cancelReason: null,
    };
    runs.add(token);
    try {
      let snapshotId: string | null = null;
      let retention: {
        readonly deleted: readonly string[];
        readonly skippedLocked: readonly string[];
      } | null = null;
      let failure: SnapshotScheduleRunError | null = null;
      let replaced = false;
      let leaseLost = false;
      let cancelled = false;
      let discardedSnapshotId: string | null = null;
      try {
        const activeDeadlineSeconds = current.activeDeadlineSeconds;
        const captured = await captureSnapshot(
          current.tenant,
          {
            table: current.table,
            lsn: engine.lsn,
            chunks: null,
            chunking: DEFAULT_SNAPSHOT_CHUNKING,
            parentSnapshotId: undefined,
          },
          activeDeadlineSeconds === null
            ? null
            : { deadlineSeconds: activeDeadlineSeconds, startedAtMs: nowMs, now: snapshotNow },
          {
            signal: token.cancelController.signal,
            reason: () => token.cancelReason!,
          },
        );
        if (token.replaced) {
          replaced = true;
        } else if (runLease.isLost()) {
          leaseLost = true;
          discardedSnapshotId = captured.snapshotId;
          snapshotCatalog.tombstone(current.tenant, captured.snapshotId);
        } else {
          snapshotId = captured.snapshotId;
          retention = applySnapshotRetention(
            snapshotCatalog,
            current.tenant,
            current.table,
            current.retention,
            nowMs,
          );
        }
      } catch (error) {
        if (token.cancelled) {
          cancelled = true;
        } else if (runLease.isLost()) {
          leaseLost = true;
        } else {
          failure = describeSnapshotScheduleFailure(error);
        }
      }
      if (cancelled) {
        const cancelReason = token.cancelReason!;
        const finishedMs = snapshotNow();
        scheduleRunLedger.completeRun(token.runId, {
          status: 'cancelled',
          reason: cancelReason,
          finishedAtMs: finishedMs,
        });
        if (trigger === 'schedule' || trigger === 'catchup') {
          scheduleCatalog.rescheduleSkippedRun(current.tenant, current.scheduleId, nowMs);
        }
        storageEvents.record({
          type: 'schedule.run_cancelled',
          tenant: current.tenant,
          subjectId: current.scheduleId,
          summary: `Schedule ${current.scheduleId} ${trigger} run ${token.runId} was cancelled before recording a snapshot: ${cancelReason}`,
        });
        if (trigger === 'manual' || trigger === 'retry') {
          throw new NovaError(
            'E_SNAPSHOT_SCHEDULE_RUN_CANCELLED',
            `snapshot schedule ${current.scheduleId} run ${token.runId} was cancelled: ${cancelReason}`,
          );
        }
        return null;
      }
      if (replaced) {
        scheduleRunLedger.completeRun(token.runId, {
          status: 'replaced',
          reason: SNAPSHOT_SCHEDULE_RUN_REPLACED_REASON,
          finishedAtMs: snapshotNow(),
        });
        if (trigger === 'manual' || trigger === 'retry') {
          throw new NovaError(
            'E_SNAPSHOT_SCHEDULE_RUN_REPLACED',
            `snapshot schedule ${current.scheduleId} run was replaced by a newer run`,
          );
        }
        return null;
      }
      if (leaseLost) {
        scheduleRunLedger.completeRun(token.runId, {
          status: 'lease_lost',
          reason: SNAPSHOT_SCHEDULE_RUN_LEASE_LOST_REASON,
          snapshotId: discardedSnapshotId,
          finishedAtMs: snapshotNow(),
        });
        storageEvents.record({
          type: 'schedule.run_skipped',
          tenant: current.tenant,
          subjectId: current.scheduleId,
          summary:
            discardedSnapshotId === null
              ? `Schedule ${current.scheduleId} ${trigger} run lost its run lease before recording; result discarded`
              : `Schedule ${current.scheduleId} ${trigger} run lost its run lease; discarded snapshot ${discardedSnapshotId}`,
        });
        if (trigger === 'manual' || trigger === 'retry') {
          throw new NovaError(
            'E_SNAPSHOT_SCHEDULE_STATE_FAILED',
            `snapshot schedule ${current.scheduleId} run lost its run lease before recording`,
          );
        }
        return null;
      }
      const outcome: SnapshotScheduleRunOutcome =
        failure === null
          ? { snapshotId: snapshotId! }
          : { error: `${failure.code}: ${failure.message}` };
      const finishedMs = snapshotNow();
      const recorded = scheduleCatalog.recordJobRun(
        current.tenant,
        current.scheduleId,
        nowMs,
        outcome,
        {
          trigger,
          retryOf,
          finishedAtMs: finishedMs,
          ...(scheduledForMs === undefined ? {} : { scheduledForMs }),
        },
      );
      if (recorded.schedule === null || recorded.job === null) {
        scheduleRunLedger.completeRun(token.runId, {
          status: 'failed',
          reason: SNAPSHOT_SCHEDULE_RUN_SCHEDULE_REMOVED_REASON,
          error: 'snapshot schedule was removed before the run completed',
          finishedAtMs: finishedMs,
        });
        return null;
      }
      const updated = recorded.schedule;
      const job = recorded.job;
      const status: 'captured' | 'failed' = failure === null ? 'captured' : 'failed';
      scheduleRunLedger.completeRun(token.runId, {
        status,
        reason: failure === null ? null : failure.code,
        snapshotId,
        error: failure === null ? null : `${failure.code}: ${failure.message}`,
        jobId: job.jobId,
        finishedAtMs: finishedMs,
      });
      const label =
        trigger === 'retry'
          ? `Schedule ${current.scheduleId} job ${job.jobId} (retry attempt ${job.attempt})`
          : trigger === 'auto'
            ? `Schedule ${current.scheduleId} job ${job.jobId} (auto retry attempt ${job.attempt})`
            : `Schedule ${current.scheduleId} job ${job.jobId}`;
      storageEvents.record({
        type: 'schedule.ran',
        tenant: current.tenant,
        subjectId: current.scheduleId,
        summary:
          failure === null
            ? `${label} captured snapshot ${snapshotId} for table ${current.table}`
            : `${label} failed for table ${current.table}: ${failure.code}: ${failure.message}`,
      });
      if (failure !== null && failure.code === 'E_SNAPSHOT_SCHEDULE_RUN_TIMEOUT') {
        storageEvents.record({
          type: 'schedule.run_timed_out',
          tenant: current.tenant,
          subjectId: current.scheduleId,
          summary: `Schedule ${current.scheduleId} job ${job.jobId} exceeded its active deadline of ${current.activeDeadlineSeconds} s`,
        });
      }
      return Object.freeze({
        scheduleId: current.scheduleId,
        table: current.table,
        status,
        snapshotId,
        retention,
        error: failure,
        nextRunAt: updated.nextRunAt,
        jobId: job.jobId,
        attempt: job.attempt,
        trigger: job.trigger,
        retryOf: job.retryOf,
        scheduledFor: job.scheduledFor,
        nextRetryAt: job.nextRetryAt,
        retrySuppressed: job.retrySuppressed,
      });
    } finally {
      runs.delete(token);
      if (runs.size === 0) activeScheduleRuns.delete(key);
      settleRun();
    }
  };
  const runSnapshotSchedule = async (
    schedule: SnapshotSchedule,
    nowMs: number,
    trigger: 'manual' | 'retry' | 'auto',
    retryOf: string | null = null,
  ): Promise<SnapshotScheduleRunResult | null> => {
    const current = scheduleCatalog.get(schedule.tenant, schedule.scheduleId);
    if (current === null) return null;
    return performScheduleRun(current, nowMs, trigger, retryOf);
  };
  const runCatchupGridPoints = async (
    schedule: SnapshotSchedule,
    nowMs: number,
  ): Promise<readonly SnapshotScheduleRunResult[]> => {
    const results: SnapshotScheduleRunResult[] = [];
    for (let count = 0; count < MAX_SNAPSHOT_SCHEDULE_CATCHUP_RUNS; count += 1) {
      const current = scheduleCatalog.get(schedule.tenant, schedule.scheduleId);
      if (current === null || current.paused) break;
      const gridMs = Date.parse(current.nextRunAt);
      if (gridMs > nowMs) break;
      // A grid point still inside its starting deadline starts as an
      // on-time run; only late grid points add to the missed-run counter.
      const late = evaluateSnapshotScheduleStartingDeadline(
        current.startingDeadlineSeconds,
        gridMs,
        nowMs,
      );
      const candidate = late
        ? scheduleCatalog.recordMisfire(current.tenant, current.scheduleId, 1, nowMs, false)!
        : current;
      if (
        candidate.pauseReason === 'missed-run-threshold' &&
        candidate.missedRunThreshold !== null
      ) {
        recordAutoPause(candidate, candidate.missedRunThreshold);
        break;
      }
      const result = await performScheduleRun(candidate, nowMs, 'catchup', null, gridMs);
      if (result === null) break;
      results.push(result);
    }
    return Object.freeze(results);
  };
  const runDueSchedule = async (
    schedule: SnapshotSchedule,
    nowMs: number,
  ): Promise<readonly SnapshotScheduleRunResult[]> => {
    const current = scheduleCatalog.get(schedule.tenant, schedule.scheduleId);
    if (current === null) return [];
    const leaseOutcome = scheduleRunLeases.acquire(current.tenant, current.scheduleId);
    if (!leaseOutcome.acquired) {
      storageEvents.record({
        type: 'schedule.run_skipped',
        tenant: current.tenant,
        subjectId: current.scheduleId,
        summary: `Schedule ${current.scheduleId} tick skipped; run lease is held by ${leaseOutcome.holderId} for another ${leaseOutcome.remainingMs} ms`,
      });
      return [];
    }
    try {
      return await runDueScheduleLocked(current, nowMs);
    } finally {
      leaseOutcome.lease.release();
    }
  };
  const runDueScheduleLocked = async (
    current: SnapshotSchedule,
    nowMs: number,
  ): Promise<readonly SnapshotScheduleRunResult[]> => {
    const dueAtMs = Date.parse(current.nextRunAt);
    const late = evaluateSnapshotScheduleStartingDeadline(
      current.startingDeadlineSeconds,
      dueAtMs,
      nowMs,
    );
    if (!late) {
      const single = await performScheduleRun(current, nowMs, 'schedule', null, dueAtMs);
      return single === null ? [] : [single];
    }
    const missedRuns = evaluateSnapshotScheduleMissedRuns(
      current.intervalSeconds,
      dueAtMs,
      nowMs,
    );
    if (current.misfirePolicy === 'catchup') {
      storageEvents.record({
        type: 'schedule.run_missed',
        tenant: current.tenant,
        subjectId: current.scheduleId,
        summary: `Schedule ${current.scheduleId} missed its starting deadline of ${current.startingDeadlineSeconds} s; misfirePolicy catchup backfills ${missedRuns} missed grid point(s) from ${current.nextRunAt}`,
      });
      return runCatchupGridPoints(current, nowMs);
    }
    const skip = current.misfirePolicy === 'skip';
    const misfired = scheduleCatalog.recordMisfire(
      current.tenant,
      current.scheduleId,
      missedRuns,
      nowMs,
      skip,
    )!;
    storageEvents.record({
      type: 'schedule.run_missed',
      tenant: current.tenant,
      subjectId: current.scheduleId,
      summary: skip
        ? `Schedule ${current.scheduleId} missed its starting deadline of ${current.startingDeadlineSeconds} s; next run at ${misfired.nextRunAt}`
        : `Schedule ${current.scheduleId} missed its starting deadline of ${current.startingDeadlineSeconds} s; misfirePolicy fire-once fires one late run`,
    });
    if (misfired.pauseReason === 'missed-run-threshold' && misfired.missedRunThreshold !== null) {
      recordAutoPause(misfired, misfired.missedRunThreshold);
      return [];
    }
    if (skip) return [];
    const single = await performScheduleRun(misfired, nowMs, 'schedule', null, dueAtMs);
    return single === null ? [] : [single];
  };
  const isActiveScheduleRun = (runId: string): boolean => {
    for (const runs of activeScheduleRuns.values()) {
      for (const run of runs) {
        if (run.runId === runId) return true;
      }
    }
    return false;
  };
  const findActiveScheduleRun = (
    tenant: string,
    runId: string,
  ): ActiveScheduleRun | null => {
    for (const runs of activeScheduleRuns.values()) {
      for (const run of runs) {
        if (run.runId === runId && run.tenant === tenant) return run;
      }
    }
    return null;
  };
  const requeueAbandonedScheduleRun = (
    record: SnapshotScheduleRunRecord,
    nowMs: number,
  ): SnapshotScheduleRunRequeue => {
    const base = {
      runId: record.runId,
      tenant: record.tenant,
      scheduleId: record.scheduleId,
      trigger: record.trigger,
    };
    const skip = (reason: string): SnapshotScheduleRunRequeue =>
      Object.freeze({ ...base, status: 'skipped' as const, reason, nextRunAt: null });
    if (record.trigger === 'catchup') return skip(SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_CATCHUP);
    if (record.trigger !== 'schedule') return skip(SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_TRIGGER);
    const schedule = scheduleCatalog.get(record.tenant, record.scheduleId);
    if (schedule === null) return skip(SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_SCHEDULE_MISSING);
    if (schedule.paused) return skip(SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_SCHEDULE_PAUSED);
    if (schedule.misfirePolicy === 'catchup') {
      return skip(SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_CATCHUP);
    }
    if (Date.parse(schedule.nextRunAt) > nowMs) {
      return skip(SNAPSHOT_SCHEDULE_RUN_REQUEUE_SKIP_ALREADY_SCHEDULED);
    }
    const requeued = scheduleCatalog.requeueAbandonedRun(
      record.tenant,
      record.scheduleId,
      nowMs,
    )!;
    storageEvents.record({
      type: 'schedule.run_requeued',
      tenant: record.tenant,
      subjectId: record.scheduleId,
      summary: `Schedule ${record.scheduleId} run ${record.runId} abandoned; requeued next run at ${requeued.nextRunAt}`,
    });
    return Object.freeze({
      ...base,
      status: 'requeued' as const,
      reason: null,
      nextRunAt: requeued.nextRunAt,
    });
  };
  const recoverAbandonedScheduleRuns = (
    tenant?: string,
  ): {
    readonly abandoned: readonly SnapshotScheduleRunRecord[];
    readonly requeued: readonly SnapshotScheduleRunRequeue[];
  } => {
    const nowMs = snapshotNow();
    const abandoned = scheduleRunLedger.recoverAbandoned(
      (record) => {
        if (isActiveScheduleRun(record.runId)) return true;
        const file = snapshotScheduleRunLeaseFile(
          scheduleRunLeaseDirectory,
          record.tenant,
          record.scheduleId,
        );
        const lease = readExtensionLedgerLease(file);
        return (
          lease.holder !== null &&
          lease.holder.id === record.holderId &&
          lease.holder.expiresAt > nowMs
        );
      },
      nowMs,
      tenant,
    );
    const requeued: SnapshotScheduleRunRequeue[] = [];
    for (const record of abandoned) {
      storageEvents.record({
        type: 'schedule.run_abandoned',
        tenant: record.tenant,
        subjectId: record.scheduleId,
        summary: `Schedule ${record.scheduleId} run ${record.runId} held by ${record.holderId} was abandoned: ${SNAPSHOT_SCHEDULE_RUN_ABANDON_REASON}`,
      });
      requeued.push(requeueAbandonedScheduleRun(record, nowMs));
    }
    return { abandoned, requeued };
  };
  recoverAbandonedScheduleRuns();
  let scheduleTickTail: Promise<void> = Promise.resolve();
  const executeDueSnapshotSchedules = (
    tenant?: string,
  ): Promise<readonly SnapshotScheduleRunResult[]> => {
    const run = scheduleTickTail.then(async () => {
      recoverAbandonedScheduleRuns(tenant);
      const nowMs = snapshotNow();
      const due = scheduleCatalog.due(nowMs, tenant);
      const results: SnapshotScheduleRunResult[] = [];
      for (const schedule of due) {
        for (const result of await runDueSchedule(schedule, nowMs)) results.push(result);
      }
      for (const entry of scheduleCatalog.dueRetries(nowMs, tenant)) {
        try {
          scheduleCatalog.requireRetryableJob(
            entry.schedule.tenant,
            entry.schedule.scheduleId,
            entry.job.jobId,
          );
        } catch (error) {
          if (
            error instanceof NovaError &&
            error.code === 'E_SNAPSHOT_SCHEDULE_JOB_NOT_RETRYABLE'
          ) {
            continue;
          }
          throw error;
        }
        try {
          const result = await runSnapshotSchedule(
            entry.schedule,
            snapshotNow(),
            'auto',
            entry.job.jobId,
          );
          if (result !== null) results.push(result);
        } catch (error) {
          if (
            error instanceof NovaError &&
            error.code === 'E_SNAPSHOT_SCHEDULE_JOB_NOT_RETRYABLE'
          ) {
            continue;
          }
          throw error;
        }
      }
      return Object.freeze(results);
    });
    scheduleTickTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const snapshotSchedulerTimer =
    snapshotSchedules.autoTickMs === null
      ? null
      : setInterval(() => {
          void executeDueSnapshotSchedules().catch(() => undefined);
        }, snapshotSchedules.autoTickMs);
  if (snapshotSchedulerTimer !== null) snapshotSchedulerTimer.unref();
  const requireActiveSnapshot = (tenant: string, snapshotId: string): SnapshotDescriptor => {
    const descriptor = snapshotCatalog.active(tenant, snapshotId);
    if (descriptor === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot ${snapshotId} not found`);
    }
    return descriptor;
  };
  const assertSnapshotDeletable = (tenant: string, snapshotId: string): SnapshotDescriptor => {
    const active = requireActiveSnapshot(tenant, snapshotId);
    if (isSnapshotLocked(active.lockedUntil, snapshotNow())) {
      throw new NovaError(
        'E_SNAPSHOT_LOCKED',
        `snapshot ${snapshotId} is locked until ${active.lockedUntil}`,
        { snapshotId, lockedUntil: active.lockedUntil },
      );
    }
    return active;
  };
  const executeSnapshotRestore = async (
    tenant: string,
    snapshotId: string,
    requestedTargetLsn: number | null,
  ): Promise<{
    readonly applied: number;
    readonly restoredTier: 'hot';
    readonly targetLsn: number;
    readonly replayedRecords: number;
  }> => {
    const descriptor = requireActiveSnapshot(tenant, snapshotId);
    const { document } = await loadSnapshotDocument(descriptor, tenant);
    let entries = document.entries;
    let replayedRecords = 0;
    let targetLsn = descriptor.lsn;
    if (requestedTargetLsn !== null) {
      assertSnapshotPitrTarget(requestedTargetLsn, descriptor.lsn, engine.lsn);
      targetLsn = requestedTargetLsn;
      if (targetLsn > descriptor.lsn) {
        let records;
        try {
          records = readWalFile(join(config.dataDir, 'wal.log'));
        } catch (error) {
          throw describeSnapshotPitrFailure(error);
        }
        const plan = planSnapshotPointInTime(
          document.entries,
          records,
          tenant,
          descriptor.table,
          descriptor.lsn,
          targetLsn,
        );
        entries = plan.entries;
        replayedRecords = plan.replayedRecords;
      }
    }
    const current = engine.readAll(descriptor.table, tenant);
    const mutations = planSnapshotRestore(entries, current);
    let applied = engine.lsn;
    const batchLimit = config.limits.maxBatchItems;
    for (let offset = 0; offset < mutations.length; offset += batchLimit) {
      const batch = mutations.slice(offset, offset + batchLimit);
      const outcome = engine.batchWrite(
        descriptor.table,
        { mutations: batch, conditions: [] },
        undefined,
        tenant,
      );
      applied = outcome.applied;
    }
    storageEvents.record({
      type: 'snapshot.restored',
      tenant,
      subjectId: snapshotId,
      summary: `Snapshot ${snapshotId} restored to LSN ${targetLsn} (${mutations.length} mutations, ${replayedRecords} replayed records)`,
    });
    return { applied, restoredTier: 'hot', targetLsn, replayedRecords };
  };
  const executeSnapshotDelete = (
    tenant: string,
    snapshotId: string,
  ): { readonly applied: number; readonly physicalRecycle: false } => {
    assertSnapshotDeletable(tenant, snapshotId);
    snapshotCatalog.tombstone(tenant, snapshotId);
    storageEvents.record({
      type: 'snapshot.deleted',
      tenant,
      subjectId: snapshotId,
      summary: `Snapshot ${snapshotId} deleted`,
    });
    return { applied: engine.lsn, physicalRecycle: false };
  };
  const executeSnapshotRecycle = async (
    tenant: string,
  ): Promise<{
    readonly recycled: readonly string[];
    readonly failed: readonly SnapshotRecycleFailure[];
  }> => {
    const due = snapshotCatalog.expired(snapshotNow(), tenant);
    const dueIds = new Set(due.map((descriptor) => descriptor.snapshotId));
    const retainedRefs = new Set<string>();
    for (const descriptor of snapshotCatalog.allDescriptors()) {
      const retained =
        !dueIds.has(descriptor.snapshotId) ||
        objectStoreRegistry.backend(descriptor.backendId) === null;
      if (!retained) continue;
      for (const chunk of descriptor.chunks) {
        retainedRefs.add(snapshotChunkReferenceKey(descriptor.backendId, chunk.key));
      }
    }
    const deletions = new Map<string, { backendId: string; key: string }>();
    const failed: { snapshotId: string; code: string; message: string }[] = [];
    const ready: SnapshotDescriptor[] = [];
    for (const descriptor of due) {
      if (objectStoreRegistry.backend(descriptor.backendId) === null) {
        failed.push({
          snapshotId: descriptor.snapshotId,
          code: 'E_SNAPSHOT_BACKEND_UNAVAILABLE',
          message: `object store backend ${descriptor.backendId} is not registered`,
        });
        continue;
      }
      ready.push(descriptor);
      for (const chunk of descriptor.chunks) {
        const identity = snapshotChunkReferenceKey(descriptor.backendId, chunk.key);
        if (retainedRefs.has(identity)) continue;
        if (!deletions.has(identity)) {
          deletions.set(identity, { backendId: descriptor.backendId, key: chunk.key });
        }
      }
    }
    const deleteFailures = new Map<string, string>();
    for (const [identity, target] of [...deletions.entries()].sort(([left], [right]) =>
      left.localeCompare(right, 'en'),
    )) {
      const backend = objectStoreRegistry.backend(target.backendId);
      if (backend === null) continue;
      try {
        await backend.delete(target.key);
      } catch (error) {
        deleteFailures.set(identity, error instanceof Error ? error.message : String(error));
      }
    }
    const recycled: string[] = [];
    for (const descriptor of ready) {
      let failure: string | null = null;
      for (const chunk of descriptor.chunks) {
        const identity = snapshotChunkReferenceKey(descriptor.backendId, chunk.key);
        const detail = deleteFailures.get(identity);
        if (detail !== undefined) {
          failure = detail;
          break;
        }
      }
      if (failure !== null) {
        failed.push({
          snapshotId: descriptor.snapshotId,
          code: 'E_SNAPSHOT_RECYCLE_FAILED',
          message: failure,
        });
        continue;
      }
      recycled.push(descriptor.snapshotId);
    }
    if (recycled.length > 0) snapshotCatalog.removeAll(recycled);
    storageEvents.record({
      type: 'snapshot.recycled',
      tenant,
      summary: `Snapshot recycle recycled ${recycled.length} snapshot(s) with ${failed.length} failure(s)`,
    });
    return { recycled, failed };
  };
  type SnapshotApprovalNotifyPlan =
    | { readonly kind: 'none' }
    | {
        readonly kind: 'direct';
        readonly event: SnapshotApprovalNotifyEvent;
        readonly record: SnapshotApprovalRecord;
        readonly notify: ResolvedSnapshotApprovalNotifyOptions;
      }
    | {
        readonly kind: 'queued';
        readonly event: SnapshotApprovalNotifyEvent;
        readonly notify: ResolvedSnapshotApprovalNotifyOptions;
        readonly outbox: SnapshotApprovalOutbox;
        readonly policy: ResolvedSnapshotApprovalOutboxOptions;
        readonly queued: readonly SnapshotApprovalOutboxQueuedDelivery[];
      }
    | { readonly kind: 'failed'; readonly notification: SnapshotApprovalNotification };
  const snapshotApprovalNotifyFailure = (
    event: SnapshotApprovalNotifyEvent,
    thrown: unknown,
  ): SnapshotApprovalNotification =>
    Object.freeze({
      event,
      delivered: false,
      attempts: 0,
      status: null,
      error: snapshotApprovalFailure(thrown).message,
    });
  // Durable queueing runs inside the approval ledger serialization so event
  // order matches ledger order, while the network attempt runs after the lock
  // is released so a slow webhook never blocks other approval decisions.
  const planSnapshotApprovalNotify = (
    event: SnapshotApprovalNotifyEvent,
    record: SnapshotApprovalRecord,
  ): SnapshotApprovalNotifyPlan => {
    const notify = snapshotApprovals.notify;
    if (notify === null) return { kind: 'none' };
    const outbox = approvalOutbox;
    const policy = snapshotApprovals.outbox;
    if (outbox === null || policy === null) {
      return { kind: 'direct', event, record, notify };
    }
    try {
      return {
        kind: 'queued',
        event,
        notify,
        outbox,
        policy,
        queued: enqueueSnapshotApprovalEventToEndpoints(outbox, notify, policy, event, record),
      };
    } catch (thrown) {
      // Outbox bookkeeping must never change a recorded approval outcome.
      return { kind: 'failed', notification: snapshotApprovalNotifyFailure(event, thrown) };
    }
  };
  const runSnapshotApprovalNotify = async (
    plan: SnapshotApprovalNotifyPlan,
  ): Promise<SnapshotApprovalNotification | null> => {
    if (plan.kind === 'none') return null;
    if (plan.kind === 'failed') return plan.notification;
    if (plan.kind === 'direct') {
      return dispatchSnapshotApprovalNotification(plan.notify, plan.event, plan.record);
    }
    try {
      let first: SnapshotApprovalNotification | null = null;
      for (const delivery of plan.queued) {
        const attempted = await attemptSnapshotApprovalDelivery(
          plan.outbox,
          plan.notify,
          plan.policy,
          delivery.entry.tenant,
          delivery.entry.deliveryId,
        );
        if (first === null) first = attempted.notification;
      }
      return first;
    } catch (thrown) {
      return snapshotApprovalNotifyFailure(plan.event, thrown);
    }
  };
  const createSnapshotApprovalGate = (
    operation: SnapshotApprovalOperation,
    tenant: string,
    principal: string,
    snapshotId: string | null,
    targetLsn: number | null,
  ): {
    readonly approval: SnapshotApprovalRecord;
    readonly plan: SnapshotApprovalNotifyPlan;
  } | null => {
    if (!snapshotApprovals.operations.has(operation)) return null;
    const approval = approvalCatalog.create({
      tenant,
      operation,
      snapshotId,
      targetLsn,
      requestedBy: principal,
      ttlMs: snapshotApprovals.ttlMs,
    });
    const subject = snapshotId === null ? 'tenant snapshots' : `snapshot ${snapshotId}`;
    const target = targetLsn === null ? '' : ` at LSN ${targetLsn}`;
    storageEvents.record({
      type: 'approval.requested',
      tenant,
      subjectId: approval.approvalId,
      summary: `Approval ${approval.approvalId} requested by ${principal} for ${operation} ${subject}${target}`,
    });
    return { approval, plan: planSnapshotApprovalNotify('requested', approval) };
  };
  let snapshotApprovalTail: Promise<void> = Promise.resolve();
  const serializeSnapshotApproval = <T>(task: () => Promise<T> | T): Promise<T> => {
    const run = snapshotApprovalTail.then(task);
    snapshotApprovalTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const snapshotApprovalCallbackVerifier =
    snapshotApprovals.callback === null
      ? null
      : new SnapshotApprovalCallbackVerifier(snapshotApprovals.callback);
  const requireSnapshotApprovalCallback = (
    action: SnapshotApprovalDecisionAction,
    approvalId: string,
    ctx: RequestContext,
    body: SnapshotApprovalDecisionBody,
  ): void => {
    const verifier = snapshotApprovalCallbackVerifier;
    if (verifier === null) return;
    verifier.verify({
      action,
      approvalId,
      tenant: ctx.tenant,
      principal: ctx.principal,
      reason: body.reason,
      keyId: headerValue(ctx.headers[SNAPSHOT_APPROVAL_CALLBACK_KEY_ID_HEADER]) ?? null,
      nonce: headerValue(ctx.headers[SNAPSHOT_APPROVAL_CALLBACK_NONCE_HEADER]) ?? null,
      timestamp: headerValue(ctx.headers[SNAPSHOT_APPROVAL_CALLBACK_TIMESTAMP_HEADER]) ?? null,
      signature: headerValue(ctx.headers[SNAPSHOT_APPROVAL_CALLBACK_SIGNATURE_HEADER]) ?? null,
      nowMs: snapshotNow(),
    });
  };
  const EMPTY_APPROVAL_OUTBOX_FLUSH: SnapshotApprovalOutboxFlushResult = Object.freeze({
    attempted: 0,
    delivered: 0,
    retried: 0,
    dead: 0,
  });
  let approvalOutboxSchedulerRuns = 0;
  let approvalOutboxSchedulerRunning = false;
  let approvalOutboxSchedulerLastRunAt: string | null = null;
  let approvalOutboxSchedulerLastResult: SnapshotApprovalOutboxFlushResult | null = null;
  let approvalOutboxSchedulerLastError: string | null = null;
  const approvalOutboxBreakerStatus = (): readonly SnapshotApprovalOutboxEndpointState[] =>
    approvalOutboxRuntime === null
      ? Object.freeze([])
      : Object.freeze(
          approvalOutboxRuntime.notify.endpoints.map((endpoint) =>
            approvalOutboxRuntime.outbox.endpointState(endpoint.id),
          ),
        );
  const approvalOutboxConcurrencyStatus = (): readonly SnapshotApprovalOutboxEndpointConcurrency[] =>
    approvalOutboxRuntime === null
      ? Object.freeze([])
      : Object.freeze(
          approvalOutboxRuntime.notify.endpoints.map((endpoint) =>
            Object.freeze({
              endpointId: endpoint.id,
              maxConcurrent: endpoint.maxConcurrent,
              inFlight: approvalOutboxRuntime.outbox.inFlightForEndpoint(endpoint.id),
            }),
          ),
        );
  const approvalOutboxSchedulerStatus = (): {
    readonly autoFlushMs: number | null;
    readonly runs: number;
    readonly running: boolean;
    readonly inFlight: readonly string[];
    readonly lastRunAt: string | null;
    readonly lastResult: SnapshotApprovalOutboxFlushResult | null;
    readonly lastError: string | null;
    readonly breakers: readonly SnapshotApprovalOutboxEndpointState[];
    readonly concurrency: readonly SnapshotApprovalOutboxEndpointConcurrency[];
  } =>
    Object.freeze({
      autoFlushMs:
        approvalOutboxRuntime === null ? null : approvalOutboxRuntime.policy.autoFlushMs,
      runs: approvalOutboxSchedulerRuns,
      running: approvalOutboxSchedulerRunning,
      inFlight:
        approvalOutboxRuntime === null
          ? Object.freeze([])
          : approvalOutboxRuntime.outbox.inFlight(),
      lastRunAt: approvalOutboxSchedulerLastRunAt,
      lastResult: approvalOutboxSchedulerLastResult,
      lastError: approvalOutboxSchedulerLastError,
      breakers: approvalOutboxBreakerStatus(),
      concurrency: approvalOutboxConcurrencyStatus(),
    });
  const runScheduledApprovalOutboxFlush = async (
    runtime: NonNullable<typeof approvalOutboxRuntime>,
  ): Promise<void> => {
    // A scheduled tick that fires while the previous flush still runs is
    // skipped instead of queueing behind it, so slow endpoints never pile up
    // an unbounded run backlog.
    if (approvalOutboxSchedulerRunning) return;
    approvalOutboxSchedulerRunning = true;
    approvalOutboxSchedulerRuns += 1;
    approvalOutboxSchedulerLastRunAt = new Date(snapshotApprovals.nowMs()).toISOString();
    try {
      // Delivery attempts are coordinated by outbox claims, so they run
      // outside the approval ledger serialization and never block decisions.
      const result = await flushDueSnapshotApprovalOutbox(
        runtime.outbox,
        runtime.notify,
        runtime.policy,
      );
      approvalOutboxSchedulerLastResult = result;
      approvalOutboxSchedulerLastError = null;
    } catch (thrown) {
      approvalOutboxSchedulerLastError = snapshotApprovalFailure(thrown).message;
    } finally {
      approvalOutboxSchedulerRunning = false;
    }
  };
  const approvalOutboxTimer = (() => {
    if (approvalOutboxRuntime === null) return null;
    const interval = approvalOutboxRuntime.policy.autoFlushMs;
    if (interval === null) return null;
    const runtime = approvalOutboxRuntime;
    const timer = setInterval(() => {
      void runScheduledApprovalOutboxFlush(runtime);
    }, interval);
    timer.unref();
    return timer;
  })();
  const requireDecidableSnapshotApproval = (
    tenant: string,
    approvalId: string,
    actor: string,
  ): SnapshotApprovalRecord => {
    const record = approvalCatalog.get(tenant, approvalId);
    if (record === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot approval ${approvalId} not found`, {
        approvalId,
      });
    }
    if (record.state !== 'pending') {
      throw new NovaError(
        'E_SNAPSHOT_APPROVAL_STATE',
        `snapshot approval ${approvalId} is ${record.state}`,
        { approvalId, state: record.state },
      );
    }
    assertSnapshotApprovalDecider(record, actor, snapshotApprovals);
    return record;
  };
  const executeSnapshotApproval = async (
    tenant: string,
    record: SnapshotApprovalRecord,
  ): Promise<SnapshotApprovalOutcome> => {
    if (record.operation === 'restore') {
      return executeSnapshotRestore(tenant, record.snapshotId!, record.targetLsn);
    }
    if (record.operation === 'delete') {
      return executeSnapshotDelete(tenant, record.snapshotId!);
    }
    return executeSnapshotRecycle(tenant);
  };
  const parseSnapshotApprovalListQuery = (url: URL): SnapshotApprovalPageQuery => {
    const state = url.searchParams.get('state');
    if (
      state !== null &&
      !(SNAPSHOT_APPROVAL_LIST_STATES as readonly string[]).includes(state)
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `query state must be one of ${SNAPSHOT_APPROVAL_LIST_STATES.join(', ')}`,
      );
    }
    const rawLimit = url.searchParams.get('limit');
    let limit: number | undefined;
    if (rawLimit !== null) {
      const value = Number(rawLimit);
      if (
        !/^[0-9]+$/.test(rawLimit) ||
        !Number.isSafeInteger(value) ||
        value < 1 ||
        value > MAX_SNAPSHOT_APPROVALS
      ) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          `query limit must be an integer in [1, ${MAX_SNAPSHOT_APPROVALS}]`,
        );
      }
      limit = value;
    }
    const operation = url.searchParams.get('operation');
    if (
      operation !== null &&
      !(SNAPSHOT_APPROVAL_OPERATIONS as readonly string[]).includes(operation)
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `query operation must be one of ${SNAPSHOT_APPROVAL_OPERATIONS.join(', ')}`,
      );
    }
    const q = url.searchParams.get('q');
    if (q !== null && (q.length === 0 || q.length > SNAPSHOT_APPROVAL_SEARCH_MAX_LENGTH)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `query q must be a non-empty string of at most ${SNAPSHOT_APPROVAL_SEARCH_MAX_LENGTH} characters`,
      );
    }
    const before = url.searchParams.get('before');
    if (before !== null && !SNAPSHOT_APPROVAL_ID_PATTERN.test(before)) {
      throw new NovaError('E_VALIDATION_FAILED', 'query before must be an approval identifier');
    }
    return {
      ...(state === null ? {} : { state: state as SnapshotApprovalState | 'all' }),
      ...(limit === undefined ? {} : { limit }),
      ...(operation === null ? {} : { operation: operation as SnapshotApprovalOperation }),
      ...(q === null ? {} : { q }),
      ...(before === null ? {} : { before }),
    };
  };
  const parseSnapshotApprovalOutboxQuery = (url: URL): SnapshotApprovalOutboxQuery => {
    const state = url.searchParams.get('state');
    if (
      state !== null &&
      !(SNAPSHOT_APPROVAL_OUTBOX_LIST_STATES as readonly string[]).includes(state)
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `query state must be one of ${SNAPSHOT_APPROVAL_OUTBOX_LIST_STATES.join(', ')}`,
      );
    }
    const rawLimit = url.searchParams.get('limit');
    let limit: number | undefined;
    if (rawLimit !== null) {
      const value = Number(rawLimit);
      if (
        !/^[0-9]+$/.test(rawLimit) ||
        !Number.isSafeInteger(value) ||
        value < 1 ||
        value > MAX_SNAPSHOT_APPROVAL_OUTBOX_ENTRIES
      ) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          `query limit must be an integer in [1, ${MAX_SNAPSHOT_APPROVAL_OUTBOX_ENTRIES}]`,
        );
      }
      limit = value;
    }
    const before = url.searchParams.get('before');
    if (before !== null && !SNAPSHOT_APPROVAL_OUTBOX_ID_PATTERN.test(before)) {
      throw new NovaError('E_VALIDATION_FAILED', 'query before must be a delivery identifier');
    }
    const priority = url.searchParams.get('priority');
    if (
      priority !== null &&
      !(SNAPSHOT_APPROVAL_OUTBOX_PRIORITIES as readonly string[]).includes(priority)
    ) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `query priority must be one of ${SNAPSHOT_APPROVAL_OUTBOX_PRIORITIES.join(', ')}`,
      );
    }
    return {
      ...(state === null ? {} : { state: state as SnapshotApprovalOutboxListState }),
      ...(priority === null ? {} : { priority: priority as SnapshotApprovalOutboxPriority }),
      ...(limit === undefined ? {} : { limit }),
      ...(before === null ? {} : { before }),
    };
  };
  const extensionLifecycle =
    extensionLifecycleSettings === null || options.extensionLifecycle === undefined
      ? null
      : new ExtensionLifecycleSurface(
          options.extensionLifecycle,
          join(config.dataDir, EXTENSION_LIFECYCLE_ROOT_DIRECTORY),
          {
            approvalFile: join(config.dataDir, EXTENSION_APPROVAL_FILE),
            approvalSweepIntervalMs: DEFAULT_EXTENSION_APPROVAL_SWEEP_INTERVAL_MS,
            approvalAlarmOutboxFile: join(config.dataDir, EXTENSION_APPROVAL_ALARM_OUTBOX_FILE),
            approvalAlarmJournalFile: join(
              config.dataDir,
              EXTENSION_APPROVAL_ALARM_JOURNAL_FILE,
            ),
            approvalAlarmRetentionMs: DEFAULT_EXTENSION_APPROVAL_ALARM_RETENTION_MS,
            approvalAlarmFollowIntervalMs: DEFAULT_EXTENSION_APPROVAL_ALARM_FOLLOW_INTERVAL_MS,
            ...(options.extensionAlarmWatch?.enabled === false
              ? {}
              : {
                  approvalAlarmFollowMode: 'watch' as const,
                  ...(options.extensionAlarmWatch?.debounceMs === undefined
                    ? {}
                    : { approvalAlarmWatchDebounceMs: options.extensionAlarmWatch.debounceMs }),
                  ...(options.extensionAlarmWatch?.retryMs === undefined
                    ? {}
                    : { approvalAlarmWatchRetryMs: options.extensionAlarmWatch.retryMs }),
                }),
            ...(options.extensionAlarmArchive?.enabled === false
              ? {}
              : {
                  approvalAlarmArchiveDirectory: join(
                    config.dataDir,
                    EXTENSION_ALARM_ARCHIVE_DIRECTORY,
                  ),
                  approvalAlarmArchiveRetentionMs:
                    options.extensionAlarmArchive?.retentionMs ??
                    DEFAULT_EXTENSION_ALARM_ARCHIVE_RETENTION_MS,
                  approvalAlarmArchiveCompression:
                    options.extensionAlarmArchive?.compression ?? 'gzip',
                  ...(options.extensionAlarmArchive?.compressionLevel === undefined
                    ? {}
                    : {
                        approvalAlarmArchiveCompressionLevel:
                          options.extensionAlarmArchive.compressionLevel,
                      }),
                  ...(options.extensionAlarmArchive?.encryptionKey === undefined
                    ? {}
                    : {
                        approvalAlarmArchiveEncryptionKey:
                          options.extensionAlarmArchive.encryptionKey,
                      }),
                  ...(options.extensionAlarmArchive?.jitterRatio === undefined
                    ? {}
                    : { approvalAlarmMaintenanceJitterRatio: options.extensionAlarmArchive.jitterRatio }),
                  ...(options.extensionAlarmArchive?.backoffMaxMs === undefined
                    ? {}
                    : {
                        approvalAlarmMaintenanceBackoffMaxMs:
                          options.extensionAlarmArchive.backoffMaxMs,
                      }),
                  approvalAlarmMaintenanceIntervalMs:
                    options.extensionAlarmArchive?.intervalMs ??
                    DEFAULT_EXTENSION_ALARM_MAINTENANCE_INTERVAL_MS,
                }),
            ...(options.extensionAlarmSubscribers?.enabled === false
              ? {}
              : {
                  approvalAlarmSubscriberFile: join(
                    config.dataDir,
                    EXTENSION_ALARM_SUBSCRIBERS_FILE,
                  ),
                }),
            ...(options.extensionAlarmSubscribers?.quota === undefined
              ? {}
              : { approvalAlarmSubscriberQuota: options.extensionAlarmSubscribers.quota }),
            ...(options.extensionAlarmSubscribers?.ackWaitMs === undefined
              ? {}
              : {
                  approvalAlarmSubscriberAckWaitMs:
                    options.extensionAlarmSubscribers.ackWaitMs,
                }),
            ...(options.extensionAlarmFederation?.sequenceLedgerFile === undefined
              ? {}
              : {
                  approvalAlarmSequenceLedgerFile:
                    options.extensionAlarmFederation.sequenceLedgerFile,
                }),
            ...(options.extensionAlarmFederation?.replication === undefined
              ? {}
              : { approvalAlarmReplication: options.extensionAlarmFederation.replication }),
            rolloutFile: join(config.dataDir, EXTENSION_ROLLOUT_FILE),
            lifecycleFile: join(config.dataDir, EXTENSION_LIFECYCLE_CHECKPOINT_FILE),
          },
        );
  const router = new Router<RequestContext, Reply>();
  const lsn = (): number => engine.lsn;
  const learningService = new OntologyLearningService(engine, {
    enabled: config.ontology.learning.enabled,
    stopwords: config.ontology.learning.stopwords,
    minCount: config.ontology.learning.minCount,
    maxWords: config.ontology.learning.maxWords,
    minCohesion: config.ontology.learning.minCohesion,
    maxRepair: config.ontology.learning.maxRepair,
    defaultPageSize: config.limits.defaultPageSize,
    maxPageSize: config.limits.maxPageSize,
  });
  const staticAssets = new Map<string, WorkbenchAssetLoader>();
  const httpMetrics = new HttpRequestMetrics();
  const queryMetrics = new QueryMetrics();
  const collectMetricsSnapshot = (): GlobalMetricsSnapshot =>
    collectGlobalMetrics({
      replication:
        clusterReplication === null
          ? null
          : {
              ledger: clusterReplication,
              sync: clusterReplicationSync,
              directory: clusterReplicationDirectory,
            },
      storageEvents: storageEvents.metrics(),
      http: httpMetrics.snapshot(),
      queries: queryMetrics.snapshot(),
      extensions:
        extensionLifecycle === null ? null : collectExtensionMetrics(extensionLifecycle),
      runProgress: runProgress === null ? null : runProgress.metrics(),
    });
  const overviewHistory = new WorkbenchOverviewHistoryStore({
    maxSamples: config.workbench.overview.maxSamples,
    ...(config.workbench.overview.persistence
      ? { filePath: join(config.dataDir, WORKBENCH_OVERVIEW_HISTORY_FILE) }
      : {}),
  });
  const overviewHistoryViews = new WorkbenchOverviewHistoryViewStore({
    filePath: join(config.dataDir, WORKBENCH_OVERVIEW_HISTORY_VIEWS_FILE),
  });
  const overviewHistoryViewAudit = new WorkbenchOverviewHistoryViewAuditStore({
    filePath: join(config.dataDir, WORKBENCH_OVERVIEW_HISTORY_VIEW_AUDIT_FILE),
  });
  const overviewHistoryAudit = new WorkbenchOverviewHistoryAuditStore({
    filePath: join(config.dataDir, WORKBENCH_OVERVIEW_HISTORY_AUDIT_FILE),
  });
  const downloadApprovalNotifyRotations = new WorkbenchDownloadApprovalNotifySecretRotationStore({
    filePath: join(config.dataDir, WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_ROTATIONS_FILE),
  });
  const downloadApprovalNotifyRotationsAudit = new WorkbenchDownloadApprovalNotifyAuditStore({
    filePath: join(config.dataDir, WORKBENCH_DOWNLOAD_APPROVAL_NOTIFY_AUDIT_FILE),
  });
  const downloadApprovalNotifyRuntime =
    workbenchDownloadApproval === null || workbenchDownloadApproval.notify === null
      ? null
      : (() => {
          const notify = workbenchDownloadApproval.notify;
          const targets = notify.targets;
          const outbox = new WorkbenchDownloadApprovalOutbox({
            filePath: join(config.dataDir, WORKBENCH_DOWNLOAD_APPROVAL_OUTBOX_FILE),
            settings: Object.freeze({
              targets: applyWorkbenchDownloadApprovalNotifySecretRotations(
                targets,
                downloadApprovalNotifyRotations.list(Date.now()),
              ),
            }),
          });
          const rotate = (
            targetId: string,
            body: unknown,
            actor: string,
          ): {
            readonly target: string;
            readonly secret: string;
            readonly expiresAt: string;
          } | null => {
            const target = targets.find((entry) => entry.id === targetId);
            if (target === undefined) return null;
            if (target.secret === null) {
              throw new NovaError(
                'E_VIEW_BAD_INPUT',
                `download approval notification target ${targetId} does not sign deliveries with a secret`,
                { target: targetId },
              );
            }
            const request = body === undefined ? {} : body;
            if (!isPlainObject(request)) {
              throw new NovaError('E_VIEW_BAD_INPUT', 'body must be a JSON object');
            }
            for (const key of Object.keys(request)) {
              if (key !== 'windowMs' && key !== 'secret') {
                throw new NovaError('E_VIEW_BAD_INPUT', `body.${key} is not a supported field`);
              }
            }
            const windowMs = parseWorkbenchDownloadApprovalNotificationSecretRotationWindowMs(
              request['windowMs'],
            );
            const operatorSecret = parseWorkbenchDownloadApprovalNotificationOperatorSecret(
              request['secret'],
            );
            const now = Date.now();
            const existing = downloadApprovalNotifyRotations
              .list(now)
              .find(
                (entry) =>
                  entry.target === targetId && entry.configuredSecret === target.secret,
              );
            const previousSecret = existing === undefined ? target.secret : existing.secret;
            const secret = operatorSecret ?? generateWorkbenchDownloadApprovalNotificationSecret();
            if (secret === previousSecret) {
              throw new NovaError(
                'E_VIEW_BAD_INPUT',
                'secret must differ from the current signing secret',
                { target: targetId },
              );
            }
            const source = operatorSecret === null ? 'generated' : 'operator';
            const expiresAtMs = now + windowMs;
            const expiresAt = new Date(expiresAtMs).toISOString();
            downloadApprovalNotifyRotations.set(
              {
                target: targetId,
                configuredSecret: target.secret,
                secret,
                previousSecret,
                expiresAt: expiresAtMs,
              },
              now,
            );
            outbox.updateTargets(
              applyWorkbenchDownloadApprovalNotifySecretRotations(
                targets,
                downloadApprovalNotifyRotations.list(now),
              ),
            );
            downloadApprovalNotifyRotationsAudit.record(
              {
                target: targetId,
                actor,
                source,
                windowMs,
                fingerprint: workbenchDownloadApprovalNotificationSecretFingerprint(secret),
                previousFingerprint:
                  workbenchDownloadApprovalNotificationSecretFingerprint(previousSecret),
                expiresAt,
              },
              now,
            );
            return Object.freeze({
              target: targetId,
              secret,
              expiresAt,
            });
          };
          return { outbox, rotate };
        })();
  const workbenchDownloadApprovalOutbox = downloadApprovalNotifyRuntime?.outbox ?? null;
  const workbenchDownloadApprovals =
    workbenchDownloadApproval === null
      ? null
      : {
          settings: workbenchDownloadApproval,
          store: new WorkbenchDownloadApprovalStore({
            filePath: join(config.dataDir, WORKBENCH_DOWNLOAD_APPROVAL_FILE),
            settings: workbenchDownloadApproval,
          }),
          outbox: workbenchDownloadApprovalOutbox,
        };
  const enqueueDownloadApprovalNotification = (
    approval: WorkbenchDownloadApproval,
    event: WorkbenchDownloadApprovalNotificationEvent,
    actor: string,
    reason: string | null,
  ): void => {
    if (workbenchDownloadApprovalOutbox === null) return;
    workbenchDownloadApprovalOutbox.enqueue(approval, event, actor, reason, Date.now());
    void workbenchDownloadApprovalOutbox.flush();
  };
  const overviewAlertStore = new WorkbenchOverviewAlertStore({
    filePath: join(config.dataDir, WORKBENCH_OVERVIEW_ALERT_RULES_FILE),
  });
  const overviewAlertStateStore = new WorkbenchOverviewAlertStateStore({
    filePath: join(config.dataDir, WORKBENCH_OVERVIEW_ALERT_STATE_FILE),
  });
  const overviewAlertSilences = new WorkbenchOverviewAlertSilenceStore({
    filePath: join(config.dataDir, WORKBENCH_OVERVIEW_ALERT_SILENCES_FILE),
  });
  const overviewAlertNotifyEndpoint =
    options.overviewAlertNotify === undefined
      ? null
      : parseWorkbenchOverviewAlertNotifyOptions(options.overviewAlertNotify);
  const overviewAlertReceiverStore = new WorkbenchOverviewAlertReceiverStore({
    baselines: overviewAlertNotifyEndpoint === null ? [] : overviewAlertNotifyEndpoint.receivers,
    filePath: join(config.dataDir, WORKBENCH_OVERVIEW_ALERT_RECEIVERS_FILE),
  });
  const overviewAlertAudit = new WorkbenchOverviewAlertAuditStore({
    filePath: join(config.dataDir, WORKBENCH_OVERVIEW_ALERT_AUDIT_FILE),
  });
  const overviewAlertAuditSink =
    overviewAlertAuditSinkConfig === null
      ? null
      : new WorkbenchOverviewAlertAuditSink({
          config: overviewAlertAuditSinkConfig,
          filePath: join(config.dataDir, WORKBENCH_OVERVIEW_ALERT_AUDIT_SINK_FILE),
        });
  const recordOverviewAlertAudit = (
    input: Parameters<WorkbenchOverviewAlertAuditStore['record']>[0],
    now: number,
  ): ReturnType<WorkbenchOverviewAlertAuditStore['record']> => {
    const event = overviewAlertAudit.record(input, now);
    if (overviewAlertAuditSink !== null) {
      overviewAlertAuditSink.enqueue(event);
      void overviewAlertAuditSink.flush();
    }
    return event;
  };
  const overviewAlertRotations = new WorkbenchOverviewAlertSecretRotationStore({
    filePath: join(config.dataDir, WORKBENCH_OVERVIEW_ALERT_ROTATIONS_FILE),
  });
  const overviewAlertReceipts = new WorkbenchOverviewAlertReceiptStore({
    filePath: join(config.dataDir, WORKBENCH_OVERVIEW_ALERT_RECEIPTS_FILE),
  });
  const initialAlertEndpoint =
    overviewAlertNotifyEndpoint === null
      ? null
      : Object.freeze({
          ...overviewAlertNotifyEndpoint,
          receivers: overviewAlertReceiverStore.list(),
        });
  const overviewAlertNotify =
    initialAlertEndpoint === null
      ? null
      : {
          endpoint: initialAlertEndpoint,
          outbox: new WorkbenchOverviewAlertOutbox({
            endpoint: initialAlertEndpoint,
            filePath: join(config.dataDir, WORKBENCH_OVERVIEW_ALERT_OUTBOX_FILE),
            secretRotations: overviewAlertRotations.list(Date.now()),
          }),
        };
  type OverviewAlertNotify = NonNullable<typeof overviewAlertNotify>;
  const alertManagementView = (
    endpoint: OverviewAlertNotify['endpoint'],
  ) =>
    buildWorkbenchOverviewAlertManagementView({
      receivers: endpoint.receivers,
      routes: endpoint.routes,
      inhibitionCount: endpoint.inhibitions.length,
      grouping: endpoint.grouping,
    });
  const overviewAlertManagementView = () =>
    overviewAlertNotify === null ? null : alertManagementView(overviewAlertNotify.endpoint);
  const recordSilenceAudit = (
    action: WorkbenchOverviewAlertSilenceAuditAction,
    before: WorkbenchOverviewAlertSilence | null,
    after: WorkbenchOverviewAlertSilence | null,
    actor: string,
    now: number,
  ): void => {
    const input = workbenchOverviewAlertSilenceMutationAuditInput(action, before, after, actor);
    if (input !== null) recordOverviewAlertAudit(input, now);
  };
  const overviewAlertReceiverManagement =
    overviewAlertNotify === null
      ? {}
      : (() => {
          const notify = overviewAlertNotify;
          const refresh = (): void => {
            const receivers = overviewAlertReceiverStore.list();
            notify.endpoint = Object.freeze({ ...notify.endpoint, receivers });
            notify.outbox.updateReceivers(receivers);
            notify.outbox.updateSecretRotations(overviewAlertRotations.list(Date.now()));
          };
          const recordAudit = (
            action: WorkbenchOverviewAlertAuditAction,
            receiver: { readonly name: string; readonly format: string },
            actor: string,
            changedFields: readonly WorkbenchOverviewAlertAuditReceiverField[],
            expiresAt: string | null,
          ): void => {
            recordOverviewAlertAudit(
              {
                action,
                receiver: receiver.name,
                format: receiver.format,
                actor,
                changedFields,
                expiresAt,
              },
              Date.now(),
            );
          };
          return {
            createOverviewAlertReceiver: (body: unknown, actor: string) => {
              const receiver = overviewAlertReceiverStore.create(body);
              recordAudit('receiver.created', receiver, actor, [], null);
              refresh();
              return {
                receiver: buildWorkbenchOverviewAlertReceiverView(receiver),
                management: alertManagementView(notify.endpoint),
              };
            },
            replaceOverviewAlertReceiver: (name: string, body: unknown, actor: string) => {
              const before = overviewAlertReceiverStore.list().find((entry) => entry.name === name);
              const receiver = overviewAlertReceiverStore.replace(name, body);
              if (receiver === null) return null;
              overviewAlertRotations.remove(name, Date.now());
              recordAudit(
                'receiver.replaced',
                receiver,
                actor,
                workbenchOverviewAlertReceiverChangedFields(before!, receiver),
                null,
              );
              refresh();
              return {
                receiver: buildWorkbenchOverviewAlertReceiverView(receiver),
                management: alertManagementView(notify.endpoint),
              };
            },
            removeOverviewAlertReceiver: (name: string, actor: string) => {
              if (isWorkbenchOverviewAlertReceiverReferenced(notify.endpoint.routes, name)) {
                throw new NovaError(
                  'E_VIEW_REFERENCED',
                  `alert receiver ${name} is referenced by a route`,
                  { name },
                );
              }
              const before = overviewAlertReceiverStore.list().find((entry) => entry.name === name);
              if (!overviewAlertReceiverStore.remove(name)) return null;
              overviewAlertRotations.remove(name, Date.now());
              recordAudit('receiver.deleted', before!, actor, [], null);
              refresh();
              return alertManagementView(notify.endpoint);
            },
            rotateOverviewAlertReceiverSecret: (name: string, body: unknown, actor: string) => {
              const receiver = overviewAlertReceiverStore
                .list()
                .find((entry) => entry.name === name);
              if (receiver === undefined) return null;
              if (receiver.secret === null) {
                throw new NovaError(
                  'E_VIEW_BAD_INPUT',
                  `alert receiver ${name} does not sign deliveries with a secret`,
                );
              }
              const request = body === undefined ? {} : body;
              if (!isPlainObject(request)) {
                throw new NovaError('E_VIEW_BAD_INPUT', 'body must be a JSON object');
              }
              for (const key of Object.keys(request)) {
                if (key !== 'windowMs') {
                  throw new NovaError('E_VIEW_BAD_INPUT', `body.${key} is not a supported field`);
                }
              }
              const windowMs = parseWorkbenchOverviewAlertSecretRotationWindowMs(
                request['windowMs'],
              );
              const now = Date.now();
              const previousSecret = receiver.secret;
              const secret = `whsec_${randomBytes(24).toString('hex')}`;
              const expiresAtMs = now + windowMs;
              const updated = overviewAlertReceiverStore.replaceSecret(name, secret)!;
              overviewAlertRotations.set(
                { receiver: name, previousSecret, expiresAt: expiresAtMs },
                now,
              );
              const expiresAt = new Date(expiresAtMs).toISOString();
              recordAudit('receiver.secret-rotated', updated, actor, ['secret'], expiresAt);
              refresh();
              return {
                secret,
                expiresAt,
                receiver: buildWorkbenchOverviewAlertReceiverView(updated),
                management: alertManagementView(notify.endpoint),
              };
            },
          };
        })();
  const recordOverviewRead = (): GlobalMetricsSnapshot => {
    const snapshot = collectMetricsSnapshot();
    overviewHistory.record(summarizeWorkbenchOverview(snapshot));
    return snapshot;
  };
  const restoredOverviewAlertState = overviewAlertStateStore.load();
  const overviewAlertTracker = new WorkbenchOverviewAlertTracker(
    restoredOverviewAlertState ?? undefined,
  );
  const persistOverviewAlertState = (): void => {
    overviewAlertStateStore.save(overviewAlertTracker.exportState());
  };
  let overviewAlertFiringLabels: readonly WorkbenchOverviewAlertLabels[] = [];
  const flushOverviewAlertOutbox = (
    notify: NonNullable<typeof overviewAlertNotify>,
  ): Promise<void> => {
    const { endpoint, outbox } = notify;
    const at = Date.now();
    const silences = overviewAlertSilences.list(at);
    return outbox.flush({
      suppressGroupRepeat: (notification) => {
        const labels = workbenchOverviewAlertLabels(notification);
        if (isWorkbenchOverviewAlertSilenced(silences, labels, at)) return 'silence';
        if (
          isWorkbenchOverviewAlertInhibited(
            endpoint.inhibitions,
            labels,
            notification.event,
            overviewAlertFiringLabels,
          )
        ) {
          return 'inhibition';
        }
        return null;
      },
    });
  };
  let overviewAlertScheduler: WorkbenchOverviewAlertScheduler | null = null;
  if (overviewAlertNotify !== null && overviewAlertDeliveryIntervalMs !== null) {
    const notify = overviewAlertNotify;
    overviewAlertScheduler = new WorkbenchOverviewAlertScheduler({
      intervalMs: overviewAlertDeliveryIntervalMs,
      tick: () => flushOverviewAlertOutbox(notify),
    });
    overviewAlertScheduler.start();
  }
  let workbenchDownloadApprovalScheduler: WorkbenchOverviewAlertScheduler | null = null;
  if (
    workbenchDownloadApprovalOutbox !== null &&
    workbenchDownloadApprovalDeliveryInterval !== null
  ) {
    const outbox = workbenchDownloadApprovalOutbox;
    workbenchDownloadApprovalScheduler = new WorkbenchOverviewAlertScheduler({
      intervalMs: workbenchDownloadApprovalDeliveryInterval,
      tick: () => outbox.flush(),
    });
    workbenchDownloadApprovalScheduler.start();
  }
  let overviewAlertAuditSinkScheduler: WorkbenchOverviewAlertScheduler | null = null;
  if (overviewAlertAuditSink !== null) {
    const sink = overviewAlertAuditSink;
    overviewAlertAuditSinkScheduler = new WorkbenchOverviewAlertScheduler({
      intervalMs: overviewAlertAuditSinkConfig!.intervalMs,
      tick: () => sink.flush(),
    });
    overviewAlertAuditSinkScheduler.start();
  }
  const evaluateOverviewAlerts = () => {
    const now = Date.now();
    const rules = overviewAlertStore.list();
    const report = overviewAlertTracker.evaluate(
      rules,
      summarizeWorkbenchOverview(recordOverviewRead()),
      now,
    );
    persistOverviewAlertState();
    if (overviewAlertNotify !== null) {
      const { endpoint, outbox } = overviewAlertNotify;
      const silences = overviewAlertSilences.list(now);
      const ruleById = new Map(rules.map((rule) => [rule.id, rule]));
      const receiverNames = endpoint.receivers.map((receiver) => receiver.name);
      const receiverByName = new Map(
        endpoint.receivers.map((receiver) => [receiver.name, receiver]),
      );
      const firingLabels = report.alerts
        .filter((alert) => alert.state === 'firing')
        .map((alert) =>
          workbenchOverviewAlertLabels({
            ruleId: alert.id,
            metric: alert.metric,
            comparator: alert.comparator,
            severity: alert.severity,
          }),
        );
      overviewAlertFiringLabels = firingLabels;
      const targetsForLabels = (labels: WorkbenchOverviewAlertLabels) =>
        selectWorkbenchOverviewAlertDeliveryTargets(
          receiverNames,
          endpoint.routes,
          labels,
          endpoint.grouping,
        );
      const deliver = (
        notification: WorkbenchOverviewAlertNotification,
        target: ReturnType<typeof targetsForLabels>[number],
        at: number,
      ): void => {
        const labels = workbenchOverviewAlertLabels(notification);
        const silenced = isWorkbenchOverviewAlertSilenced(silences, labels, at);
        const inhibited = isWorkbenchOverviewAlertInhibited(
          endpoint.inhibitions,
          labels,
          notification.event,
          firingLabels,
        );
        if (target.groupBy.length > 0) {
          outbox.recordGrouped(notification, target, { at, silenced, inhibited });
          return;
        }
        outbox.enqueue(notification, { receiver: target.receiver, silenced, inhibited });
      };
      for (const transition of report.transitions) {
        const rule = ruleById.get(transition.ruleId)!;
        const notification = buildWorkbenchOverviewAlertNotification(rule, transition);
        if (notification === null) continue;
        for (const target of targetsForLabels(workbenchOverviewAlertLabels(notification))) {
          deliver(notification, target, transition.at);
        }
      }
      for (const alert of report.alerts) {
        if (alert.state !== 'firing') continue;
        const rule = ruleById.get(alert.id)!;
        const labels = workbenchOverviewAlertLabels({
          ruleId: rule.id,
          metric: rule.metric,
          comparator: rule.comparator,
          severity: alert.severity,
        });
        for (const target of targetsForLabels(labels)) {
          if (target.groupBy.length > 0) continue;
          const receiver = receiverByName.get(target.receiver)!;
          const repeatIntervalMs = target.repeatIntervalMs ?? receiver.repeatIntervalMs;
          if (repeatIntervalMs === 0) continue;
          const last = outbox.lastFiringNotificationAt(alert.id, target.receiver);
          if (last !== null && now - last < repeatIntervalMs) continue;
          deliver(
            buildWorkbenchOverviewAlertRepeatNotification(rule, alert.value, now),
            target,
            now,
          );
        }
      }
      void flushOverviewAlertOutbox(overviewAlertNotify);
    }
    return report;
  };
  let overviewSampler: WorkbenchOverviewSampler | null = null;
  if (config.extensions.workbench && config.workbench.overview.sampleIntervalMs > 0) {
    overviewSampler = new WorkbenchOverviewSampler({
      sample: () => {
        if (overviewAlertStore.size > 0) evaluateOverviewAlerts();
        else recordOverviewRead();
      },
      intervalMs: config.workbench.overview.sampleIntervalMs,
    });
    overviewSampler.start();
  }
  const awsApprovals = config.extensions.aws
    ? new AwsConnectorPushApprovalStore({
        filePath: join(config.dataDir, AWS_CONNECTOR_APPROVAL_FILE),
        ttlMs: config.aws.pushApprovalTtlMs,
        quorum: config.aws.pushApprovalQuorum,
        approvers: config.aws.pushApprovers,
        groups: config.aws.pushApprovalGroups,
      })
    : null;
  const awsGateway = config.extensions.aws
    ? createAwsGateway({
        region: config.aws.region,
        endpoint: config.aws.endpoint,
        requestTimeoutMs: config.aws.requestTimeoutMs,
        connectorPersistence: new AwsConnectorRegistryStore({
          filePath: join(config.dataDir, AWS_CONNECTOR_REGISTRY_FILE),
        }),
        ...(awsApprovals === null ? {} : { approvals: awsApprovals }),
      })
    : null;
  const dvsPullApprovals = config.extensions.virtualization
    ? (options.virtualization?.pullApprovals ??
      new DvsPullApprovalStore({
        filePath: join(config.dataDir, DVS_PULL_APPROVAL_FILE),
        ...(options.virtualization?.pullApprovalTtlMs === undefined
          ? {}
          : { ttlMs: options.virtualization.pullApprovalTtlMs }),
        ...(options.virtualization?.pullApprovalQuorum === undefined
          ? {}
          : { quorum: options.virtualization.pullApprovalQuorum }),
        ...(options.virtualization?.pullApprovalApprovers === undefined
          ? {}
          : { approvers: options.virtualization.pullApprovalApprovers }),
      }))
    : null;
  const virtualizationGateway = config.extensions.virtualization
    ? createVirtualizationGateway({
        ...(options.virtualization ?? {}),
        ...(options.virtualization?.connectorPersistence === undefined
          ? {
              connectorPersistence: new DvsConnectorRegistryStore({
                filePath: join(config.dataDir, DVS_CONNECTOR_REGISTRY_FILE),
              }),
            }
          : {}),
        ...(options.virtualization?.dataPlanePersistence === undefined
          ? {
              dataPlanePersistence: new DvsDataPlaneStore({
                filePath: join(config.dataDir, DVS_DATA_PLANE_FILE),
              }),
            }
          : {}),
        ...(dvsPullApprovals === null ? {} : { pullApprovals: dvsPullApprovals }),
      })
    : null;
  const workbenchAwsSignals = config.extensions.workbench
    ? new WorkbenchAwsStreamSignalWatcher({ dataDir: config.dataDir })
    : null;
  const workbenchGateway =
    config.extensions.workbench
      ? createWorkbenchGateway({
          workbench: config.workbench,
          dataDir: config.dataDir,
          awsStreamJournal: new WorkbenchAwsStreamJournalStore({
            filePath: join(config.dataDir, WORKBENCH_AWS_STREAM_JOURNAL_FILE),
          }),
          ...(workbenchAwsSignals === null ? {} : { awsStreamSignals: workbenchAwsSignals }),
          overview: recordOverviewRead,
          overviewHistory: (query) => overviewHistory.query(query),
          overviewHistoryExport: (range, exportedAt) =>
            overviewHistory.exportRange(range, exportedAt),
          overviewHistoryRetain: (range) => overviewHistory.removeRange(range),
          overviewHistoryPreview: (range) => overviewHistory.previewRange(range),
          recordOverviewHistoryAudit: (input, now) => overviewHistoryAudit.record(input, now),
          overviewHistoryAudit: (query) => overviewHistoryAudit.page(query),
          ...(overviewHistoryRetainRoles === null ? {} : { overviewHistoryRetainRoles }),
          overviewHistoryViews: () => overviewHistoryViews.list(),
          ...(overviewHistoryViewRoles === null ? {} : { overviewHistoryViewRoles }),
          saveOverviewHistoryView: (name, body, actor) => {
            const view = overviewHistoryViews.save(name, body, Date.now(), actor);
            overviewHistoryViewAudit.record(
              {
                action: 'view.saved',
                name: view.name,
                visibility: view.visibility,
                owner: view.owner,
                actor,
              },
              Date.now(),
            );
            return view;
          },
          removeOverviewHistoryView: (name, actor) => {
            const existing = overviewHistoryViews.list().find((view) => view.name === name);
            const removed = overviewHistoryViews.remove(name, actor);
            if (removed && existing !== undefined) {
              overviewHistoryViewAudit.record(
                {
                  action: 'view.removed',
                  name: existing.name,
                  visibility: existing.visibility,
                  owner: existing.owner,
                  actor,
                },
                Date.now(),
              );
            }
            return removed;
          },
          overviewHistoryViewAudit: (query) => overviewHistoryViewAudit.page(query),
          ...(workbenchDownloadApprovals === null
            ? {}
            : {
                downloadApproval: {
                  bypassRoles: workbenchDownloadApprovals.settings.bypassRoles,
                  approverRoles: workbenchDownloadApprovals.settings.approverRoles,
                  readRoles: workbenchDownloadApprovals.settings.readRoles,
                  policies: workbenchDownloadApprovals.settings.policies,
                  ...(workbenchDownloadApprovalOutbox === null
                    ? {}
                    : {
                        notifications: {
                          list: (query: WorkbenchDownloadApprovalNotificationListQuery) =>
                            workbenchDownloadApprovalOutbox.list(query),
                          replay: (deliveryId: string) =>
                            workbenchDownloadApprovalOutbox.replay(deliveryId),
                          cancel: (deliveryId: string) =>
                            workbenchDownloadApprovalOutbox.cancel(deliveryId),
                          purge: (target: string | null) => workbenchDownloadApprovalOutbox.purge(target),
                          replayDead: (target: string | null) =>
                            workbenchDownloadApprovalOutbox.replayDead(target),
                          flush: () => workbenchDownloadApprovalOutbox.flush(),
                          receipt: (deliveryId, headers, body) =>
                            workbenchDownloadApprovalOutbox.recordReceipt(
                              deliveryId,
                              headers,
                              body,
                            ),
                          rotateSecret: (target, body, actor) =>
                            downloadApprovalNotifyRuntime!.rotate(target, body, actor),
                          rotationAudit: (query) => downloadApprovalNotifyRotationsAudit.page(query),
                        },
                      }),
                  list: () => workbenchDownloadApprovals.store.list(),
                  request: (
                    kind: WorkbenchDownloadApprovalKind,
                    fingerprint: string,
                    subject: string,
                    actor: string,
                  ) => {
                    const store = workbenchDownloadApprovals.store;
                    const known =
                      workbenchDownloadApprovalOutbox === null
                        ? null
                        : store.list().map((entry) => entry.approvalId);
                    const approval = store.request({
                      kind,
                      fingerprint,
                      subject,
                      actor,
                    });
                    if (known !== null && !known.includes(approval.approvalId)) {
                      enqueueDownloadApprovalNotification(approval, 'requested', actor, null);
                    }
                    return approval;
                  },
                  decide: (
                    approvalId: string,
                    decision: WorkbenchDownloadApprovalDecision,
                    reason: string | null,
                    actor: string,
                  ) => {
                    const store = workbenchDownloadApprovals.store;
                    const before = store.get(approvalId);
                    const approval = store.decide(
                      approvalId,
                      decision,
                      reason,
                      actor,
                    );
                    if (
                      before?.state === 'pending' &&
                      (approval.state === 'approved' || approval.state === 'rejected')
                    ) {
                      enqueueDownloadApprovalNotification(
                        approval,
                        approval.state,
                        actor,
                        approval.reason,
                      );
                    }
                    return approval;
                  },
                  authorize: (
                    approvalId: string,
                    kind: WorkbenchDownloadApprovalKind,
                    fingerprint: string,
                  ) =>
                    workbenchDownloadApprovals.store.authorize(
                      approvalId,
                      kind,
                      fingerprint,
                    ),
                  withdraw: (approvalId: string, reason: string | null, actor: string) => {
                    const store = workbenchDownloadApprovals.store;
                    const before = store.get(approvalId);
                    const approval = store.withdraw(approvalId, reason, actor);
                    if (before?.state === 'pending' && approval.state === 'withdrawn') {
                      enqueueDownloadApprovalNotification(
                        approval,
                        'withdrawn',
                        actor,
                        approval.reason,
                      );
                    }
                    return approval;
                  },
                },
              }),
          evaluateOverviewAlerts,
          overviewAlertSilences: (now) => overviewAlertSilences.list(now),
          addOverviewAlertSilence: (silence, now, actor) => {
            const silences = overviewAlertSilences.add(silence, now);
            recordSilenceAudit('silence.created', null, silence, actor, now);
            return silences;
          },
          updateOverviewAlertSilence: (silence, now, actor) => {
            const before =
              overviewAlertSilences.list(now).find((entry) => entry.id === silence.id) ?? null;
            const stored = overviewAlertSilences.update(silence, now);
            recordSilenceAudit('silence.updated', before, stored, actor, now);
            return stored;
          },
          removeOverviewAlertSilence: (silenceId, now, actor) => {
            const before =
              overviewAlertSilences.list(now).find((entry) => entry.id === silenceId) ?? null;
            const removed = overviewAlertSilences.remove(silenceId, now);
            recordSilenceAudit(
              'silence.deleted',
              before,
              removed ? null : before,
              actor,
              now,
            );
            return removed;
          },
          ...(overviewAlertSilenceRoles === null ? {} : { overviewAlertSilenceRoles }),
          ...(overviewAlertReceiverRoles === null ? {} : { overviewAlertReceiverRoles }),
          ...(overviewAlertReadRoles === null ? {} : { overviewAlertReadRoles }),
          overviewAlertSilenceOwnerActions,
          ...overviewAlertReceiverManagement,
          overviewAlertManagement: overviewAlertManagementView,
          overviewAlertAudit: (query) => overviewAlertAudit.page(query),
          overviewAlertAuditSink: () =>
            overviewAlertAuditSink === null ? null : overviewAlertAuditSink.view(),
          overviewAlertDeliveries: (state) => {
            if (overviewAlertNotify === null) return null;
            void flushOverviewAlertOutbox(overviewAlertNotify);
            return {
              entries: overviewAlertNotify.outbox.list(state),
              counts: overviewAlertNotify.outbox.counts(),
            };
          },
          replayOverviewAlertDelivery: (deliveryId, actor) => {
            if (overviewAlertNotify === null) return null;
            const entry = overviewAlertNotify.outbox.replay(deliveryId);
            if (entry !== null) {
              recordOverviewAlertAudit(
                workbenchOverviewAlertReplayAuditInput(
                  entry,
                  overviewAlertNotify.endpoint.receivers,
                  actor,
                ),
                Date.now(),
              );
              void flushOverviewAlertOutbox(overviewAlertNotify);
            }
            return entry;
          },
          recordOverviewAlertReceipt: (headers, body, now) => {
            if (overviewAlertNotify === null) {
              throw new NovaError(
                'E_VIEW_BAD_INPUT',
                'overview alert notifications are not configured on this node',
              );
            }
            const input = verifyWorkbenchOverviewAlertReceiptRequest({
              headers,
              body,
              receivers: overviewAlertNotify.endpoint.receivers,
              rotations: overviewAlertRotations.list(now),
              now,
            });
            const recorded = overviewAlertReceipts.record(input, now);
            if (!recorded.duplicate) {
              recordOverviewAlertAudit(
                workbenchOverviewAlertReceiptAuditInput(
                  recorded.receipt,
                  overviewAlertNotify.endpoint.receivers,
                ),
                now,
              );
            }
            return recorded;
          },
          overviewAlertReceipts: () =>
            overviewAlertNotify === null ? null : overviewAlertReceipts.list(),
          saveOverviewAlertRules: (rules) => {
            overviewAlertStore.replace(rules);
            overviewAlertTracker.reconcile(rules);
            persistOverviewAlertState();
          },
          clusterOverview: () =>
            collectWorkbenchClusterOverview({
              nodeId: clusterReplication?.nodeId ?? null,
              local: summarizeWorkbenchOverview(recordOverviewRead()),
              peers: clusterReplicationSyncOptions?.peers ?? [],
              timeoutMs: clusterReplicationSyncOptions?.timeoutMs ?? 5000,
              ...(clusterReplicationSyncOptions?.fetch === undefined
                ? {}
                : { fetch: clusterReplicationSyncOptions.fetch }),
              ...(clusterReplicationSyncOptions?.now === undefined
                ? {}
                : { now: clusterReplicationSyncOptions.now }),
            }),
          clusterHistory: (query) =>
            collectWorkbenchClusterHistory({
              nodeId: clusterReplication?.nodeId ?? null,
              local: overviewHistory.query({
                limit: MAX_WORKBENCH_OVERVIEW_HISTORY_LIMIT,
                step: null,
                aggregate: 'last',
                since: query.since ?? null,
                until: query.until ?? null,
                before: query.before ?? null,
              }),
              peers: clusterReplicationSyncOptions?.peers ?? [],
              timeoutMs: clusterReplicationSyncOptions?.timeoutMs ?? 5000,
              query,
              ...(clusterReplicationSyncOptions?.fetch === undefined
                ? {}
                : { fetch: clusterReplicationSyncOptions.fetch }),
              ...(clusterReplicationSyncOptions?.now === undefined
                ? {}
                : { now: clusterReplicationSyncOptions.now }),
            }),
          extensionObservation: () =>
            observeExtensionLifecycle({ lifecycle: extensionLifecycle, upgrades: extensionUpgrades }),
          auditArchivePlane: () => observeWorkbenchAuditArchives(config.dataDir),
          ...(dvsPullApprovalRoles === null ? {} : { dvsPullApprovalRoles }),
          ...(config.extensions.gcp
            ? {
                gcpConnectorPlane: () =>
                  observeGcpConnectorPlaneFiles({
                    registryFile: join(config.dataDir, GCP_CONNECTOR_REGISTRY_FILE),
                    credentialsFile: join(config.dataDir, GCP_CREDENTIALS_FILE),
                    healthHistoryFile: join(config.dataDir, GCP_HEALTH_PROBES_FILE),
                  }),
                gcpConnectorHealthProbe: (id: string) => gcpGateway!.probeHealth(id),
              }
            : {}),
          ...(virtualizationGateway === null
            ? {}
            : {
                dvsConnectorPlane: () =>
                  observeDvsConnectorPlaneFiles({
                    registryFile: join(config.dataDir, DVS_CONNECTOR_REGISTRY_FILE),
                    approvalFile: join(config.dataDir, DVS_PULL_APPROVAL_FILE),
                    dataPlaneFile: join(config.dataDir, DVS_DATA_PLANE_FILE),
                  }),
                dvsPullApprovalControl: {
                  approve: (approvalId: string, reason: string | null, actor: string) =>
                    projectDvsPullApproval(
                      virtualizationGateway.pullApprovals.approve(approvalId, actor, reason),
                    ),
                  reject: (approvalId: string, reason: string | null, actor: string) =>
                    projectDvsPullApproval(
                      virtualizationGateway.pullApprovals.reject(approvalId, actor, reason),
                    ),
                },
              }),
          ...(awsPushApprovalRoles === null ? {} : { awsPushApprovalRoles }),
          ...(awsGateway === null
            ? {}
            : {
                awsConnectorPlane: () =>
                  observeAwsConnectorPlaneFiles({
                    registryFile: join(config.dataDir, AWS_CONNECTOR_REGISTRY_FILE),
                    approvalFile: join(config.dataDir, AWS_CONNECTOR_APPROVAL_FILE),
                  }),
                awsPushApprovalControl: {
                  approve: (approvalId: string, reason: string | null, actor: string) =>
                    awsGateway.approvePush(approvalId, actor, reason),
                  reject: (approvalId: string, reason: string | null, actor: string) =>
                    awsGateway.rejectPush(approvalId, actor, reason),
                },
              }),
          extensionAuditPage: (query) =>
            observeExtensionAuditPage(
              { lifecycle: extensionLifecycle, upgrades: extensionUpgrades },
              query,
            ),
          ...(extensionLifecycle === null
            ? {}
            : {
                extensionControl: {
                  approve: (
                    approvalId: string,
                    decision: { readonly decidedBy?: string; readonly reason?: string },
                    actor?: string,
                  ) => extensionLifecycle.approve(approvalId, decision, actor),
                  reject: (
                    approvalId: string,
                    decision: { readonly decidedBy?: string; readonly reason?: string },
                    actor?: string,
                  ) => ({
                    approval: extensionLifecycle.reject(approvalId, decision, actor),
                  }),
                },
                extensionLifecycleControl: createWorkbenchLifecycleControl(extensionLifecycle),
                extensionAlarmEvents: extensionLifecycle.approvalAlarmStream(),
              }),
        })
      : null;
  const aiGateway =
    config.extensions.ai
      ? createAiGateway({
          config,
          ...(options.ai === undefined ? {} : { options: options.ai }),
        })
      : null;
  const monitorGateway = config.extensions.monitor
    ? createMonitorGateway({ outOfOrderWindowMs: config.limits.monitorOutOfOrderWindowMs })
    : null;
  const monitorIndexSnapshots =
    monitorGateway === null
      ? null
      : new MonitorIndexSnapshotStore({
          dir: join(config.dataDir, MONITOR_INDEX_SNAPSHOT_DIR),
          debounceMs: options.monitorIndexSnapshots?.debounceMs,
          readDirs: options.monitorIndexSnapshots?.readDirs,
          columnar: options.monitorIndexSnapshots?.columnar,
          columnarDir: join(config.dataDir, MONITOR_COLUMNAR_DIR),
        });
  const gcpGateway = config.extensions.gcp
    ? createGcpGateway({
        ...(options.gcp ?? {}),
        connectorPersistence:
          options.gcp?.connectorPersistence ??
          new GcpConnectorRegistryStore({
            filePath: join(config.dataDir, GCP_CONNECTOR_REGISTRY_FILE),
          }),
        credentialPersistence:
          options.gcp?.credentialPersistence ??
          new GcpCredentialsStore({
            filePath: join(config.dataDir, GCP_CREDENTIALS_FILE),
          }),
        healthHistoryPersistence:
          options.gcp?.healthHistoryPersistence ??
          new GcpHealthHistoryStore({
            filePath: join(config.dataDir, GCP_HEALTH_PROBES_FILE),
          }),
      })
    : null;
  const mqsGateway = config.extensions.mqs
    ? createMqsGateway(undefined, undefined, {
        statePath: join(config.dataDir, MQS_STATE_FILENAME),
        authorization: createMqsAuthzPrimitives(),
      })
    : null;
  const mqsKafka =
    mqsGateway !== null && config.mqs.kafka.enabled
      ? createMqsKafkaListener(mqsGateway.store, {
          host: config.mqs.kafka.host,
          port: config.mqs.kafka.port,
          tenant: config.mqs.kafka.tenant,
          requireSasl: config.mqs.kafka.requireSasl,
          users: config.mqs.kafka.users,
          tls: config.mqs.kafka.tls,
          governance: mqsGateway.governance,
        })
      : null;
  const capabilities: readonly string[] = Object.freeze([
    ...BASE_CAPABILITIES,
    ...(config.ontology.projection.enabled ? ['ontology'] : []),
    ...(workbenchGateway === null ? [] : ['workbench']),
    ...(aiGateway === null ? [] : ['ai']),
    ...(monitorGateway === null ? [] : ['monitor']),
    ...(awsGateway === null ? [] : ['aws']),
    ...(gcpGateway === null ? [] : ['gcp']),
    ...(mqsGateway === null ? [] : ['mqs']),
    ...(virtualizationGateway === null ? [] : ['virtualization']),
    ...(extensionUpgrades === null ? [] : ['extension-upgrade']),
    ...(extensionLifecycle === null ? [] : ['extension-lifecycle']),
  ]);
  const pgServer: PgServer | null = config.pg.enabled
    ? createPgServer({ engine, pg: config.pg, capabilities })
    : null;
  const federationState = new FederationOutboundState(
    config.federation.quotaPerMinute,
    config.federation.endpointQuotas,
  );
  const serviceFederation = new ServiceFederationClient(config.federation, federationState);
  const remoteGraphs = new RemoteGraphClient(config.federation, federationState);
  const sparqlGraphLoader = createSparqlGraphLoader(config.federation);
  if (workbenchGateway !== null) {
    workbenchGateway.register({
      engine: engine as unknown as Parameters<typeof workbenchGateway.register>[0]['engine'],
      lsn,
      add(method, pattern, handler) {
        router.add(method, pattern, async (params, ctx) =>
          (await handler(params, ctx as unknown as WorkbenchHttpContext)) as unknown as Reply,
        );
      },
      addStaticAsset(pathname, load) {
        staticAssets.set(pathname, load);
      },
      async invoke(invocation) {
        const url = new URL(invocation.pathname, 'http://workbench-action.invalid');
        const matched = resolveControlPlaneRoute(router, invocation.method, url.pathname, (failure) => {
          throw new NovaError(
            'E_ACTION_TARGET_UNAVAILABLE',
            `control-plane target ${failure.endpoint} is not registered`,
            { endpoint: failure.endpoint, method: failure.method },
          );
        });
        const ctx: RequestContext = {
          method: invocation.method,
          pathname: url.pathname,
          url,
          headers: invocation.headers,
          tenant: invocation.tenant,
          principal: invocation.principal,
          body: invocation.body,
          idempotencyKey: undefined,
          remoteAddress: undefined,
          secure: false,
        };
        return executeControlPlaneRoute(matched, ctx);
      },
    });
  }
  if (aiGateway !== null) {
    aiGateway.register({
      lsn,
      add(method, pattern, handler) {
        router.add(method, pattern, async (params, ctx) =>
          (await handler(params, ctx as unknown as AiHttpContext)) as unknown as Reply,
        );
      },
    });
  }
  if (monitorGateway !== null) {
    type CachedMetricsSource =
      | { readonly kind: 'index'; revision: number; readonly index: MetricsIndex }
      | { readonly kind: 'columnar'; revision: number; readonly table: ColumnarMetricsTable };
    const metricsIndexes = new Map<string, CachedMetricsSource>();
    const readMetricsIndex = (table: string, tenant: string): MetricsQuerySource | null => {
      let revision: number;
      try {
        revision = engine.tableRevision(table, tenant);
      } catch (error) {
        if (error instanceof NovaError && error.code === 'E_TABLE_NOT_FOUND') return null;
        throw error;
      }
      const cacheKey = `${tenant}\u0000${table}`;
      const cached = metricsIndexes.get(cacheKey);
      if (cached !== undefined && cached.revision === revision) {
        if (cached.kind === 'index') return cached.index;
        if (!cached.table.corrupt) return cached.table;
      }
      if (cached !== undefined && cached.kind === 'index') {
        const changes = engine.tableChangesSince(table, tenant, cached.revision);
        if (changes !== null && isInsertOnly(changes)) {
          const rows: Record<string, unknown>[] = [];
          for (const change of changes) {
            const value = change.value;
            if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
              rows.push(value as Record<string, unknown>);
            }
          }
          cached.index.insertRows(rows);
          cached.revision = revision;
          monitorIndexSnapshots!.schedule(tenant, table, revision, cached.index, rows);
          return cached.index;
        }
      }
      const corruptColumnar =
        cached !== undefined && cached.kind === 'columnar' && cached.table.corrupt;
      if (!corruptColumnar) {
        const columnar = monitorIndexSnapshots!.loadColumnar(tenant, table, revision);
        if (columnar !== null) {
          metricsIndexes.set(cacheKey, { kind: 'columnar', revision, table: columnar });
          return columnar;
        }
      }
      const restored = monitorIndexSnapshots!.load(tenant, table, revision);
      if (restored !== null) {
        metricsIndexes.set(cacheKey, { kind: 'index', revision, index: restored });
        if (corruptColumnar) monitorIndexSnapshots!.schedule(tenant, table, revision, restored);
        return restored;
      }
      const rows: Record<string, unknown>[] = [];
      for (const item of engine.readAll(table, tenant)) {
        const value = item.value;
        if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
          rows.push(value as Record<string, unknown>);
        }
      }
      const index = MetricsIndex.fromRows(rows);
      metricsIndexes.set(cacheKey, { kind: 'index', revision, index });
      monitorIndexSnapshots!.schedule(tenant, table, revision, index);
      return index;
    };
    monitorGateway.register({
      lsn,
      readIndex: readMetricsIndex,
      add(method, pattern, handler) {
        router.add(method, pattern, async (params, ctx) =>
          (await handler(params, ctx as unknown as MonitorHttpContext)) as unknown as Reply,
        );
      },
      read(table, tenant) {
        try {
          engine.getTable(table, tenant);
        } catch (error) {
          if (error instanceof NovaError && error.code === 'E_TABLE_NOT_FOUND') return [];
          throw error;
        }
        const rows: Record<string, unknown>[] = [];
        for (const item of engine.readAll(table, tenant)) {
          const value = item.value;
          if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
            rows.push(value as Record<string, unknown>);
          }
        }
        return rows;
      },
      commit(table, items, idempotencyKey, ctx) {
        if (items.length === 0) {
          return { applied: 0, duplicate: false, committed: 0 };
        }
        const exists = engine
          .listTables(1000, undefined, ctx.tenant)
          .tables.some((entry) => entry.tableName === table);
        if (!exists) {
          engine.createTable(
            { tableName: table, key: { partitionKey: 'id' }, indexes: [], analyticsPolicy: {} },
            undefined,
            ctx.tenant,
          );
        }
        const mutations: BatchMutation[] = items.map((item) => ({
          op: 'PUT',
          key: { partitionKey: String(item['id']) },
          value: item as unknown as JsonValue,
        }));
        const idem: IdempotencyContext | undefined =
          idempotencyKey === undefined
            ? undefined
            : {
                scope: `tenant:${ctx.tenant}`,
                key: idempotencyKey,
                digest: createHash('sha256').update(JSON.stringify(items)).digest('hex'),
              };
        const outcome = engine.batchWrite(table, { mutations, conditions: [] }, idem, ctx.tenant);
        return {
          applied: outcome.applied,
          duplicate: outcome.duplicate,
          committed: outcome.result.entriesAdded,
        };
      },
    });
  }
  if (awsGateway !== null) {
    awsGateway.register({
      lsn,
      add(method, pattern, handler) {
        router.add(method, pattern, async (params, ctx) => {
          const reply = await handler({ ...(ctx as unknown as AwsHttpContext), params });
          return reply as unknown as Reply;
        });
      },
    });
  }
  if (gcpGateway !== null) {
    gcpGateway.register({
      lsn,
      add(method, pattern, handler) {
        router.add(method, pattern, async (params, ctx) =>
          (await handler({
            tenant: ctx.tenant,
            body: ctx.body,
            url: ctx.url,
            params,
          })) as unknown as Reply,
        );
      },
    });
  }
  if (mqsGateway !== null) {
    mqsGateway.register({
      lsn,
      add(method, pattern, handler) {
        router.add(method, pattern, async (params, ctx) =>
          (await handler(params, ctx as unknown as MqsHttpContext)) as unknown as Reply,
        );
      },
    });
  }
  if (virtualizationGateway !== null) {
    virtualizationGateway.register({
      lsn,
      add(method, pattern, handler) {
        router.add(method, pattern, async (params, ctx) =>
          (await handler({
            tenant: ctx.tenant,
            body: ctx.body,
            url: ctx.url,
            params,
            principal: ctx.principal,
            headers: ctx.headers,
          } as unknown as VirtualizationHttpContext)) as unknown as Reply,
        );
      },
    });
  }
  let rateWindow = -1;
  const rateCounts = new Map<string, number>();
  const consumeRate = (tenant: string, principal: string): void => {
    const now = Date.now();
    const windowId = Math.floor(now / 60_000);
    if (windowId !== rateWindow) {
      rateCounts.clear();
      rateWindow = windowId;
    }
    const key = `${tenant}\u0000${principal}`;
    const used = rateCounts.get(key) ?? 0;
    if (used >= config.limits.requestsPerMinute) {
      const retryAfterSeconds = Math.max(1, 60 - Math.floor((now % 60_000) / 1000));
      throw new NovaError('E_RATE_LIMITED', `rate limit exceeded for ${principal} in tenant ${tenant}`, {
        tenant,
        limitPerMinute: config.limits.requestsPerMinute,
        retryAfterSeconds,
      });
    }
    rateCounts.set(key, used + 1);
  };

  router.add('GET', '/capabilities', () => ({
    status: 200,
    results: { profile: config.profile, capabilities },
    applied: engine.lsn,
  }));

  router.add('GET', '/admin/storage/tiers', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return {
      status: 200,
      results: { tiers: storageTiers.resolveAll(objectStoreRegistry) },
      applied: engine.lsn,
    };
  });

  router.add('GET', '/admin/storage/backends', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return {
      status: 200,
      results: { backends: objectStoreRegistry.list() },
      applied: engine.lsn,
    };
  });

  router.add('POST', '/admin/storage/resolve', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const body = requireObjectBody(ctx.body);
    rejectUnknownKeys(body, ['tier', 'location'], 'body');
    const resolution = objectStoreRegistry.resolve(body as unknown as ObjectStoreResolveRequest);
    return { status: 200, results: resolution, applied: engine.lsn };
  });

  router.add('POST', '/admin/storage/uploads', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const view = createUploadSession(
      uploadCatalog,
      objectStoreRegistry,
      ctx.tenant,
      ctx.body,
      storageUploads.sessionTtlMs,
    );
    storageEvents.record({
      type: 'upload.created',
      tenant: ctx.tenant,
      subjectId: view.uploadId,
      summary: `Upload ${view.uploadId} created for ${view.backendId}:${view.key}`,
    });
    return { status: 200, results: view, applied: engine.lsn };
  });

  router.add('GET', '/admin/storage/uploads', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return {
      status: 200,
      results: { uploads: listUploadSessions(uploadCatalog, ctx.tenant) },
      applied: engine.lsn,
    };
  });

  router.add('POST', '/admin/storage/uploads/recycle', async (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    requireEmptyBody(ctx.body);
    const outcome = await recycleUploadSessions(uploadCatalog, objectStoreRegistry, ctx.tenant);
    storageEvents.record({
      type: 'upload.recycled',
      tenant: ctx.tenant,
      summary: `Upload recycle recycled ${outcome.recycled.length} session(s) with ${outcome.failed.length} failure(s)`,
    });
    return { status: 200, results: outcome, applied: engine.lsn };
  });

  router.add('GET', '/admin/storage/uploads/:id', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return {
      status: 200,
      results: getUploadSession(uploadCatalog, ctx.tenant, params.id!),
      applied: engine.lsn,
    };
  });

  router.add('PUT', '/admin/storage/uploads/:id/parts/:part', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    parseUploadPartMediaType(headerValue(ctx.headers['content-type']));
    const outcome = await storeUploadPart(
      uploadCatalog,
      objectStoreRegistry,
      ctx.tenant,
      params.id!,
      params.part,
      ctx.body,
      ctx.headers['x-nova-part-sha256'],
      undefined,
      ctx.signal,
    );
    return {
      status: 200,
      results: { ...outcome.view, stored: outcome.stored },
      applied: engine.lsn,
    };
  });

  router.add('POST', '/admin/storage/uploads/:id/complete', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    requireEmptyBody(ctx.body);
    const outcome = await completeUploadSession(
      uploadCatalog,
      objectStoreRegistry,
      ctx.tenant,
      params.id!,
      ctx.signal,
    );
    storageEvents.record({
      type: 'upload.completed',
      tenant: ctx.tenant,
      subjectId: outcome.uploadId,
      summary: `Upload ${outcome.uploadId} completed (${outcome.parts} parts, ${outcome.bytes} bytes)`,
    });
    return { status: 200, results: outcome, applied: engine.lsn };
  });

  router.add('DELETE', '/admin/storage/uploads/:id', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    requireEmptyBody(ctx.body);
    const outcome = await abortUploadSession(
      uploadCatalog,
      objectStoreRegistry,
      ctx.tenant,
      params.id!,
    );
    storageEvents.record({
      type: 'upload.aborted',
      tenant: ctx.tenant,
      subjectId: outcome.uploadId,
      summary: `Upload ${outcome.uploadId} aborted (${outcome.removedParts} parts removed)`,
    });
    return { status: 200, results: outcome, applied: engine.lsn };
  });

  router.add('POST', '/snapshots', async (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const request = parseSnapshotsCreateBody(ctx.body);
    const results = await captureSnapshot(ctx.tenant, request);
    return { status: 200, results, applied: engine.lsn };
  });

  router.add('GET', '/snapshots', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return {
      status: 200,
      results: { snapshots: snapshotCatalog.list(ctx.tenant) },
      applied: engine.lsn,
    };
  });

  router.add('POST', '/snapshots/retention', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    void params;
    const request = parseSnapshotRetentionBody(ctx.body);
    engine.getTable(request.table, ctx.tenant);
    const result = applySnapshotRetention(
      snapshotCatalog,
      ctx.tenant,
      request.table,
      request.policy,
      snapshotNow(),
    );
    storageEvents.record({
      type: 'retention.applied',
      tenant: ctx.tenant,
      subjectId: request.table,
      summary: `Retention applied to table ${request.table}: ${result.deleted.length} deleted, ${result.skippedLocked.length} locked skipped`,
    });
    return {
      status: 200,
      results: {
        table: request.table,
        deleted: result.deleted,
        skippedLocked: result.skippedLocked,
      },
      applied: engine.lsn,
    };
  });

  router.add('POST', '/snapshots/schedules', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    void params;
    const request = parseSnapshotScheduleCreateBody(ctx.body);
    engine.getTable(request.table, ctx.tenant);
    const nowMs = snapshotNow();
    const { scheduleId } = scheduleCatalog.nextScheduleId();
    const createdAt = new Date(nowMs).toISOString();
    const schedule: SnapshotSchedule = Object.freeze({
      scheduleId,
      tenant: ctx.tenant,
      table: request.table,
      intervalSeconds: request.intervalSeconds,
      retention: request.retention,
      retryPolicy: request.retryPolicy,
      createdAt,
      nextRunAt: new Date(nowMs + request.intervalSeconds * 1000).toISOString(),
      lastRunAt: null,
      lastSnapshotId: null,
      lastStatus: 'pending',
      lastError: null,
      paused: request.paused,
      successfulJobsHistoryLimit: request.successfulJobsHistoryLimit,
      failedJobsHistoryLimit: request.failedJobsHistoryLimit,
      concurrencyPolicy: request.concurrencyPolicy,
      startingDeadlineSeconds: request.startingDeadlineSeconds,
      activeDeadlineSeconds: request.activeDeadlineSeconds,
      misfirePolicy: request.misfirePolicy,
      missedRunCount: 0,
      lastMissedAt: null,
      missedRunThreshold: request.missedRunThreshold,
      pauseReason: request.paused ? 'manual' : null,
    });
    scheduleCatalog.add(schedule);
    storageEvents.record({
      type: 'schedule.created',
      tenant: ctx.tenant,
      subjectId: scheduleId,
      summary: `Schedule ${scheduleId} created for table ${request.table} every ${request.intervalSeconds} s`,
    });
    return { status: 200, results: schedule, applied: engine.lsn };
  });

  router.add('GET', '/snapshots/schedules', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    void params;
    return {
      status: 200,
      results: { schedules: scheduleCatalog.list(ctx.tenant) },
      applied: engine.lsn,
    };
  });

  router.add('GET', '/snapshots/schedules/runs', (params, ctx) => {
    void params;
    const query = parseSnapshotScheduleRunLedgerQuery(ctx.url);
    const page = scheduleRunLedger.list(ctx.tenant, {
      limit: query.limit,
      before: query.before,
      scheduleId: query.scheduleId,
      status: query.status,
    });
    return {
      status: 200,
      results: { runs: page.runs, nextBefore: page.nextBefore },
      applied: engine.lsn,
    };
  });

  router.add('GET', '/snapshots/schedules/runs/summary', (params, ctx) => {
    void params;
    const scheduleId = parseSnapshotScheduleRunLedgerSummaryQuery(ctx.url);
    const summary = scheduleRunLedger.summary(ctx.tenant, { scheduleId });
    return { status: 200, results: { summary }, applied: engine.lsn };
  });

  router.add('POST', '/snapshots/schedules/runs/recover', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    requireEmptyBody(ctx.body);
    void params;
    const { abandoned, requeued } = recoverAbandonedScheduleRuns(ctx.tenant);
    return { status: 200, results: { abandoned, requeued }, applied: engine.lsn };
  });

  router.add('POST', '/snapshots/schedules/runs/compact', (params, ctx) => {
    checkQueryKeys(ctx.url, SNAPSHOT_SCHEDULE_RUN_COMPACT_QUERY_KEYS);
    requireEmptyBody(ctx.body);
    void params;
    const retentionMs = parseSnapshotScheduleRunCompactQuery(ctx.url);
    const compaction = scheduleRunLedger.compact({
      tenant: ctx.tenant,
      ...(retentionMs === null ? {} : { retentionMs }),
    });
    if (compaction.removed.length > 0) {
      storageEvents.record({
        type: 'schedule.runs_compacted',
        tenant: ctx.tenant,
        summary: `Compacted schedule run ledger: kept ${compaction.kept}, removed ${compaction.removed.length} run(s)`,
      });
    }
    return { status: 200, results: { compaction }, applied: engine.lsn };
  });

  router.add('POST', '/snapshots/schedules/runs/:runId/cancel', async (params, ctx) => {
    checkQueryKeys(ctx.url, SNAPSHOT_SCHEDULE_RUN_CANCEL_QUERY_KEYS);
    requireEmptyBody(ctx.body);
    const runId = params.runId!;
    if (!SNAPSHOT_SCHEDULE_RUN_ID_PATTERN.test(runId)) {
      throw new NovaError('E_VALIDATION_FAILED', 'runId must be a schedule run identifier');
    }
    const reason = parseSnapshotScheduleRunCancelQuery(ctx.url);
    const token = findActiveScheduleRun(ctx.tenant, runId);
    if (token === null) {
      throw new NovaError(
        'E_SNAPSHOT_SCHEDULE_RUN_NOT_ACTIVE',
        `snapshot schedule run ${runId} is not active`,
      );
    }
    if (!token.cancelled) {
      token.cancelled = true;
      token.cancelReason = reason;
      token.cancelController.abort(
        new NovaError(
          'E_SNAPSHOT_SCHEDULE_RUN_CANCELLED',
          `snapshot capture cancelled: ${reason}`,
        ),
      );
    }
    await token.finished;
    const record = scheduleRunLedger
      .list(ctx.tenant, {
        scheduleId: token.scheduleId,
        limit: MAX_SNAPSHOT_SCHEDULE_RUN_LEDGER_LIMIT,
      })
      .runs.find((entry) => entry.runId === runId)!;
    return {
      status: 200,
      results: { run: record, cancelled: true, reason: record.reason },
      applied: engine.lsn,
    };
  });

  router.add('POST', '/snapshots/schedules/tick', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    void params;
    requireEmptyBody(ctx.body);
    const runs = await executeDueSnapshotSchedules(ctx.tenant);
    storageEvents.record({
      type: 'schedule.ticked',
      tenant: ctx.tenant,
      summary: `Schedule tick ran ${runs.length} due schedule(s)`,
    });
    return { status: 200, results: { runs }, applied: engine.lsn };
  });

  router.add('GET', '/snapshots/schedules/:id', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const scheduleId = params.id!;
    const schedule = scheduleCatalog.get(ctx.tenant, scheduleId);
    if (schedule === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot schedule ${scheduleId} not found`);
    }
    return { status: 200, results: schedule, applied: engine.lsn };
  });

  router.add('DELETE', '/snapshots/schedules/:id', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    requireEmptyBody(ctx.body);
    const scheduleId = params.id!;
    const removed = scheduleCatalog.remove(ctx.tenant, scheduleId);
    if (removed === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot schedule ${scheduleId} not found`);
    }
    storageEvents.record({
      type: 'schedule.deleted',
      tenant: ctx.tenant,
      subjectId: scheduleId,
      summary: `Schedule ${scheduleId} deleted for table ${removed.table}`,
    });
    return {
      status: 200,
      results: { scheduleId, deleted: true },
      applied: engine.lsn,
    };
  });

  router.add('PATCH', '/snapshots/schedules/:id', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const scheduleId = params.id!;
    const request = parseSnapshotSchedulePatchBody(ctx.body);
    const schedule = scheduleCatalog.update(ctx.tenant, scheduleId, request, snapshotNow());
    const fields = Object.keys(request);
    storageEvents.record({
      type: 'schedule.updated',
      tenant: ctx.tenant,
      subjectId: scheduleId,
      summary: `Schedule ${scheduleId} updated: ${fields.join(', ')}`,
    });
    return { status: 200, results: schedule, applied: engine.lsn };
  });

  router.add('POST', '/snapshots/schedules/:id/pause', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    requireEmptyBody(ctx.body);
    const scheduleId = params.id!;
    const before = scheduleCatalog.get(ctx.tenant, scheduleId);
    if (before === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot schedule ${scheduleId} not found`);
    }
    const schedule = scheduleCatalog.pause(ctx.tenant, scheduleId);
    if (!before.paused) {
      storageEvents.record({
        type: 'schedule.paused',
        tenant: ctx.tenant,
        subjectId: scheduleId,
        summary: `Schedule ${scheduleId} paused for table ${schedule.table}`,
      });
    }
    return { status: 200, results: schedule, applied: engine.lsn };
  });

  router.add('POST', '/snapshots/schedules/:id/resume', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    requireEmptyBody(ctx.body);
    const scheduleId = params.id!;
    const before = scheduleCatalog.get(ctx.tenant, scheduleId);
    if (before === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot schedule ${scheduleId} not found`);
    }
    const schedule = scheduleCatalog.resume(ctx.tenant, scheduleId, snapshotNow());
    if (before.paused) {
      storageEvents.record({
        type: 'schedule.resumed',
        tenant: ctx.tenant,
        subjectId: scheduleId,
        summary: `Schedule ${scheduleId} resumed; next run at ${schedule.nextRunAt}`,
      });
    }
    return { status: 200, results: schedule, applied: engine.lsn };
  });

  router.add('POST', '/snapshots/schedules/:id/run', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    requireEmptyBody(ctx.body);
    const scheduleId = params.id!;
    const schedule = scheduleCatalog.get(ctx.tenant, scheduleId);
    if (schedule === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot schedule ${scheduleId} not found`);
    }
    const run = await runSnapshotSchedule(schedule, snapshotNow(), 'manual');
    if (run === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot schedule ${scheduleId} not found`);
    }
    return { status: 200, results: run, applied: engine.lsn };
  });

  router.add('GET', '/snapshots/schedules/:id/jobs', (params, ctx) => {
    const query = parseSnapshotScheduleJobsQuery(ctx.url);
    const scheduleId = params.id!;
    const schedule = scheduleCatalog.get(ctx.tenant, scheduleId);
    if (schedule === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot schedule ${scheduleId} not found`);
    }
    const page = scheduleCatalog.listJobsPage(ctx.tenant, scheduleId, {
      limit: query.limit,
      before: query.before,
    });
    return {
      status: 200,
      results: {
        scheduleId,
        jobs: page.jobs,
        nextBefore: page.nextBefore,
      },
      applied: engine.lsn,
    };
  });

  router.add('DELETE', '/snapshots/schedules/:id/jobs/:jobId/retry', (params, ctx) => {
    requireEmptyBody(ctx.body);
    const reason = parseSnapshotScheduleRetryCancelQuery(ctx.url);
    const scheduleId = params.id!;
    const jobId = params.jobId!;
    const schedule = scheduleCatalog.get(ctx.tenant, scheduleId);
    if (schedule === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot schedule ${scheduleId} not found`);
    }
    const job = scheduleCatalog.cancelPendingRetry(
      ctx.tenant,
      scheduleId,
      jobId,
      snapshotNow(),
      reason,
    );
    storageEvents.record({
      type: 'schedule.retry_cancelled',
      tenant: ctx.tenant,
      subjectId: scheduleId,
      summary:
        reason === null
          ? `Schedule ${scheduleId} job ${jobId} cancelled its pending retry`
          : `Schedule ${scheduleId} job ${jobId} cancelled its pending retry: ${reason}`,
    });
    return {
      status: 200,
      results: { scheduleId, job },
      applied: engine.lsn,
    };
  });

  router.add('POST', '/snapshots/schedules/:id/jobs/:jobId/retry', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    requireEmptyBody(ctx.body);
    const scheduleId = params.id!;
    const jobId = params.jobId!;
    const schedule = scheduleCatalog.get(ctx.tenant, scheduleId);
    if (schedule === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot schedule ${scheduleId} not found`);
    }
    const job = scheduleCatalog.requireRetryableJob(ctx.tenant, scheduleId, jobId);
    const run = await runSnapshotSchedule(schedule, snapshotNow(), 'retry', job.jobId);
    if (run === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot schedule ${scheduleId} not found`);
    }
    return { status: 200, results: run, applied: engine.lsn };
  });

  router.add('GET', '/snapshots/approvals', (params, ctx) => {
    checkQueryKeys(ctx.url, SNAPSHOT_APPROVAL_LIST_QUERY_KEYS);
    void params;
    const query = parseSnapshotApprovalListQuery(ctx.url);
    const page = approvalCatalog.page(ctx.tenant, query);
    return {
      status: 200,
      results: { approvals: page.approvals, nextBefore: page.nextBefore },
      applied: engine.lsn,
    };
  });

  router.add('POST', '/snapshots/approvals/sweep', async (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    requireEmptyBody(ctx.body);
    const swept = await serializeSnapshotApproval(() => {
      const result = approvalCatalog.sweep(ctx.tenant);
      const plans: SnapshotApprovalNotifyPlan[] = [];
      for (const record of result.expired) {
        plans.push(planSnapshotApprovalNotify('expired', record));
      }
      for (const record of result.reminders) {
        plans.push(planSnapshotApprovalNotify('reminder', record));
      }
      return { result, plans };
    });
    const notifications: (SnapshotApprovalNotification | null)[] = [];
    for (const plan of swept.plans) {
      notifications.push(await runSnapshotApprovalNotify(plan));
    }
    storageEvents.record({
      type: 'approval.swept',
      tenant: ctx.tenant,
      summary: `Approval sweep expired ${swept.result.expired.length} and reminded ${swept.result.reminders.length}`,
    });
    return {
      status: 200,
      results: {
        expired: swept.result.expired.map((record) => record.approvalId),
        reminders: swept.result.reminders.map((record) => record.approvalId),
        notifications,
      },
      applied: engine.lsn,
    };
  });

  router.add('GET', '/snapshots/approvals/outbox/policy', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const runtime = approvalOutboxRuntime;
    return {
      status: 200,
      results:
        runtime === null
          ? { enabled: false, deliveryTtlMs: null, eventPriorities: null }
          : {
              enabled: true,
              deliveryTtlMs: runtime.policy.deliveryTtlMs,
              eventPriorities: runtime.policy.eventPriorities,
            },
      applied: engine.lsn,
    };
  });

  router.add('GET', '/snapshots/approvals/outbox/scheduler', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return { status: 200, results: approvalOutboxSchedulerStatus(), applied: engine.lsn };
  });

  router.add('GET', '/snapshots/approvals/outbox/metrics', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return {
      status: 200,
      results:
        approvalOutbox === null
          ? EMPTY_SNAPSHOT_APPROVAL_OUTBOX_METRICS
          : approvalOutbox.metrics(ctx.tenant),
      applied: engine.lsn,
    };
  });

  router.add('GET', '/snapshots/approvals/outbox', (_params, ctx) => {
    checkQueryKeys(ctx.url, SNAPSHOT_APPROVAL_OUTBOX_QUERY_KEYS);
    const query = parseSnapshotApprovalOutboxQuery(ctx.url);
    const page =
      approvalOutbox === null
        ? Object.freeze({
            deliveries: Object.freeze([] as const),
            nextBefore: null,
          })
        : approvalOutbox.page(ctx.tenant, query);
    return {
      status: 200,
      results: { deliveries: page.deliveries, nextBefore: page.nextBefore },
      applied: engine.lsn,
    };
  });

  router.add('POST', '/snapshots/approvals/outbox/flush', async (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    requireEmptyBody(ctx.body);
    if (approvalOutboxRuntime === null) {
      return {
        status: 200,
        results: EMPTY_APPROVAL_OUTBOX_FLUSH,
        applied: engine.lsn,
      };
    }
    const flushed = await flushSnapshotApprovalOutbox(
      approvalOutboxRuntime.outbox,
      approvalOutboxRuntime.notify,
      approvalOutboxRuntime.policy,
      ctx.tenant,
    );
    storageEvents.record({
      type: 'outbox.flushed',
      tenant: ctx.tenant,
      summary: `Outbox flush attempted ${flushed.attempted}: ${flushed.delivered} delivered, ${flushed.retried} retried, ${flushed.dead} dead`,
    });
    return { status: 200, results: flushed, applied: engine.lsn };
  });

  router.add('POST', '/snapshots/approvals/outbox/:id/replay', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    requireEmptyBody(ctx.body);
    const deliveryId = params.id!;
    if (approvalOutboxRuntime === null) {
      if (!SNAPSHOT_APPROVAL_OUTBOX_ID_PATTERN.test(deliveryId)) {
        throw new NovaError(
          'E_VALIDATION_FAILED',
          'outbox deliveryId must be a delivery identifier',
        );
      }
      throw new NovaError('E_NOT_FOUND', `snapshot approval delivery ${deliveryId} not found`, {
        deliveryId,
      });
    }
    const replayed = await replaySnapshotApprovalOutboxDelivery(
      approvalOutboxRuntime.outbox,
      approvalOutboxRuntime.notify,
      approvalOutboxRuntime.policy,
      ctx.tenant,
      deliveryId,
    );
    storageEvents.record({
      type: 'outbox.replayed',
      tenant: ctx.tenant,
      subjectId: deliveryId,
      summary: `Outbox delivery ${deliveryId} replayed (${replayed.delivery.state})`,
    });
    return {
      status: 200,
      results: { delivery: replayed.delivery, notification: replayed.notification },
      applied: engine.lsn,
    };
  });

  router.add('GET', '/snapshots/approvals/callback', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const verifier = snapshotApprovalCallbackVerifier;
    return {
      status: 200,
      results:
        verifier === null
          ? { enabled: false, maxSkewMs: null, keyId: null, previousKeyIds: [], nonceTtlMs: null }
          : verifier.policy(),
      applied: engine.lsn,
    };
  });

  router.add('GET', '/snapshots/approvals/:id', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const approvalId = params.id!;
    const approval = approvalCatalog.get(ctx.tenant, approvalId);
    if (approval === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot approval ${approvalId} not found`, {
        approvalId,
      });
    }
    return { status: 200, results: { approval }, applied: engine.lsn };
  });

  router.add('POST', '/snapshots/approvals/:id/approve', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const body = parseSnapshotApprovalDecideBody(ctx.body);
    const approvalId = params.id!;
    requireSnapshotApprovalCallback('approve', approvalId, ctx, body);
    const outcome = await serializeSnapshotApproval(async () => {
      const record = requireDecidableSnapshotApproval(ctx.tenant, approvalId, ctx.principal);
      if (record.votes.some((vote) => vote.principal === ctx.principal)) {
        throw new NovaError(
          'E_SNAPSHOT_APPROVAL_STATE',
          `snapshot approval ${approvalId} was already approved by ${ctx.principal}`,
          { approvalId, state: record.state, actor: ctx.principal },
        );
      }
      if (record.votes.length + 1 < record.requiredApprovals) {
        const voted = approvalCatalog.vote({
          tenant: ctx.tenant,
          approvalId,
          actor: ctx.principal,
          reason: body.reason,
        });
        return {
          record: voted,
          plan: planSnapshotApprovalNotify('voted', voted),
        };
      }
      let settlement: SnapshotApprovalSettlement;
      try {
        settlement = {
          decision: 'approve',
          result: await executeSnapshotApproval(ctx.tenant, record),
        };
      } catch (error) {
        settlement = { decision: 'approve', failure: snapshotApprovalFailure(error) };
      }
      const decided = approvalCatalog.decide({
        tenant: ctx.tenant,
        approvalId,
        actor: ctx.principal,
        reason: body.reason,
        settlement,
      });
      const event = (decided.state === 'failed'
        ? 'failed'
        : 'completed') as SnapshotApprovalNotifyEvent;
      return {
        record: decided,
        plan: planSnapshotApprovalNotify(event, decided),
      };
    });
    const notification = await runSnapshotApprovalNotify(outcome.plan);
    const decisionState = outcome.record.state;
    const decisionType =
      decisionState === 'pending'
        ? 'approval.voted'
        : decisionState === 'completed'
          ? 'approval.approved'
          : 'approval.failed';
    storageEvents.record({
      type: decisionType,
      tenant: ctx.tenant,
      subjectId: approvalId,
      summary: `Approval ${approvalId} decided by ${ctx.principal}: ${decisionState}`,
    });
    return {
      status: 200,
      results: { approval: outcome.record, notification },
      applied: engine.lsn,
    };
  });

  router.add('POST', '/snapshots/approvals/:id/reject', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const body = parseSnapshotApprovalDecideBody(ctx.body);
    const approvalId = params.id!;
    requireSnapshotApprovalCallback('reject', approvalId, ctx, body);
    const outcome = await serializeSnapshotApproval(() => {
      requireDecidableSnapshotApproval(ctx.tenant, approvalId, ctx.principal);
      const approval = approvalCatalog.decide({
        tenant: ctx.tenant,
        approvalId,
        actor: ctx.principal,
        reason: body.reason,
        settlement: { decision: 'reject' },
      });
      return {
        approval,
        plan: planSnapshotApprovalNotify('rejected', approval),
      };
    });
    const notification = await runSnapshotApprovalNotify(outcome.plan);
    storageEvents.record({
      type: 'approval.rejected',
      tenant: ctx.tenant,
      subjectId: approvalId,
      summary: `Approval ${approvalId} rejected by ${ctx.principal}`,
    });
    return {
      status: 200,
      results: { approval: outcome.approval, notification },
      applied: engine.lsn,
    };
  });

  router.add('GET', '/snapshots/events', (_params, ctx) => {
    checkQueryKeys(ctx.url, STORAGE_EVENT_STREAM_QUERY_KEYS);
    const request = parseStorageEventStreamRequest(
      ctx.url,
      headerValue(ctx.headers['last-event-id']),
      { queueMaxBytes: storageEventStreamQueueMaxBytes },
    );
    const range =
      request.fromMs === null && request.toMs === null
        ? null
        : { fromMs: request.fromMs, toMs: request.toMs };
    const initial =
      request.lastSequence === null
        ? storageEvents.recent(
            ctx.tenant,
            request.limit,
            request.types,
            range,
            request.subject,
            request.subjectPattern,
            request.subjectTopic,
          )
        : storageEvents.after(
            ctx.tenant,
            request.lastSequence,
            request.types,
            range,
            request.subject,
            request.subjectPattern,
            request.subjectTopic,
          );
    return {
      status: 200,
      applied: engine.lsn,
      stream: async (res) => {
        pipeStorageEventStream(storageEvents, ctx.tenant, request, initial, res);
      },
    };
  });

  router.add('GET', '/snapshots/events/metrics', (_params, ctx) => {
    checkQueryKeys(ctx.url, STORAGE_EVENT_METRICS_QUERY_KEYS);
    const format = parseStorageEventMetricsFormat(ctx.url.searchParams.get('format'));
    const metrics = storageEvents.metrics();
    if (format === 'prometheus') {
      return {
        status: 200,
        applied: engine.lsn,
        raw: {
          status: 200,
          contentType: 'text/plain; version=0.0.4; charset=utf-8',
          body: formatStorageEventMetricsPrometheus(metrics),
        },
      };
    }
    return { status: 200, results: metrics, applied: engine.lsn };
  });

  router.add('GET', '/snapshots/events/history', (_params, ctx) => {
    checkQueryKeys(ctx.url, STORAGE_EVENT_HISTORY_QUERY_KEYS);
    const request = parseStorageEventHistoryRequest(ctx.url);
    const page = storageEvents.history(ctx.tenant, request);
    if (request.format === 'ndjson') {
      const lines = page.events.map((event) => JSON.stringify(event)).join('\n');
      return {
        status: 200,
        applied: engine.lsn,
        raw: {
          status: 200,
          contentType: 'application/x-ndjson; charset=utf-8',
          headers: {
            'content-disposition': 'attachment; filename="storage-events.ndjson"',
            ...(page.nextBefore === null
              ? {}
              : { 'x-nova-storage-next-before': page.nextBefore }),
            ...(page.nextAfter === null
              ? {}
              : { 'x-nova-storage-next-after': page.nextAfter }),
          },
          body: lines.length === 0 ? '' : `${lines}\n`,
        },
      };
    }
    return { status: 200, results: page, applied: engine.lsn };
  });

  router.add('GET', '/snapshots/events/export', (_params, ctx) => {
    checkQueryKeys(ctx.url, STORAGE_EVENT_EXPORT_QUERY_KEYS);
    const request = parseStorageEventExportRequest(ctx.url);
    const events = storageEvents.matching(ctx.tenant, request);
    return {
      status: 200,
      applied: engine.lsn,
      stream: async (res) => {
        res.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'cache-control': 'no-store',
          'content-disposition': 'attachment; filename="storage-events.ndjson"',
          'x-nova-storage-exported': String(events.length),
        });
        res.flushHeaders();
        await pipeStorageEventExport(events, res);
      },
    };
  });

  const requireFleetReplicator = (): StorageFleetReplicator => {
    if (fleetReplicator === null) {
      throw new NovaError('E_NOT_FOUND', 'storage fleet replication is not configured');
    }
    return fleetReplicator;
  };

  router.add('GET', '/snapshots/fleet/activity', (_params, ctx) => {
    checkQueryKeys(ctx.url, STORAGE_FLEET_ACTIVITY_QUERY_KEYS);
    const replicator = requireFleetReplicator();
    const query = parseStorageFleetActivityQuery(ctx.url);
    return {
      status: 200,
      results: { activity: replicator.activity(query) },
      applied: engine.lsn,
    };
  });

  router.add('GET', '/snapshots/fleet/jobs', (_params, ctx) => {
    checkQueryKeys(ctx.url, STORAGE_FLEET_JOBS_QUERY_KEYS);
    const replicator = requireFleetReplicator();
    const query = parseStorageFleetJobsQuery(ctx.url);
    return { status: 200, results: { jobs: replicator.jobs(query) }, applied: engine.lsn };
  });

  router.add('GET', '/snapshots/fleet/replication', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const replicator = requireFleetReplicator();
    return { status: 200, results: replicator.status(), applied: engine.lsn };
  });

  router.add('POST', '/snapshots/fleet/replication/tick', async (_params, ctx) => {
    checkQueryKeys(ctx.url, STORAGE_FLEET_TICK_QUERY_KEYS);
    requireEmptyBody(ctx.body);
    const replicator = requireFleetReplicator();
    const options = parseStorageFleetTickQuery(ctx.url);
    const report = await replicator.pullOnce(options);
    return { status: 200, results: { report }, applied: engine.lsn };
  });

  router.add('POST', '/snapshots/fleet/ingest', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const replicator = requireFleetReplicator();
    const request = parseStorageFleetIngestBody(ctx.body);
    const ingest = replicator.ingest(request);
    return { status: 200, results: { ingest }, applied: engine.lsn };
  });

  router.add('GET', '/snapshots/fleet/stream', (_params, ctx) => {
    checkQueryKeys(ctx.url, STORAGE_FLEET_STREAM_QUERY_KEYS);
    const replicator = requireFleetReplicator();
    const request = parseStorageFleetStreamQuery(
      ctx.url,
      headerValue(ctx.headers['last-event-id']),
    );
    return {
      status: 200,
      applied: engine.lsn,
      stream: async (res) => {
        pipeStorageFleetStream(replicator, request, res);
      },
    };
  });

  const requireClusterClock = (): { clock: ClusterClock; watermark: CausalWatermark } => {
    if (clusterClock === null || causalWatermark === null) {
      throw new NovaError('E_NOT_FOUND', 'cluster clock is not configured');
    }
    return { clock: clusterClock, watermark: causalWatermark };
  };

  router.add('GET', '/cluster/clock', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const { clock } = requireClusterClock();
    const stamp = clock.now();
    return {
      status: 200,
      results: { clock: formatClusterClockStamp(stamp) },
      applied: engine.lsn,
    };
  });

  router.add('POST', '/cluster/clock/observe', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const { clock, watermark } = requireClusterClock();
    const remote = parseClusterClockObserveBody(ctx.body);
    watermark.observePeer(remote.nodeId, remote);
    const merged = clock.observe(remote);
    return {
      status: 200,
      results: { clock: formatClusterClockStamp(merged) },
      applied: engine.lsn,
    };
  });

  router.add('GET', '/cluster/watermark', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const { watermark } = requireClusterClock();
    return { status: 200, results: { watermark: watermark.snapshot() }, applied: engine.lsn };
  });

  router.add('POST', '/cluster/watermark/wait', async (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const { watermark } = requireClusterClock();
    const request = parseClusterWatermarkWaitBody(ctx.body);
    const wait = await watermark.waitFor(request.minStamp, request.timeoutMs);
    return { status: 200, results: { wait }, applied: engine.lsn };
  });

  const requireClusterSessions = (): ClusterSessionLedger => {
    if (clusterSessions === null) {
      throw new NovaError('E_NOT_FOUND', 'cluster sessions is not configured');
    }
    return clusterSessions;
  };

  const requireClusterSessionId = (value: string | undefined): string => {
    if (value === undefined || !CLUSTER_SESSION_ID_PATTERN.test(value)) {
      throw new NovaError('E_VALIDATION_FAILED', 'session id must match s[1-9][0-9]{0,15}');
    }
    return value;
  };

  router.add('POST', '/cluster/sessions', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const ledger = requireClusterSessions();
    const request = parseClusterSessionCreateBody(ctx.body);
    return { status: 201, results: ledger.create(request.ttlMs ?? undefined), applied: engine.lsn };
  });

  router.add('GET', '/cluster/sessions', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const ledger = requireClusterSessions();
    const sessions = ledger.list();
    return {
      status: 200,
      results: { sessions, total: sessions.length },
      applied: engine.lsn,
    };
  });

  router.add('POST', '/cluster/sessions/token/await', async (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const ledger = requireClusterSessions();
    const request = parseClusterSessionTokenAwaitBody(ctx.body);
    const result = await ledger.awaitToken(request.token, request.timeoutMs);
    return { status: 200, results: result, applied: engine.lsn };
  });

  router.add('GET', '/cluster/sessions/:id', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const ledger = requireClusterSessions();
    const sessionId = requireClusterSessionId(params.id);
    const session = ledger.get(sessionId);
    if (session === null) {
      throw new NovaError('E_NOT_FOUND', `cluster session ${sessionId} not found`);
    }
    return { status: 200, results: session, applied: engine.lsn };
  });

  router.add('DELETE', '/cluster/sessions/:id', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const ledger = requireClusterSessions();
    const sessionId = requireClusterSessionId(params.id);
    return { status: 200, results: ledger.close(sessionId), applied: engine.lsn };
  });

  router.add('POST', '/cluster/sessions/:id/advance', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const ledger = requireClusterSessions();
    const sessionId = requireClusterSessionId(params.id);
    const request = parseClusterSessionAdvanceBody(ctx.body);
    return { status: 200, results: ledger.advance(sessionId, request), applied: engine.lsn };
  });

  router.add('POST', '/cluster/sessions/:id/await', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const ledger = requireClusterSessions();
    const sessionId = requireClusterSessionId(params.id);
    const request = parseClusterSessionAwaitBody(ctx.body);
    const result = await ledger.await(sessionId, request.timeoutMs);
    return { status: 200, results: result, applied: engine.lsn };
  });

  const requireClusterReplication = (): ClusterReplicationLedger => {
    if (clusterReplication === null) {
      throw new NovaError('E_NOT_FOUND', 'cluster replication is not configured');
    }
    return clusterReplication;
  };

  router.add('POST', '/cluster/replication/records', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const ledger = requireClusterReplication();
    const request = parseClusterReplicationWriteBody(ctx.body);
    return { status: 201, results: ledger.write(request), applied: engine.lsn };
  });

  router.add('GET', '/cluster/replication/records', (_params, ctx) => {
    checkQueryKeys(ctx.url, CLUSTER_REPLICATION_LIST_QUERY_KEYS);
    const ledger = requireClusterReplication();
    const query = parseClusterReplicationListQuery(ctx.url);
    return { status: 200, results: ledger.list(query), applied: engine.lsn };
  });

  router.add('GET', '/cluster/replication/export', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const ledger = requireClusterReplication();
    return { status: 200, results: ledger.export(), applied: engine.lsn };
  });

  router.add('GET', '/cluster/replication/changes', (_params, ctx) => {
    checkQueryKeys(ctx.url, CLUSTER_REPLICATION_CHANGES_QUERY_KEYS);
    const ledger = requireClusterReplication();
    const query = parseClusterReplicationChangesQuery(ctx.url);
    return { status: 200, results: ledger.changes(query), applied: engine.lsn };
  });

  router.add('POST', '/cluster/replication/merge', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const ledger = requireClusterReplication();
    const request = parseClusterReplicationMergeBody(ctx.body);
    return { status: 200, results: ledger.merge(request), applied: engine.lsn };
  });

  router.add('GET', '/cluster/replication/conflicts', (_params, ctx) => {
    checkQueryKeys(ctx.url, CLUSTER_REPLICATION_CONFLICT_QUERY_KEYS);
    const ledger = requireClusterReplication();
    const query = parseClusterReplicationConflictQuery(ctx.url);
    return { status: 200, results: ledger.conflicts(query), applied: engine.lsn };
  });

  router.add('POST', '/cluster/replication/conflicts/:id/resolve', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const ledger = requireClusterReplication();
    const id = parseClusterReplicationConflictId(params.id);
    const request = parseClusterReplicationResolveBody(ctx.body);
    return {
      status: 200,
      results: ledger.resolve(id, request.decision, ctx.principal),
      applied: engine.lsn,
    };
  });

  router.add('GET', '/cluster/replication/resolutions', (_params, ctx) => {
    checkQueryKeys(ctx.url, CLUSTER_REPLICATION_CONFLICT_QUERY_KEYS);
    const ledger = requireClusterReplication();
    const query = parseClusterReplicationConflictQuery(ctx.url);
    return { status: 200, results: ledger.resolutions(query), applied: engine.lsn };
  });

  const requireClusterReplicationSync = (): ClusterReplicationSync => {
    if (clusterReplicationSync === null) {
      throw new NovaError('E_NOT_FOUND', 'cluster replication sync is not configured');
    }
    return clusterReplicationSync;
  };

  router.add('GET', '/cluster/replication/sync', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const sync = requireClusterReplicationSync();
    return { status: 200, results: sync.status(), applied: engine.lsn };
  });

  router.add('POST', '/cluster/replication/sync/tick', async (_params, ctx) => {
    checkQueryKeys(ctx.url, CLUSTER_REPLICATION_SYNC_TICK_QUERY_KEYS);
    requireEmptyBody(ctx.body);
    const sync = requireClusterReplicationSync();
    const options = parseClusterReplicationSyncTickQuery(ctx.url);
    const round = await sync.syncOnce(options);
    return { status: 200, results: round, applied: engine.lsn };
  });

  router.add('GET', '/cluster/replication/stream', (_params, ctx) => {
    checkQueryKeys(ctx.url, CLUSTER_REPLICATION_STREAM_QUERY_KEYS);
    const ledger = requireClusterReplication();
    const request = parseClusterReplicationStreamRequest(
      ctx.url,
      headerValue(ctx.headers['last-event-id']),
    );
    const source = {
      snapshot: () =>
        readClusterReplicationStreamSnapshot(ledger, clusterReplicationSync, request.limit),
    };
    return {
      status: 200,
      applied: engine.lsn,
      stream: async (res) => {
        pipeClusterReplicationStream(source, request, res);
      },
    };
  });

  const requireClusterReplicationDirectory = (): ClusterReplicationPeerDirectory => {
    if (clusterReplicationDirectory === null) {
      throw new NovaError('E_NOT_FOUND', 'cluster replication sync is not configured');
    }
    return clusterReplicationDirectory;
  };

  router.add('GET', '/cluster/replication/metrics', (_params, ctx) => {
    checkQueryKeys(ctx.url, CLUSTER_REPLICATION_METRICS_QUERY_KEYS);
    const ledger = requireClusterReplication();
    const format = parseClusterReplicationMetricsFormat(ctx.url.searchParams.get('format'));
    const snapshot = collectClusterReplicationMetrics({
      ledger,
      sync: clusterReplicationSync,
      directory: clusterReplicationDirectory,
    });
    if (format === 'prometheus') {
      return {
        status: 200,
        applied: engine.lsn,
        raw: {
          status: 200,
          contentType: 'text/plain; version=0.0.4; charset=utf-8',
          body: formatClusterReplicationMetricsPrometheus(snapshot),
        },
      };
    }
    return { status: 200, results: snapshot, applied: engine.lsn };
  });

  router.add('GET', '/metrics', (_params, ctx) => {
    checkQueryKeys(ctx.url, GLOBAL_METRICS_QUERY_KEYS);
    const format = parseGlobalMetricsFormat(ctx.url.searchParams.get('format'));
    const snapshot = collectMetricsSnapshot();
    if (format === 'prometheus') {
      return {
        status: 200,
        applied: engine.lsn,
        raw: {
          status: 200,
          contentType: 'text/plain; version=0.0.4; charset=utf-8',
          body: formatGlobalMetricsPrometheus(snapshot),
        },
      };
    }
    return { status: 200, results: snapshot, applied: engine.lsn };
  });

  router.add('GET', '/cluster/replication/peers', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const directory = requireClusterReplicationDirectory();
    return { status: 200, results: directory.status(), applied: engine.lsn };
  });

  router.add('POST', '/cluster/replication/peers/refresh', async (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    requireEmptyBody(ctx.body);
    const directory = requireClusterReplicationDirectory();
    const results = await directory.refresh();
    return { status: 200, results, applied: engine.lsn };
  });

  const requireObjectWriteLedger = (): ObjectWriteLedger => {
    if (objectWriteLedger === null) {
      throw new NovaError('E_NOT_FOUND', 'storage write ledger is not configured');
    }
    return objectWriteLedger;
  };

  router.add('GET', '/storage/object-ledger', (_params, ctx) => {
    checkQueryKeys(ctx.url, STORAGE_WRITE_LEDGER_LIST_QUERY_KEYS);
    const ledger = requireObjectWriteLedger();
    const query = parseStorageWriteLedgerListQuery(ctx.url);
    const page = ledger.list(query);
    return {
      status: 200,
      results: { entries: page.entries, total: page.total },
      applied: engine.lsn,
    };
  });

  router.add('GET', '/storage/object-ledger/head', (_params, ctx) => {
    checkQueryKeys(ctx.url, STORAGE_WRITE_LEDGER_HEAD_QUERY_KEYS);
    const ledger = requireObjectWriteLedger();
    const query = parseStorageWriteLedgerHeadQuery(ctx.url);
    return {
      status: 200,
      results: { entry: ledger.head(query.target, query.key) },
      applied: engine.lsn,
    };
  });

  router.add('POST', '/storage/object-ledger/commit', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const ledger = requireObjectWriteLedger();
    const operations = parseStorageWriteCommitBody(ctx.body);
    const outcome = ledger.commit(operations);
    return {
      status: 200,
      results: { committed: outcome.committed, entries: outcome.entries },
      applied: engine.lsn,
    };
  });

  const requireRunProgress = (): RunProgressJournal => {
    if (runProgress === null) {
      throw new NovaError('E_NOT_FOUND', 'run progress is not configured');
    }
    return runProgress;
  };

  const requireRunProgressId = (value: string | undefined): string => {
    if (value === undefined || !RUN_PROGRESS_ID_PATTERN.test(value)) {
      throw new NovaError('E_VALIDATION_FAILED', 'path runId must be a run identifier');
    }
    return value;
  };

  router.add('GET', '/snapshots/runs/progress/metrics', (_params, ctx) => {
    const journal = requireRunProgress();
    const format = parseRunProgressMetricsQuery(ctx.url);
    const metrics = journal.metrics();
    if (format === 'prometheus') {
      return {
        status: 200,
        applied: engine.lsn,
        raw: {
          status: 200,
          contentType: 'text/plain; version=0.0.4; charset=utf-8',
          body: formatRunProgressMetricsPrometheus(metrics),
        },
      };
    }
    return { status: 200, results: metrics, applied: engine.lsn };
  });

  router.add('GET', '/snapshots/runs/progress', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const journal = requireRunProgress();
    const runs = journal.list();
    return { status: 200, results: { runs, total: runs.length }, applied: engine.lsn };
  });

  router.add('GET', '/snapshots/runs/progress/stream', (_params, ctx) => {
    checkQueryKeys(ctx.url, RUN_PROGRESS_STREAM_QUERY_KEYS);
    const journal = requireRunProgress();
    const request = parseRunProgressStreamRequest(
      ctx.url,
      headerValue(ctx.headers['last-event-id']),
    );
    return {
      status: 200,
      applied: engine.lsn,
      stream: async (res) => {
        pipeRunProgressStream(journal, request, res);
      },
    };
  });

  router.add('GET', '/snapshots/runs/progress/:runId', (params, ctx) => {
    checkQueryKeys(ctx.url, RUN_PROGRESS_QUERY_KEYS);
    const journal = requireRunProgress();
    const runId = requireRunProgressId(params.runId);
    const query = parseRunProgressQuery(ctx.url);
    const snapshot = journal.snapshot(runId, query.afterSeq);
    if (snapshot === null) {
      throw new NovaError('E_NOT_FOUND', `run progress ${runId} not found`);
    }
    return { status: 200, results: snapshot, applied: engine.lsn };
  });

  router.add('POST', '/snapshots/runs/progress', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const journal = requireRunProgress();
    const request = parseRunProgressBeginBody(ctx.body);
    return { status: 201, results: journal.begin(request), applied: engine.lsn };
  });

  router.add('POST', '/snapshots/runs/progress/:runId/steps', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const journal = requireRunProgress();
    const runId = requireRunProgressId(params.runId);
    const request = parseRunProgressStepBody(ctx.body);
    return { status: 200, results: journal.updateStep(runId, request), applied: engine.lsn };
  });

  router.add('POST', '/snapshots/runs/progress/:runId/complete', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const journal = requireRunProgress();
    const runId = requireRunProgressId(params.runId);
    const request = parseRunProgressCompleteBody(ctx.body);
    return { status: 200, results: journal.complete(runId, request), applied: engine.lsn };
  });

  router.add('GET', '/snapshots/:id', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const descriptor = snapshotCatalog.active(ctx.tenant, params.id!);
    if (descriptor === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot ${params.id} not found`);
    }
    return { status: 200, results: descriptor, applied: engine.lsn };
  });

  router.add('POST', '/snapshots/recycle', async (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    requireEmptyBody(ctx.body);
    const gate = await serializeSnapshotApproval(() =>
      createSnapshotApprovalGate('recycle', ctx.tenant, ctx.principal, null, null),
    );
    if (gate !== null) {
      const notification = await runSnapshotApprovalNotify(gate.plan);
      return {
        status: 202,
        results: { approval: gate.approval, notification },
        applied: engine.lsn,
      };
    }
    const results = await executeSnapshotRecycle(ctx.tenant);
    return { status: 200, results, applied: engine.lsn };
  });

  router.add('POST', '/snapshots/:id/verify', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    requireEmptyBody(ctx.body);
    const snapshotId = params.id!;
    const descriptor = snapshotCatalog.active(ctx.tenant, snapshotId);
    if (descriptor === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot ${snapshotId} not found`);
    }
    const { document } = await loadSnapshotDocument(descriptor, ctx.tenant);
    storageEvents.record({
      type: 'snapshot.verified',
      tenant: ctx.tenant,
      subjectId: snapshotId,
      summary: `Snapshot ${snapshotId} verified (${document.entries.length} entries)`,
    });
    return {
      status: 200,
      results: {
        snapshotId,
        table: descriptor.table,
        lsn: descriptor.lsn,
        revision: descriptor.revision,
        chunks: descriptor.chunks.length,
        bytes: descriptor.bytes,
        entries: document.entries.length,
        verified: true,
      },
      applied: engine.lsn,
    };
  });

  router.add('POST', '/snapshots/:id/lock', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const request = parseSnapshotLockBody(ctx.body);
    const snapshotId = params.id!;
    const descriptor = snapshotCatalog.active(ctx.tenant, snapshotId);
    if (descriptor === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot ${snapshotId} not found`);
    }
    const outcome = nextSnapshotLockUntil(descriptor.lockedUntil, snapshotNow(), request.seconds);
    const updated = outcome.extended
      ? snapshotCatalog.lock(ctx.tenant, snapshotId, outcome.lockedUntil)
      : descriptor;
    if (updated === null) {
      throw new NovaError('E_NOT_FOUND', `snapshot ${snapshotId} not found`);
    }
    storageEvents.record({
      type: 'snapshot.locked',
      tenant: ctx.tenant,
      subjectId: snapshotId,
      summary: `Snapshot ${snapshotId} lock ${outcome.extended ? 'extended' : 'set'} until ${updated.lockedUntil}`,
    });
    return {
      status: 200,
      results: {
        snapshotId,
        lockedUntil: updated.lockedUntil,
        extended: outcome.extended,
      },
      applied: engine.lsn,
    };
  });

  router.add('POST', '/snapshots/:id/restore', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const request = parseSnapshotRestoreBody(ctx.body);
    const snapshotId = params.id!;
    const descriptor = requireActiveSnapshot(ctx.tenant, snapshotId);
    if (request.targetLsn !== null) {
      assertSnapshotPitrTarget(request.targetLsn, descriptor.lsn, engine.lsn);
    }
    const gate = await serializeSnapshotApproval(() =>
      createSnapshotApprovalGate('restore', ctx.tenant, ctx.principal, snapshotId, request.targetLsn),
    );
    if (gate !== null) {
      const notification = await runSnapshotApprovalNotify(gate.plan);
      return {
        status: 202,
        results: { approval: gate.approval, notification },
        applied: engine.lsn,
      };
    }
    const results = await executeSnapshotRestore(ctx.tenant, snapshotId, request.targetLsn);
    return { status: 200, results, applied: results.applied };
  });

  router.add('DELETE', '/snapshots/:id', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    requireEmptyBody(ctx.body);
    const snapshotId = params.id!;
    assertSnapshotDeletable(ctx.tenant, snapshotId);
    const gate = await serializeSnapshotApproval(() =>
      createSnapshotApprovalGate('delete', ctx.tenant, ctx.principal, snapshotId, null),
    );
    if (gate !== null) {
      const notification = await runSnapshotApprovalNotify(gate.plan);
      return {
        status: 202,
        results: { approval: gate.approval, notification },
        applied: engine.lsn,
      };
    }
    const results = executeSnapshotDelete(ctx.tenant, snapshotId);
    return { status: 200, results, applied: results.applied };
  });

  const groundingTableExists = (tenant: string): boolean =>
    engine
      .listTables(config.limits.maxPageSize, undefined, tenant)
      .tables.some((entry) => entry.tableName === GROUNDING_MODEL_TABLE);

  const ensureGroundingTable = (tenant: string): void => {
    if (groundingTableExists(tenant)) return;
    engine.createTable(
      {
        tableName: GROUNDING_MODEL_TABLE,
        key: { partitionKey: 'name' },
        indexes: [],
        analyticsPolicy: {},
      },
      undefined,
      tenant,
    );
  };

  const readGroundingDocument = (tenant: string, name: string): GroundingDocument | null => {
    if (!groundingTableExists(tenant)) return null;
    const item = engine.getItem(GROUNDING_MODEL_TABLE, { partitionKey: name }, tenant);
    if (item === null) return null;
    return parseGroundingDocument(item.value);
  };

  const listGroundingDocuments = (tenant: string): readonly GroundingDocument[] => {
    if (!groundingTableExists(tenant)) return [];
    const outcome = engine.scan(
      GROUNDING_MODEL_TABLE,
      { limit: config.limits.maxPageSize },
      tenant,
    );
    const documents = outcome.rows.map((row) => parseGroundingDocument(row.value));
    documents.sort((left, right) => (left.name < right.name ? -1 : 1));
    return documents;
  };

  const selectedGroundingModels = (
    tenant: string,
    requested: unknown,
  ): readonly CompiledGroundingModel[] => {
    if (requested !== undefined) {
      if (typeof requested !== 'string' || requested.length === 0) {
        throw new NovaError('E_ONTOLOGY_BAD_QUERY', 'model must be a non-empty string');
      }
      const document = readGroundingDocument(tenant, requested);
      if (document === null) {
        throw new NovaError('E_NOT_FOUND', `grounding model ${requested} does not exist`);
      }
      return [compileModel(document)];
    }
    return listGroundingDocuments(tenant).map((document) => compileModel(document));
  };

  const ontologySnapshot = (tenant: string) =>
    buildProjectionSnapshot(engine.listOntologies(tenant));

  if (config.ontology.projection.enabled) {
  router.add('POST', '/ontology/grounding/:model', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const document = parseGroundingDocument(ctx.body);
    if (document.name !== params.model) {
      throw new NovaError('E_ONTOLOGY_BAD_QUERY', 'model name must match the path parameter');
    }
    ensureGroundingTable(ctx.tenant);
    const outcome = engine.putItem(
      GROUNDING_MODEL_TABLE,
      { partitionKey: document.name },
      document as unknown as JsonValue,
      { tenant: ctx.tenant },
    );
    const compiled = compileModel(document);
    return {
      status: 201,
      results: { model: modelView(compiled), rejected: compiled.rejected },
      applied: outcome.applied,
    };
  });

  router.add('GET', '/ontology/grounding/:model', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const document = readGroundingDocument(ctx.tenant, params.model!);
    if (document === null) {
      throw new NovaError('E_NOT_FOUND', `grounding model ${params.model!} does not exist`);
    }
    const compiled = compileModel(document);
    return {
      status: 200,
      results: { model: modelView(compiled), rejected: compiled.rejected },
      applied: engine.lsn,
    };
  });

  router.add('POST', '/ontology/grounding/:model/rebind', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const document = readGroundingDocument(ctx.tenant, params.model!);
    if (document === null) {
      throw new NovaError('E_NOT_FOUND', `grounding model ${params.model!} does not exist`);
    }
    const body = requireObjectBody(ctx.body);
    rejectUnknownKeys(body, ['prefixMap'], 'body');
    const rebound = rebindDocument(document, body['prefixMap']);
    const outcome = engine.putItem(
      GROUNDING_MODEL_TABLE,
      { partitionKey: rebound.document.name },
      rebound.document as unknown as JsonValue,
      { tenant: ctx.tenant },
    );
    const compiled = compileModel(rebound.document);
    return {
      status: 200,
      results: { model: modelView(compiled), unbound: rebound.unbound },
      applied: outcome.applied,
    };
  });

  router.add('POST', '/v1/ontology/grounding/ground', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const body = requireObjectBody(ctx.body);
    rejectUnknownKeys(body, ['mentions', 'model'], 'body');
    const models = selectedGroundingModels(ctx.tenant, body['model']);
    const identities = declareIds(models.flatMap((model) => [...model.entities]));
    const report = groundMentions(identities, body['mentions'], {
      maxMentions: config.ontology.grounding.maxMentions,
    });
    return {
      status: 200,
      results: report,
      applied: engine.lsn,
      projection: 'ontology',
      extraChecks: {
        face: 'grounding',
        grounded: report.grounded.length,
        held: report.held.length,
      },
    };
  });

  router.add('POST', '/v1/ontology/grounding/resolve', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const body = requireObjectBody(ctx.body);
    rejectUnknownKeys(body, ['iri', 'model'], 'body');
    const iri = body['iri'];
    if (typeof iri !== 'string' || iri.length === 0) {
      throw new NovaError('E_ONTOLOGY_BAD_QUERY', 'body.iri must be a non-empty string');
    }
    const models = selectedGroundingModels(ctx.tenant, body['model']);
    const owner = models.find((model) => model.fields.some((field) => field.iri === iri));
    if (owner === undefined) {
      throw new NovaError('E_ONTOLOGY_UNKNOWN_IRI', `term ${iri} is not declared in any grounding model`, {
        iri,
      });
    }
    return {
      status: 200,
      results: resolveTerm(owner, iri),
      applied: engine.lsn,
      projection: 'ontology',
      extraChecks: { catalogDigest: owner.catalogDigest },
    };
  });

  router.add('POST', '/v1/ontology/grounding/bridges', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const body = ctx.body === undefined ? {} : requireObjectBody(ctx.body);
    rejectUnknownKeys(body, ['model'], 'body');
    const models = selectedGroundingModels(ctx.tenant, body['model']);
    const seen = new Set<string>();
    const tables: GroundingTableDefinition[] = [];
    for (const model of models) {
      for (const table of model.datasets) {
        if (seen.has(table.name)) continue;
        seen.add(table.name);
        tables.push(table);
      }
    }
    const verdicts = enumerateBridges(tables);
    const bridges = verdicts.filter((entry) => entry.verdict === 'bridge').length;
    return {
      status: 200,
      results: verdicts,
      applied: engine.lsn,
      projection: 'ontology',
      extraChecks: { bridges },
    };
  });

  router.add('POST', '/v1/ontology/query', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const body = projectionBody(ctx.body, ['query', 'entailment', 'epoch']);
    const entailment =
      body['entailment'] === undefined
        ? config.ontology.projection.entailment.default
        : resolveOntologyEntailment(body['entailment']);
    const epoch = parseProjectionEpoch(body['epoch']);
    const snapshot = ontologySnapshot(ctx.tenant);
    if (epoch !== undefined) assertProjectionEpoch(epoch, snapshot.epoch);
    const outcome = evaluateProjectionQuery(snapshot, {
      query: body['query'],
      entailment,
      maxIterations: config.ontology.projection.closure.maxIterations,
    });
    return {
      status: 200,
      results: outcome.rows,
      applied: engine.lsn,
      projection: 'ontology',
      barrier: 'READ_YOUR_WRITES',
      extraChecks: {
        closureEpoch: snapshot.epoch,
        closureDigest: outcome.closure.closureDigest,
        entailment,
        assertions: snapshot.asserted.length,
      },
      explainExtra: {
        face: 'query',
        operators: outcome.operators,
        regime: entailment,
      },
    };
  });

  router.add('POST', '/v1/ontology/reasoning/entail', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const body = projectionBody(ctx.body, ['epoch']);
    const epoch = parseProjectionEpoch(body['epoch']);
    const snapshot = ontologySnapshot(ctx.tenant);
    if (epoch !== undefined) assertProjectionEpoch(epoch, snapshot.epoch);
    const report = evaluateProjectionEntail(
      snapshot,
      config.ontology.projection.closure.maxIterations,
    );
    return {
      status: 200,
      results: {
        consistent: report.consistent,
        derived: report.derived,
        asserted: report.asserted,
        iterations: report.iterations,
        reachedFixpoint: report.reachedFixpoint,
        inconsistencies: report.inconsistencies,
        coverage: report.coverage,
        fingerprint: report.fingerprint,
      },
      applied: engine.lsn,
      projection: 'ontology',
      barrier: 'READ_YOUR_WRITES',
      via: 'owl2-rl',
      extraChecks: {
        closureEpoch: snapshot.epoch,
        closureDigest: report.closureDigest,
      },
      explainExtra: { face: 'reasoning' },
    };
  });

  router.add('POST', '/v1/ontology/reasoning/validate', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const body = projectionBody(ctx.body, ['data', 'epoch']);
    const data = parseProjectionData(body['data']);
    const epoch = parseProjectionEpoch(body['epoch']);
    const snapshot = ontologySnapshot(ctx.tenant);
    if (epoch !== undefined) assertProjectionEpoch(epoch, snapshot.epoch);
    const report = evaluateProjectionValidate(
      snapshot,
      data,
      config.ontology.projection.closure.maxIterations,
    );
    return {
      status: 200,
      results: {
        conforms: report.conforms,
        results: report.results,
        byComponent: report.byComponent,
        focusCensus: report.focusCensus,
      },
      applied: engine.lsn,
      projection: 'ontology',
      barrier: 'READ_YOUR_WRITES',
      via: 'shacl-over-rl-closure',
      extraChecks: {
        closureEpoch: snapshot.epoch,
        closureDigest: report.closureDigest,
      },
      explainExtra: { face: 'reasoning' },
    };
  });

  router.add('POST', '/v1/ontology/reasoning/traverse', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const body = projectionBody(ctx.body, ['start', 'hopCap', 'epoch']);
    const epoch = parseProjectionEpoch(body['epoch']);
    const snapshot = ontologySnapshot(ctx.tenant);
    if (epoch !== undefined) assertProjectionEpoch(epoch, snapshot.epoch);
    const document = buildOntologyDocument(snapshot.asserted);
    const traversal = evaluateProjectionTraverse(document, {
      start: body['start'],
      hopCap: body['hopCap'],
    });
    return {
      status: 200,
      results: traversal,
      applied: engine.lsn,
      projection: 'ontology',
      barrier: 'READ_YOUR_WRITES',
      via: 'typed-traversal',
      extraChecks: {
        closureEpoch: snapshot.epoch,
        closureDigest: assertedProjectionDigest(snapshot),
      },
      explainExtra: { face: 'reasoning' },
    };
  });

  router.add('GET', '/v1/ontology/documents/current', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const snapshot = ontologySnapshot(ctx.tenant);
    const document = buildOntologyDocument(snapshot.asserted);
    return {
      status: 200,
      results: {
        epoch: snapshot.epoch,
        classes: document.classes,
        properties: document.properties.map((property) => ({
          id: property.id,
          label: property.label,
          domain: property.domain,
          range: property.range,
          redacted: false,
        })),
      },
      applied: engine.lsn,
      projection: 'ontology',
      barrier: 'READ_YOUR_WRITES',
      extraChecks: {
        closureEpoch: snapshot.epoch,
        closureDigest: assertedProjectionDigest(snapshot),
        masked: [],
      },
      explainExtra: { face: 'document' },
    };
  });
  }

  router.add('POST', '/ontology/learn', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = learningService.learn(ctx.tenant, ctx.body, ctx.idempotencyKey);
    return {
      status: 202,
      results: { jobId: outcome.job.jobId, state: outcome.job.state },
      applied: engine.lsn,
      duplicate: outcome.duplicate,
      headers: { location: `/ontology/jobs/${outcome.job.jobId}` },
    };
  });

  router.add('POST', '/ontology/ground', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = learningService.ground(ctx.tenant, ctx.body, ctx.idempotencyKey);
    return {
      status: 202,
      results: { jobId: outcome.job.jobId, state: outcome.job.state },
      applied: engine.lsn,
      duplicate: outcome.duplicate,
      headers: { location: `/ontology/jobs/${outcome.job.jobId}` },
    };
  });

  router.add('POST', '/ontology/runs/:runId/resume', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const frames = learningService.resume(ctx.tenant, ctx.principal, params.runId!, ctx.body);
    return {
      status: 200,
      applied: engine.lsn,
      stream: async (res) => {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
        });
        res.end(frames);
      },
    };
  });

  router.add('GET', '/ontology/candidates', (_params, ctx) => {
    checkQueryKeys(ctx.url, CANDIDATES_QUERY_KEYS);
    const cursor = ctx.url.searchParams.get('cursor');
    const limit = parseLimitParam(ctx.url);
    const outcome = learningService.listCandidates(ctx.tenant, {
      ...(cursor === null ? {} : { cursor }),
      ...(limit === undefined ? {} : { limit }),
    });
    return { status: 200, results: outcome, applied: engine.lsn };
  });

  router.add('GET', '/ontology/candidates/:id', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return {
      status: 200,
      results: { candidate: learningService.getCandidate(ctx.tenant, params.id!) },
      applied: engine.lsn,
    };
  });

  router.add('POST', '/ontology/candidates/:id/review', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return {
      status: 200,
      results: learningService.review(ctx.tenant, ctx.principal, params.id!, ctx.body),
      applied: engine.lsn,
    };
  });

  router.add('GET', '/ontology/candidates/:id/stream', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const frames = learningService.candidateStream(ctx.tenant, params.id!);
    return {
      status: 200,
      applied: engine.lsn,
      stream: async (res) => {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
        });
        res.end(frames);
      },
    };
  });

  router.add('GET', '/ontology/jobs/:jobId', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return {
      status: 200,
      results: { job: learningService.getJob(ctx.tenant, params.jobId!) },
      applied: engine.lsn,
    };
  });

  const jobAccepted = (job: JobRecord, duplicate: boolean): Reply => ({
    status: 202,
    results: { jobId: job.jobId, state: job.state, kind: job.kind },
    applied: job.createdAtLsn,
    duplicate,
    headers: { location: `/jobs/${job.jobId}` },
  });

  const readBarrier = (level: unknown): Reply => {
    const consistencyLevel = level === undefined ? 'STRONG' : level;
    if (typeof consistencyLevel !== 'string' || !CONSISTENCY_LEVELS.includes(consistencyLevel)) {
      throw new NovaError('E_VALIDATION_FAILED', `consistencyLevel must be one of ${CONSISTENCY_LEVELS.join(', ')}`);
    }
    const lsn = engine.lsn;
    return {
      status: 201,
      results: {
        barrierId: `barrier-${lsn}`,
        readBarrier: 'READ_INDEX',
        consistencyLevel,
        lsn,
        epoch: engine.epoch,
      },
      applied: lsn,
      barrier: 'READ_INDEX',
    };
  };

  const transactionReply = (outcome: OperationResult<TransactionResult>): Reply => ({
    status: 200,
    results: {
      state: outcome.result.state,
      prepared: outcome.result.prepared,
      entriesChanged: outcome.result.entriesChanged,
    },
    applied: outcome.applied,
    duplicate: outcome.duplicate,
    barrier: 'READ_INDEX',
  });

  const tenancyReply = (
    tenantId: string,
    actor: string,
    outcome: { results: Readonly<Record<string, unknown>>; epoch: number; duplicate: boolean },
    status = 200,
  ): Reply => ({
    status,
    results: outcome.results,
    applied: outcome.epoch,
    duplicate: outcome.duplicate,
    extraChecks: {
      tenant: tenantId,
      epoch: outcome.epoch,
      authorizedBy: actor,
      chain: engine.auditHead(tenantId),
    },
    via: 'tenancy',
  });

  const tenantRead = (
    tenantId: string,
    actor: string,
    results: unknown,
    epoch: number,
  ): Reply => ({
    status: 200,
    results,
    applied: epoch,
    extraChecks: {
      tenant: tenantId,
      epoch,
      authorizedBy: actor,
      chain: engine.auditHead(tenantId),
    },
    via: 'tenancy',
  });

  const clusterSnapshot = (includes: ReadonlySet<string>, tenant: string): Record<string, unknown> => ({
    mode: 'single-node',
    nodeId: 'node-1',
    epoch: engine.epoch,
    lsn: engine.lsn,
    groups: [{ groupId: '1', leaderId: 'node-1', term: 1, commitIndex: engine.lsn, replicas: 1 }],
    nodes: [{ nodeId: 'node-1', role: 'leader', appliedIndex: engine.lsn }],
    ...(includes.has('balance') ? { balance: { skew: 0, equal: true } } : {}),
    ...(includes.has('pools') ? { pools: { readSlots: config.readSlots, min: 1, max: 1 } } : {}),
    ...(includes.has('manifests')
      ? { manifests: { items: engine.listManifests(undefined, undefined, tenant).manifests } }
      : {}),
    ...(includes.has('views') ? { views: { count: engine.viewCount } } : {}),
    ...(includes.has('jobs') ? { jobs: { count: engine.jobCount } } : {}),
    ...(includes.has('federation')
      ? {
          federation: {
            allow: config.federation.allow,
            timeoutMs: config.federation.timeoutMs,
            quotaPerMinute: config.federation.quotaPerMinute,
            remoteKnowsLocalWatermark: false,
          },
        }
      : {}),
    ...(includes.has('dl') ? { dl: { items: [] } } : {}),
    ...(includes.has('drift') ? { drift: { drifts: [] } } : {}),
    ...(includes.has('capacity')
      ? {
          capacity: {
            tables: engine.tableCount,
            views: engine.viewCount,
            jobs: engine.jobCount,
            walBytes: engine.walBytes,
          },
        }
      : {}),
  });

  router.add('POST', '/tables', (_params, ctx) => {
    const outcome = engine.createTableJob(ctx.body as CreateTableInput, ctx.tenant, idemContext(ctx));
    return jobAccepted(outcome.result.job, outcome.duplicate);
  });

  router.add('PATCH', '/tables/:table', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const waitFor = isPlainObject(ctx.body) && ctx.body.waitFor === true;
    const body = resolveTableArchiveBody(ctx.body, objectStoreRegistry);
    const outcome = engine.updateTable(params.table!, body, ctx.tenant, idemContext(ctx));
    const job = outcome.result.job;
    if (job === undefined) {
      return {
        status: 200,
        results: { table: tableView(outcome.result.table) },
        applied: outcome.applied,
        duplicate: outcome.duplicate,
      };
    }
    if (waitFor) {
      return { status: 200, results: { job }, applied: outcome.applied, duplicate: outcome.duplicate };
    }
    return jobAccepted(job, outcome.duplicate);
  });

  router.add('POST', '/views', (_params, ctx) => {
    const outcome = engine.createView(ctx.body, idemContext(ctx), ctx.tenant);
    const view = outcome.result.view;
    return {
      status: 201,
      results: {
        name: view.name,
        lang: view.lang,
        state: 'ACTIVE',
        declaration: view.declaration,
        digest: view.digest,
        createdAtLsn: view.createdAtLsn,
      },
      applied: outcome.applied,
      duplicate: outcome.duplicate,
      headers: { location: `/views/${view.name}` },
    };
  });

  router.add('GET', '/views', (_params, ctx) => {
    checkQueryKeys(ctx.url, VIEW_LIST_QUERY_KEYS);
    const list = engine.listViews(parseLimitParam(ctx.url), ctx.url.searchParams.get('cursor') ?? undefined, ctx.tenant);
    const headers: Record<string, string> = {};
    if (list.nextCursor !== null) {
      headers.link = `</views?cursor=${encodeURIComponent(list.nextCursor)}>; rel="next"`;
    }
    return {
      status: 200,
      results: {
        views: list.views.map((view) => ({
          name: view.name,
          lang: view.lang,
          state: 'ACTIVE',
          createdAtLsn: view.createdAtLsn,
        })),
        nextCursor: list.nextCursor,
      },
      applied: engine.lsn,
      headers,
    };
  });

  router.add('GET', '/views/:name', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const view = engine.getView(params.name!, ctx.tenant);
    return {
      status: 200,
      results: {
        view: {
          name: view.name,
          lang: view.lang,
          state: 'ACTIVE',
          declaration: view.declaration,
          digest: view.digest,
          createdAtLsn: view.createdAtLsn,
          usedBy: engine.viewUsage(view.name, ctx.tenant),
        },
      },
      applied: engine.lsn,
    };
  });

  router.add('DELETE', '/views/:name', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.deleteView(params.name!, idemContext(ctx), ctx.tenant);
    return { status: 204, applied: outcome.applied, duplicate: outcome.duplicate };
  });

  const queryLanguageOf = (body: unknown): string => {
    if (isPlainObject(body)) {
      const lang = body['lang'];
      if (typeof lang === 'string' && QUERY_LANGS.includes(lang)) return lang;
    }
    return 'unknown';
  };

  const observeQueryExecution = async <T>(
    lang: string,
    run: () => Promise<T>,
    rowsOf: (value: T) => number,
  ): Promise<T> => {
    const startedAt = process.hrtime.bigint();
    try {
      const value = await run();
      queryMetrics.observe(
        lang,
        'ok',
        Number(process.hrtime.bigint() - startedAt) / 1e6,
        rowsOf(value),
      );
      return value;
    } catch (failure) {
      queryMetrics.observe(lang, 'error', Number(process.hrtime.bigint() - startedAt) / 1e6);
      throw failure;
    }
  };

  router.add('POST', '/queries', async (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = await observeQueryExecution(
      queryLanguageOf(ctx.body),
      () => queryWithServiceFederation(engine, serviceFederation, remoteGraphs, ctx.body, ctx.tenant),
      (execution) => execution.results.rows.length,
    );
    return { status: 200, results: outcome.results, applied: outcome.applied, barrier: 'READ_INDEX' };
  });

  const executeSparqlProtocol = async (ctx: RequestContext): Promise<Reply> => {
    const protocolRequest = {
      method: ctx.method,
      url: ctx.url,
      contentType: headerValue(ctx.headers['content-type']),
      body: ctx.body,
    };
    if (ctx.method === 'POST' && sparqlProtocolOperation(protocolRequest) === 'update') {
      const resolvedUpdate = resolveSparqlUpdateRequest(protocolRequest);
      if (resolvedUpdate.entailment !== undefined) {
        validateSparqlUpdateEntailment(resolvedUpdate.text, resolvedUpdate.entailment);
      }
      const localWatermark = {
        groupId: '1',
        lsn: engine.lsn,
        publishedWatermark: engine.lsn,
      };
      const remoteUsing = await resolveRemoteUpdateDataset(
        engine,
        remoteGraphs,
        resolvedUpdate.text,
        ctx.tenant,
        localWatermark,
        resolvedUpdate.using,
      );
      const updateServices = engine
        .inspectUpdateServices(resolvedUpdate.text)
        .filter((request) => request.variable === null);
      const remoteServices =
        updateServices.length === 0
          ? undefined
          : await serviceFederation.fetchAll(updateServices, localWatermark);
      const outcome = await engine.applyOntologyUpdate(
        ctx.tenant,
        resolvedUpdate.text,
        {
          ...(resolvedUpdate.using === null ? {} : { using: resolvedUpdate.using }),
          ...(remoteUsing.usingGraphs === undefined ? {} : { usingGraphs: remoteUsing.usingGraphs }),
          ...(remoteServices === undefined ? {} : { remote: remoteServices }),
          resolveServices: (requests) => serviceFederation.fetchAll(requests, localWatermark),
          ...(resolvedUpdate.entailment === undefined
            ? {}
            : { entailment: resolvedUpdate.entailment }),
          load: sparqlGraphLoader,
        },
        idemContext(ctx),
      );
      return {
        status: 204,
        applied: outcome.applied,
        duplicate: outcome.duplicate,
        headers: {
          [SPARQL_PROTOCOL_ROUTE_HEADER]: SPARQL_PROTOCOL_ROUTE,
          ...(resolvedUpdate.entailment === undefined
            ? {}
            : { 'x-nova-entailment': resolvedUpdate.entailment }),
        },
      };
    }
    const resolved = resolveSparqlQueryRequest(protocolRequest);
    let result: SparqlResult | undefined;
    const outcome = await observeQueryExecution(
      'sparql',
      () =>
        queryWithServiceFederation(
          engine,
          serviceFederation,
          remoteGraphs,
          {
            lang: 'sparql',
            text: resolved.text,
            ...(resolved.entailment === undefined ? {} : { entailment: resolved.entailment }),
          },
          ctx.tenant,
          {
            captureResult: (captured) => {
              result = captured;
            },
            ...(resolved.dataset === null ? {} : { dataset: resolved.dataset }),
          },
        ),
      (execution) => execution.results.rows.length,
    );
    // The final evaluation always runs with the capture callback above.
    const rendered = renderSparqlResult(result!, headerValue(ctx.headers.accept));
    return {
      status: 200,
      applied: outcome.applied,
      barrier: 'READ_INDEX',
      raw: {
        status: 200,
        contentType: rendered.contentType,
        headers: {
          ...rendered.headers,
          'x-nova-applied': String(outcome.applied),
          ...(resolved.entailment === undefined
            ? {}
            : { 'x-nova-entailment': resolved.entailment }),
        },
        body: rendered.body,
      },
    };
  };

  const toHeadReply = (reply: Reply): Reply => {
    const raw = reply.raw;
    if (raw === undefined) return reply;
    return {
      ...reply,
      raw: {
        status: raw.status,
        contentType: raw.contentType,
        headers: {
          ...(raw.headers ?? {}),
          'content-length': String(Buffer.byteLength(raw.body, 'utf8')),
        },
        body: '',
      },
    };
  };

  const sparqlServiceDescription = (ctx: RequestContext): Reply => {
    const host = headerValue(ctx.headers.host) ?? 'localhost';
    const counts = engine.ontologyGraphCounts(ctx.tenant);
    const rendered = renderSparqlServiceDescription(
      {
        endpoint: `${ctx.secure ? 'https' : 'http'}://${host}${ctx.pathname}`,
        defaultTriples: counts.defaultTriples,
        namedGraphs: counts.namedGraphs,
        dereferencesUris: config.federation.allow.length > 0,
      },
      headerValue(ctx.headers.accept),
    );
    return {
      status: 200,
      applied: engine.lsn,
      barrier: 'READ_INDEX',
      raw: {
        status: 200,
        contentType: rendered.contentType,
        headers: { ...rendered.headers, 'x-nova-applied': String(engine.lsn) },
        body: rendered.body,
      },
    };
  };

  router.add('GET', '/sparql', (_params, ctx) =>
    ctx.url.searchParams.size === 0 ? sparqlServiceDescription(ctx) : executeSparqlProtocol(ctx),
  );
  router.add('HEAD', '/sparql', async (_params, ctx) =>
    toHeadReply(
      ctx.url.searchParams.size === 0
        ? sparqlServiceDescription(ctx)
        : await executeSparqlProtocol(ctx),
    ),
  );
  router.add('POST', '/sparql', (_params, ctx) => executeSparqlProtocol(ctx));
  router.add('OPTIONS', '/sparql', () => ({
    status: 204,
    applied: engine.lsn,
    headers: {
      allow: 'GET, HEAD, POST, OPTIONS',
      [SPARQL_PROTOCOL_ROUTE_HEADER]: SPARQL_PROTOCOL_ROUTE,
    },
  }));

  const serveDataset = (ctx: RequestContext, head: boolean): Reply => {
    const rendered = renderRdfDataset(
      engine.readOntologyDataset(ctx.tenant),
      headerValue(ctx.headers.accept),
    );
    return {
      status: 200,
      applied: engine.lsn,
      barrier: 'READ_INDEX',
      raw: {
        status: 200,
        contentType: rendered.contentType,
        headers: {
          ...rendered.headers,
          'x-nova-applied': String(engine.lsn),
          ...(head ? { 'content-length': String(Buffer.byteLength(rendered.body, 'utf8')) } : {}),
        },
        body: head ? '' : rendered.body,
      },
    };
  };

  router.add('GET', '/sparql/dataset', (_params, ctx) => serveDataset(ctx, false));
  router.add('HEAD', '/sparql/dataset', (_params, ctx) => serveDataset(ctx, true));
  router.add('OPTIONS', '/sparql/dataset', () => ({
    status: 204,
    applied: engine.lsn,
    headers: {
      allow: 'GET, HEAD, OPTIONS',
      [SPARQL_PROTOCOL_ROUTE_HEADER]: SPARQL_PROTOCOL_ROUTE,
    },
  }));

  const serveGraphStore = (ctx: RequestContext, head: boolean): Reply => {
    const graph = resolveGraphStoreTarget(ctx.url);
    const rendered = renderGraphStoreGraph(
      engine.readOntologyGraph(ctx.tenant, graph),
      headerValue(ctx.headers.accept),
    );
    return {
      status: 200,
      applied: engine.lsn,
      barrier: 'READ_INDEX',
      raw: {
        status: 200,
        contentType: rendered.contentType,
        headers: {
          ...rendered.headers,
          'x-nova-applied': String(engine.lsn),
          ...(head ? { 'content-length': String(Buffer.byteLength(rendered.body, 'utf8')) } : {}),
        },
        body: head ? '' : rendered.body,
      },
    };
  };

  router.add('GET', '/sparql/graph', (_params, ctx) => serveGraphStore(ctx, false));
  router.add('HEAD', '/sparql/graph', (_params, ctx) => serveGraphStore(ctx, true));
  router.add('OPTIONS', '/sparql/graph', (_params, ctx) => {
    resolveGraphStoreTarget(ctx.url);
    return {
      status: 204,
      applied: engine.lsn,
      headers: {
        allow: 'GET, HEAD, POST, PUT, DELETE, PATCH, OPTIONS',
        [SPARQL_PROTOCOL_ROUTE_HEADER]: SPARQL_PROTOCOL_ROUTE,
      },
    };
  });

  for (const method of ['PUT', 'POST', 'DELETE', 'PATCH'] as const) {
    router.add(method, '/sparql/graph', (_params, ctx) => {
      const protocolRequest = {
        method,
        url: ctx.url,
        contentType: headerValue(ctx.headers['content-type']),
        body: ctx.body,
      };
      if (method === 'POST' && ctx.multipartParts !== undefined) {
        const parts = ctx.multipartParts;
        if (parts.length === 0) {
          return {
            status: 204,
            applied: engine.lsn,
            headers: { [SPARQL_PROTOCOL_ROUTE_HEADER]: SPARQL_PROTOCOL_ROUTE },
          };
        }
        const outcome = engine.editOntologyGraphs(
          ctx.tenant,
          parts.map((part) => ({
            graph: part.target,
            edit: { kind: 'merge' as const, triples: part.triples },
          })),
          idemContext(ctx),
        );
        return {
          status: 204,
          applied: outcome.applied,
          duplicate: outcome.duplicate,
          headers: { [SPARQL_PROTOCOL_ROUTE_HEADER]: SPARQL_PROTOCOL_ROUTE },
        };
      }
      const resolved = resolveGraphStoreWrite(protocolRequest);
      const edit: GraphStoreGraphEdit =
        resolved.mode === 'delete'
          ? { kind: 'delete' }
          : { kind: resolved.mode, triples: resolved.triples };
      const outcome = engine.editOntologyGraph(ctx.tenant, resolved.target, edit, idemContext(ctx));
      return {
        status: 204,
        applied: outcome.applied,
        duplicate: outcome.duplicate,
        headers: { [SPARQL_PROTOCOL_ROUTE_HEADER]: SPARQL_PROTOCOL_ROUTE },
      };
    });
  }

  router.add('GET', '/manifests', (_params, ctx) => {
    checkQueryKeys(ctx.url, VIEW_LIST_QUERY_KEYS);
    const page = engine.listManifests(
      parseLimitParam(ctx.url),
      ctx.url.searchParams.get('cursor') ?? undefined,
      ctx.tenant,
    );
    const headers: Record<string, string> = {};
    if (page.nextCursor !== null) {
      headers.link = `</manifests?cursor=${encodeURIComponent(page.nextCursor)}>; rel="next"`;
    }
    return {
      status: 200,
      results: { manifests: page.manifests, nextCursor: page.nextCursor },
      applied: engine.lsn,
      headers,
    };
  });

  router.add('GET', '/manifests/:id', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return { status: 200, results: { manifest: engine.getManifest(params.id!, ctx.tenant) }, applied: engine.lsn };
  });

  router.add('POST', '/tenants', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.createTenant(ctx.body, ctx.principal, idemContext(ctx));
    const tenantId = (outcome.results.tenant as { tenantId: string }).tenantId;
    return {
      ...tenancyReply(tenantId, ctx.principal, outcome, 201),
      headers: { location: `/tenants/${tenantId}` },
    };
  });

  router.add('GET', '/tenants', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return {
      status: 200,
      results: { tenants: engine.listTenants(ctx.principal) },
      applied: engine.lsn,
    };
  });

  router.add('GET', '/tenants/:tenant', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const tenant = engine.getTenant(params.tenant!, ctx.principal);
    return tenantRead(tenant.tenantId, ctx.principal, { tenant }, tenant.epoch);
  });

  router.add('PATCH', '/tenants/:tenant', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.patchTenant(params.tenant!, ctx.body, ctx.principal, idemContext(ctx));
    return tenancyReply(params.tenant!, ctx.principal, outcome);
  });

  router.add('PUT', '/tenants/:tenant/admins/:principal', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.bindTenantAdmin(
      params.tenant!,
      params.principal!,
      ctx.principal,
      idemContext(ctx),
    );
    return tenancyReply(params.tenant!, ctx.principal, outcome);
  });

  router.add('DELETE', '/tenants/:tenant/admins/:principal', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.unbindTenantAdmin(
      params.tenant!,
      params.principal!,
      ctx.principal,
      idemContext(ctx),
    );
    return tenancyReply(params.tenant!, ctx.principal, outcome);
  });

  router.add('GET', '/tenants/:tenant/roles', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const page = engine.listRoles(params.tenant!, ctx.principal);
    return tenantRead(params.tenant!, ctx.principal, { roles: page.roles }, page.epoch);
  });

  router.add('PUT', '/tenants/:tenant/roles/:roleId', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.putRole(
      params.tenant!,
      params.roleId!,
      ctx.body,
      ctx.principal,
      idemContext(ctx),
    );
    return tenancyReply(params.tenant!, ctx.principal, outcome);
  });

  router.add('GET', '/tenants/:tenant/roles/:roleId', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const page = engine.getRole(params.tenant!, params.roleId!, ctx.principal);
    return tenantRead(params.tenant!, ctx.principal, { role: page.role }, page.epoch);
  });

  router.add('DELETE', '/tenants/:tenant/roles/:roleId', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.deleteRole(
      params.tenant!,
      params.roleId!,
      ctx.principal,
      idemContext(ctx),
    );
    return tenancyReply(params.tenant!, ctx.principal, outcome);
  });

  router.add('PUT', '/tenants/:tenant/bindings/:principal/:roleId', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.putBinding(
      params.tenant!,
      params.principal!,
      params.roleId!,
      ctx.body,
      ctx.principal,
      idemContext(ctx),
    );
    return tenancyReply(params.tenant!, ctx.principal, outcome);
  });

  router.add('DELETE', '/tenants/:tenant/bindings/:principal/:roleId', (params, ctx) => {
    checkQueryKeys(ctx.url, BINDING_DELETE_QUERY_KEYS);
    const outcome = engine.deleteBinding(
      params.tenant!,
      params.principal!,
      params.roleId!,
      ctx.url.searchParams.get('bindingId') ?? undefined,
      ctx.principal,
      idemContext(ctx),
    );
    return tenancyReply(params.tenant!, ctx.principal, outcome);
  });

  router.add('GET', '/tenants/:tenant/quotas', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const page = engine.listQuotas(params.tenant!, ctx.principal);
    return tenantRead(params.tenant!, ctx.principal, { quotas: page.quotas }, page.epoch);
  });

  router.add('PUT', '/tenants/:tenant/quotas/:scope', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.putQuota(
      params.tenant!,
      params.scope!,
      ctx.body,
      ctx.principal,
      idemContext(ctx),
    );
    return tenancyReply(params.tenant!, ctx.principal, outcome);
  });

  router.add('GET', '/tenants/:tenant/audit', (params, ctx) => {
    checkQueryKeys(ctx.url, AUDIT_QUERY_KEYS);
    const page = engine.getAudit(
      params.tenant!,
      ctx.url.searchParams.get('writer') ?? undefined,
      ctx.principal,
    );
    return tenantRead(params.tenant!, ctx.principal, { writer: page.writer, entries: page.entries }, page.epoch);
  });

  router.add('POST', '/tenants/:tenant/support-grants', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.createSupportGrant(
      params.tenant!,
      ctx.body,
      ctx.principal,
      idemContext(ctx),
    );
    return tenancyReply(params.tenant!, ctx.principal, outcome);
  });

  router.add('DELETE', '/tenants/:tenant/support-grants/:grantId', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = engine.revokeSupportGrant(
      params.tenant!,
      params.grantId!,
      ctx.principal,
      idemContext(ctx),
    );
    return tenancyReply(params.tenant!, ctx.principal, outcome);
  });

  router.add('POST', '/jobs', (_params, ctx) => {
    const outcome = engine.createJob(ctx.body, ctx.tenant, idemContext(ctx));
    return jobAccepted(outcome.result.job, outcome.duplicate);
  });

  router.add('GET', '/jobs', (_params, ctx) => {
    checkQueryKeys(ctx.url, JOBS_QUERY_KEYS);
    const state = ctx.url.searchParams.get('state');
    const kind = ctx.url.searchParams.get('kind');
    const cursor = ctx.url.searchParams.get('cursor');
    const query: JobListQuery = {
      ...(state === null ? {} : { state }),
      ...(kind === null ? {} : { kind }),
      ...(cursor === null ? {} : { cursor }),
    };
    const limit = parseLimitParam(ctx.url);
    const list = engine.listJobs({ ...query, ...(limit === undefined ? {} : { limit }) }, ctx.tenant);
    const headers: Record<string, string> = {};
    if (list.nextCursor !== null) {
      const linkParams = new URLSearchParams(ctx.url.searchParams);
      linkParams.set('cursor', list.nextCursor);
      headers.link = `</jobs?${linkParams.toString()}>; rel="next"`;
    }
    return {
      status: 200,
      results: { jobs: list.jobs, nextCursor: list.nextCursor },
      applied: engine.lsn,
      headers,
    };
  });

  router.add('GET', '/jobs/:jobId', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return { status: 200, results: { job: engine.getJob(params.jobId!, ctx.tenant) }, applied: engine.lsn };
  });

  router.add('DELETE', '/jobs/:jobId', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return engine.cancelJob(params.jobId!, ctx.tenant);
  });

  router.add('POST', '/barriers', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    if (ctx.body === undefined) return readBarrier(undefined);
    const body = requireObjectBody(ctx.body);
    rejectUnknownKeys(body, ['consistencyLevel'], 'body');
    return readBarrier(body.consistencyLevel);
  });

  router.add('POST', '/transactions', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return transactionReply(engine.transact(ctx.body, idemContext(ctx), ctx.tenant));
  });

  router.add('GET', '/cluster', (_params, ctx) => {
    checkQueryKeys(ctx.url, CLUSTER_QUERY_KEYS);
    return {
      status: 200,
      results: { cluster: clusterSnapshot(parseClusterIncludes(ctx.url), ctx.tenant) },
      applied: engine.lsn,
    };
  });

  router.add('POST', '/cluster', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const body = requireObjectBody(ctx.body);
    const kind = body.kind;
    if (kind === 'READ_BARRIER') {
      rejectUnknownKeys(body, ['kind', 'consistencyLevel'], 'body');
      return readBarrier(body.consistencyLevel);
    }
    if (kind === 'CROSS_GROUP_TX') {
      const rest: Record<string, unknown> = { ...body };
      delete rest.kind;
      return transactionReply(engine.transact(rest, idemContext(ctx), ctx.tenant));
    }
    if (kind === 'SHUTDOWN') {
      rejectUnknownKeys(body, ['kind', 'drain'], 'body');
      if (body.drain !== undefined && typeof body.drain !== 'boolean') {
        throw new NovaError('E_VALIDATION_FAILED', 'drain must be a boolean');
      }
      return { status: 204, applied: engine.lsn, shutdown: true };
    }
    throw new NovaError('E_VALIDATION_FAILED', "kind must be 'READ_BARRIER', 'CROSS_GROUP_TX' or 'SHUTDOWN'");
  });

  router.add('DELETE', '/runtime', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    return { status: 204, applied: engine.lsn, shutdown: true };
  });

  router.add('GET', '/tables', (_params, ctx) => {
    checkQueryKeys(ctx.url, LIST_TABLES_QUERY_KEYS);
    const limit = parseLimitParam(ctx.url);
    const cursor = ctx.url.searchParams.get('cursor') ?? undefined;
    const list = engine.listTables(limit, cursor, ctx.tenant);
    const headers: Record<string, string> = {};
    if (list.nextCursor !== null) {
      headers.link = `</tables?cursor=${encodeURIComponent(list.nextCursor)}>; rel="next"`;
    }
    return {
      status: 200,
      results: { tables: list.tables, nextCursor: list.nextCursor },
      applied: engine.lsn,
      headers,
    };
  });

  router.add('GET', '/tables/:table', (params, ctx) => {
    checkQueryKeys(ctx.url, TABLE_QUERY_KEYS);
    const include = ctx.url.searchParams.get('include');
    if (include !== null && include !== 'all') {
      throw new NovaError('E_VALIDATION_FAILED', "include must be 'all'");
    }
    const definition = engine.getTable(params.table!, ctx.tenant);
    const view = tableView(definition);
    if (include === 'all') {
      view.diagnostics = engine.diagnostics(definition.name, ctx.tenant);
    }
    return { status: 200, results: { table: view }, applied: engine.lsn };
  });

  router.add('GET', '/tables/:table/diagnostics', (params, ctx) => ({
    status: 200,
    results: engine.diagnostics(params.table!, ctx.tenant),
    applied: engine.lsn,
  }));

  router.add('POST', '/tables/:table/items', (params, ctx) => {
    const body = requireObjectBody(ctx.body);
    const { mutations, conditions } = parseBatchBody(body);
    const outcome = engine.batchWrite(
      params.table!,
      { mutations, conditions },
      idemContext(ctx),
      ctx.tenant,
    );
    return {
      status: 200,
      results: {
        committed: outcome.result.committed,
        entriesAdded: outcome.result.entriesAdded,
      },
      applied: outcome.applied,
      duplicate: outcome.duplicate,
    };
  });

  router.add('GET', '/tables/:table/items', (params, ctx) => {
    checkQueryKeys(ctx.url, ITEMS_QUERY_KEYS);
    const order = ctx.url.searchParams.get('order');
    if (order !== null && order !== 'asc' && order !== 'desc') {
      throw new NovaError('E_VALIDATION_FAILED', "order must be 'asc' or 'desc'");
    }
    const query: ScanQuery = {
      ...(ctx.url.searchParams.get('partitionValue') === null
        ? {}
        : { partitionValue: ctx.url.searchParams.get('partitionValue')! }),
      ...(ctx.url.searchParams.get('sortFrom') === null
        ? {}
        : { sortFrom: ctx.url.searchParams.get('sortFrom')! }),
      ...(ctx.url.searchParams.get('sortTo') === null
        ? {}
        : { sortTo: ctx.url.searchParams.get('sortTo')! }),
      ...(order === null ? {} : { order }),
      ...(ctx.url.searchParams.get('cursor') === null
        ? {}
        : { cursor: ctx.url.searchParams.get('cursor')! }),
    };
    const limit = parseLimitParam(ctx.url);
    const scan = engine.scan(
      params.table!,
      { ...query, ...(limit === undefined ? {} : { limit }) },
      ctx.tenant,
    );
    const headers: Record<string, string> = {};
    if (scan.nextCursor !== null) {
      const linkParams = new URLSearchParams(ctx.url.searchParams);
      linkParams.set('cursor', scan.nextCursor);
      headers.link = `</tables/${params.table}/items?${linkParams.toString()}>; rel="next"`;
    }
    return {
      status: 200,
      results: { rows: scan.rows, nextCursor: scan.nextCursor },
      applied: scan.applied,
      headers,
    };
  });

  router.add('PUT', '/tables/:table/items/:key', (params, ctx) => {
    checkQueryKeys(ctx.url, ITEM_QUERY_KEYS);
    const table = engine.getTable(params.table!, ctx.tenant);
    const key = itemPathKey(table, params.key!, ctx.url);
    if (ctx.body === undefined) {
      throw new NovaError('E_VALIDATION_FAILED', 'value is required');
    }
    const ifMatch = parseIfMatch(ctx.headers['if-match']);
    const ifNoneMatch = parseIfNoneMatch(ctx.headers['if-none-match']);
    const idem = idemContext(ctx);
    const outcome = engine.putItem(params.table!, key, ctx.body as JsonValue, {
      ...(ifMatch === undefined ? {} : { ifMatch }),
      ifNoneMatch,
      ...(idem === undefined ? {} : { idem }),
      tenant: ctx.tenant,
    });
    return {
      status: 200,
      results: { item: outcome.result.item },
      applied: outcome.applied,
      duplicate: outcome.duplicate,
      headers: { etag: `"v${outcome.result.item.version}"` },
    };
  });

  router.add('GET', '/tables/:table/items/:key', (params, ctx) => {
    checkQueryKeys(ctx.url, ITEM_QUERY_KEYS);
    const table = engine.getTable(params.table!, ctx.tenant);
    const key = itemPathKey(table, params.key!, ctx.url);
    const item = engine.getItem(params.table!, key, ctx.tenant);
    if (item === null) {
      throw new NovaError('E_ITEM_NOT_FOUND', 'item does not exist');
    }
    return {
      status: 200,
      results: { item },
      applied: engine.lsn,
      headers: { etag: `"v${item.version}"` },
    };
  });

  router.add('PATCH', '/tables/:table/items/:key', (params, ctx) => {
    checkQueryKeys(ctx.url, ITEM_QUERY_KEYS);
    const table = engine.getTable(params.table!, ctx.tenant);
    const key = itemPathKey(table, params.key!, ctx.url);
    if (ctx.body === undefined) {
      throw new NovaError('E_VALIDATION_FAILED', 'patch body is required');
    }
    const ifMatch = parseIfMatch(ctx.headers['if-match']);
    const idem = idemContext(ctx);
    const outcome = engine.patchItem(params.table!, key, ctx.body, {
      ...(ifMatch === undefined ? {} : { ifMatch }),
      ...(idem === undefined ? {} : { idem }),
      tenant: ctx.tenant,
    });
    return {
      status: 200,
      results: { item: outcome.result.item },
      applied: outcome.applied,
      duplicate: outcome.duplicate,
      headers: { etag: `"v${outcome.result.item.version}"` },
    };
  });

  router.add('DELETE', '/tables/:table/items/:key', (params, ctx) => {
    checkQueryKeys(ctx.url, ITEM_QUERY_KEYS);
    const table = engine.getTable(params.table!, ctx.tenant);
    const key = itemPathKey(table, params.key!, ctx.url);
    const ifMatch = parseIfMatch(ctx.headers['if-match']);
    const idem = idemContext(ctx);
    const outcome = engine.deleteItem(params.table!, key, {
      ...(ifMatch === undefined ? {} : { ifMatch }),
      ...(idem === undefined ? {} : { idem }),
      tenant: ctx.tenant,
    });
    return { status: 204, applied: outcome.applied, duplicate: outcome.duplicate };
  });

  const extensionUpgradeOrThrow = (): ExtensionUpgradeSurface => {
    if (extensionUpgrades === null) {
      throw new NovaError(
        'E_UPGRADE_UNAVAILABLE',
        'extension upgrade control requires extensionUpgrades ports on this server',
      );
    }
    return extensionUpgrades;
  };

  const extensionOutcomeOrNotFound = <T>(outcome: T | null, slotId: string): T => {
    if (outcome === null) {
      throw new NovaError('E_NOT_FOUND', `extension slot ${slotId} is not configured or leased`, {
        slotId,
      });
    }
    return outcome;
  };

  router.add('POST', '/control/extensions/:slotId/upgrade', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const slotId = params.slotId!;
    const outcome = extensionOutcomeOrNotFound(
      await extensionUpgradeOrThrow().upgrade(slotId, ctx.body),
      slotId,
    );
    return { status: 200, results: { extension: outcome }, applied: engine.lsn };
  });

  router.add('POST', '/control/extensions/:slotId/rollback', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const slotId = params.slotId!;
    const outcome = extensionOutcomeOrNotFound(
      await extensionUpgradeOrThrow().rollback(slotId),
      slotId,
    );
    return { status: 200, results: { extension: outcome }, applied: engine.lsn };
  });

  router.add('POST', '/control/extensions/:slotId/retire', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const slotId = params.slotId!;
    const outcome = extensionOutcomeOrNotFound(
      extensionUpgradeOrThrow().retire(slotId),
      slotId,
    );
    return { status: 200, results: { extension: outcome }, applied: engine.lsn };
  });

  router.add('GET', '/control/extensions/:slotId/audit', (params, ctx) => {
    checkQueryKeys(ctx.url, EXTENSION_AUDIT_QUERY_KEYS);
    const slotId = params.slotId!;
    const surface = extensionUpgradeOrThrow();
    const limit = parseExtensionAuditLimit(ctx.url);
    const before = parseExtensionAuditCursor(ctx.url, 'before');
    const after = parseExtensionAuditCursor(ctx.url, 'after');
    if (before !== undefined && after !== undefined && after >= before) {
      throw new NovaError('E_VALIDATION_FAILED', 'after must be less than before');
    }
    const page = surface.auditPage(slotId, {
      limit,
      ...(before === undefined ? {} : { before }),
      ...(after === undefined ? {} : { after }),
    });
    const audit = { slotId: page.slotId!, total: page.total, entries: page.entries };
    return {
      status: 200,
      results: {
        audit,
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
      applied: engine.lsn,
    };
  });

  router.add('GET', '/control/extensions/:slotId/lease', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const slotId = params.slotId!;
    const lease = extensionUpgradeOrThrow().lease(slotId);
    return { status: 200, results: { lease }, applied: engine.lsn };
  });

  const releaseSurface = (): ExtensionUpgradeSurface => {
    const surface = extensionUpgradeOrThrow();
    if (surface.releases() === null) {
      throw new NovaError('E_NOT_FOUND', 'extension release manifest is not configured');
    }
    return surface;
  };

  router.add('GET', '/control/extensions/releases', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const releases = releaseSurface().releases();
    return { status: 200, results: { releases }, applied: engine.lsn };
  });

  router.add('POST', '/control/extensions/releases/refresh', async (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const surface = releaseSurface();
    const body = parseExtensionReleaseRefreshBody(ctx.body);
    const release = await surface.refreshReleases(body.force);
    return { status: 200, results: { release, releases: surface.releases() }, applied: engine.lsn };
  });

  router.add('POST', '/control/extensions/releases/start', async (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const surface = releaseSurface();
    const release = await surface.startReleases();
    return { status: 200, results: { release, releases: surface.releases() }, applied: engine.lsn };
  });

  router.add('POST', '/control/extensions/releases/stop', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const surface = releaseSurface();
    surface.stopReleases();
    return { status: 200, results: { releases: surface.releases() }, applied: engine.lsn };
  });

  router.add('GET', '/control/extensions/releases/freeze-windows', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const freezeWindows = releaseSurface().managedReleaseFreezeWindows();
    return { status: 200, results: { freezeWindows }, applied: engine.lsn };
  });

  router.add('GET', '/control/extensions/releases/freeze-windows/archive', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const archive = releaseSurface().archivedReleaseFreezeWindows();
    return { status: 200, results: { archive }, applied: engine.lsn };
  });

  router.add('GET', '/control/extensions/releases/policy', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const policy = releaseSurface().releasePolicy();
    return { status: 200, results: { policy }, applied: engine.lsn };
  });

  router.add('POST', '/control/extensions/releases/freeze-windows', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const surface = releaseSurface();
    const freezeWindow = surface.createReleaseFreezeWindow(ctx.body);
    return {
      status: 200,
      results: { freezeWindow, releases: surface.releases() },
      applied: engine.lsn,
    };
  });

  router.add(
    'PATCH',
    '/control/extensions/releases/freeze-windows/:windowId',
    (params, ctx) => {
      checkQueryKeys(ctx.url, NO_QUERY_KEYS);
      const surface = releaseSurface();
      const freezeWindow = surface.setReleaseFreezeWindowEnabled(params.windowId!, ctx.body);
      return {
        status: 200,
        results: { freezeWindow, releases: surface.releases() },
        applied: engine.lsn,
      };
    },
  );

  router.add(
    'DELETE',
    '/control/extensions/releases/freeze-windows/:windowId',
    (params, ctx) => {
      checkQueryKeys(ctx.url, FREEZE_WINDOW_ARCHIVE_QUERY_KEYS);
      const surface = releaseSurface();
      const archivedBy = ctx.url.searchParams.get('archivedBy');
      const reason = ctx.url.searchParams.get('reason');
      const freezeWindow = surface.deleteReleaseFreezeWindow(params.windowId!, {
        ...(archivedBy === null ? {} : { archivedBy }),
        ...(reason === null ? {} : { reason }),
      });
      return {
        status: 200,
        results: { freezeWindow, releases: surface.releases() },
        applied: engine.lsn,
      };
    },
  );

  router.add('GET', '/control/extensions/releases/signing-keys', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const signingKeys = releaseSurface().releaseSigningKeys();
    return { status: 200, results: { signingKeys }, applied: engine.lsn };
  });

  router.add('POST', '/control/extensions/releases/signing-keys/revoke', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const surface = releaseSurface();
    const revocation = surface.revokeReleaseSigningKey(ctx.body);
    return {
      status: 200,
      results: { revocation, releases: surface.releases() },
      applied: engine.lsn,
    };
  });

  router.add('GET', '/control/extensions/releases/approvals', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const releases = releaseSurface().releases()!;
    const approvals = releases.gate === null ? [] : releases.gate.approvals;
    return { status: 200, results: { approvals }, applied: engine.lsn };
  });

  router.add('GET', '/control/extensions/releases/quorum', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const quorum = releaseSurface().releaseQuorum();
    return { status: 200, results: { quorum }, applied: engine.lsn };
  });

  router.add('POST', '/control/extensions/releases/quorum/proposals', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const surface = releaseSurface();
    const proposal = surface.proposeReleaseGateDecision(ctx.body);
    return {
      status: 200,
      results: { proposal, quorum: surface.releaseQuorum() },
      applied: engine.lsn,
    };
  });

  router.add(
    'POST',
    '/control/extensions/releases/quorum/proposals/:proposalId/vote',
    async (params, ctx) => {
      checkQueryKeys(ctx.url, NO_QUERY_KEYS);
      const surface = releaseSurface();
      const outcome = await surface.voteReleaseGateDecision(params.proposalId!, ctx.body);
      return {
        status: 200,
        results: {
          proposal: outcome.proposal,
          approval: outcome.approval,
          outcome: outcome.outcome,
          releases: surface.releases(),
          quorum: surface.releaseQuorum(),
        },
        applied: engine.lsn,
      };
    },
  );

  router.add(
    'POST',
    '/control/extensions/releases/approvals/:approvalId/approve',
    async (params, ctx) => {
      checkQueryKeys(ctx.url, NO_QUERY_KEYS);
      const surface = releaseSurface();
      const approval = await surface.approveReleaseGate(params.approvalId!, ctx.body);
      return { status: 200, results: { approval, releases: surface.releases() }, applied: engine.lsn };
    },
  );

  router.add(
    'POST',
    '/control/extensions/releases/approvals/:approvalId/reject',
    (params, ctx) => {
      checkQueryKeys(ctx.url, NO_QUERY_KEYS);
      const surface = releaseSurface();
      const approval = surface.rejectReleaseGate(params.approvalId!, ctx.body);
      return { status: 200, results: { approval, releases: surface.releases() }, applied: engine.lsn };
    },
  );

  router.add(
    'POST',
    '/control/extensions/releases/approvals/:approvalId/callback',
    async (params, ctx) => {
      checkQueryKeys(ctx.url, NO_QUERY_KEYS);
      const surface = releaseSurface();
      const rawToken = ctx.headers['x-novadb-callback-token'];
      const token = typeof rawToken === 'string' ? rawToken : null;
      const outcome = await surface.callbackReleaseGate(params.approvalId!, ctx.body, token);
      return {
        status: 200,
        results: {
          approval: outcome.approval,
          receipt: outcome.receipt,
          replayed: outcome.replayed,
          releases: surface.releases(),
        },
        applied: engine.lsn,
      };
    },
  );

  router.add(
    'POST',
    '/control/extensions/releases/approvals/:approvalId/dead-letters/replay',
    async (params, ctx) => {
      checkQueryKeys(ctx.url, NO_QUERY_KEYS);
      const surface = releaseSurface();
      const outcome = await surface.replayReleaseGateDeadLetter(
        params.approvalId!,
        ctx.body,
      );
      return {
        status: 200,
        results: {
          approval: outcome.approval,
          delivered: outcome.delivered,
          releases: surface.releases(),
        },
        applied: engine.lsn,
      };
    },
  );

  const lifecycleOrThrow = (): ExtensionLifecycleSurface => {
    if (extensionLifecycle === null) {
      throw new NovaError(
        'E_EXTENSION_LIFECYCLE_UNAVAILABLE',
        'extension lifecycle control requires extensionLifecycle settings on this server',
      );
    }
    return extensionLifecycle;
  };

  const lifecycleSnapshotOrNotFound = (
    surface: ExtensionLifecycleSurface,
    slotId: string,
  ): ExtensionLifecycleSnapshot => {
    const snapshot = surface.snapshot(slotId);
    if (snapshot === null) {
      throw new NovaError('E_NOT_FOUND', `extension slot ${slotId} has no lifecycle record`, {
        slotId,
      });
    }
    return snapshot;
  };

  const lifecycleReply = (
    outcome: ExtensionLifecycleOutcome<unknown>,
    field: 'snapshot' | 'rollout',
  ) => {
    if (outcome.status === 'pending') {
      return { status: 202, results: { approval: outcome.approval }, applied: engine.lsn };
    }
    return { status: 200, results: { [field]: outcome.value }, applied: engine.lsn };
  };

  router.add('GET', '/control/extensions/lifecycle', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const lifecycle = lifecycleOrThrow().status();
    return { status: 200, results: { lifecycle }, applied: engine.lsn };
  });

  router.add('GET', '/control/extensions/lifecycle/events', (_params, ctx) => {
    checkQueryKeys(ctx.url, EXTENSION_LIFECYCLE_QUERY_KEYS);
    const events = lifecycleOrThrow().events(parseExtensionLifecycleEventLimit(ctx.url));
    return { status: 200, results: { events }, applied: engine.lsn };
  });

  router.add('GET', '/control/extensions/lifecycle/replay', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const replay = lifecycleOrThrow().lastReplay();
    return { status: 200, results: { replay }, applied: engine.lsn };
  });

  router.add('GET', '/control/extensions/lifecycle/approvals', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const approvals = lifecycleOrThrow().approvals();
    return { status: 200, results: { approvals }, applied: engine.lsn };
  });

  router.add('POST', '/control/extensions/lifecycle/approvals/sweep', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const sweep = lifecycleOrThrow().sweepExpiredApprovals();
    return { status: 200, results: sweep, applied: engine.lsn };
  });

  router.add('GET', '/control/extensions/lifecycle/approvals/metrics', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const metrics = lifecycleOrThrow().approvalMetrics();
    return { status: 200, results: { metrics }, applied: engine.lsn };
  });

  router.add('POST', '/control/extensions/lifecycle/approvals/alarms', async (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const delivered = await lifecycleOrThrow().deliverApprovalAlarms();
    return { status: 200, results: { delivered }, applied: engine.lsn };
  });

  router.add('GET', '/control/extensions/lifecycle/approvals/alarms/outbox', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outbox = lifecycleOrThrow().approvalAlarmOutbox();
    return { status: 200, results: outbox, applied: engine.lsn };
  });

  router.add('GET', '/control/extensions/lifecycle/approvals/alarms/quiet', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const quiet = lifecycleOrThrow().approvalAlarmQuiet();
    return { status: 200, results: quiet, applied: engine.lsn };
  });

  router.add(
    'GET',
    '/control/extensions/lifecycle/approvals/alarms/activity/export',
    (_params, ctx) => {
      checkQueryKeys(ctx.url, APPROVAL_ALARM_ACTIVITY_EXPORT_QUERY_KEYS);
      const query = parseExtensionApprovalAlarmActivityExportQuery(ctx.url);
      const { format, ...filter } = query;
      const page = lifecycleOrThrow().approvalAlarmActivityPage(filter);
      const body = renderExtensionApprovalAlarmActivityExport(page.activity, format);
      return {
        status: 200,
        applied: engine.lsn,
        results: null,
        raw: {
          status: 200,
          contentType:
            format === 'csv'
              ? 'text/csv; charset=utf-8'
              : 'application/x-ndjson; charset=utf-8',
          headers: {
            'content-disposition': `attachment; filename="extension-alarm-activity.${format}"`,
            'x-nova-applied': String(engine.lsn),
          },
          body,
        },
      };
    },
  );

  router.add('GET', '/control/extensions/lifecycle/approvals/alarms/activity', (_params, ctx) => {
    checkQueryKeys(ctx.url, APPROVAL_ALARM_ACTIVITY_QUERY_KEYS);
    const query = parseExtensionApprovalAlarmActivityQuery(ctx.url);
    const page = lifecycleOrThrow().approvalAlarmActivityPage(query);
    return { status: 200, results: page, applied: engine.lsn };
  });

  router.add('GET', '/control/extensions/lifecycle/approvals/alarms/stream', (_params, ctx) => {
    checkQueryKeys(ctx.url, EXTENSION_APPROVAL_ALARM_STREAM_QUERY_KEYS);
    const surface = lifecycleOrThrow();
    const stream = surface.approvalAlarmStream();
    stream.syncFromJournal();
    const lastEventId = headerValue(ctx.headers['last-event-id']);
    const subscriberName = ctx.url.searchParams.get('subscriber');
    const tenant = ctx.url.searchParams.get('tenant');
    const epoch = parseExtensionAlarmSubscriberEpoch(ctx.url);
    if ((tenant === null) !== (subscriberName === null)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'tenant and subscriber must be provided together',
      );
    }
    if (epoch !== undefined && tenant === null) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        'epoch binds a consumption lease and requires tenant and subscriber',
      );
    }
    let streamOptions = parseExtensionApprovalAlarmStreamOptions(
      ctx.url,
      lastEventId,
      stream,
    );
    if (tenant !== null && subscriberName !== null) {
      const subscriber = surface.approvalAlarmSubscriber(tenant, subscriberName);
      if (subscriber === null) {
        throw new NovaError(
          'E_NOT_FOUND',
          `extension alarm subscriber ${tenant}/${subscriberName} is not known`,
          { tenant, subscriber: subscriberName },
        );
      }
      const resumeFrom = lastEventId === undefined ? subscriber.cursor : streamOptions.resumeFrom;
      if (resumeFrom > stream.latestSeq) {
        throw new NovaError(
          'E_RESUME_UNAVAILABLE',
          `subscriber cursor ${resumeFrom} is ahead of the alarm stream`,
          { tenant, subscriber: subscriberName, cursor: resumeFrom, latestSeq: stream.latestSeq },
        );
      }
      let committed = subscriber.cursor;
      streamOptions = Object.freeze({
        ...streamOptions,
        resumeFrom,
        ...(subscriber.types === null ? {} : { types: subscriber.types }),
        onDeliver: (event: ExtensionApprovalAlarmEvent) => {
          if (event.seq <= committed) return;
          surface.ackApprovalAlarmSubscriber(
            tenant,
            subscriberName,
            epoch === undefined ? { cursor: event.seq } : { cursor: event.seq, epoch },
          );
          committed = event.seq;
        },
      });
    }
    return {
      status: 200,
      applied: engine.lsn,
      stream: (res) => {
        pipeExtensionApprovalAlarmStream(stream, streamOptions, res);
        return Promise.resolve();
      },
    };
  });

  router.add('GET', '/control/extensions/lifecycle/approvals/alarms/subscribers', (_params, ctx) => {
    checkQueryKeys(ctx.url, EXTENSION_ALARM_SUBSCRIBER_LIST_QUERY_KEYS);
    const tenant = ctx.url.searchParams.get('tenant') ?? undefined;
    const subscribers = lifecycleOrThrow().approvalAlarmSubscribers(tenant);
    return { status: 200, results: { subscribers }, applied: engine.lsn };
  });

  router.add(
    'PUT',
    '/control/extensions/lifecycle/approvals/alarms/subscribers/:tenant/:name',
    (params, ctx) => {
      checkQueryKeys(ctx.url, NO_QUERY_KEYS);
      const subscriber = lifecycleOrThrow().declareApprovalAlarmSubscriber(
        params.tenant!,
        params.name!,
        ctx.body,
      );
      return { status: 200, results: { subscriber }, applied: engine.lsn };
    },
  );

  router.add(
    'DELETE',
    '/control/extensions/lifecycle/approvals/alarms/subscribers/:tenant/:name',
    (params, ctx) => {
      checkQueryKeys(ctx.url, NO_QUERY_KEYS);
      const removed = lifecycleOrThrow().removeApprovalAlarmSubscriber(
        params.tenant!,
        params.name!,
      );
      return { status: 200, results: removed, applied: engine.lsn };
    },
  );

  router.add(
    'GET',
    '/control/extensions/lifecycle/approvals/alarms/subscribers/:tenant/:name/events',
    (params, ctx) => {
      checkQueryKeys(ctx.url, EXTENSION_ALARM_SUBSCRIBER_EVENTS_QUERY_KEYS);
      const limit = parseExtensionAlarmSubscriberLimit(ctx.url);
      const page = lifecycleOrThrow().readApprovalAlarmSubscriber(
        params.tenant!,
        params.name!,
        limit,
      );
      return { status: 200, results: page, applied: engine.lsn };
    },
  );

  router.add(
    'POST',
    '/control/extensions/lifecycle/approvals/alarms/subscribers/:tenant/:name/ack',
    (params, ctx) => {
      checkQueryKeys(ctx.url, NO_QUERY_KEYS);
      const subscriber = lifecycleOrThrow().ackApprovalAlarmSubscriber(
        params.tenant!,
        params.name!,
        ctx.body,
      );
      return { status: 200, results: { subscriber }, applied: engine.lsn };
    },
  );

  router.add(
    'POST',
    '/control/extensions/lifecycle/approvals/alarms/subscribers/:tenant/:name/lease',
    (params, ctx) => {
      checkQueryKeys(ctx.url, NO_QUERY_KEYS);
      const claim = lifecycleOrThrow().claimApprovalAlarmSubscriberLease(
        params.tenant!,
        params.name!,
        ctx.body,
      );
      return {
        status: 200,
        results: { subscriber: claim.subscriber, lease: claim.lease },
        applied: engine.lsn,
      };
    },
  );

  router.add(
    'DELETE',
    '/control/extensions/lifecycle/approvals/alarms/subscribers/:tenant/:name/lease',
    (params, ctx) => {
      checkQueryKeys(ctx.url, EXTENSION_ALARM_SUBSCRIBER_LEASE_QUERY_KEYS);
      const owner = parseExtensionAlarmSubscriberLeaseOwner(ctx.url);
      const subscriber = lifecycleOrThrow().releaseApprovalAlarmSubscriberLease(
        params.tenant!,
        params.name!,
        owner,
      );
      return { status: 200, results: { subscriber }, applied: engine.lsn };
    },
  );

  router.add(
    'GET',
    '/control/extensions/lifecycle/approvals/alarms/subscriber-quotas/:tenant',
    (params, ctx) => {
      checkQueryKeys(ctx.url, NO_QUERY_KEYS);
      const quota = lifecycleOrThrow().approvalAlarmSubscriberQuota(params.tenant!);
      return { status: 200, results: quota, applied: engine.lsn };
    },
  );

  router.add(
    'PUT',
    '/control/extensions/lifecycle/approvals/alarms/subscriber-quotas/:tenant',
    (params, ctx) => {
      checkQueryKeys(ctx.url, NO_QUERY_KEYS);
      const quota = lifecycleOrThrow().setApprovalAlarmSubscriberQuota(
        params.tenant!,
        ctx.body,
      );
      return { status: 200, results: quota, applied: engine.lsn };
    },
  );

  router.add(
    'DELETE',
    '/control/extensions/lifecycle/approvals/alarms/subscriber-quotas/:tenant',
    (params, ctx) => {
      checkQueryKeys(ctx.url, NO_QUERY_KEYS);
      const quota = lifecycleOrThrow().clearApprovalAlarmSubscriberQuota(params.tenant!);
      return { status: 200, results: quota, applied: engine.lsn };
    },
  );

  router.add('GET', '/control/extensions/lifecycle/approvals/alarms/replay', (_params, ctx) => {
    checkQueryKeys(ctx.url, EXTENSION_APPROVAL_ALARM_REPLAY_QUERY_KEYS);
    const surface = lifecycleOrThrow();
    const query = parseExtensionApprovalAlarmReplayQuery(ctx.url);
    const stream = surface.approvalAlarmStream();
    stream.syncFromJournal();
    const page = replayExtensionApprovalAlarmPage(stream, query);
    return { status: 200, results: page, applied: engine.lsn };
  });

  router.add(
    'GET',
    '/control/extensions/lifecycle/approvals/alarms/replication',
    (_params, ctx) => {
      checkQueryKeys(ctx.url, NO_QUERY_KEYS);
      const status = lifecycleOrThrow().approvalAlarmFederationStatus();
      return { status: 200, results: status, applied: engine.lsn };
    },
  );

  router.add('GET', '/control/extensions/lifecycle/approvals/alarms/archive', (_params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const status = lifecycleOrThrow().approvalAlarmArchiveStatus();
    return { status: 200, results: status, applied: engine.lsn };
  });

  router.add(
    'GET',
    '/control/extensions/lifecycle/approvals/alarms/archive/events',
    (_params, ctx) => {
      checkQueryKeys(ctx.url, EXTENSION_ALARM_ARCHIVE_QUERY_KEYS);
      const query = parseExtensionApprovalAlarmArchiveQuery(ctx.url);
      const page = lifecycleOrThrow().approvalAlarmArchivePage(query);
      return { status: 200, results: page, applied: engine.lsn };
    },
  );

  router.add(
    'POST',
    '/control/extensions/lifecycle/approvals/alarms/archive/run',
    (_params, ctx) => {
      checkQueryKeys(ctx.url, NO_QUERY_KEYS);
      const maintainer = lifecycleOrThrow().approvalAlarmMaintainer();
      if (maintainer === null) {
        throw new NovaError(
          'E_EXTENSION_LIFECYCLE_UNAVAILABLE',
          'extension alarm archive is not configured',
        );
      }
      const report = maintainer.runOnce();
      return { status: 200, results: { report }, applied: engine.lsn };
    },
  );

  router.add(
    'POST',
    '/control/extensions/lifecycle/approvals/alarms/archive/rehydrate',
    (_params, ctx) => {
      checkQueryKeys(ctx.url, EXTENSION_ALARM_ARCHIVE_QUERY_KEYS);
      const query = parseExtensionApprovalAlarmArchiveQuery(ctx.url);
      const result = lifecycleOrThrow().rehydrateApprovalAlarmArchive(query);
      return { status: 200, results: result, applied: engine.lsn };
    },
  );

  router.add('GET', '/control/extensions/lifecycle/approvals/alarms/export', (_params, ctx) => {
    checkQueryKeys(ctx.url, EXTENSION_APPROVAL_ALARM_EXPORT_QUERY_KEYS);
    const surface = lifecycleOrThrow();
    const query = parseExtensionApprovalAlarmExportQuery(ctx.url);
    const stream = surface.approvalAlarmStream();
    stream.syncFromJournal();
    const body = exportExtensionApprovalAlarmEvents(stream, query);
    return {
      status: 200,
      applied: engine.lsn,
      raw: {
        status: 200,
        contentType:
          query.format === 'csv'
            ? 'text/csv; charset=utf-8'
            : 'application/x-ndjson; charset=utf-8',
        headers: {
          'content-disposition': `attachment; filename="extension-approval-alarms.${query.format}"`,
          'x-nova-applied': String(engine.lsn),
        },
        body,
      },
    };
  });

  router.add('GET', '/control/extensions/lifecycle/approvals/:approvalId', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const approvalId = params.approvalId!;
    const approval = lifecycleOrThrow().approval(approvalId);
    if (approval === null) {
      throw new NovaError('E_NOT_FOUND', `extension approval ${approvalId} is not known`, {
        approvalId,
      });
    }
    return { status: 200, results: { approval }, applied: engine.lsn };
  });

  router.add(
    'POST',
    '/control/extensions/lifecycle/approvals/:approvalId/approve',
    async (params, ctx) => {
      checkQueryKeys(ctx.url, NO_QUERY_KEYS);
      const resolution = await lifecycleOrThrow().approve(params.approvalId!, ctx.body, ctx.principal);
      return { status: 200, results: resolution, applied: engine.lsn };
    },
  );

  router.add('POST', '/control/extensions/lifecycle/approvals/:approvalId/reject', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const approval = lifecycleOrThrow().reject(params.approvalId!, ctx.body, ctx.principal);
    return { status: 200, results: { approval }, applied: engine.lsn };
  });

  router.add(
    'POST',
    '/control/extensions/lifecycle/approvals/:approvalId/remind',
    async (params, ctx) => {
      checkQueryKeys(ctx.url, NO_QUERY_KEYS);
      const approval = await lifecycleOrThrow().remindApproval(params.approvalId!);
      return { status: 200, results: { approval }, applied: engine.lsn };
    },
  );

  router.add(
    'POST',
    '/control/extensions/lifecycle/approvals/:approvalId/escalate',
    async (params, ctx) => {
      checkQueryKeys(ctx.url, NO_QUERY_KEYS);
      const approval = await lifecycleOrThrow().escalateApproval(params.approvalId!);
      return { status: 200, results: { approval }, applied: engine.lsn };
    },
  );

  router.add(
    'POST',
    '/control/extensions/lifecycle/approvals/:approvalId/alarms/ack',
    (params, ctx) => {
      checkQueryKeys(ctx.url, NO_QUERY_KEYS);
      const input = parseExtensionApprovalAlarmAckBody(ctx.body);
      const approval = lifecycleOrThrow().acknowledgeApprovalAlarm(
        params.approvalId!,
        input.kind,
        input.deadlineAt,
        input.acknowledgedBy ?? ctx.principal,
      );
      return { status: 200, results: { approval }, applied: engine.lsn };
    },
  );

  router.add(
    'POST',
    '/control/extensions/lifecycle/approvals/:approvalId/alarms/snooze',
    (params, ctx) => {
      checkQueryKeys(ctx.url, NO_QUERY_KEYS);
      const input = parseExtensionApprovalAlarmSnoozeBody(ctx.body);
      const approval = lifecycleOrThrow().snoozeApprovalAlarm(
        params.approvalId!,
        input.kind,
        input.deadlineAt,
        input.snoozeMs,
        input.snoozedBy ?? ctx.principal,
      );
      return { status: 200, results: { approval }, applied: engine.lsn };
    },
  );

  router.add('GET', '/control/extensions/lifecycle/:slotId/snapshot', (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const slotId = params.slotId!;
    const surface = lifecycleOrThrow();
    const snapshot = lifecycleSnapshotOrNotFound(surface, slotId);
    return { status: 200, results: { snapshot }, applied: engine.lsn };
  });

  router.add('POST', '/control/extensions/lifecycle/:slotId/install', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = await lifecycleOrThrow().install(params.slotId!, ctx.body, ctx.principal);
    return lifecycleReply(outcome, 'snapshot');
  });

  router.add('POST', '/control/extensions/lifecycle/:slotId/load', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = await lifecycleOrThrow().load(params.slotId!, ctx.body, ctx.principal);
    return lifecycleReply(outcome, 'snapshot');
  });

  router.add('POST', '/control/extensions/lifecycle/:slotId/start', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = await lifecycleOrThrow().start(params.slotId!, ctx.body, ctx.principal);
    return lifecycleReply(outcome, 'snapshot');
  });

  router.add('POST', '/control/extensions/lifecycle/:slotId/stop', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = await lifecycleOrThrow().stop(params.slotId!, ctx.body, ctx.principal);
    return lifecycleReply(outcome, 'snapshot');
  });

  router.add('POST', '/control/extensions/lifecycle/:slotId/unload', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = await lifecycleOrThrow().unload(params.slotId!, ctx.body, ctx.principal);
    return lifecycleReply(outcome, 'snapshot');
  });

  router.add('POST', '/control/extensions/lifecycle/:slotId/restart', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = await lifecycleOrThrow().restart(params.slotId!, ctx.body, ctx.principal);
    return lifecycleReply(outcome, 'snapshot');
  });

  router.add('POST', '/control/extensions/lifecycle/:slotId/uninstall', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = await lifecycleOrThrow().uninstall(params.slotId!, ctx.body, ctx.principal);
    return lifecycleReply(outcome, 'snapshot');
  });

  router.add('POST', '/control/extensions/lifecycle/:slotId/rolling-update', async (params, ctx) => {
    checkQueryKeys(ctx.url, NO_QUERY_KEYS);
    const outcome = await lifecycleOrThrow().rollingUpdate(params.slotId!, ctx.body, ctx.principal);
    return lifecycleReply(outcome, 'rollout');
  });

  const requestAbortSignal = (res: ServerResponse): AbortSignal => {
    const controller = new AbortController();
    res.once('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    return controller.signal;
  };

  const server = createServer((req, res) => {
    void handle(req, res);
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let releaseTenant: (() => void) | null = null;
    let openAiFacade = false;
    let sparqlRoute = false;
    const method = req.method as string;
    const startedAt = process.hrtime.bigint();
    let routeLabel = 'no-match';
    const signal = requestAbortSignal(res);
    try {
      const url = new URL(req.url as string, 'http://localhost');
      openAiFacade = aiGateway !== null && aiGateway.isOpenAiPath(url.pathname);
      let pathname = url.pathname;
      if (aiGateway !== null) pathname = aiGateway.normalizePath(pathname);
      sparqlRoute = isSparqlProtocolPath(pathname);
      const assetLoader = staticAssets.get(url.pathname);
      if (assetLoader !== undefined) {
        routeLabel = 'static';
        if (method !== 'GET') {
          throw new NovaError('E_METHOD_NOT_ALLOWED', `${method} is not allowed on ${url.pathname}`, {
            allowed: ['GET'],
          });
        }
        const asset = assetLoader();
        if (asset === null) throw new NovaError('E_NOT_FOUND', `no route for ${url.pathname}`);
        const body = Buffer.from(asset.body, 'utf8');
        res.writeHead(200, {
          'content-type': asset.contentType,
          'content-length': String(body.length),
          ...asset.headers,
        });
        res.end(body);
        return;
      }
      const principal = resolvePrincipal(config, req.headers);
      const tenant = parseTenant(headerValue(req.headers['x-nova-tenant']));
      consumeRate(tenant, principal);
      const operation =
        dataPlaneOperation(
          method,
          pathname,
          config.ontology.projection.enabled,
          headerValue(req.headers['content-type']),
        ) ??
        (aiGateway === null ? null : aiGateway.dataPlaneOperation(method, pathname)) ??
        (workbenchGateway === null ? null : workbenchGateway.dataPlaneOperation(method, pathname)) ??
      (monitorGateway === null ? null : monitorGateway.dataPlaneOperation(pathname));
      if (operation !== null) {
        engine.authorizeDataPlane(tenant, principal, operation);
        releaseTenant = engine.enterTenant(tenant);
      }
      const keyHeader = headerValue(req.headers['idempotency-key']);
      const contentTypeHeader = headerValue(req.headers['content-type']);
      let body: unknown;
      let bodyDigest: string | undefined;
      let multipartParts: readonly ResolvedGraphStorePart[] | undefined;
      if (
        pathname === '/sparql/graph' &&
        isGraphStoreMultipart({ method, url, contentType: contentTypeHeader, body: undefined })
      ) {
        const multipart = await readGraphStoreMultipart(
          req,
          url,
          contentTypeHeader,
          config.limits.maxBodyBytes,
        );
        multipartParts = multipart.parts;
        bodyDigest = multipart.digest;
      } else if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        body = await readBody(
          req,
          config.limits.maxBodyBytes,
          pathname === '/ingestion/prometheus/remote-write',
        );
      }
      if (
        pathname === '/sparql' &&
        method === 'POST' &&
        sparqlProtocolOperation({
          method,
          url,
          contentType: headerValue(req.headers['content-type']),
          body,
        }) === 'update'
      ) {
        engine.authorizeDataPlane(tenant, principal, 'novadb.table:write');
      }
      const ctx: RequestContext = {
        method,
        pathname,
        url,
        headers: req.headers,
        tenant,
        principal,
        body,
        ...(bodyDigest === undefined ? {} : { bodyDigest }),
        ...(multipartParts === undefined ? {} : { multipartParts }),
        idempotencyKey: keyHeader,
        remoteAddress: req.socket.remoteAddress,
        secure: (req.socket as { readonly encrypted?: boolean }).encrypted === true,
        signal,
      };
      const matched = router.match(method, pathname);
      if (matched === null) {
        throw new NovaError('E_NOT_FOUND', `no route for ${url.pathname}`);
      }
      if ('allowed' in matched) {
        throw new NovaError('E_METHOD_NOT_ALLOWED', `${method} is not allowed on ${url.pathname}`, {
          allowed: matched.allowed,
        });
      }
      routeLabel = matched.route;
      const reply = await matched.handler(matched.params, ctx);
      if (reply.shutdown === true) {
        res.once('finish', () => {
          setImmediate(() => {
            void closeOnce();
          });
        });
      }
      if (reply.stream !== undefined) {
        await reply.stream(res);
      } else {
        writeEnvelope(res, reply, capabilities);
      }
    } catch (error) {
      const failure = error instanceof NovaError ? error : new NovaError('E_INTERNAL');
      if (openAiFacade && aiGateway !== null) writeOpenAiError(res, aiGateway.formatError(failure));
      else {
        writeProblem(
          res,
          failure,
          sparqlRoute ? { [SPARQL_PROTOCOL_ROUTE_HEADER]: SPARQL_PROTOCOL_ROUTE } : {},
        );
      }
    } finally {
      if (releaseTenant !== null) releaseTenant();
      if (routeLabel !== 'GET /metrics') {
        const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
        httpMetrics.observe(method, routeLabel, res.statusCode, durationMs);
      }
    }
  }

  let closing: Promise<void> | null = null;
  const closeOnce = (): Promise<void> => {
    if (closing !== null) return closing;
    closing = (async (): Promise<void> => {
      if (snapshotSchedulerTimer !== null) clearInterval(snapshotSchedulerTimer);
      if (approvalOutboxTimer !== null) clearInterval(approvalOutboxTimer);
      overviewSampler?.stop();
      overviewAlertScheduler?.stop();
      workbenchDownloadApprovalScheduler?.stop();
      overviewAlertAuditSinkScheduler?.stop();
      fleetReplicator?.dispose();
      clusterReplicationSync?.dispose();
      clusterReplicationDirectory?.dispose();
      storageEvents.close();
      extensionLifecycle?.close();
      extensionUpgrades?.close();
      workbenchAwsSignals?.close();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      });
      if (mqsKafka !== null) await mqsKafka.close();
      if (pgServer !== null) await pgServer.close();
      await monitorIndexSnapshots?.flush();
      engine.close();
    })();
    return closing;
  };

  return {
    config,
    engine,
    server,
    pg: pgServer,
    listen(): Promise<{
      host: string;
      port: number;
      pg?: { readonly host: string; readonly port: number };
      kafka?: {
        readonly host: string;
        readonly port: number;
        readonly tls?: { readonly host: string; readonly port: number };
      };
    }> {
      return (async () => {
        if (extensionLifecycle !== null) await extensionLifecycle.replayInstalled();
        return await new Promise<{
          host: string;
          port: number;
          pg?: { readonly host: string; readonly port: number };
          kafka?: {
            readonly host: string;
            readonly port: number;
            readonly tls?: { readonly host: string; readonly port: number };
          };
        }>((resolve, reject) => {
          const onError = (error: Error): void => {
            server.off('listening', onListening);
            reject(error);
          };
          const onListening = (): void => {
            server.off('error', onError);
            const address = server.address() as { port: number };
            const httpInfo = { host: config.listen.host, port: address.port };
            void (async () => {
              const extra: {
                pg?: { readonly host: string; readonly port: number };
                kafka?: {
                  readonly host: string;
                  readonly port: number;
                  readonly tls?: { readonly host: string; readonly port: number };
                };
              } = {};
              if (pgServer !== null) extra.pg = await pgServer.listen();
              if (mqsKafka !== null) extra.kafka = await mqsKafka.listen();
              return { ...httpInfo, ...extra };
            })().then(
              (info) => {
                resolve(info);
              },
              (error: unknown) => {
                server.close();
                reject(error instanceof Error ? error : new Error('extension listener failed'));
              },
            );
          };
          server.once('error', onError);
          server.once('listening', onListening);
          server.listen(config.listen.port, config.listen.host);
        });
      })();
    },
    close: closeOnce,
  };
}

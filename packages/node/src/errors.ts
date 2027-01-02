import type { ProblemBody } from '@agentix-e/novadb-specs';

export type NovaErrorCode =
  | 'E_BAD_REQUEST'
  | 'E_BAD_JSON'
  | 'E_VALIDATION_FAILED'
  | 'E_UNAUTHORIZED'
  | 'E_NOT_FOUND'
  | 'E_TABLE_NOT_FOUND'
  | 'E_ITEM_NOT_FOUND'
  | 'E_METHOD_NOT_ALLOWED'
  | 'E_TABLE_ALREADY_EXISTS'
  | 'E_CONDITIONAL_CHECK_FAILED'
  | 'E_IDEMPOTENCY_CONFLICT'
  | 'E_EPOCH_FENCED'
  | 'E_PRECONDITION_FAILED'
  | 'E_PAYLOAD_TOO_LARGE'
  | 'E_VIEW_ALREADY_EXISTS'
  | 'E_VIEW_NOT_FOUND'
  | 'E_VIEW_CONFLICT'
  | 'E_VIEW_REFERENCED'
  | 'E_JOB_NOT_FOUND'
  | 'E_JOB_TERMINAL'
  | 'E_CROSS_GROUP_ATOMIC_DISABLED'
  | 'E_SEMANTIC_UNSUPPORTED'
  | 'E_TENANT_NOT_FOUND'
  | 'E_TENANT_ALREADY_EXISTS'
  | 'E_TENANT_TOMBSTONED'
  | 'E_TENANT_SUSPENDED'
  | 'E_TENANT_MISMATCH'
  | 'E_SUPERADMIN_REQUIRED'
  | 'E_TENANT_ADMIN_ONLY'
  | 'E_AUTHZ_FORBIDDEN'
  | 'E_PLATFORM_ONLY'
  | 'E_AUDIT_WRITER_ESCAPE'
  | 'E_CEILING_EXCEEDED'
  | 'E_QUOTA_CEILING'
  | 'E_QUOTA_EXCEEDED'
  | 'E_RATE_LIMITED'
  | 'E_OPERATION_UNKNOWN'
  | 'E_INVALID_TRANSITION'
  | 'E_ROLE_RESERVED'
  | 'E_ROLE_NOT_FOUND'
  | 'E_BINDING_NOT_FOUND'
  | 'E_ADMIN_NOT_FOUND'
  | 'E_LAST_ADMIN'
  | 'E_SUPPORT_GRANT_NOT_FOUND'
  | 'E_APPROVER_NOT_ADMIN'
  | 'E_MANIFEST_NOT_FOUND'
  | 'E_NOT_LEADER'
  | 'E_NO_QUORUM'
  | 'E_QUORUM_UNCONFIRMED'
  | 'E_FOLLOWER_BEHIND'
  | 'E_STORAGE_EPOCH_FENCED'
  | 'E_STORAGE_EVENT_LOG_CORRUPT'
  | 'E_STORAGE_EVENT_LOG_FAILED'
  | 'E_LOCATION_MALFORMED'
  | 'E_BUCKET_REQUIRED'
  | 'E_SCHEME_UNKNOWN'
  | 'E_NO_BACKEND'
  | 'E_TIE_BROKEN'
  | 'E_DUPLICATE_BACKEND'
  | 'E_REGISTRY_FROZEN'
  | 'E_SNAPSHOT_LSN_MISMATCH'
  | 'E_SNAPSHOT_DEFINITION_MISMATCH'
  | 'E_SNAPSHOT_CORRUPT'
  | 'E_SNAPSHOT_WRITE_FAILED'
  | 'E_SNAPSHOT_READ_FAILED'
  | 'E_SNAPSHOT_RECYCLE_FAILED'
  | 'E_SNAPSHOT_STATE_FAILED'
  | 'E_SNAPSHOT_STATE_CORRUPT'
  | 'E_SNAPSHOT_LIMIT'
  | 'E_SNAPSHOT_TOO_LARGE'
  | 'E_SNAPSHOT_BACKEND_UNAVAILABLE'
  | 'E_SNAPSHOT_KEY_UNAVAILABLE'
  | 'E_SNAPSHOT_PARENT_INVALID'
  | 'E_SNAPSHOT_LOCKED'
  | 'E_SNAPSHOT_SCHEDULE_LIMIT'
  | 'E_SNAPSHOT_SCHEDULE_STATE_FAILED'
  | 'E_SNAPSHOT_SCHEDULE_STATE_CORRUPT'
  | 'E_SNAPSHOT_SCHEDULE_JOB_NOT_RETRYABLE'
  | 'E_SNAPSHOT_SCHEDULE_RETRY_NOT_PENDING'
  | 'E_SNAPSHOT_SCHEDULE_RUN_IN_PROGRESS'
  | 'E_SNAPSHOT_SCHEDULE_RUN_REPLACED'
  | 'E_SNAPSHOT_SCHEDULE_RUN_TIMEOUT'
  | 'E_SNAPSHOT_SCHEDULE_RUN_CANCELLED'
  | 'E_SNAPSHOT_SCHEDULE_RUN_NOT_ACTIVE'
  | 'E_SNAPSHOT_PITR_TARGET_INVALID'
  | 'E_SNAPSHOT_APPROVAL_LIMIT'
  | 'E_SNAPSHOT_APPROVAL_STATE'
  | 'E_SNAPSHOT_APPROVAL_FORBIDDEN'
  | 'E_SNAPSHOT_APPROVAL_CALLBACK_INVALID'
  | 'E_SNAPSHOT_APPROVAL_CALLBACK_EXPIRED'
  | 'E_SNAPSHOT_APPROVAL_CALLBACK_REPLAYED'
  | 'E_SNAPSHOT_APPROVAL_STORE_CORRUPT'
  | 'E_SNAPSHOT_APPROVAL_STORE_FAILED'
  | 'E_SNAPSHOT_APPROVAL_OUTBOX_STATE'
  | 'E_SNAPSHOT_APPROVAL_OUTBOX_STORE_CORRUPT'
  | 'E_SNAPSHOT_APPROVAL_OUTBOX_STORE_FAILED'
  | 'E_UPLOAD_UNSUPPORTED_MEDIA'
  | 'E_UPLOAD_CHECKSUM_MISMATCH'
  | 'E_UPLOAD_INCOMPLETE'
  | 'E_UPLOAD_EXPIRED'
  | 'E_UPLOAD_LIMIT'
  | 'E_UPLOAD_STATE_FAILED'
  | 'E_UPLOAD_STATE_CORRUPT'
  | 'E_UPLOAD_BACKEND_UNAVAILABLE'
  | 'E_UPLOAD_WRITE_FAILED'
  | 'E_UPLOAD_READ_FAILED'
  | 'E_UPLOAD_CLEANUP_FAILED'
  | 'E_UPLOAD_TOO_LARGE'
  | 'E_FEDERATION_FORBIDDEN'
  | 'E_FEDERATION_PROTOCOL'
  | 'E_FEDERATION_QUOTA_EXCEEDED'
  | 'E_FEDERATION_ENVELOPE_INVALID'
  | 'E_FEDERATION_ENVELOPE_CONFLICT'
  | 'E_FEDERATION_CDC_CONFLICT'
  | 'E_FEDERATION_READ_ONLY'
  | 'E_FEDERATION_UNAVAILABLE'
  | 'E_FEDERATION_BAD_RESPONSE'
  | 'E_FEDERATION_BUCKET_MISMATCH'
  | 'E_CLUSTER_CLOCK_STATE_FAILED'
  | 'E_CLUSTER_WATERMARK_STATE_FAILED'
  | 'E_CLUSTER_SESSION_STATE_FAILED'
  | 'E_CLUSTER_REPLICATION_STATE_FAILED'
  | 'E_CLUSTER_REPLICATION_CURSOR_EXPIRED'
  | 'E_STORAGE_WRITE_LEDGER_STATE_FAILED'
  | 'E_RUN_PROGRESS_STATE_FAILED'
  | 'E_RUN_PROGRESS_TRANSITION'
  | 'FANOUT_SUM_REJECTED'
  | 'SPARQL_PARSE_ERROR'
  | 'SPARQL_OFFSET_FORBIDDEN'
  | 'SPARQL_PATH_BUDGET_EXCEEDED'
  | 'SPARQL_POISON_GRAPH'
  | 'SPARQL_NOT_ACCEPTABLE'
  | 'SPARQL_UNSUPPORTED_MEDIA_TYPE'
  | 'SERVICE_IRI_NOT_ALLOWED'
  | 'FEDERATED_SNAPSHOT_UNANCHORED'
  | 'BAD_FEDERATED_RESPONSE'
  | 'SERVICE_UNAUTHORIZED'
  | 'SERVICE_TIMEOUT'
  | 'FEDERATED_REMOTE_FAILED'
  | 'SERVICE_QUOTA_EXCEEDED'
  | 'WRITE_STATEMENT_REJECTED'
  | 'SPARQL_UPDATE_UNSUPPORTED'
  | 'SPARQL_UPDATE_FAILED'
  | 'BAD_CODEC'
  | 'E_STALE_RULESET'
  | 'OWL_DL_FULL_REASONING_UNSUPPORTED'
  | 'ONTOLOGY_INCONSISTENT'
  | 'ONTOLOGY_CLOSURE_BUDGET_EXCEEDED'
  | 'ONTOLOGY_POISON_GRAPH'
  | 'DL_CLASSIFICATION_PENDING'
  | 'E_BAD_DESCRIPTOR'
  | 'E_BAD_KIND'
  | 'E_UNSUPPORTED_ACTION'
  | 'E_CONTRACT_MISMATCH'
  | 'E_CONTRACT_MAJOR_UNHOSTED'
  | 'E_CONTRACT_MAJOR_MALFORMED'
  | 'E_RENDERER_DUPLICATE'
  | 'E_BUILTIN_RENDERER_IMMUTABLE'
  | 'E_NO_RENDERER'
  | 'E_DESCRIPTOR_SCHEMA_MISMATCH'
  | 'E_RENDER_CAPABILITY_UNSATISFIED'
  | 'E_RENDER_CAPABILITY_MALFORMED'
  | 'E_ACL_UNKNOWN_FIELD'
  | 'E_ACL_BAD_SHAPE'
  | 'E_UI_BAD_MODULE'
  | 'E_UI_BAD_EXPORT'
  | 'E_UI_NO_RENDERER'
  | 'E_UI_UNDECLARED_SHARED_DEP'
  | 'E_THIRD_PARTY_RENDERER_DISABLED'
  | 'E_ADAPTER_UNSUPPORTED'
  | 'E_VIEW_GUARD_REJECTED'
  | 'E_VIEW_BAD_INPUT'
  | 'E_VIEW_EMPTY_RESULT'
  | 'E_VIEW_FORBIDDEN'
  | 'E_VIEW_NOT_SUPPORTED'
  | 'E_VIEW_LIMIT_EXCEEDED'
  | 'E_VIEW_TIMEOUT'
  | 'E_VIEW_BACKEND_UNAVAILABLE'
  | 'E_VIEW_PRESENTATION_FAILED'
  | 'E_VIEW_UNMAPPED'
  | 'E_VIEW_CONTRACT_DRIFT'
  | 'E_LINK_BAD_INPUT'
  | 'E_LINK_CHANNEL_CONFLICT'
  | 'E_LINK_UNKNOWN_CHANNEL'
  | 'E_LINK_TYPE_MISMATCH'
  | 'E_LINK_CYCLE'
  | 'E_LINK_CASCADE_LIMIT'
  | 'E_LINK_STALE_EPOCH'
  | 'E_LINK_EPOCH_AHEAD'
  | 'E_LINK_HANDLER_FAILED'
  | 'E_TRANSPORT_UNKNOWN'
  | 'E_TRANSPORT_NOT_ACCEPTABLE'
  | 'E_TRANSPORT_CAPABILITY_UNSATISFIED'
  | 'E_TRANSPORT_MALFORMED'
  | 'E_RESUME_UNAVAILABLE'
  | 'E_EVENT_TYPE_UNKNOWN'
  | 'E_EVENT_TYPE_MALFORMED'
  | 'E_AUDIT_CHAIN_BROKEN'
  | 'E_REPLAY_DIVERGED'
  | 'E_UI_UNKNOWN_ACTION'
  | 'E_ACTION_FORWARDING_DISABLED'
  | 'E_ACTION_TARGET_UNAVAILABLE'
  | 'E_LAYOUT_EMPTY'
  | 'E_LAYOUT_NESTED'
  | 'E_LAYOUT_BAD_PANEL'
  | 'E_NOT_A_LAYOUT'
  | 'E_WINDOW_OUT_OF_RANGE'
  | 'E_WINDOW_LIMIT_INVALID'
  | 'E_WINDOW_FIELD_MISSING'
  | 'E_WINDOW_NOT_ARRAY'
  | 'E_LOCALE_UNAVAILABLE'
  | 'E_COPY_BAD_LOCALE'
  | 'E_COPY_LOCALE_REQUIRED'
  | 'E_COPY_BAD_CATALOG'
  | 'E_DATA_SORT_MALFORMED'
  | 'E_DATA_SORT_UNKNOWN_COLUMN'
  | 'E_AUDIT_BAD_ENTRY'
  | 'E_AUDIT_SEQ_GAP'
  | 'E_AUDIT_UNKNOWN_OP'
  | 'E_WORKBENCH_STATE_CORRUPT'
  | 'E_WORKBENCH_STATE_LOCKED'
  | 'E_WORKBENCH_STATE_PERSIST_FAILED'
  | 'E_AI_BAD_REQUEST'
  | 'E_AI_LLM_NOT_CONFIGURED'
  | 'E_AI_EMBEDDING_NOT_CONFIGURED'
  | 'E_AI_LLM_BAD_RESPONSE'
  | 'E_AI_EMBEDDING_BAD_RESPONSE'
  | 'E_AI_LLM_TIMEOUT'
  | 'E_AI_EMBEDDING_TIMEOUT'
  | 'E_AI_LLM_HTTP_STATUS'
  | 'E_AI_EMBEDDING_HTTP_STATUS'
  | 'E_AI_LLM_TRANSPORT'
  | 'E_AI_EMBEDDING_TRANSPORT'
  | 'E_AI_LLM_QUOTA_EXHAUSTED'
  | 'E_AI_EMBEDDING_QUOTA_EXHAUSTED'
  | 'E_AI_PROVIDER_NOT_FOUND'
  | 'E_AI_PROVIDER_TIE'
  | 'E_AI_PROVIDER_DUPLICATE'
  | 'E_AI_BUDGET_EXCEEDED'
  | 'E_AI_DIMENSION_MISMATCH'
  | 'E_AI_BATCH_LIMIT'
  | 'E_AI_STATE_CORRUPT'
  | 'E_AI_STATE_LOCKED'
  | 'E_AI_STATE_PERSIST_FAILED'
  | 'E_MONITOR_BAD_PAYLOAD'
  | 'E_MONITOR_BAD_PROMETHEUS'
  | 'E_MONITOR_BAD_PROMQL'
  | 'E_MONITOR_UNSUPPORTED_MEDIA'
  | 'E_MONITOR_COLUMNAR_CORRUPT'
  | 'E_AWS_BAD_CREDENTIALS'
  | 'E_AWS_BAD_CONNECTORS'
  | 'E_AWS_CONNECTOR_CONFLICT'
  | 'E_AWS_CONNECTOR_NOT_FOUND'
  | 'E_AWS_CONNECTORS_LIMIT'
  | 'E_AWS_BAD_QUERY'
  | 'E_AWS_CONNECTOR_FAILED'
  | 'E_AWS_BAD_APPROVAL'
  | 'E_AWS_APPROVAL_NOT_FOUND'
  | 'E_AWS_APPROVAL_CONFLICT'
  | 'E_AWS_APPROVAL_FORBIDDEN'
  | 'E_AWS_APPROVAL_LIMIT'
  | 'E_AWS_APPROVAL_EXPIRED'
  | 'E_GCP_BAD_CREDENTIALS'
  | 'E_GCP_BAD_CONNECTORS'
  | 'E_GCP_CONNECTOR_CONFLICT'
  | 'E_GCP_CONNECTOR_NOT_FOUND'
  | 'E_GCP_CONNECTORS_LIMIT'
  | 'E_GCP_BAD_QUERY'
  | 'E_GCP_CONNECTOR_FAILED'
  | 'E_CAPABILITY_UNSUPPORTED'
  | 'E_MQS_BAD_REQUEST'
  | 'E_RESOURCE_NOT_FOUND'
  | 'E_RESOURCE_CONFLICT'
  | 'E_INVALID_POLICY'
  | 'E_MQS_SEEK_BEYOND_RETENTION'
  | 'E_MQS_SNAPSHOT_NOT_FOUND'
  | 'E_ACCESS_DENIED'
  | 'E_ALREADY_REGISTERED'
  | 'E_INVALID_EFFECT'
  | 'E_UNKNOWN_UNIT'
  | 'E_MISSING_UNITS'
  | 'E_DUPLICATE_UNITS'
  | 'E_RANGE_HOLE'
  | 'E_PARTIAL_FAILURE'
  | 'E_RESOURCE_TYPE_UNKNOWN'
  | 'E_ATTRIBUTE_UNKNOWN'
  | 'E_ATTRIBUTE_ENUM'
  | 'E_INVALID_RESOURCE_ID'
  | 'E_UNKNOWN_SOURCE'
  | 'E_MISSING_INTEGRITY'
  | 'E_CONDITION_INVALID'
  | 'E_ESCALATION_REFUSED'
  | 'E_VIRTUALIZATION_BAD_REQUEST'
  | 'E_CONNECTOR_KIND_UNKNOWN'
  | 'E_CONNECTOR_CONFLICT'
  | 'E_CONNECTOR_UNKNOWN'
  | 'E_CONNECTOR_UNREACHABLE'
  | 'E_PEER_REFUSED'
  | 'E_PEER_PROTOCOL'
  | 'E_DECISION_UNKNOWN'
  | 'E_DVS_BAD_APPROVAL'
  | 'E_DVS_PULL_APPROVAL_NOT_FOUND'
  | 'E_DVS_PULL_APPROVAL_CONFLICT'
  | 'E_DVS_PULL_APPROVAL_FORBIDDEN'
  | 'E_DVS_PULL_APPROVAL_LIMIT'
  | 'E_DVS_PULL_APPROVAL_EXPIRED'
  | 'E_DVS_POLICY_CONFLICT'
  | 'E_DVS_TENANT_FORBIDDEN'
  | 'E_ONTOLOGY_BAD_QUERY'
  | 'E_ONTOLOGY_UNKNOWN_IRI'
  | 'E_ONTOLOGY_EPOCH_FENCED'
  | 'E_ONTOLOGY_UNKNOWN_PROJECTION'
  | 'E_MAPPING_UNKNOWN_TERM'
  | 'E_MAPPING_BASE_MISMATCH'
  | 'E_MAPPING_TYPE_INCOMPATIBLE'
  | 'E_LEARNING_DANGLING_REFERENCE'
  | 'E_LEARNING_DUPLICATE_ENTITY'
  | 'E_HITL_ILLEGAL_TRANSITION'
  | 'E_ONTOLOGY_LEARNING_DISABLED'
  | 'E_CANDIDATE_NOT_FOUND'
  | 'E_GROUNDING_MODEL_EXISTS'
  | 'E_INTERRUPT_UNKNOWN'
  | 'E_ONTOLOGY_JOB_CONTENTION'
  | 'E_UPGRADE_UNAVAILABLE'
  | 'E_UPGRADE_IN_PROGRESS'
  | 'E_EXTENSION_LOAD_FAILED'
  | 'E_EXTENSION_MANIFEST_INVALID'
  | 'E_EXTENSION_RELEASE_APPROVAL_REQUIRED'
  | 'E_EXTENSION_RELEASE_APPROVAL_REJECTED'
  | 'E_EXTENSION_RELEASE_APPROVAL_EXPIRED'
  | 'E_EXTENSION_RELEASE_FROZEN'
  | 'E_EXTENSION_RELEASE_CALLBACK_UNAVAILABLE'
  | 'E_EXTENSION_RELEASE_STORE_FAILED'
  | 'E_EXTENSION_RELEASE_FREEZE_WINDOW_EXISTS'
  | 'E_EXTENSION_RELEASE_QUORUM_REQUIRED'
  | 'E_EXTENSION_RELEASE_QUORUM_STATE'
  | 'E_EXTENSION_LIFECYCLE_UNAVAILABLE'
  | 'E_EXTENSION_LIFECYCLE_UNKNOWN_SLOT'
  | 'E_EXTENSION_LIFECYCLE_UNKNOWN_VERSION'
  | 'E_EXTENSION_LIFECYCLE_STATE'
  | 'E_EXTENSION_LIFECYCLE_IN_PROGRESS'
  | 'E_EXTENSION_LIFECYCLE_HOOK_FAILED'
  | 'E_EXTENSION_LIFECYCLE_ROLLOUT_FAILED'
  | 'E_EXTENSION_DOWNLOAD_FAILED'
  | 'E_EXTENSION_APPROVAL_DENIED'
  | 'E_EXTENSION_APPROVAL_STATE'
  | 'E_EXTENSION_APPROVAL_GATE_FAILED'
  | 'E_EXTENSION_APPROVAL_LIMIT'
  | 'E_EXTENSION_APPROVAL_FORBIDDEN'
  | 'E_EXTENSION_APPROVAL_DUPLICATE'
  | 'E_EXTENSION_APPROVAL_STORE_CORRUPT'
  | 'E_EXTENSION_APPROVAL_STORE_FAILED'
  | 'E_EXTENSION_ROLLOUT_STORE_CORRUPT'
  | 'E_EXTENSION_ROLLOUT_STORE_FAILED'
  | 'E_EXTENSION_ALARM_SEQUENCE_FAILED'
  | 'E_EXTENSION_ALARM_ARCHIVE_FAILED'
  | 'E_EXTENSION_ALARM_SUBSCRIBER_CORRUPT'
  | 'E_EXTENSION_ALARM_SUBSCRIBER_FAILED'
  | 'E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD'
  | 'E_INTERNAL';

interface ErrorSpec {
  readonly status: number;
  readonly title: string;
  readonly retryable: boolean;
}

const CATALOG: Readonly<Record<NovaErrorCode, ErrorSpec>> = {
  E_BAD_REQUEST: { status: 400, title: 'Bad request', retryable: false },
  E_BAD_JSON: { status: 400, title: 'Malformed JSON body', retryable: false },
  E_VALIDATION_FAILED: { status: 400, title: 'Validation failed', retryable: false },
  E_UNAUTHORIZED: { status: 401, title: 'Unauthorized', retryable: false },
  E_NOT_FOUND: { status: 404, title: 'Resource not found', retryable: false },
  E_TABLE_NOT_FOUND: { status: 404, title: 'Table not found', retryable: false },
  E_ITEM_NOT_FOUND: { status: 404, title: 'Item not found', retryable: false },
  E_METHOD_NOT_ALLOWED: { status: 405, title: 'Method not allowed', retryable: false },
  E_TABLE_ALREADY_EXISTS: { status: 409, title: 'Table already exists', retryable: false },
  E_CONDITIONAL_CHECK_FAILED: {
    status: 409,
    title: 'Conditional check failed',
    retryable: false,
  },
  E_IDEMPOTENCY_CONFLICT: {
    status: 409,
    title: 'Idempotency key reused with a different request',
    retryable: false,
  },
  E_EPOCH_FENCED: { status: 409, title: 'Cursor epoch fenced', retryable: false },
  E_PRECONDITION_FAILED: { status: 412, title: 'Precondition failed', retryable: false },
  E_PAYLOAD_TOO_LARGE: { status: 413, title: 'Payload too large', retryable: false },
  E_VIEW_ALREADY_EXISTS: { status: 409, title: 'View already exists', retryable: false },
  E_VIEW_NOT_FOUND: { status: 404, title: 'View not found', retryable: false },
  E_VIEW_CONFLICT: { status: 409, title: 'View state conflicts with the requested change', retryable: false },
  E_VIEW_REFERENCED: { status: 409, title: 'View is referenced', retryable: false },
  E_JOB_NOT_FOUND: { status: 404, title: 'Job not found', retryable: false },
  E_JOB_TERMINAL: { status: 409, title: 'Job is already terminal', retryable: false },
  E_CROSS_GROUP_ATOMIC_DISABLED: {
    status: 409,
    title: 'Cross-group atomic commit is unavailable on a single-node deployment',
    retryable: false,
  },
  E_SEMANTIC_UNSUPPORTED: {
    status: 422,
    title: 'Semantics unavailable in this profile',
    retryable: false,
  },
  E_TENANT_NOT_FOUND: { status: 404, title: 'Tenant not found', retryable: false },
  E_TENANT_ALREADY_EXISTS: { status: 409, title: 'Tenant already exists', retryable: false },
  E_TENANT_TOMBSTONED: { status: 409, title: 'Tenant is tombstoned', retryable: false },
  E_TENANT_SUSPENDED: { status: 403, title: 'Tenant is not active', retryable: false },
  E_TENANT_MISMATCH: { status: 403, title: 'Tenant does not match the caller context', retryable: false },
  E_SUPERADMIN_REQUIRED: { status: 403, title: 'Super Admin required', retryable: false },
  E_TENANT_ADMIN_ONLY: { status: 403, title: 'Tenant Admin required', retryable: false },
  E_AUTHZ_FORBIDDEN: { status: 403, title: 'Forbidden', retryable: false },
  E_PLATFORM_ONLY: { status: 403, title: 'Operation is platform-only', retryable: false },
  E_AUDIT_WRITER_ESCAPE: { status: 403, title: 'Cannot read another writer audit chain', retryable: false },
  E_CEILING_EXCEEDED: { status: 422, title: 'Tenant ceiling exceeded', retryable: false },
  E_QUOTA_CEILING: { status: 422, title: 'Quota exceeds parent ceiling', retryable: false },
  E_QUOTA_EXCEEDED: { status: 429, title: 'Tenant quota exceeded', retryable: true },
  E_RATE_LIMITED: { status: 429, title: 'Request rate limit exceeded', retryable: true },
  E_OPERATION_UNKNOWN: { status: 400, title: 'Unknown operation', retryable: false },
  E_INVALID_TRANSITION: { status: 409, title: 'Invalid tenant state transition', retryable: false },
  E_ROLE_RESERVED: { status: 409, title: 'Reserved role cannot be modified', retryable: false },
  E_ROLE_NOT_FOUND: { status: 404, title: 'Role not found', retryable: false },
  E_BINDING_NOT_FOUND: { status: 404, title: 'Binding not found', retryable: false },
  E_ADMIN_NOT_FOUND: { status: 404, title: 'Tenant admin not found', retryable: false },
  E_LAST_ADMIN: { status: 409, title: 'Cannot revoke the last tenant admin', retryable: false },
  E_SUPPORT_GRANT_NOT_FOUND: { status: 404, title: 'Support grant not found', retryable: false },
  E_APPROVER_NOT_ADMIN: { status: 422, title: 'Approver is not a tenant admin', retryable: false },
  E_MANIFEST_NOT_FOUND: { status: 404, title: 'Manifest not found', retryable: false },
  E_NOT_LEADER: { status: 409, title: 'Not the group leader', retryable: true },
  E_NO_QUORUM: { status: 503, title: 'Quorum is unavailable', retryable: true },
  E_QUORUM_UNCONFIRMED: { status: 503, title: 'Read quorum could not be confirmed', retryable: true },
  E_FOLLOWER_BEHIND: { status: 409, title: 'Replica is behind the confirmed index', retryable: true },
  E_STORAGE_EPOCH_FENCED: { status: 409, title: 'Storage epoch is fenced', retryable: false },
  E_STORAGE_EVENT_LOG_CORRUPT: { status: 500, title: 'Storage activity journal is corrupt', retryable: false },
  E_STORAGE_EVENT_LOG_FAILED: { status: 503, title: 'Storage activity journal is unavailable', retryable: true },
  E_LOCATION_MALFORMED: { status: 400, title: 'Storage location is malformed', retryable: false },
  E_BUCKET_REQUIRED: { status: 400, title: 'Storage location requires a bucket', retryable: false },
  E_SCHEME_UNKNOWN: { status: 400, title: 'Object store scheme is unknown', retryable: false },
  E_NO_BACKEND: {
    status: 503,
    title: 'No object store backend supports the scheme',
    retryable: false,
  },
  E_TIE_BROKEN: { status: 409, title: 'Object store backend priority is tied', retryable: false },
  E_DUPLICATE_BACKEND: {
    status: 409,
    title: 'Object store backend is already registered',
    retryable: false,
  },
  E_REGISTRY_FROZEN: {
    status: 409,
    title: 'Object store registry is frozen',
    retryable: false,
  },
  E_SNAPSHOT_LSN_MISMATCH: {
    status: 409,
    title: 'Snapshot LSN does not match the applied LSN',
    retryable: false,
  },
  E_SNAPSHOT_DEFINITION_MISMATCH: {
    status: 409,
    title: 'Snapshot key schema does not match the table',
    retryable: false,
  },
  E_SNAPSHOT_CORRUPT: { status: 409, title: 'Snapshot object is corrupt', retryable: false },
  E_SNAPSHOT_WRITE_FAILED: {
    status: 502,
    title: 'Snapshot write to the object store failed',
    retryable: true,
  },
  E_SNAPSHOT_READ_FAILED: {
    status: 502,
    title: 'Snapshot read from the object store failed',
    retryable: true,
  },
  E_SNAPSHOT_RECYCLE_FAILED: {
    status: 502,
    title: 'Snapshot physical recycle failed',
    retryable: true,
  },
  E_SNAPSHOT_STATE_FAILED: {
    status: 500,
    title: 'Snapshot state could not be persisted',
    retryable: true,
  },
  E_SNAPSHOT_STATE_CORRUPT: {
    status: 500,
    title: 'Snapshot state file is corrupt',
    retryable: false,
  },
  E_SNAPSHOT_LIMIT: { status: 409, title: 'Snapshot catalog is full', retryable: false },
  E_SNAPSHOT_TOO_LARGE: {
    status: 413,
    title: 'Snapshot exceeds the entry or size limit',
    retryable: false,
  },
  E_SNAPSHOT_BACKEND_UNAVAILABLE: {
    status: 503,
    title: 'Snapshot object store backend is unavailable',
    retryable: true,
  },
  E_SNAPSHOT_KEY_UNAVAILABLE: {
    status: 409,
    title: 'Snapshot encryption key is unavailable',
    retryable: false,
  },
  E_SNAPSHOT_PARENT_INVALID: {
    status: 409,
    title: 'Snapshot parent reference is invalid',
    retryable: false,
  },
  E_SNAPSHOT_LOCKED: {
    status: 409,
    title: 'Snapshot is locked by an immutability window',
    retryable: false,
  },
  E_SNAPSHOT_SCHEDULE_LIMIT: {
    status: 409,
    title: 'Snapshot schedule catalog is full',
    retryable: false,
  },
  E_SNAPSHOT_SCHEDULE_STATE_FAILED: {
    status: 500,
    title: 'Snapshot schedule state could not be persisted',
    retryable: true,
  },
  E_SNAPSHOT_SCHEDULE_STATE_CORRUPT: {
    status: 500,
    title: 'Snapshot schedule state file is corrupt',
    retryable: false,
  },
  E_SNAPSHOT_SCHEDULE_JOB_NOT_RETRYABLE: {
    status: 409,
    title: 'Snapshot schedule job cannot be retried',
    retryable: false,
  },
  E_SNAPSHOT_SCHEDULE_RETRY_NOT_PENDING: {
    status: 409,
    title: 'Snapshot schedule job has no pending retry',
    retryable: false,
  },
  E_SNAPSHOT_SCHEDULE_RUN_IN_PROGRESS: {
    status: 409,
    title: 'Snapshot schedule already has an active run',
    retryable: false,
  },
  E_SNAPSHOT_SCHEDULE_RUN_REPLACED: {
    status: 409,
    title: 'Snapshot schedule run was replaced by a newer run',
    retryable: false,
  },
  E_SNAPSHOT_SCHEDULE_RUN_TIMEOUT: {
    status: 504,
    title: 'Snapshot schedule run exceeded its active deadline',
    retryable: true,
  },
  E_SNAPSHOT_SCHEDULE_RUN_CANCELLED: {
    status: 409,
    title: 'Snapshot schedule run was cancelled',
    retryable: false,
  },
  E_SNAPSHOT_SCHEDULE_RUN_NOT_ACTIVE: {
    status: 409,
    title: 'Snapshot schedule run is not active',
    retryable: false,
  },
  E_SNAPSHOT_PITR_TARGET_INVALID: {
    status: 409,
    title: 'Snapshot point-in-time target is out of range',
    retryable: false,
  },
  E_SNAPSHOT_APPROVAL_LIMIT: {
    status: 409,
    title: 'Snapshot approval catalog is full of pending requests',
    retryable: false,
  },
  E_SNAPSHOT_APPROVAL_STATE: {
    status: 409,
    title: 'Snapshot approval is not pending',
    retryable: false,
  },
  E_SNAPSHOT_APPROVAL_FORBIDDEN: {
    status: 403,
    title: 'Actor is not allowed to decide this snapshot approval',
    retryable: false,
  },
  E_SNAPSHOT_APPROVAL_CALLBACK_INVALID: {
    status: 401,
    title: 'Snapshot approval callback signature is invalid',
    retryable: false,
  },
  E_SNAPSHOT_APPROVAL_CALLBACK_EXPIRED: {
    status: 401,
    title: 'Snapshot approval callback timestamp is outside the accepted window',
    retryable: false,
  },
  E_SNAPSHOT_APPROVAL_CALLBACK_REPLAYED: {
    status: 409,
    title: 'Snapshot approval callback nonce was already used',
    retryable: false,
  },
  E_SNAPSHOT_APPROVAL_STORE_CORRUPT: {
    status: 500,
    title: 'Snapshot approval state file is corrupt',
    retryable: false,
  },
  E_SNAPSHOT_APPROVAL_STORE_FAILED: {
    status: 500,
    title: 'Snapshot approval state could not be persisted',
    retryable: true,
  },
  E_SNAPSHOT_APPROVAL_OUTBOX_STATE: {
    status: 409,
    title: 'Snapshot approval delivery state does not allow this action',
    retryable: false,
  },
  E_SNAPSHOT_APPROVAL_OUTBOX_STORE_CORRUPT: {
    status: 500,
    title: 'Snapshot approval outbox state file is corrupt',
    retryable: false,
  },
  E_SNAPSHOT_APPROVAL_OUTBOX_STORE_FAILED: {
    status: 500,
    title: 'Snapshot approval outbox state could not be persisted',
    retryable: true,
  },
  E_UPLOAD_UNSUPPORTED_MEDIA: {
    status: 415,
    title: 'Multipart upload part media type is unsupported',
    retryable: false,
  },
  E_UPLOAD_CHECKSUM_MISMATCH: {
    status: 409,
    title: 'Multipart upload checksum does not match',
    retryable: false,
  },
  E_UPLOAD_INCOMPLETE: {
    status: 409,
    title: 'Multipart upload is missing parts',
    retryable: false,
  },
  E_UPLOAD_EXPIRED: {
    status: 410,
    title: 'Multipart upload session has expired',
    retryable: false,
  },
  E_UPLOAD_LIMIT: { status: 409, title: 'Upload catalog is full', retryable: false },
  E_UPLOAD_STATE_FAILED: {
    status: 500,
    title: 'Upload state could not be persisted',
    retryable: true,
  },
  E_UPLOAD_STATE_CORRUPT: {
    status: 500,
    title: 'Upload state file is corrupt',
    retryable: false,
  },
  E_UPLOAD_BACKEND_UNAVAILABLE: {
    status: 503,
    title: 'Upload object store backend is unavailable',
    retryable: true,
  },
  E_UPLOAD_WRITE_FAILED: {
    status: 502,
    title: 'Multipart upload write to the object store failed',
    retryable: true,
  },
  E_UPLOAD_READ_FAILED: {
    status: 502,
    title: 'Multipart upload read from the object store failed',
    retryable: true,
  },
  E_UPLOAD_CLEANUP_FAILED: {
    status: 502,
    title: 'Multipart upload staging cleanup failed',
    retryable: true,
  },
  E_UPLOAD_TOO_LARGE: {
    status: 413,
    title: 'Multipart upload exceeds the part or object size limit',
    retryable: false,
  },
  E_FEDERATION_FORBIDDEN: {
    status: 403,
    title: 'Federation peer is not allowed',
    retryable: false,
  },
  E_FEDERATION_PROTOCOL: {
    status: 400,
    title: 'Federation protocol violation',
    retryable: false,
  },
  E_FEDERATION_QUOTA_EXCEEDED: {
    status: 429,
    title: 'Federation quota exceeded',
    retryable: true,
  },
  E_FEDERATION_ENVELOPE_INVALID: {
    status: 422,
    title: 'Federation envelope is invalid',
    retryable: false,
  },
  E_FEDERATION_ENVELOPE_CONFLICT: {
    status: 409,
    title: 'Federation envelope conflicts with its ledger entry',
    retryable: false,
  },
  E_FEDERATION_CDC_CONFLICT: {
    status: 409,
    title: 'Federation CDC watermark conflicts with its ledger entry',
    retryable: false,
  },
  E_FEDERATION_READ_ONLY: {
    status: 409,
    title: 'Mirror cluster refuses local writes',
    retryable: false,
  },
  E_FEDERATION_UNAVAILABLE: {
    status: 503,
    title: 'Federation peer is unavailable',
    retryable: true,
  },
  E_FEDERATION_BAD_RESPONSE: {
    status: 422,
    title: 'Federation peer response is malformed',
    retryable: false,
  },
  E_FEDERATION_BUCKET_MISMATCH: {
    status: 409,
    title: 'Federation bucket counts differ between peers',
    retryable: false,
  },
  E_CLUSTER_CLOCK_STATE_FAILED: {
    status: 500,
    title: 'Cluster clock state could not be persisted',
    retryable: true,
  },
  E_CLUSTER_WATERMARK_STATE_FAILED: {
    status: 500,
    title: 'Cluster watermark state could not be persisted',
    retryable: true,
  },
  E_CLUSTER_SESSION_STATE_FAILED: {
    status: 500,
    title: 'Cluster session state could not be persisted',
    retryable: true,
  },
  E_CLUSTER_REPLICATION_STATE_FAILED: {
    status: 500,
    title: 'Cluster replication state could not be persisted',
    retryable: true,
  },
  E_CLUSTER_REPLICATION_CURSOR_EXPIRED: {
    status: 410,
    title: 'Cluster replication change cursor has expired',
    retryable: false,
  },
  E_STORAGE_WRITE_LEDGER_STATE_FAILED: {
    status: 500,
    title: 'Storage write ledger state could not be persisted',
    retryable: true,
  },
  E_RUN_PROGRESS_STATE_FAILED: {
    status: 500,
    title: 'Run progress journal could not be persisted',
    retryable: true,
  },
  E_RUN_PROGRESS_TRANSITION: {
    status: 409,
    title: 'Run progress transition is not permitted',
    retryable: false,
  },
  FANOUT_SUM_REJECTED: {
    status: 422,
    title: 'Cross-DC fan-out SUM is rejected',
    retryable: false,
  },
  SPARQL_PARSE_ERROR: { status: 422, title: 'SPARQL_PARSE_ERROR', retryable: false },
  SPARQL_OFFSET_FORBIDDEN: { status: 422, title: 'SPARQL_OFFSET_FORBIDDEN', retryable: false },
  SPARQL_PATH_BUDGET_EXCEEDED: {
    status: 422,
    title: 'SPARQL_PATH_BUDGET_EXCEEDED',
    retryable: false,
  },
  SPARQL_POISON_GRAPH: { status: 422, title: 'SPARQL_POISON_GRAPH', retryable: false },
  SPARQL_NOT_ACCEPTABLE: {
    status: 406,
    title: 'SPARQL_NOT_ACCEPTABLE',
    retryable: false,
  },
  SPARQL_UNSUPPORTED_MEDIA_TYPE: {
    status: 415,
    title: 'SPARQL_UNSUPPORTED_MEDIA_TYPE',
    retryable: false,
  },
  SERVICE_IRI_NOT_ALLOWED: {
    status: 422,
    title: 'SERVICE_IRI_NOT_ALLOWED',
    retryable: false,
  },
  FEDERATED_SNAPSHOT_UNANCHORED: {
    status: 422,
    title: 'FEDERATED_SNAPSHOT_UNANCHORED',
    retryable: false,
  },
  BAD_FEDERATED_RESPONSE: {
    status: 422,
    title: 'BAD_FEDERATED_RESPONSE',
    retryable: false,
  },
  SERVICE_UNAUTHORIZED: { status: 400, title: 'SERVICE_UNAUTHORIZED', retryable: false },
  SERVICE_TIMEOUT: { status: 503, title: 'SERVICE_TIMEOUT', retryable: true },
  FEDERATED_REMOTE_FAILED: {
    status: 503,
    title: 'FEDERATED_REMOTE_FAILED',
    retryable: true,
  },
  SERVICE_QUOTA_EXCEEDED: {
    status: 429,
    title: 'SERVICE_QUOTA_EXCEEDED',
    retryable: true,
  },
  WRITE_STATEMENT_REJECTED: { status: 422, title: 'WRITE_STATEMENT_REJECTED', retryable: false },
  SPARQL_UPDATE_UNSUPPORTED: {
    status: 422,
    title: 'SPARQL_UPDATE_UNSUPPORTED',
    retryable: false,
  },
  SPARQL_UPDATE_FAILED: {
    status: 409,
    title: 'SPARQL_UPDATE_FAILED',
    retryable: false,
  },
  BAD_CODEC: { status: 400, title: 'BAD_CODEC', retryable: false },
  E_STALE_RULESET: { status: 409, title: 'E_STALE_RULESET', retryable: true },
  OWL_DL_FULL_REASONING_UNSUPPORTED: {
    status: 422,
    title: 'OWL_DL_FULL_REASONING_UNSUPPORTED',
    retryable: false,
  },
  ONTOLOGY_INCONSISTENT: { status: 422, title: 'ONTOLOGY_INCONSISTENT', retryable: false },
  ONTOLOGY_CLOSURE_BUDGET_EXCEEDED: {
    status: 422,
    title: 'ONTOLOGY_CLOSURE_BUDGET_EXCEEDED',
    retryable: false,
  },
  ONTOLOGY_POISON_GRAPH: { status: 422, title: 'ONTOLOGY_POISON_GRAPH', retryable: false },
  DL_CLASSIFICATION_PENDING: {
    status: 503,
    title: 'DL_CLASSIFICATION_PENDING',
    retryable: true,
  },
  E_BAD_DESCRIPTOR: { status: 409, title: 'View descriptor is malformed', retryable: false },
  E_BAD_KIND: { status: 409, title: 'View kind is malformed', retryable: false },
  E_UNSUPPORTED_ACTION: { status: 409, title: 'View action is unsupported', retryable: false },
  E_CONTRACT_MISMATCH: { status: 409, title: 'Contract major is not served by this deployment', retryable: false },
  E_CONTRACT_MAJOR_UNHOSTED: { status: 409, title: 'No renderer accepts this contract major', retryable: false },
  E_CONTRACT_MAJOR_MALFORMED: { status: 409, title: 'Contract major set is malformed', retryable: false },
  E_RENDERER_DUPLICATE: { status: 409, title: 'Renderer name is already registered', retryable: false },
  E_BUILTIN_RENDERER_IMMUTABLE: { status: 409, title: 'Built-in renderer cannot be removed without force', retryable: false },
  E_NO_RENDERER: { status: 409, title: 'No renderer matches the view', retryable: false },
  E_DESCRIPTOR_SCHEMA_MISMATCH: { status: 409, title: 'Renderer cannot accept this payload shape', retryable: false },
  E_RENDER_CAPABILITY_UNSATISFIED: { status: 409, title: 'No renderer satisfies the required capabilities', retryable: false },
  E_RENDER_CAPABILITY_MALFORMED: { status: 409, title: 'Render capability or mode is malformed', retryable: false },
  E_ACL_UNKNOWN_FIELD: { status: 409, title: 'ACL references a field absent from the payload', retryable: false },
  E_ACL_BAD_SHAPE: { status: 409, title: 'ACL shape is malformed', retryable: false },
  E_UI_BAD_MODULE: { status: 409, title: 'Renderer module must be a same-origin absolute path', retryable: false },
  E_UI_BAD_EXPORT: { status: 409, title: 'Renderer export must be an identifier', retryable: false },
  E_UI_NO_RENDERER: { status: 409, title: 'No browser renderer covers this kind', retryable: false },
  E_UI_UNDECLARED_SHARED_DEP: { status: 409, title: 'Renderer requires an undeclared shared dependency', retryable: false },
  E_THIRD_PARTY_RENDERER_DISABLED: { status: 403, title: 'Third-party renderer registration is disabled', retryable: false },
  E_ADAPTER_UNSUPPORTED: { status: 409, title: 'Presentation adapter does not support this view', retryable: false },
  E_VIEW_GUARD_REJECTED: { status: 422, title: 'View request was refused by the presentation guard', retryable: false },
  E_VIEW_BAD_INPUT: { status: 422, title: 'View request input is malformed', retryable: false },
  E_VIEW_EMPTY_RESULT: { status: 422, title: 'Result set is empty', retryable: false },
  E_VIEW_FORBIDDEN: { status: 403, title: 'Caller roles are not permitted for this view operation', retryable: false },
  E_VIEW_NOT_SUPPORTED: { status: 422, title: 'No mark can draw this result set', retryable: false },
  E_VIEW_LIMIT_EXCEEDED: { status: 413, title: 'View result exceeds the configured row limit', retryable: false },
  E_VIEW_TIMEOUT: { status: 504, title: 'View compilation timed out', retryable: true },
  E_VIEW_BACKEND_UNAVAILABLE: { status: 503, title: 'View backend is unavailable', retryable: true },
  E_VIEW_PRESENTATION_FAILED: { status: 502, title: 'Presentation adapter returned an invalid result', retryable: true },
  E_VIEW_UNMAPPED: { status: 500, title: 'Presentation error has no NovaDB mapping', retryable: true },
  E_VIEW_CONTRACT_DRIFT: { status: 409, title: 'Pinned presentation contract digest drifted', retryable: false },
  E_LINK_BAD_INPUT: { status: 409, title: 'Link declaration or publish input is malformed', retryable: false },
  E_LINK_CHANNEL_CONFLICT: { status: 409, title: 'Link channel is already declared with another type', retryable: false },
  E_LINK_UNKNOWN_CHANNEL: { status: 409, title: 'Link channel is not declared', retryable: false },
  E_LINK_TYPE_MISMATCH: { status: 409, title: 'Link value does not match the declared channel type', retryable: false },
  E_LINK_CYCLE: { status: 409, title: 'Link reply forms a cycle', retryable: false },
  E_LINK_CASCADE_LIMIT: { status: 409, title: 'Link cascade exceeded the hop budget', retryable: false },
  E_LINK_STALE_EPOCH: { status: 409, title: 'Link epoch is stale', retryable: false },
  E_LINK_EPOCH_AHEAD: { status: 409, title: 'Link epoch is ahead of the session', retryable: false },
  E_LINK_HANDLER_FAILED: { status: 409, title: 'Link subscriber failed', retryable: false },
  E_TRANSPORT_UNKNOWN: { status: 409, title: 'Transport is not offered by this deployment', retryable: false },
  E_TRANSPORT_NOT_ACCEPTABLE: { status: 409, title: 'No acceptable transport intersects client and deployment', retryable: false },
  E_TRANSPORT_CAPABILITY_UNSATISFIED: { status: 409, title: 'No transport declares the required capabilities', retryable: false },
  E_TRANSPORT_MALFORMED: { status: 409, title: 'Transport requirements are malformed', retryable: false },
  E_RESUME_UNAVAILABLE: { status: 409, title: 'Resume marker is not present in this stream', retryable: false },
  E_EVENT_TYPE_UNKNOWN: { status: 409, title: 'Unknown core-shaped AG-UI event type', retryable: false },
  E_EVENT_TYPE_MALFORMED: { status: 409, title: 'AG-UI event type is malformed', retryable: false },
  E_AUDIT_CHAIN_BROKEN: { status: 409, title: 'Session audit chain is broken', retryable: false },
  E_REPLAY_DIVERGED: { status: 409, title: 'Replay result digest diverged from the audit log', retryable: false },
  E_UI_UNKNOWN_ACTION: { status: 409, title: 'View has no such action', retryable: false },
  E_ACTION_FORWARDING_DISABLED: { status: 403, title: 'View action forwarding is disabled', retryable: false },
  E_ACTION_TARGET_UNAVAILABLE: { status: 404, title: 'View action control-plane target is not registered', retryable: false },
  E_LAYOUT_EMPTY: { status: 409, title: 'Layout has no panels', retryable: false },
  E_LAYOUT_NESTED: { status: 409, title: 'Layouts cannot nest layouts', retryable: false },
  E_LAYOUT_BAD_PANEL: { status: 409, title: 'Layout panel is malformed', retryable: false },
  E_NOT_A_LAYOUT: { status: 409, title: 'View is not a layout', retryable: false },
  E_WINDOW_OUT_OF_RANGE: { status: 409, title: 'Window cursor is beyond the collection', retryable: false },
  E_WINDOW_LIMIT_INVALID: { status: 409, title: 'Window limit must be a positive integer', retryable: false },
  E_WINDOW_FIELD_MISSING: { status: 409, title: 'Window field is absent from the payload', retryable: false },
  E_WINDOW_NOT_ARRAY: { status: 409, title: 'Window field is not an array', retryable: false },
  E_LOCALE_UNAVAILABLE: { status: 409, title: 'Requested locale is not served by this deployment', retryable: false },
  E_COPY_BAD_LOCALE: { status: 409, title: 'Locale tag or formatting options are malformed', retryable: false },
  E_COPY_LOCALE_REQUIRED: { status: 409, title: 'Formatting requires an explicit locale', retryable: false },
  E_COPY_BAD_CATALOG: { status: 409, title: 'Copy catalogue structure or key shape is malformed', retryable: false },
  E_DATA_SORT_MALFORMED: { status: 409, title: 'Result sort request is malformed', retryable: false },
  E_DATA_SORT_UNKNOWN_COLUMN: { status: 409, title: 'Result sort column is not present in the result set', retryable: false },
  E_AUDIT_BAD_ENTRY: { status: 409, title: 'Audit entry lacks an op or target', retryable: false },
  E_AUDIT_SEQ_GAP: { status: 409, title: 'Audit sequence numbers are not dense', retryable: false },
  E_AUDIT_UNKNOWN_OP: { status: 409, title: 'Replay has no handler for this audit op', retryable: false },
  E_WORKBENCH_STATE_CORRUPT: { status: 500, title: 'Persisted workbench session state is invalid', retryable: false },
  E_WORKBENCH_STATE_LOCKED: { status: 409, title: 'Workbench state file is locked by another process', retryable: true },
  E_WORKBENCH_STATE_PERSIST_FAILED: { status: 500, title: 'Persisted workbench session state could not be written', retryable: true },
  E_AI_BAD_REQUEST: { status: 422, title: 'AI request or provider descriptor is malformed', retryable: false },
  E_AI_LLM_NOT_CONFIGURED: { status: 503, title: 'LLM provider is not configured', retryable: false },
  E_AI_EMBEDDING_NOT_CONFIGURED: { status: 503, title: 'Embedding provider is not configured', retryable: false },
  E_AI_LLM_BAD_RESPONSE: { status: 502, title: 'LLM response is malformed', retryable: true },
  E_AI_EMBEDDING_BAD_RESPONSE: { status: 502, title: 'Embedding response is malformed', retryable: true },
  E_AI_LLM_TIMEOUT: { status: 504, title: 'LLM request timed out', retryable: true },
  E_AI_EMBEDDING_TIMEOUT: { status: 504, title: 'Embedding request timed out', retryable: true },
  E_AI_LLM_HTTP_STATUS: { status: 502, title: 'LLM provider returned an error status', retryable: true },
  E_AI_EMBEDDING_HTTP_STATUS: { status: 502, title: 'Embedding provider returned an error status', retryable: true },
  E_AI_LLM_TRANSPORT: { status: 502, title: 'LLM provider transport failed', retryable: true },
  E_AI_EMBEDDING_TRANSPORT: { status: 502, title: 'Embedding provider transport failed', retryable: true },
  E_AI_LLM_QUOTA_EXHAUSTED: { status: 429, title: 'LLM provider quota or rate limit exhausted', retryable: true },
  E_AI_EMBEDDING_QUOTA_EXHAUSTED: { status: 429, title: 'Embedding provider quota or rate limit exhausted', retryable: true },
  E_AI_PROVIDER_NOT_FOUND: { status: 404, title: 'No provider is registered for the token', retryable: false },
  E_AI_PROVIDER_TIE: { status: 409, title: 'Provider priority tie requires explicit selection', retryable: true },
  E_AI_PROVIDER_DUPLICATE: { status: 409, title: 'Provider id is already registered for the token', retryable: false },
  E_AI_BUDGET_EXCEEDED: { status: 429, title: 'AI token budget is exhausted', retryable: false },
  E_AI_DIMENSION_MISMATCH: { status: 422, title: 'Embedding dimensions differ from the configured width', retryable: false },
  E_AI_BATCH_LIMIT: { status: 422, title: 'Embedding batch exceeds the configured pending limit', retryable: false },
  E_AI_STATE_CORRUPT: { status: 500, title: 'Persisted AI state is invalid', retryable: false },
  E_AI_STATE_LOCKED: { status: 409, title: 'AI state file is locked by another process', retryable: true },
  E_AI_STATE_PERSIST_FAILED: { status: 500, title: 'Persisted AI state could not be written', retryable: true },
  E_MONITOR_BAD_PAYLOAD: { status: 422, title: 'Monitor ingestion payload is malformed', retryable: false },
  E_MONITOR_BAD_PROMETHEUS: { status: 400, title: 'Prometheus ingestion payload is malformed', retryable: false },
  E_MONITOR_BAD_PROMQL: { status: 400, title: 'Prometheus query is malformed', retryable: false },
  E_MONITOR_UNSUPPORTED_MEDIA: { status: 415, title: 'Prometheus ingestion media type is unsupported', retryable: false },
  E_MONITOR_COLUMNAR_CORRUPT: { status: 500, title: 'Monitor columnar segment is corrupt', retryable: true },
  E_AWS_BAD_CREDENTIALS: { status: 422, title: 'AWS credential descriptor is malformed', retryable: false },
  E_AWS_BAD_CONNECTORS: { status: 422, title: 'AWS connector registration is malformed', retryable: false },
  E_AWS_CONNECTOR_CONFLICT: { status: 409, title: 'AWS connector is already registered', retryable: false },
  E_AWS_CONNECTOR_NOT_FOUND: { status: 404, title: 'AWS connector is not registered', retryable: false },
  E_AWS_CONNECTORS_LIMIT: { status: 409, title: 'AWS connector registry is full', retryable: false },
  E_AWS_BAD_QUERY: { status: 422, title: 'AWS connector request is malformed', retryable: false },
  E_AWS_CONNECTOR_FAILED: { status: 502, title: 'AWS connector call failed', retryable: true },
  E_AWS_BAD_APPROVAL: { status: 422, title: 'AWS push approval request is malformed', retryable: false },
  E_AWS_APPROVAL_NOT_FOUND: { status: 404, title: 'AWS push approval is not recorded', retryable: false },
  E_AWS_APPROVAL_CONFLICT: { status: 409, title: 'AWS push approval is not pending', retryable: false },
  E_AWS_APPROVAL_FORBIDDEN: { status: 403, title: 'AWS push approval requires a different approver', retryable: false },
  E_AWS_APPROVAL_LIMIT: { status: 409, title: 'AWS push approval ledger is full', retryable: false },
  E_AWS_APPROVAL_EXPIRED: { status: 410, title: 'AWS push approval has expired', retryable: false },
  E_GCP_BAD_CREDENTIALS: { status: 422, title: 'GCP credential descriptor is malformed', retryable: false },
  E_GCP_BAD_CONNECTORS: { status: 422, title: 'GCP connector registration is malformed', retryable: false },
  E_GCP_CONNECTOR_CONFLICT: { status: 409, title: 'GCP connector is already registered', retryable: false },
  E_GCP_CONNECTOR_NOT_FOUND: { status: 404, title: 'GCP connector is not registered', retryable: false },
  E_GCP_CONNECTORS_LIMIT: { status: 409, title: 'GCP connector registry is full', retryable: false },
  E_GCP_BAD_QUERY: { status: 422, title: 'GCP connector request is malformed', retryable: false },
  E_GCP_CONNECTOR_FAILED: { status: 502, title: 'GCP connector call failed', retryable: true },
  E_CAPABILITY_UNSUPPORTED: { status: 403, title: 'Connector capability is not supported', retryable: false },
  E_MQS_BAD_REQUEST: { status: 422, title: 'MQS request is malformed', retryable: false },
  E_RESOURCE_NOT_FOUND: { status: 404, title: 'MQS resource not found', retryable: false },
  E_RESOURCE_CONFLICT: { status: 409, title: 'MQS resource already exists', retryable: false },
  E_INVALID_POLICY: { status: 422, title: 'MQS policy is invalid', retryable: false },
  E_MQS_SEEK_BEYOND_RETENTION: { status: 422, title: 'MQS seek target is outside retention', retryable: false },
  E_MQS_SNAPSHOT_NOT_FOUND: { status: 404, title: 'MQS snapshot not found', retryable: false },
  E_ACCESS_DENIED: { status: 403, title: 'MQS access denied', retryable: false },
  E_ALREADY_REGISTERED: { status: 409, title: 'MQS resource already registered', retryable: false },
  E_INVALID_EFFECT: { status: 422, title: 'MQS policy effect is invalid', retryable: false },
  E_UNKNOWN_UNIT: { status: 422, title: 'MQS operation unit is unknown', retryable: false },
  E_MISSING_UNITS: { status: 422, title: 'MQS operation set is empty', retryable: false },
  E_DUPLICATE_UNITS: { status: 422, title: 'MQS operation unit is duplicated', retryable: false },
  E_RANGE_HOLE: { status: 422, title: 'MQS operation set has a range hole', retryable: false },
  E_PARTIAL_FAILURE: { status: 422, title: 'MQS batch assignment failed', retryable: false },
  E_RESOURCE_TYPE_UNKNOWN: { status: 422, title: 'MQS resource type is unknown', retryable: false },
  E_ATTRIBUTE_UNKNOWN: { status: 422, title: 'MQS resource attribute is unknown', retryable: false },
  E_ATTRIBUTE_ENUM: { status: 422, title: 'MQS resource attribute is outside its enum', retryable: false },
  E_INVALID_RESOURCE_ID: { status: 422, title: 'MQS resource identifier is malformed', retryable: false },
  E_UNKNOWN_SOURCE: { status: 422, title: 'MQS resource source is unknown', retryable: false },
  E_MISSING_INTEGRITY: { status: 422, title: 'MQS resource integrity digest is missing', retryable: false },
  E_CONDITION_INVALID: { status: 422, title: 'MQS binding condition is invalid', retryable: false },
  E_ESCALATION_REFUSED: { status: 422, title: 'MQS operation set escalates beyond the grantor', retryable: false },
  E_VIRTUALIZATION_BAD_REQUEST: { status: 422, title: 'Virtualization request is malformed', retryable: false },
  E_CONNECTOR_KIND_UNKNOWN: { status: 404, title: 'Connector kind is unknown', retryable: false },
  E_CONNECTOR_CONFLICT: { status: 409, title: 'Connector id is already registered', retryable: false },
  E_CONNECTOR_UNKNOWN: { status: 404, title: 'Connector is not registered', retryable: false },
  E_CONNECTOR_UNREACHABLE: { status: 502, title: 'Connector backend is unreachable', retryable: true },
  E_PEER_REFUSED: { status: 502, title: 'Federation peer refused the request', retryable: true },
  E_PEER_PROTOCOL: { status: 502, title: 'Federation peer protocol error', retryable: true },
  E_DECISION_UNKNOWN: { status: 404, title: 'Pull decision is not recorded', retryable: false },
  E_DVS_BAD_APPROVAL: { status: 422, title: 'DVS pull approval request is malformed', retryable: false },
  E_DVS_PULL_APPROVAL_NOT_FOUND: { status: 404, title: 'DVS pull approval is not recorded', retryable: false },
  E_DVS_PULL_APPROVAL_CONFLICT: { status: 409, title: 'DVS pull approval is not in the required state', retryable: false },
  E_DVS_PULL_APPROVAL_FORBIDDEN: { status: 403, title: 'DVS pull approval cannot be decided by this principal', retryable: false },
  E_DVS_PULL_APPROVAL_LIMIT: { status: 409, title: 'DVS pull approval ledger is full', retryable: false },
  E_DVS_PULL_APPROVAL_EXPIRED: { status: 410, title: 'DVS pull approval has expired', retryable: false },
  E_DVS_POLICY_CONFLICT: { status: 409, title: 'DVS pull policy layers conflict', retryable: false },
  E_DVS_TENANT_FORBIDDEN: { status: 403, title: 'Connector is outside the requesting tenant scope', retryable: false },
  E_ONTOLOGY_BAD_QUERY: { status: 422, title: 'Ontology query or payload is malformed', retryable: false },
  E_ONTOLOGY_UNKNOWN_IRI: { status: 404, title: 'Ontology term is unknown', retryable: false },
  E_ONTOLOGY_EPOCH_FENCED: { status: 409, title: 'Ontology projection epoch is fenced', retryable: true },
  E_ONTOLOGY_UNKNOWN_PROJECTION: { status: 404, title: 'Ontology projection face is unknown', retryable: false },
  E_MAPPING_UNKNOWN_TERM: { status: 422, title: 'Mapping refers to an absent table or column', retryable: false },
  E_MAPPING_BASE_MISMATCH: { status: 412, title: 'Mapping patch base fingerprint does not match', retryable: false },
  E_MAPPING_TYPE_INCOMPATIBLE: { status: 422, title: 'Column type is incompatible with the property range', retryable: false },
  E_LEARNING_DANGLING_REFERENCE: { status: 422, title: 'Learning proposal references an absent ontology class', retryable: false },
  E_LEARNING_DUPLICATE_ENTITY: { status: 409, title: 'Learning proposal duplicates an existing entity IRI', retryable: false },
  E_HITL_ILLEGAL_TRANSITION: { status: 409, title: 'HITL proposal transition is not permitted', retryable: false },
  E_ONTOLOGY_LEARNING_DISABLED: { status: 404, title: 'Ontology learning is not enabled', retryable: false },
  E_CANDIDATE_NOT_FOUND: { status: 404, title: 'Learning candidate not found', retryable: false },
  E_GROUNDING_MODEL_EXISTS: { status: 409, title: 'Grounding model already exists', retryable: false },
  E_INTERRUPT_UNKNOWN: { status: 404, title: 'HITL interrupt is unknown', retryable: false },
  E_ONTOLOGY_JOB_CONTENTION: {
    status: 409,
    title: 'Ontology job allocation contended',
    retryable: true,
  },
  E_UPGRADE_UNAVAILABLE: { status: 503, title: 'Upgrade control requires upgrade ports on this node', retryable: false },
  E_UPGRADE_IN_PROGRESS: { status: 409, title: 'Another upgrade is still running on this node', retryable: true },
  E_EXTENSION_LOAD_FAILED: { status: 500, title: 'Extension version failed to load', retryable: true },
  E_EXTENSION_MANIFEST_INVALID: {
    status: 400,
    title: 'Extension release manifest is unreadable or invalid',
    retryable: false,
  },
  E_EXTENSION_RELEASE_APPROVAL_REQUIRED: {
    status: 409,
    title: 'Extension release manifest change requires approval',
    retryable: false,
  },
  E_EXTENSION_RELEASE_APPROVAL_REJECTED: {
    status: 409,
    title: 'Extension release manifest change was rejected',
    retryable: false,
  },
  E_EXTENSION_RELEASE_APPROVAL_EXPIRED: {
    status: 409,
    title: 'Extension release approval expired before a decision',
    retryable: false,
  },
  E_EXTENSION_RELEASE_FROZEN: {
    status: 409,
    title: 'Extension release change is inside a freeze window',
    retryable: true,
  },
  E_EXTENSION_RELEASE_STORE_FAILED: {
    status: 500,
    title: 'Persisted extension release ledger could not be read or written',
    retryable: true,
  },
  E_EXTENSION_RELEASE_FREEZE_WINDOW_EXISTS: {
    status: 409,
    title: 'Extension release freeze window already exists',
    retryable: false,
  },
  E_EXTENSION_RELEASE_QUORUM_REQUIRED: {
    status: 409,
    title: 'Extension release quorum approval required',
    retryable: false,
  },
  E_EXTENSION_RELEASE_QUORUM_STATE: {
    status: 409,
    title: 'Extension release quorum state conflict',
    retryable: false,
  },
  E_EXTENSION_RELEASE_CALLBACK_UNAVAILABLE: {
    status: 503,
    title: 'Extension release approval callbacks require a callback token',
    retryable: false,
  },
  E_EXTENSION_LIFECYCLE_UNAVAILABLE: {
    status: 503,
    title: 'Extension lifecycle control is not configured on this node',
    retryable: false,
  },
  E_EXTENSION_LIFECYCLE_UNKNOWN_SLOT: {
    status: 404,
    title: 'Extension slot has no lifecycle record',
    retryable: false,
  },
  E_EXTENSION_LIFECYCLE_UNKNOWN_VERSION: {
    status: 404,
    title: 'Extension version is not installed on this slot',
    retryable: false,
  },
  E_EXTENSION_LIFECYCLE_STATE: {
    status: 409,
    title: 'Extension lifecycle action is not allowed in the current state',
    retryable: false,
  },
  E_EXTENSION_LIFECYCLE_IN_PROGRESS: {
    status: 409,
    title: 'Another lifecycle action is still running on this slot',
    retryable: true,
  },
  E_EXTENSION_LIFECYCLE_HOOK_FAILED: {
    status: 500,
    title: 'Extension lifecycle hook failed',
    retryable: false,
  },
  E_EXTENSION_LIFECYCLE_ROLLOUT_FAILED: {
    status: 409,
    title: 'Extension rolling update did not complete',
    retryable: true,
  },
  E_EXTENSION_DOWNLOAD_FAILED: {
    status: 502,
    title: 'Extension package download failed',
    retryable: true,
  },
  E_EXTENSION_APPROVAL_DENIED: {
    status: 403,
    title: 'Extension lifecycle action was denied by the approval gate',
    retryable: false,
  },
  E_EXTENSION_APPROVAL_STATE: {
    status: 409,
    title: 'Extension approval is not pending',
    retryable: false,
  },
  E_EXTENSION_APPROVAL_GATE_FAILED: {
    status: 502,
    title: 'Extension approval gate did not return a usable decision',
    retryable: true,
  },
  E_EXTENSION_APPROVAL_LIMIT: {
    status: 429,
    title: 'Extension approval queue is full of pending requests',
    retryable: true,
  },
  E_EXTENSION_APPROVAL_FORBIDDEN: {
    status: 403,
    title: 'Extension approval actor is not permitted to decide',
    retryable: false,
  },
  E_EXTENSION_APPROVAL_DUPLICATE: {
    status: 409,
    title: 'Extension approval was already signed by this actor',
    retryable: false,
  },
  E_EXTENSION_APPROVAL_STORE_CORRUPT: {
    status: 500,
    title: 'Persisted extension approval ledger is invalid',
    retryable: false,
  },
  E_EXTENSION_APPROVAL_STORE_FAILED: {
    status: 500,
    title: 'Persisted extension approval ledger could not be read or written',
    retryable: true,
  },
  E_EXTENSION_ROLLOUT_STORE_CORRUPT: {
    status: 500,
    title: 'Persisted extension rollout ledger is invalid',
    retryable: false,
  },
  E_EXTENSION_ROLLOUT_STORE_FAILED: {
    status: 500,
    title: 'Persisted extension rollout ledger could not be read or written',
    retryable: true,
  },
  E_EXTENSION_ALARM_SEQUENCE_FAILED: {
    status: 500,
    title: 'Extension alarm sequence ledger could not be read or written',
    retryable: true,
  },
  E_EXTENSION_ALARM_ARCHIVE_FAILED: {
    status: 500,
    title: 'Extension alarm archive could not be read or written',
    retryable: true,
  },
  E_EXTENSION_ALARM_SUBSCRIBER_CORRUPT: {
    status: 500,
    title: 'Persisted extension alarm subscriber registry is invalid',
    retryable: false,
  },
  E_EXTENSION_ALARM_SUBSCRIBER_FAILED: {
    status: 500,
    title: 'Extension alarm subscriber registry could not be read or written',
    retryable: true,
  },
  E_EXTENSION_ALARM_SUBSCRIBER_LEASE_HELD: {
    status: 409,
    title: 'Extension alarm subscriber is leased to another consumer',
    retryable: true,
  },
  E_INTERNAL: { status: 500, title: 'Internal error', retryable: true },
};

/** Runtime guard for codes that exist in the product error catalog. */
export function isNovaErrorCode(value: string): value is NovaErrorCode {
  return Object.prototype.hasOwnProperty.call(CATALOG, value);
}

/**
 * Report whether a catalog error code is safe to retry automatically.
 * Unknown codes are not catalog errors and return `false`; callers that need
 * fail-open handling must check `isNovaErrorCode` first.
 */
export function isRetryableNovaErrorCode(value: string): boolean {
  return isNovaErrorCode(value) && CATALOG[value].retryable;
}

export class NovaError extends Error {
  declare readonly code: NovaErrorCode;
  declare readonly status: number;
  declare readonly title: string;
  declare readonly retryable: boolean;
  declare readonly detail: string | undefined;
  declare readonly context: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: NovaErrorCode,
    detail?: string,
    context?: Readonly<Record<string, unknown>>,
  ) {
    const spec = CATALOG[code];
    super(detail ?? spec.title);
    this.name = 'NovaError';
    this.code = code;
    this.status = spec.status;
    this.title = spec.title;
    this.retryable = spec.retryable;
    this.detail = detail;
    this.context = context;
  }

  /**
   * Extension packages own their error classes because they cannot import the
   * node package. Recognise the same structured shape so extension errors keep
   * their catalogue status and problem body across the package boundary.
   */
  static override [Symbol.hasInstance](value: unknown): boolean {
    if (!(value instanceof Error)) return false;
    const candidate = value as {
      code?: unknown;
      status?: unknown;
      title?: unknown;
      retryable?: unknown;
      toProblem?: unknown;
    };
    return (
      typeof candidate.code === 'string' &&
      isNovaErrorCode(candidate.code) &&
      typeof candidate.status === 'number' &&
      typeof candidate.title === 'string' &&
      typeof candidate.retryable === 'boolean' &&
      typeof candidate.toProblem === 'function'
    );
  }

  toProblem(): ProblemBody {
    return {
      type: `urn:novadb:error:${this.code}`,
      title: this.title,
      status: this.status,
      code: this.code,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
      retryable: this.retryable,
      engineWriteDelta: 0,
      ...(this.context === undefined ? {} : { context: this.context }),
    };
  }
}

/** Configuration errors are raised before any socket or WAL is opened. */
export class ConfigError extends Error {
  declare readonly path: string;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = 'ConfigError';
    this.path = path;
  }
}

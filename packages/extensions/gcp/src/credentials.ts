import { NovaError } from './errors.ts';

export const GCP_CREDENTIAL_PROVIDERS: readonly string[] = Object.freeze(['default', 'environment', 'service-account', 'metadata']);
export type GcpCredentialProvider = (typeof GCP_CREDENTIAL_PROVIDERS)[number];

export const GCP_CONNECTOR_KINDS = ['pubsub', 'bigquery', 'gcs'] as const;
export type GcpConnectorKind = (typeof GCP_CONNECTOR_KINDS)[number];

export interface GcpCredentialsConfig {
  readonly provider: GcpCredentialProvider;
  readonly expireAfterMs: number;
}

/** Durable storage port for the credential descriptor (never holds secrets). */
export interface GcpCredentialsPersistence {
  /** Stored descriptor config, or null when nothing was persisted yet. */
  load(): unknown;
  /** Persist the accepted descriptor config after an update. */
  save(config: GcpCredentialsConfig): void;
}

export interface GcpCredentialDescriptor {
  readonly chain: readonly string[];
  readonly provider: GcpCredentialProvider;
  readonly source: 'default-chain' | 'configured';
  readonly expireAfterMs: number;
  readonly secretsInConfig: false;
}

export const DEFAULT_GCP_CREDENTIALS: GcpCredentialsConfig = Object.freeze({
  provider: 'default',
  expireAfterMs: 900000,
});

export const DEFAULT_GCP_CHAIN: readonly string[] = Object.freeze(['environment', 'service-account', 'metadata']);

const SECRET_FIELDS = ['privateKey', 'clientSecret', 'accessToken'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseGcpCredentialsUpdate(body: unknown): GcpCredentialsConfig {
  if (!isRecord(body)) {
    throw new NovaError('E_GCP_BAD_CREDENTIALS', 'credential descriptor must be an object');
  }
  for (const field of SECRET_FIELDS) {
    if (field in body) {
      throw new NovaError('E_GCP_BAD_CREDENTIALS', `secret field ${field} must not be submitted; use credentialsRef`, {
        field,
      });
    }
  }
  const providerValue = body['provider'] === undefined ? 'default' : body['provider'];
  if (typeof providerValue !== 'string' || !GCP_CREDENTIAL_PROVIDERS.includes(providerValue)) {
    throw new NovaError('E_GCP_BAD_CREDENTIALS', `provider must be one of ${GCP_CREDENTIAL_PROVIDERS.join(', ')}`);
  }
  const expireValue = body['expireAfterMs'] === undefined ? 900000 : body['expireAfterMs'];
  if (
    typeof expireValue !== 'number' ||
    !Number.isInteger(expireValue) ||
    expireValue < 1000 ||
    expireValue > 86400000
  ) {
    throw new NovaError('E_GCP_BAD_CREDENTIALS', 'expireAfterMs must be an integer between 1000 and 86400000');
  }
  return Object.freeze({ provider: providerValue as GcpCredentialProvider, expireAfterMs: expireValue });
}

/**
 * Restore a persisted descriptor config. Storage is untrusted input: only the
 * two declared fields are accepted, secret fields are refused and anything
 * malformed falls back to the default chain so a corrupted file never grants
 * a descriptor it was not configured for.
 */
export function parseStoredGcpCredentials(snapshot: unknown): GcpCredentialsConfig {
  if (!isRecord(snapshot)) return DEFAULT_GCP_CREDENTIALS;
  for (const key of Object.keys(snapshot)) {
    if (key !== 'provider' && key !== 'expireAfterMs') return DEFAULT_GCP_CREDENTIALS;
  }
  try {
    return parseGcpCredentialsUpdate(snapshot);
  } catch {
    return DEFAULT_GCP_CREDENTIALS;
  }
}

export function gcpCredentialDescriptor(config: GcpCredentialsConfig): GcpCredentialDescriptor {
  return {
    chain: DEFAULT_GCP_CHAIN,
    provider: config.provider,
    source: config.provider === 'default' ? 'default-chain' : 'configured',
    expireAfterMs: config.expireAfterMs,
    secretsInConfig: false,
  };
}

export function connectorCapabilities(kind: GcpConnectorKind): readonly string[] {
  if (kind === 'pubsub') return Object.freeze(['stream', 'batch-read', 'batch-write']);
  if (kind === 'bigquery') return Object.freeze(['batch-read', 'batch-write']);
  return Object.freeze(['batch-read', 'batch-write']);
}

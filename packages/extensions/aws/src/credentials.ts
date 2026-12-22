import { NovaError } from './errors.ts';

export const AWS_CREDENTIAL_PROVIDERS: readonly string[] = Object.freeze(['default', 'env', 'ini', 'instance-metadata', 'token-file']);
export type AwsCredentialProvider = (typeof AWS_CREDENTIAL_PROVIDERS)[number];

export const AWS_CONNECTOR_KINDS = ['sqs', 'aurora', 'opensearch', 'dynamodb', 'cloudwatch-logs', 'cloudwatch-metrics', 'kinesis', 'sns', 's3'] as const;
export type AwsConnectorKind = (typeof AWS_CONNECTOR_KINDS)[number];

export interface AwsCredentialsConfig {
  readonly provider: AwsCredentialProvider;
  readonly expireAfterMs: number;
}

export interface AwsCredentialDescriptor {
  readonly chain: readonly string[];
  readonly provider: AwsCredentialProvider;
  readonly source: 'default-chain' | 'configured';
  readonly expireAfterMs: number;
  readonly secretsInConfig: false;
}

export const DEFAULT_AWS_CREDENTIALS: AwsCredentialsConfig = Object.freeze({
  provider: 'default',
  expireAfterMs: 900000,
});

export const DEFAULT_AWS_CHAIN: readonly string[] = Object.freeze(['env', 'ini', 'instance-metadata']);

const SECRET_FIELDS = ['accessKeyId', 'secretAccessKey', 'sessionToken'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseAwsCredentialsUpdate(body: unknown): AwsCredentialsConfig {
  if (!isRecord(body)) {
    throw new NovaError('E_AWS_BAD_CREDENTIALS', 'credential descriptor must be an object');
  }
  for (const field of SECRET_FIELDS) {
    if (field in body) {
      throw new NovaError('E_AWS_BAD_CREDENTIALS', `secret field ${field} must not be submitted; use credentialsRef`, {
        field,
      });
    }
  }
  const providerValue = body['provider'] === undefined ? 'default' : body['provider'];
  if (typeof providerValue !== 'string' || !AWS_CREDENTIAL_PROVIDERS.includes(providerValue)) {
    throw new NovaError('E_AWS_BAD_CREDENTIALS', `provider must be one of ${AWS_CREDENTIAL_PROVIDERS.join(', ')}`);
  }
  const expireValue = body['expireAfterMs'] === undefined ? 900000 : body['expireAfterMs'];
  if (
    typeof expireValue !== 'number' ||
    !Number.isInteger(expireValue) ||
    expireValue < 1000 ||
    expireValue > 86400000
  ) {
    throw new NovaError('E_AWS_BAD_CREDENTIALS', 'expireAfterMs must be an integer between 1000 and 86400000');
  }
  return Object.freeze({ provider: providerValue as AwsCredentialProvider, expireAfterMs: expireValue });
}

export function awsCredentialDescriptor(config: AwsCredentialsConfig): AwsCredentialDescriptor {
  return {
    chain: DEFAULT_AWS_CHAIN,
    provider: config.provider,
    source: config.provider === 'default' ? 'default-chain' : 'configured',
    expireAfterMs: config.expireAfterMs,
    secretsInConfig: false,
  };
}

export function connectorCapabilities(kind: AwsConnectorKind): readonly string[] {
  if (kind === 'sns') return Object.freeze(['batch-write']);
  if (kind === 'kinesis') return Object.freeze(['stream', 'batch-read', 'batch-write']);
  if (kind === 'dynamodb' || kind === 'opensearch') return Object.freeze(['batch-read', 'batch-write', 'cdc']);
  return Object.freeze(['batch-read', 'batch-write']);
}

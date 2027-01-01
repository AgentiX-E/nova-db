import {
  createCredentialChain,
  fromEnv,
  fromIni,
  fromInstanceMetadata,
  fromTokenFile,
} from '@aws-sdk/credential-providers';
import { DEFAULT_AWS_CHAIN, type AwsCredentialProvider, type AwsCredentialsConfig } from './credentials.ts';

/** Structural credential identity returned by every AWS SDK v3 provider. */
export interface AwsCredentialIdentity {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly expiration?: Date;
}

export type AwsCredentialSource = () => Promise<AwsCredentialIdentity>;

/** Second-party hook that wraps the base credential chain before expiry bounding. */
export type AwsCredentialSourceHook = (base: AwsCredentialSource) => AwsCredentialSource;

const CHAIN_ENTRIES: Readonly<Record<AwsCredentialProvider, readonly string[]>> = {
  default: DEFAULT_AWS_CHAIN,
  env: ['env'],
  ini: ['ini'],
  'instance-metadata': ['instance-metadata'],
  'token-file': ['token-file'],
};

const ENTRY_BUILDERS: Readonly<Record<string, () => AwsCredentialSource>> = {
  env: () => fromEnv() as unknown as AwsCredentialSource,
  ini: () => fromIni() as unknown as AwsCredentialSource,
  'instance-metadata': () => fromInstanceMetadata() as unknown as AwsCredentialSource,
  'token-file': () => fromTokenFile() as unknown as AwsCredentialSource,
};

/**
 * Build the SDK credential chain selected by the configured provider and bound
 * it to `expireAfterMs`. A second-party extension may wrap the base chain.
 */
export function createAwsCredentialSource(
  config: AwsCredentialsConfig,
  hook?: AwsCredentialSourceHook,
): AwsCredentialSource {
  const chain = CHAIN_ENTRIES[config.provider]!.map((entry) => ENTRY_BUILDERS[entry]!());
  const resolveChain = createCredentialChain(
    ...(chain as unknown as Parameters<typeof createCredentialChain>),
  ) as unknown as AwsCredentialSource;
  let cached: { readonly identity: AwsCredentialIdentity; readonly expiresAt: number } | null = null;
  const bounded: AwsCredentialSource = async () => {
    const now = Date.now();
    if (cached !== null && cached.expiresAt > now) return cached.identity;
    const identity = await resolveChain();
    const expiresAt = now + config.expireAfterMs;
    const boundedIdentity: AwsCredentialIdentity = { ...identity, expiration: new Date(expiresAt) };
    cached = { identity: boundedIdentity, expiresAt };
    return boundedIdentity;
  };
  return hook === undefined ? bounded : hook(bounded);
}

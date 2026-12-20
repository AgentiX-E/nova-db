/** Closed set of startup configuration values accepted by NovaDB. */
export type Profile = 'core' | 'analytics' | 'full';
export type AuthMode = 'none' | 'bearer';

export interface ListenConfig {
  readonly host: string;
  readonly port: number;
}

export interface AuthConfig {
  readonly mode: AuthMode;
  readonly tokens: readonly string[];
}

export interface StorageConfig {
  readonly fsync: boolean;
}

export interface LimitsConfig {
  readonly maxBodyBytes: number;
  readonly maxItemBytes: number;
  readonly maxBatchItems: number;
  readonly defaultPageSize: number;
  readonly maxPageSize: number;
  readonly requestsPerMinute: number;
}

/** Frozen, validated startup configuration (the only required field is dataDir). */
export interface UserConfig {
  readonly dataDir: string;
  readonly buckets: number;
  readonly groups: number;
  readonly replicationFactor: number;
  readonly readSlots: number;
  readonly profile: Profile;
  readonly listen: ListenConfig;
  readonly auth: AuthConfig;
  readonly storage: StorageConfig;
  readonly limits: LimitsConfig;
}

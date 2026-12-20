/** Languages accepted by the unified POST /queries entry point. */
export type QueryLang = 'sql' | 'cypher' | 'sparql' | 'assess';

export type QueryFreshness = 'LATEST' | 'READ_YOUR_WRITES';
export type QueryScope = 'GROUP' | 'ALL_GROUPS';

export interface QueryWatermark {
  readonly groupId: string;
  readonly lsn: number;
  readonly publishedWatermark: number;
}

export interface QueryPerGroupWatermark {
  readonly groupId: string;
  readonly lsn: number;
  readonly ok: boolean;
}

export interface QueryResponse {
  readonly rows: readonly unknown[];
  readonly total: number;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
  readonly offsetUsed: false;
  readonly watermark: QueryWatermark;
  readonly perGroupWatermark: readonly QueryPerGroupWatermark[];
  readonly operators: readonly string[];
  readonly algebraCoverage: readonly string[];
  readonly federated: false;
  readonly anchors: readonly never[];
  readonly snapshot: 'GROUP_SNAPSHOT' | 'NON_GLOBAL_SNAPSHOT' | 'ARCHIVE_SNAPSHOT';
  readonly manifestIds: readonly string[];
  readonly verdict: 'VERIFIED';
  readonly boundary: { readonly uncovered: readonly string[] };
  readonly degraded: false;
  readonly conforms?: boolean;
  readonly ruleSetId?: string;
  readonly shapeId?: string;
  readonly closureEpoch?: number;
  readonly closureDigest?: string;
  readonly reasoningProfile?: string;
}

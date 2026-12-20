/** Canonical N-Triples term tuple persisted with an ontology graph. */
export type OntologyTripleTuple = readonly [string, string, string];

/** Immutable ontology graph revision persisted in the committed log. */
export interface OntologyRecord {
  readonly ruleSetId: string;
  readonly shapeId?: string;
  readonly closureEpoch: number;
  readonly digest: string;
  readonly triples: readonly OntologyTripleTuple[];
}

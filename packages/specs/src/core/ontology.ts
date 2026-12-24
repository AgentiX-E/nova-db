/** Canonical triple tuple persisted for an ontology graph. */
export type OntologyTripleTuple = readonly [string, string, string];

/** One named graph persisted alongside an ontology dataset. */
export interface OntologyNamedGraph {
  readonly iri: string;
  readonly triples: readonly OntologyTripleTuple[];
}

/** Immutable ontology graph revision persisted in the committed log. */
export interface OntologyRecord {
  readonly ruleSetId: string;
  readonly shapeId?: string;
  readonly closureEpoch: number;
  readonly digest: string;
  readonly triples: readonly OntologyTripleTuple[];
  readonly namedGraphs?: readonly OntologyNamedGraph[];
}

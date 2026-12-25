/** Canonical triple tuple persisted for an ontology graph. */
export type OntologyTripleTuple = readonly [string, string, string];

/** One named graph persisted alongside an ontology dataset. */
export interface OntologyNamedGraph {
  readonly iri: string;
  readonly triples: readonly OntologyTripleTuple[];
}

/**
 * Graph Store ownership recorded on the reserved graph store rule set. Graphs
 * listed as owned shadow every other rule set in the tenant, while deleted
 * named graphs are hidden from merged reads.
 */
export interface GraphStoreState {
  readonly ownsDefaultGraph: boolean;
  readonly ownedNamedGraphs?: readonly string[];
  readonly deletedNamedGraphs?: readonly string[];
}

/** Immutable ontology graph revision persisted in the committed log. */
export interface OntologyRecord {
  readonly ruleSetId: string;
  readonly shapeId?: string;
  readonly closureEpoch: number;
  readonly digest: string;
  readonly triples: readonly OntologyTripleTuple[];
  readonly namedGraphs?: readonly OntologyNamedGraph[];
  readonly graphStore?: GraphStoreState;
}

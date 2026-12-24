import { RDF_TYPE_IRI, serializeTerm, type RdfTriple } from '../semantics/ontology.ts';

/** Predicate index used by derivation and shape validation. */
export type DerivationIndex = ReadonlyMap<string, readonly RdfTriple[]>;

/** Class membership maps derived from rdf:type triples. */
export interface IndexMaps {
  readonly byNode: Map<string, Set<string>>;
  readonly byClass: Map<string, Set<string>>;
}

export function subjectIri(triple: RdfTriple): string {
  return triple.subject.kind === 'iri' ? triple.subject.iri : serializeTerm(triple.subject);
}

export function objectIri(triple: RdfTriple): string | null {
  return triple.object.kind === 'iri' ? triple.object.iri : null;
}

export function groupByPredicate(triples: readonly RdfTriple[]): Map<string, RdfTriple[]> {
  const map = new Map<string, RdfTriple[]>();
  for (const triple of triples) {
    const list = map.get(triple.predicate);
    if (list === undefined) map.set(triple.predicate, [triple]);
    else list.push(triple);
  }
  return map;
}

export function at(index: DerivationIndex, predicate: string): readonly RdfTriple[] {
  return index.get(predicate) ?? [];
}

export function typeMaps(triples: readonly RdfTriple[]): IndexMaps {
  const byNode = new Map<string, Set<string>>();
  const byClass = new Map<string, Set<string>>();
  for (const triple of triples) {
    if (triple.predicate !== RDF_TYPE_IRI) continue;
    const cls = objectIri(triple);
    if (cls === null) continue;
    const node = subjectIri(triple);
    const classes = byNode.get(node);
    if (classes === undefined) byNode.set(node, new Set([cls]));
    else classes.add(cls);
    const nodes = byClass.get(cls);
    if (nodes === undefined) byClass.set(cls, new Set([node]));
    else nodes.add(node);
  }
  return { byNode, byClass };
}

/** Filter triples whose subject equals one IRI. */
export function countFor(
  list: readonly RdfTriple[] | undefined,
  subject: string,
): readonly RdfTriple[] {
  if (list === undefined) return [];
  return list.filter((triple) => triple.subject.kind === 'iri' && triple.subject.iri === subject);
}

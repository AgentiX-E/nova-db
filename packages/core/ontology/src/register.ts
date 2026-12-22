import { NovaError } from './support/errors.ts';

/** Capability bit that enables the deterministic ontology worker process. */
export const ONTOLOGY_CAPABILITY = 'ontology';
/** Capability bit that enables the federated I/O worker process. */
export const FEDERATED_SERVICE_CAPABILITY = 'federatedService';
/** Closed capability set owned by the kernel ontology projection. */
export const CORE_ONTOLOGY_CAPABILITIES = [
  ONTOLOGY_CAPABILITY,
  FEDERATED_SERVICE_CAPABILITY,
] as const;

/** A capability bit accepted by the kernel ontology projection. */
export type CoreOntologyCapability = (typeof CORE_ONTOLOGY_CAPABILITIES)[number];
/** Worker process entry names exported by this package. */
export type OntologyWorkerName = 'ontology-worker' | 'federated-worker';

/** One worker process the assembly must spawn for a declared capability. */
export interface OntologySpawn {
  readonly capability: CoreOntologyCapability;
  readonly worker: OntologyWorkerName;
  readonly entry: string;
}

const SPAWN_TABLE: Readonly<
  Record<CoreOntologyCapability, { readonly worker: OntologyWorkerName; readonly entry: string }>
> = {
  ontology: { worker: 'ontology-worker', entry: 'bin/ontology-worker.mjs' },
  federatedService: { worker: 'federated-worker', entry: 'bin/federated-worker.mjs' },
};

/** True when a string names a capability in the kernel ontology closed set. */
export function isCoreOntologyCapability(value: string): value is CoreOntologyCapability {
  return (CORE_ONTOLOGY_CAPABILITIES as readonly string[]).includes(value);
}

/**
 * Resolve the deterministic spawn plan for declared capabilities. Capabilities
 * outside the closed set are rejected rather than ignored, and a repeated
 * capability produces exactly one spawn decision.
 */
export function planOntologySpawns(capabilities: readonly string[]): readonly OntologySpawn[] {
  const spawns: OntologySpawn[] = [];
  for (const capability of capabilities) {
    if (!isCoreOntologyCapability(capability)) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `capability ${capability} is outside the core ontology closed set`,
        { capability },
      );
    }
    if (spawns.some((spawn) => spawn.capability === capability)) continue;
    const decision = SPAWN_TABLE[capability];
    spawns.push({ capability, worker: decision.worker, entry: decision.entry });
  }
  return spawns;
}

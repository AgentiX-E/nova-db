import { NovaError } from './errors.ts';

/** Closed capability set declared by the Workbench extension. */
export const WORKBENCH_CAPABILITY = 'workbench';

export const WORKBENCH_CAPABILITIES = [WORKBENCH_CAPABILITY] as const;

export type WorkbenchCapability = (typeof WORKBENCH_CAPABILITIES)[number];

const SPAWN_TABLE: Readonly<Record<WorkbenchCapability, string>> = Object.freeze({
  workbench: 'bin/workbench-gateway.mjs',
});

export interface WorkbenchSpawn {
  readonly capability: WorkbenchCapability;
  readonly worker: string;
  readonly entry: string;
}

export function isWorkbenchCapability(value: string): value is WorkbenchCapability {
  return value === WORKBENCH_CAPABILITY;
}

/**
 * Plan the Workbench worker spawns for the requested capabilities. Unknown
 * capabilities are rejected instead of being ignored, and duplicates collapse.
 */
export function planWorkbenchSpawns(capabilities: readonly string[]): readonly WorkbenchSpawn[] {
  const seen = new Set<WorkbenchCapability>();
  const spawns: WorkbenchSpawn[] = [];
  for (const capability of capabilities) {
    if (!isWorkbenchCapability(capability)) {
      throw new NovaError('E_VALIDATION_FAILED', `capability ${capability} is outside the Workbench closed set`, {
        capability,
      });
    }
    if (seen.has(capability)) continue;
    seen.add(capability);
    const entry = SPAWN_TABLE[capability];
    spawns.push({ capability, worker: 'workbench-gateway', entry });
  }
  return spawns;
}

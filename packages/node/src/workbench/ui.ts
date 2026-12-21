import type { RendererDescriptor, SharedDependency, UiManifest, UiManifestRenderer } from '@agentix-e/novadb-specs';
import { NovaError } from '../errors.ts';

export const WORKBENCH_UI_CONTRACT = Object.freeze({
  name: 'novadb.workbench.ui',
  major: 1,
  minor: 0,
});

const MODULE_PATH_PATTERN = /^\/(?!\/)[A-Za-z0-9_./-]*$/;
const EXPORT_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function validateModulePath(modulePath: string): void {
  if (!MODULE_PATH_PATTERN.test(modulePath) || modulePath.includes('..')) {
    throw new NovaError('E_UI_BAD_MODULE', `renderer module ${modulePath} must be a same-origin absolute path`, {
      module: modulePath,
    });
  }
}

function sharedImportPath(name: string): string {
  return `/ext/${name.replaceAll('@', '').replaceAll('/', '-')}.mjs`;
}

/**
 * Derive the browser launch manifest from the renderer registry and shared
 * dependency declarations. The manifest never branches on a kind: renderers
 * without a module are listed under `omitted`, not hidden by name.
 */
export function buildUiManifest(
  renderers: readonly RendererDescriptor[],
  shared: readonly SharedDependency[] = [],
): UiManifest {
  const entries: UiManifestRenderer[] = [];
  const omitted: string[] = [];
  const sharedNames = new Set(shared.map((dependency) => dependency.name));
  for (const renderer of renderers) {
    if (renderer.module === undefined) {
      omitted.push(renderer.name);
      continue;
    }
    validateModulePath(renderer.module);
    if (renderer.export === undefined || !EXPORT_PATTERN.test(renderer.export)) {
      throw new NovaError('E_UI_BAD_EXPORT', `renderer ${renderer.name} needs an identifier export`, {
        name: renderer.name,
      });
    }
    const requires = renderer.requires ?? [];
    for (const dependency of requires) {
      if (!sharedNames.has(dependency)) {
        throw new NovaError(
          'E_UI_UNDECLARED_SHARED_DEP',
          `renderer ${renderer.name} requires undeclared shared dependency ${dependency}`,
          { name: renderer.name, dependency },
        );
      }
    }
    entries.push({
      name: renderer.name,
      kinds: [...renderer.kinds],
      priority: renderer.priority,
      requiredPayload: [...renderer.requiredPayload],
      capabilities: [...renderer.capabilities],
      acceptsMajors: [...renderer.acceptsMajors],
      module: renderer.module,
      export: renderer.export,
      requires: [...requires],
    });
  }
  if (entries.length === 0) {
    throw new NovaError('E_UI_NO_RENDERER', 'no browser renderer is registered');
  }
  const imports: Record<string, string> = {};
  const nonShareable: string[] = [];
  for (const dependency of shared) {
    if (dependency.singleton) imports[dependency.name] = sharedImportPath(dependency.name);
    else nonShareable.push(dependency.name);
  }
  return {
    contract: { ...WORKBENCH_UI_CONTRACT },
    entry: '/workbench/ui/app.mjs',
    renderers: entries,
    omitted,
    shared: shared.map((dependency) => ({ ...dependency, consumers: [...dependency.consumers] })),
    importMap: { imports, nonShareable },
  };
}

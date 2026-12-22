/**
 * Structural view of the query engine the Workbench projection reads from.
 * The host injects the concrete engine; the extension never imports the core package.
 */
export interface WorkbenchQueryEngine {
  query(
    body: unknown,
    tenant: string,
  ): { readonly results: { readonly rows: readonly unknown[] } };
}

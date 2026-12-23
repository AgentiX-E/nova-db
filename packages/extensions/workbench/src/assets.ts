import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface UiAsset {
  readonly contentType: string;
  readonly body: string;
}

const ASSET_FILES: Readonly<Record<string, { readonly file: string; readonly contentType: string }>> = {
  '/workbench/ui': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/workbench/ui/': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/workbench/ui/app.mjs': { file: 'app.mjs', contentType: 'text/javascript; charset=utf-8' },
  '/workbench/ui/renderers.mjs': { file: 'renderers.mjs', contentType: 'text/javascript; charset=utf-8' },
  '/workbench/ui/chart-shape.mjs': { file: 'chart-shape.mjs', contentType: 'text/javascript; charset=utf-8' },
  '/workbench/ui/openui-runtime.js': { file: 'openui-runtime.js', contentType: 'text/javascript; charset=utf-8' },
  '/workbench/ui/style.css': { file: 'style.css', contentType: 'text/css; charset=utf-8' },
};

/** Every same-origin Workbench browser asset path served by the gateway. */
export const UI_ASSET_PATHS: readonly string[] = Object.freeze(Object.keys(ASSET_FILES));

/** Security headers attached to every Workbench browser asset. */
export const UI_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
});

const DIR = new URL('../ui/', import.meta.url);

/** Resolve one same-origin Workbench asset, or null when the path is not an asset. */
export function loadUiAsset(pathname: string): UiAsset | null {
  const entry = ASSET_FILES[pathname];
  if (entry === undefined) return null;
  return {
    contentType: entry.contentType,
    body: readFileSync(fileURLToPath(new URL(entry.file, DIR)), 'utf8'),
  };
}

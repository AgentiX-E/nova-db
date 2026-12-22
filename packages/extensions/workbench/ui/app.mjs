const formEl = document.querySelector('#workbench-form');
const layoutFormEl = document.querySelector('#layout-form');
const viewFormEl = document.querySelector('#view-form');
const questionEl = document.querySelector('#question');
const queryEl = document.querySelector('#query');
const tablesEl = document.querySelector('#tables');
const tenantEl = document.querySelector('#tenant');
const layoutIdEl = document.querySelector('#layout-id');
const viewIdEl = document.querySelector('#view-id');
const statusEl = document.querySelector('#status');
const errorEl = document.querySelector('#error');
const resultEl = document.querySelector('#result');
let manifestPromise = null;
const modulePromise = new Map();

function loadManifest() {
  if (manifestPromise === null) {
    manifestPromise = fetch('/workbench/ui/manifest')
      .then((response) => {
        if (!response.ok) throw new Error('manifest request failed');
        return response.json();
      })
      .then((body) => body.results);
  }
  return manifestPromise;
}

function loadModule(entry) {
  let pending = modulePromise.get(entry.module);
  if (pending === undefined) {
    pending = import(entry.module);
    modulePromise.set(entry.module, pending);
  }
  return pending;
}

function showError(message) {
  errorEl.hidden = false;
  errorEl.textContent = message;
}

function clearError() {
  errorEl.hidden = true;
  errorEl.textContent = '';
}

function beginRender(label) {
  clearError();
  resultEl.replaceChildren();
  resultEl.hidden = true;
  delete resultEl.dataset.renderer;
  delete resultEl.dataset.viewId;
  statusEl.dataset.state = 'loading';
  statusEl.textContent = label;
}

function finishRender(node, entry, view) {
  resultEl.replaceChildren(node);
  resultEl.hidden = false;
  resultEl.dataset.renderer = entry.name;
  resultEl.dataset.viewId = view.viewId;
  statusEl.dataset.state = 'ready';
  statusEl.textContent = `Rendered ${view.kind}.`;
}

/**
 * Resolve the renderer entry a view needs. A server-negotiated renderer name is
 * authoritative; without one the manifest is filtered with the same payload and
 * contract-major rules the server applies, preserving registry priority order.
 */
function rendererEntry(manifest, view, negotiated) {
  if (typeof negotiated === 'string') {
    const entry = manifest.renderers.find((renderer) => renderer.name === negotiated);
    if (entry !== undefined) return entry;
    if (manifest.omitted.includes(negotiated)) {
      throw new Error(`E_UI_NO_MODULE: renderer ${negotiated} has no browser module`);
    }
    throw new Error(`E_UI_NO_RENDERER: renderer ${negotiated} is not served by this manifest`);
  }
  const kind = view.kind;
  const candidates = manifest.renderers.filter((renderer) => renderer.kinds.includes(kind));
  if (candidates.length === 0) throw new Error(`E_UI_NO_RENDERER: no renderer covers view kind ${kind}`);
  const major = view.contract && typeof view.contract.major === 'number' ? view.contract.major : 1;
  const covered = candidates.filter((renderer) =>
    (renderer.acceptsMajors ?? [1]).includes(major),
  );
  if (covered.length === 0) {
    throw new Error(`E_UI_NO_RENDERER: no renderer accepts contract major ${major} for kind ${kind}`);
  }
  const keys = Object.keys(view.payload ?? {});
  const serviceable = covered.filter((renderer) =>
    (renderer.requiredPayload ?? []).every((key) => keys.includes(key)),
  );
  if (serviceable.length === 0) {
    throw new Error(`E_UI_NO_RENDERER: no renderer accepts the payload shape for kind ${kind}`);
  }
  return serviceable[0];
}

async function fetchRows(tenant, queryRef) {
  const response = await fetch(`/workbench/data/${encodeURIComponent(queryRef)}`, {
    headers: { 'x-nova-tenant': tenant },
  });
  const body = await response.json();
  if (!response.ok) throw new Error(`${body.code}: ${body.detail ?? body.title}`);
  return body.results.rows;
}

async function resolveEntry(view, negotiated) {
  const manifest = await loadManifest();
  return rendererEntry(manifest, view, negotiated);
}

async function renderEntry(entry, view, tenant) {
  const module = await loadModule(entry);
  const render = module[entry.export];
  if (typeof render !== 'function') throw new Error(`E_UI_BAD_EXPORT: ${entry.export}`);
  const queryRef = view.payload && typeof view.payload.queryRef === 'string' ? view.payload.queryRef : null;
  const rows = queryRef === null ? [] : await fetchRows(tenant, queryRef);
  const context = { renderView: (child) => renderView(child, tenant) };
  return render(view, rows, document, context);
}

async function renderView(view, tenant, negotiated) {
  const entry = await resolveEntry(view, negotiated);
  return renderEntry(entry, view, tenant);
}

async function run(event) {
  event.preventDefault();
  const tenant = tenantEl.value.trim() || 'default';
  const tables = tablesEl.value
    .split(',')
    .map((table) => table.trim())
    .filter((table) => table.length > 0);
  const jsonHeaders = { 'content-type': 'application/json', 'x-nova-tenant': tenant };
  beginRender('Compiling view...');
  try {
    const response = await fetch('/workbench/charts/compile', {
      method: 'POST',
      headers: jsonHeaders,
      body: JSON.stringify({
        question: questionEl.value,
        query: { lang: 'sql', tables, text: queryEl.value },
      }),
    });
    const body = await response.json();
    if (!response.ok) {
      throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    }
    const view = body.results.view;
    const entry = await resolveEntry(view);
    const node = await renderEntry(entry, view, tenant);
    finishRender(node, entry, view);
  } catch (error) {
    statusEl.dataset.state = 'error';
    statusEl.textContent = 'View could not be rendered.';
    showError(error instanceof Error ? error.message : String(error));
  }
}

async function runLayout(event) {
  event.preventDefault();
  const tenant = tenantEl.value.trim() || 'default';
  const layoutId = layoutIdEl.value.trim();
  beginRender('Loading layout...');
  try {
    const response = await fetch(`/workbench/layouts/${encodeURIComponent(layoutId)}`, {
      headers: { 'x-nova-tenant': tenant },
    });
    const body = await response.json();
    if (!response.ok) {
      throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    }
    const view = body.results.view;
    const entry = await resolveEntry(view);
    const node = await renderEntry(entry, view, tenant);
    finishRender(node, entry, view);
  } catch (error) {
    statusEl.dataset.state = 'error';
    statusEl.textContent = 'Layout could not be rendered.';
    showError(error instanceof Error ? error.message : String(error));
  }
}

async function runView(event) {
  event.preventDefault();
  const tenant = tenantEl.value.trim() || 'default';
  const viewId = viewIdEl.value.trim();
  beginRender('Loading view...');
  try {
    if (viewId.length === 0) throw new Error('E_VIEW_BAD_INPUT: view id is required');
    const response = await fetch(`/workbench/views/${encodeURIComponent(viewId)}`, {
      headers: { 'x-nova-tenant': tenant },
    });
    const body = await response.json();
    if (!response.ok) {
      throw new Error(`${body.code}: ${body.detail ?? body.title}`);
    }
    const view = body.results.view;
    const entry = await resolveEntry(view, body.results.renderer);
    const node = await renderEntry(entry, view, tenant);
    finishRender(node, entry, view);
  } catch (error) {
    statusEl.dataset.state = 'error';
    statusEl.textContent = 'View could not be rendered.';
    showError(error instanceof Error ? error.message : String(error));
  }
}

formEl.addEventListener('submit', run);
layoutFormEl.addEventListener('submit', runLayout);
viewFormEl.addEventListener('submit', runView);

loadManifest()
  .then(() => {
    document.documentElement.dataset.workbench = 'ready';
  })
  .catch((error) => {
    statusEl.dataset.state = 'error';
    statusEl.textContent = 'View could not be rendered.';
    showError(error instanceof Error ? error.message : String(error));
  });

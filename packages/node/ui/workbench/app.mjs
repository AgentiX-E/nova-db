const formEl = document.querySelector('#workbench-form');
const layoutFormEl = document.querySelector('#layout-form');
const questionEl = document.querySelector('#question');
const queryEl = document.querySelector('#query');
const tablesEl = document.querySelector('#tables');
const tenantEl = document.querySelector('#tenant');
const layoutIdEl = document.querySelector('#layout-id');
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

function rendererEntry(manifest, kind) {
  const entry = manifest.renderers.find((renderer) => renderer.kinds.includes(kind));
  if (entry === undefined) throw new Error(`E_UI_NO_RENDERER: ${kind}`);
  return entry;
}

async function fetchRows(tenant, queryRef) {
  const response = await fetch(`/workbench/data/${encodeURIComponent(queryRef)}`, {
    headers: { 'x-nova-tenant': tenant },
  });
  const body = await response.json();
  if (!response.ok) throw new Error(`${body.code}: ${body.detail ?? body.title}`);
  return body.results.rows;
}

async function renderView(view, tenant) {
  const manifest = await loadManifest();
  const entry = rendererEntry(manifest, view.kind);
  const module = await loadModule(entry);
  const render = module[entry.export];
  if (typeof render !== 'function') throw new Error(`E_UI_BAD_EXPORT: ${entry.export}`);
  const queryRef = view.payload && typeof view.payload.queryRef === 'string' ? view.payload.queryRef : null;
  const rows = queryRef === null ? [] : await fetchRows(tenant, queryRef);
  const context = { renderView: (child) => renderView(child, tenant) };
  return render(view, rows, document, context);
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
    const node = await renderView(view, tenant);
    const manifest = await loadManifest();
    finishRender(node, rendererEntry(manifest, view.kind), view);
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
    const node = await renderView(view, tenant);
    const manifest = await loadManifest();
    finishRender(node, rendererEntry(manifest, view.kind), view);
  } catch (error) {
    statusEl.dataset.state = 'error';
    statusEl.textContent = 'Layout could not be rendered.';
    showError(error instanceof Error ? error.message : String(error));
  }
}

formEl.addEventListener('submit', run);
layoutFormEl.addEventListener('submit', runLayout);

loadManifest()
  .then(() => {
    document.documentElement.dataset.workbench = 'ready';
  })
  .catch((error) => {
    statusEl.dataset.state = 'error';
    statusEl.textContent = 'View could not be rendered.';
    showError(error instanceof Error ? error.message : String(error));
  });

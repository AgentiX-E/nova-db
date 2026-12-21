const formEl = document.querySelector('#workbench-form');
const questionEl = document.querySelector('#question');
const queryEl = document.querySelector('#query');
const tablesEl = document.querySelector('#tables');
const tenantEl = document.querySelector('#tenant');
const statusEl = document.querySelector('#status');
const errorEl = document.querySelector('#error');
const resultEl = document.querySelector('#result');
let manifestPromise = null;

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

function showError(message) {
  errorEl.hidden = false;
  errorEl.textContent = message;
}

function clearError() {
  errorEl.hidden = true;
  errorEl.textContent = '';
}

async function run(event) {
  event.preventDefault();
  clearError();
  resultEl.replaceChildren();
  resultEl.hidden = true;
  delete resultEl.dataset.renderer;
  statusEl.dataset.state = 'loading';
  statusEl.textContent = 'Compiling view...';
  const tenant = tenantEl.value.trim() || 'default';
  const tables = tablesEl.value
    .split(',')
    .map((table) => table.trim())
    .filter((table) => table.length > 0);
  const jsonHeaders = { 'content-type': 'application/json', 'x-nova-tenant': tenant };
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
    const queryRef = view.payload.queryRef;
    const dataResponse = await fetch(`/workbench/data/${encodeURIComponent(queryRef)}`, {
      headers: { 'x-nova-tenant': tenant },
    });
    const dataBody = await dataResponse.json();
    if (!dataResponse.ok) {
      throw new Error(`${dataBody.code}: ${dataBody.detail ?? dataBody.title}`);
    }
    const rows = dataBody.results.rows;
    const manifest = await loadManifest();
    const entry = manifest.renderers.find((renderer) => renderer.kinds.includes(view.kind));
    if (entry === undefined) throw new Error(`E_UI_NO_RENDERER: ${view.kind}`);
    const module = await import(entry.module);
    const render = module[entry.export];
    if (typeof render !== 'function') throw new Error(`E_UI_BAD_EXPORT: ${entry.export}`);
    const node = render(view, rows, document);
    resultEl.replaceChildren(node);
    resultEl.hidden = false;
    resultEl.dataset.renderer = entry.name;
    statusEl.dataset.state = 'ready';
    statusEl.textContent = `Rendered ${view.kind} with ${rows.length} row${rows.length === 1 ? '' : 's'}.`;
  } catch (error) {
    statusEl.dataset.state = 'error';
    statusEl.textContent = 'View could not be rendered.';
    showError(error instanceof Error ? error.message : String(error));
  }
}

formEl.addEventListener('submit', run);

loadManifest()
  .then(() => {
    document.documentElement.dataset.workbench = 'ready';
  })
  .catch((error) => {
    statusEl.dataset.state = 'error';
    statusEl.textContent = 'View could not be rendered.';
    showError(error instanceof Error ? error.message : String(error));
  });

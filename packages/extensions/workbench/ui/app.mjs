const formEl = document.querySelector('#workbench-form');
const layoutFormEl = document.querySelector('#layout-form');
const viewFormEl = document.querySelector('#view-form');
const questionEl = document.querySelector('#question');
const queryEl = document.querySelector('#query');
const tablesEl = document.querySelector('#tables');
const tenantEl = document.querySelector('#tenant');
const layoutIdEl = document.querySelector('#layout-id');
const viewIdEl = document.querySelector('#view-id');
const streamFormEl = document.querySelector('#stream-form');
const streamViewIdEl = document.querySelector('#stream-view-id');
const streamStatusEl = document.querySelector('#stream-status');
const streamErrorEl = document.querySelector('#stream-error');
const streamTextEl = document.querySelector('#stream-text');
const streamEventsEl = document.querySelector('#stream-events');
const streamResumeEl = document.querySelector('#stream-resume');
const streamExportEl = document.querySelector('#stream-export');
let lastStreamEventId = null;
let streamAbort = null;
const STREAM_MAX_ATTEMPTS = 3;
const STREAM_RETRY_DELAY_MS = 25;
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

async function fetchRows(tenant, queryRef, sort) {
  const query =
    sort === undefined
      ? ''
      : `?sort=${encodeURIComponent(sort.column)}&order=${encodeURIComponent(sort.order)}`;
  const response = await fetch(`/workbench/data/${encodeURIComponent(queryRef)}${query}`, {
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
  const context = {
    renderView: (child) => renderView(child, tenant),
    loadRows: (ref, sort) => fetchRows(tenant, ref, sort),
  };
  return render(view, rows, document, context);
}

async function renderView(view, tenant, negotiated) {
  const entry = await resolveEntry(view, negotiated);
  return renderEntry(entry, view, tenant);
}

function parseStreamFrames(text) {
  const events = [];
  for (const frame of text.split('\n\n')) {
    if (frame.trim().length === 0) continue;
    let id = null;
    let name = null;
    const dataLines = [];
    for (const line of frame.split('\n')) {
      if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('event:')) name = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) continue;
    const data = JSON.parse(dataLines.join('\n'));
    events.push({ id, name: name ?? data.type, data });
  }
  return events;
}

function describeStreamEvent(name, data) {
  if (name === 'RUN_STARTED') return `Run ${data.runId} on thread ${data.threadId}`;
  if (name === 'STEP_STARTED') return `Step ${data.stepName} started`;
  if (name === 'STEP_FINISHED') return `Step ${data.stepName} finished`;
  if (name === 'STATE_SNAPSHOT') return 'State snapshot applied';
  if (name === 'TEXT_MESSAGE_START') return `Message ${data.messageId} started`;
  if (name === 'TEXT_MESSAGE_CONTENT') return typeof data.delta === 'string' ? data.delta : '';
  if (name === 'TEXT_MESSAGE_END') return `Message ${data.messageId} ended`;
  if (name === 'CUSTOM') return `Custom ${String(data.name)}`;
  if (name === 'RUN_FINISHED') return 'Run finished';
  if (name === 'RUN_ERROR') return `Run error: ${String(data.message)}`;
  return '';
}

function clearStreamPanel() {
  clearError();
  streamErrorEl.hidden = true;
  streamErrorEl.textContent = '';
  streamEventsEl.replaceChildren();
  streamTextEl.textContent = '';
  streamResumeEl.hidden = true;
  streamExportEl.hidden = true;
  delete streamStatusEl.dataset.reconnects;
}

function showStreamError(message) {
  streamStatusEl.dataset.state = 'error';
  streamStatusEl.textContent = 'Stream could not be loaded.';
  streamErrorEl.hidden = false;
  streamErrorEl.textContent = message;
}

function appendStreamEvents(events) {
  let transcript = streamTextEl.textContent ?? '';
  for (const event of events) {
    const item = document.createElement('li');
    item.dataset.eventType = event.name;
    const code = document.createElement('code');
    code.textContent = event.name;
    const summary = document.createElement('span');
    const seq = event.data && typeof event.data.seq === 'number' ? `#${event.data.seq} ` : '';
    const text = describeStreamEvent(event.name, event.data);
    summary.textContent = ` ${seq}${text}`;
    item.append(code, summary);
    streamEventsEl.append(item);
    if (event.name === 'TEXT_MESSAGE_CONTENT' && typeof event.data.delta === 'string') {
      transcript += event.data.delta;
    }
  }
  streamTextEl.textContent = transcript;
}

function streamSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function streamFailure(message, transient) {
  const error = new Error(message);
  error.transient = transient;
  return error;
}

async function requestStream(viewId, resume) {
  const tenant = tenantEl.value.trim() || 'default';
  if (viewId.length === 0) throw new Error('E_VIEW_BAD_INPUT: view id is required');
  if (streamAbort !== null) streamAbort.abort();
  const controller = new AbortController();
  streamAbort = controller;
  try {
    for (let attempt = 1; ; attempt += 1) {
      const headers = { 'x-nova-tenant': tenant };
      if ((resume || attempt > 1) && lastStreamEventId !== null) headers['last-event-id'] = lastStreamEventId;
      let response;
      let events;
      try {
        response = await fetch(`/workbench/stream?viewId=${encodeURIComponent(viewId)}`, {
          headers,
          signal: controller.signal,
        });
        if (!response.ok) {
          const body = await response.json().catch(() => ({}));
          const transient = response.status === 429 || response.status >= 500;
          throw streamFailure(
            `${body.code ?? `HTTP ${response.status}`}: ${body.detail ?? body.title ?? response.statusText}`,
            transient,
          );
        }
        const text = await response.text();
        events = parseStreamFrames(text);
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') throw error;
        const retryable = error instanceof TypeError || (error instanceof Error && error.transient === true);
        if (!retryable || attempt >= STREAM_MAX_ATTEMPTS) throw error;
        streamStatusEl.dataset.state = 'reconnecting';
        streamStatusEl.textContent = `Reconnecting stream (attempt ${attempt + 1} of ${STREAM_MAX_ATTEMPTS})...`;
        await streamSleep(STREAM_RETRY_DELAY_MS * attempt);
        continue;
      }
      for (const event of events) {
        if (typeof event.id === 'string' && event.id.length > 0) lastStreamEventId = event.id;
      }
      appendStreamEvents(events);
      streamResumeEl.hidden = lastStreamEventId === null;
      streamExportEl.hidden = streamEventsEl.childElementCount === 0;
      const retries = attempt - 1;
      const prefix = resume ? 'Stream resumed' : 'Stream complete';
      const suffix = retries > 0 ? ` after reconnect (${retries})` : '';
      const count = events.length === 0 ? 'up to date.' : `${events.length} events.`;
      streamStatusEl.dataset.state = 'complete';
      streamStatusEl.dataset.reconnects = String(retries);
      streamStatusEl.textContent = `${prefix}${suffix}: ${count}`;
      return;
    }
  } finally {
    if (streamAbort === controller) streamAbort = null;
  }
}

async function exportTranscript() {
  const tenant = tenantEl.value.trim() || 'default';
  const viewId = streamViewIdEl.value.trim();
  streamErrorEl.hidden = true;
  streamErrorEl.textContent = '';
  try {
    const response = await fetch(`/workbench/transcript?viewId=${encodeURIComponent(viewId)}`, {
      headers: { 'x-nova-tenant': tenant },
    });
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(`${body.code ?? `HTTP ${response.status}`}: ${body.detail ?? body.title ?? response.statusText}`);
    }
    const disposition = response.headers.get('content-disposition') ?? '';
    const match = /filename="([^"]+)"/.exec(disposition);
    const filename = match === null ? 'workbench-transcript.md' : match[1];
    const blobUrl = URL.createObjectURL(await response.blob());
    const anchor = document.createElement('a');
    anchor.href = blobUrl;
    anchor.download = filename;
    anchor.click();
    URL.revokeObjectURL(blobUrl);
  } catch (error) {
    streamStatusEl.dataset.state = 'error';
    streamStatusEl.textContent = 'Transcript could not be exported.';
    streamErrorEl.hidden = false;
    streamErrorEl.textContent = error instanceof Error ? error.message : String(error);
  }
}

async function openStream(event) {
  event.preventDefault();
  clearError();
  clearStreamPanel();
  lastStreamEventId = null;
  streamStatusEl.dataset.state = 'loading';
  streamStatusEl.textContent = 'Loading stream...';
  const viewId = streamViewIdEl.value.trim();
  try {
    await requestStream(viewId, false);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    showStreamError(error instanceof Error ? error.message : String(error));
  }
}

async function resumeStream() {
  clearError();
  streamErrorEl.hidden = true;
  streamErrorEl.textContent = '';
  if (lastStreamEventId === null) return;
  streamStatusEl.dataset.state = 'loading';
  streamStatusEl.textContent = 'Resuming stream...';
  const viewId = streamViewIdEl.value.trim();
  try {
    await requestStream(viewId, true);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return;
    showStreamError(error instanceof Error ? error.message : String(error));
  }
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
streamFormEl.addEventListener('submit', openStream);
streamResumeEl.addEventListener('click', resumeStream);
streamExportEl.addEventListener('click', exportTranscript);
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

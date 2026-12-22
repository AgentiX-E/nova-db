const SVG_NS = 'http://www.w3.org/2000/svg';

function svgElement(doc, name, attributes = {}) {
  const node = doc.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attributes)) {
    node.setAttribute(key, String(value));
  }
  return node;
}

function formatCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function measureColumn(rows, columns, category) {
  for (const column of columns) {
    if (column === category) continue;
    const sample = rows.find((row) => row[column] !== null && row[column] !== undefined);
    if (sample !== undefined && typeof sample[column] === 'number') return column;
  }
  return columns.find((column) => column !== category);
}

function renderFigure(doc, view, rows, columns) {
  const alt = typeof view.payload.alt === 'string' ? view.payload.alt : 'Chart';
  const mark = typeof view.payload.mark === 'string' ? view.payload.mark : 'bar';
  const figure = doc.createElement('figure');
  figure.className = 'chart';
  figure.dataset.mark = mark;
  const caption = doc.createElement('figcaption');
  caption.textContent = typeof view.title === 'string' ? view.title : alt;
  figure.appendChild(caption);
  const category = columns[0];
  const measure = measureColumn(rows, columns, category);
  if (category === undefined || measure === undefined) {
    const note = doc.createElement('p');
    note.textContent = 'The result set has no numeric measure to draw.';
    figure.appendChild(note);
    return figure;
  }
  const titleId = `${view.viewId}-svg-title`;
  const svg = svgElement(doc, 'svg', {
    viewBox: '0 0 640 300',
    role: 'img',
    'aria-labelledby': titleId,
    class: 'chart-svg',
  });
  const title = svgElement(doc, 'title', { id: titleId });
  title.textContent = alt;
  svg.appendChild(title);
  const labels = rows.map((row) => String(row[category]));
  const values = rows.map((row) => {
    const raw = row[measure];
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : Number(raw) || 0;
  });
  const max = Math.max(1, ...values.map((value) => Math.abs(value)));
  const plotX = 64;
  const plotY = 32;
  const plotW = 536;
  const plotH = 196;
  const slot = plotW / Math.max(1, values.length);
  const zeroY = plotY + plotH;
  const axis = svgElement(doc, 'line', {
    x1: plotX,
    y1: zeroY,
    x2: plotX + plotW,
    y2: zeroY,
    class: 'axis',
  });
  svg.appendChild(axis);
  if (mark === 'line') {
    const points = values
      .map((value, index) => `${plotX + slot * (index + 0.5)},${zeroY - (Math.max(0, value) / max) * plotH}`)
      .join(' ');
    svg.appendChild(svgElement(doc, 'polyline', { points, class: 'line', fill: 'none' }));
    values.forEach((value, index) => {
      const cx = plotX + slot * (index + 0.5);
      const cy = zeroY - (Math.max(0, value) / max) * plotH;
      svg.appendChild(svgElement(doc, 'circle', { cx, cy, r: 4, class: 'point' }));
    });
  } else {
    values.forEach((value, index) => {
      const height = (Math.max(0, value) / max) * plotH;
      const x = plotX + slot * index + slot * 0.18;
      const width = slot * 0.64;
      svg.appendChild(
        svgElement(doc, 'rect', {
          x,
          y: zeroY - height,
          width,
          height,
          rx: 2,
          class: 'bar',
        }),
      );
    });
  }
  values.forEach((value, index) => {
    const cx = plotX + slot * (index + 0.5);
    const label = svgElement(doc, 'text', {
      x: cx,
      y: zeroY + 20,
      'text-anchor': 'middle',
      class: 'tick-label',
    });
    label.textContent = labels[index].slice(0, 12);
    svg.appendChild(label);
    const reading = svgElement(doc, 'text', {
      x: cx,
      y: zeroY - (Math.max(0, value) / max) * plotH - 8,
      'text-anchor': 'middle',
      class: 'value-label',
    });
    reading.textContent = formatCell(value);
    svg.appendChild(reading);
  });
  figure.appendChild(svg);
  return figure;
}

function renderTable(doc, alt, rows, columns) {
  const table = doc.createElement('table');
  const caption = doc.createElement('caption');
  caption.textContent = `Data for ${alt}`;
  table.appendChild(caption);
  const thead = doc.createElement('thead');
  const headRow = doc.createElement('tr');
  for (const column of columns) {
    const th = doc.createElement('th');
    th.scope = 'col';
    th.textContent = column;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);
  const tbody = doc.createElement('tbody');
  for (const row of rows) {
    const tr = doc.createElement('tr');
    for (const column of columns) {
      const td = doc.createElement('td');
      td.textContent = formatCell(row[column]);
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  return table;
}

/** Render a `chart.board` descriptor with rows fetched by reference. */
export function renderChartBoard(view, rows, doc) {
  const section = doc.createElement('section');
  section.className = 'view';
  section.dataset.viewId = view.viewId;
  section.dataset.kind = view.kind;
  const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
  const alt = typeof view.payload.alt === 'string' ? view.payload.alt : 'Chart';
  section.appendChild(renderFigure(doc, view, rows, columns));
  const tableWrap = doc.createElement('div');
  tableWrap.className = 'table-wrap';
  tableWrap.appendChild(renderTable(doc, alt, rows, columns));
  section.appendChild(tableWrap);
  return section;
}

function resolvePageSize(payload) {
  const raw = payload.pageSize;
  if (raw === undefined) return null;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 1000) {
    throw new Error('E_UI_BAD_PAGE_SIZE: pageSize must be an integer between 1 and 1000');
  }
  return raw;
}

function comparePresentCells(left, right) {
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  const leftText = formatCell(left);
  const rightText = formatCell(right);
  return leftText < rightText ? -1 : leftText > rightText ? 1 : 0;
}

function sortedRows(rows, column, direction) {
  if (column === null) return rows;
  const sign = direction === 'descending' ? -1 : 1;
  return [...rows].sort((left, right) => {
    const a = left[column];
    const b = right[column];
    const aMissing = a === null || a === undefined;
    const bMissing = b === null || b === undefined;
    if (aMissing || bMissing) return aMissing === bMissing ? 0 : aMissing ? 1 : -1;
    return comparePresentCells(a, b) * sign;
  });
}

/** Render a `workbench.table` descriptor with sortable columns and optional paging. */
export function renderTableBoard(view, rows, doc) {
  const payload = view.payload ?? {};
  const alt =
    typeof payload.alt === 'string' && payload.alt.length > 0
      ? payload.alt
      : typeof view.title === 'string' && view.title.length > 0
        ? view.title
        : 'Table';
  let columns;
  if (payload.columns === undefined) {
    columns = rows.length > 0 ? Object.keys(rows[0]) : [];
  } else if (
    Array.isArray(payload.columns) &&
    payload.columns.every((column) => typeof column === 'string' && column.length > 0)
  ) {
    columns = payload.columns;
  } else {
    throw new Error('E_UI_BAD_COLUMNS: table columns must be an array of non-empty strings');
  }
  const pageSize = resolvePageSize(payload);

  const state = { sortColumn: null, sortDirection: null, page: 0 };
  const section = doc.createElement('section');
  section.className = 'view';
  section.dataset.viewId = view.viewId;
  section.dataset.kind = view.kind;

  const tableWrap = doc.createElement('div');
  tableWrap.className = 'table-wrap';
  const table = doc.createElement('table');
  const caption = doc.createElement('caption');
  caption.textContent = `Data for ${alt}`;
  table.appendChild(caption);
  const thead = doc.createElement('thead');
  const headRow = doc.createElement('tr');
  const headers = new Map();
  for (const column of columns) {
    const th = doc.createElement('th');
    th.scope = 'col';
    th.dataset.column = column;
    th.setAttribute('aria-sort', 'none');
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'sort-toggle';
    button.textContent = column;
    button.addEventListener('click', () => {
      if (state.sortColumn !== column) {
        state.sortColumn = column;
        state.sortDirection = 'ascending';
      } else if (state.sortDirection === 'ascending') {
        state.sortDirection = 'descending';
      } else {
        state.sortColumn = null;
        state.sortDirection = null;
      }
      state.page = 0;
      renderTableState();
    });
    th.appendChild(button);
    headRow.appendChild(th);
    headers.set(column, th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);
  const tbody = doc.createElement('tbody');
  table.appendChild(tbody);
  tableWrap.appendChild(table);
  section.appendChild(tableWrap);

  let pager = null;
  let pageStatus = null;
  let prevButton = null;
  let nextButton = null;

  function totalPages() {
    if (pageSize === null) return 1;
    return Math.max(1, Math.ceil(rows.length / pageSize));
  }

  function renderTableState() {
    for (const [column, th] of headers) {
      th.setAttribute('aria-sort', state.sortColumn === column ? state.sortDirection : 'none');
    }
    const ordered = sortedRows(rows, state.sortColumn, state.sortDirection);
    const pages = totalPages();
    if (state.page >= pages) state.page = pages - 1;
    const start = pageSize === null ? 0 : state.page * pageSize;
    const end = pageSize === null ? ordered.length : Math.min(ordered.length, start + pageSize);
    tbody.replaceChildren();
    for (const row of ordered.slice(start, end)) {
      const tr = doc.createElement('tr');
      for (const column of columns) {
        const td = doc.createElement('td');
        td.textContent = formatCell(row[column]);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    if (pager !== null) {
      prevButton.disabled = state.page === 0;
      nextButton.disabled = state.page >= pages - 1;
      pageStatus.textContent = `Page ${state.page + 1} of ${pages} (rows ${start + 1}-${end} of ${ordered.length})`;
    }
  }

  if (pageSize !== null && rows.length > pageSize) {
    pager = doc.createElement('div');
    pager.className = 'table-pager';
    pager.setAttribute('role', 'group');
    pager.setAttribute('aria-label', 'Table pagination');
    prevButton = doc.createElement('button');
    prevButton.type = 'button';
    prevButton.textContent = 'Previous';
    prevButton.addEventListener('click', () => {
      if (state.page > 0) {
        state.page -= 1;
        renderTableState();
      }
    });
    pageStatus = doc.createElement('span');
    pageStatus.className = 'table-status';
    pageStatus.setAttribute('aria-live', 'polite');
    nextButton = doc.createElement('button');
    nextButton.type = 'button';
    nextButton.textContent = 'Next';
    nextButton.addEventListener('click', () => {
      if (state.page < totalPages() - 1) {
        state.page += 1;
        renderTableState();
      }
    });
    pager.appendChild(prevButton);
    pager.appendChild(pageStatus);
    pager.appendChild(nextButton);
    section.appendChild(pager);
  }

  renderTableState();
  return section;
}

/** Render a `workbench.layout` descriptor by composing its child views generically. */
export async function renderLayoutBoard(view, _rows, doc, context) {
  const payload = view.payload ?? {};
  const panels = payload.panels;
  if (!Array.isArray(panels) || panels.length === 0) {
    throw new Error('E_LAYOUT_BAD_PANEL: layout payload must carry panels');
  }
  if (context === undefined || typeof context.renderView !== 'function') {
    throw new Error('E_UI_BAD_RUNTIME: layout renderer requires a view renderer');
  }
  const section = doc.createElement('section');
  section.className = 'view workbench-layout';
  section.dataset.viewId = view.viewId;
  section.dataset.kind = view.kind;
  if (typeof view.title === 'string' && view.title.length > 0) {
    const heading = doc.createElement('h2');
    heading.className = 'view-title';
    heading.textContent = view.title;
    section.appendChild(heading);
  }
  const regions = new Map();
  for (const panel of panels) {
    if (
      panel === null ||
      typeof panel !== 'object' ||
      typeof panel.region !== 'string' ||
      panel.region.length === 0 ||
      panel.view === null ||
      typeof panel.view !== 'object'
    ) {
      throw new Error('E_LAYOUT_BAD_PANEL: layout panel must carry a region and a view');
    }
    let region = regions.get(panel.region);
    if (region === undefined) {
      region = doc.createElement('section');
      region.className = 'layout-region';
      region.dataset.region = panel.region;
      const heading = doc.createElement('h3');
      heading.textContent = panel.region;
      region.appendChild(heading);
      regions.set(panel.region, region);
    }
    region.appendChild(await context.renderView(panel.view));
  }
  for (const region of regions.values()) section.appendChild(region);
  return section;
}

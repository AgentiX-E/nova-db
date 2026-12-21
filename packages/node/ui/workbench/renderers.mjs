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

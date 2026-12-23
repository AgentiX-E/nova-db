/**
 * Shared chart geometry for the Workbench reference page.
 *
 * The framework-free manifest renderers and the bundled OpenUI React runtime
 * both turn the shape list returned here into SVG nodes, so the mark chosen by
 * the server draws the same picture in either renderer. Shapes use plain SVG
 * attribute names; each renderer adapts them to its own element factory.
 */

export const CHART_VIEWBOX = '0 0 640 300';
export const CHART_MARKS = Object.freeze(['bar', 'line', 'pie', 'scatter']);

const PIE_COLORS = Object.freeze(['#1d4ed8', '#0f766e', '#b45309', '#be123c', '#6d28d9', '#0369a1']);

const PLOT_X = 64;
const PLOT_Y = 32;
const PLOT_W = 536;
const PLOT_H = 196;
const PLOT_BOTTOM = PLOT_Y + PLOT_H;

/** Normalise an unknown mark to the bar fallback while keeping the contract closed. */
export function normalizeChartMark(mark) {
  return typeof mark === 'string' && CHART_MARKS.includes(mark) ? mark : 'bar';
}

function formatCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function numericValue(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function measureColumn(rows, columns, category) {
  for (const column of columns) {
    if (column === category) continue;
    const sample = rows.find((row) => row[column] !== null && row[column] !== undefined);
    if (sample !== undefined && typeof sample[column] === 'number') return column;
  }
  return columns.find((column) => column !== category);
}

function labelShapes(x, y, className, text) {
  return {
    tag: 'text',
    attrs: { x, y, 'text-anchor': 'middle', class: className },
    text,
  };
}

function axisShape(x1, y1, x2, y2) {
  return { tag: 'line', attrs: { x1, y1, x2, y2, class: 'axis' } };
}

function pieShape(values) {
  const total = values.reduce((sum, value) => sum + Math.max(0, value), 0);
  if (total <= 0) {
    return {
      shapes: [],
      note: 'The result set has no positive values to draw.',
    };
  }
  const cx = 320;
  const cy = 150;
  const radius = 100;
  const shapes = [];
  let start = -Math.PI / 2;
  let index = 0;
  for (const value of values) {
    const share = Math.max(0, value) / total;
    if (share <= 0) continue;
    const color = PIE_COLORS[index % PIE_COLORS.length];
    index += 1;
    let path;
    if (share >= 0.999999) {
      const top = `${cx} ${cy - radius}`;
      const bottom = `${cx} ${cy + radius}`;
      path = `M ${top} A ${radius} ${radius} 0 1 1 ${bottom} A ${radius} ${radius} 0 1 1 ${top} Z`;
    } else {
      const end = start + share * Math.PI * 2;
      const x0 = cx + radius * Math.cos(start);
      const y0 = cy + radius * Math.sin(start);
      const x1 = cx + radius * Math.cos(end);
      const y1 = cy + radius * Math.sin(end);
      const large = share > 0.5 ? 1 : 0;
      path = `M ${cx} ${cy} L ${x0} ${y0} A ${radius} ${radius} 0 ${large} 1 ${x1} ${y1} Z`;
      start = end;
    }
    shapes.push({ tag: 'path', attrs: { d: path, fill: color, class: 'slice' } });
  }
  return { shapes, note: null };
}

function numericColumns(rows, columns) {
  return columns.filter((column) => {
    const sample = rows.find((row) => row[column] !== null && row[column] !== undefined);
    return sample !== undefined && Number.isFinite(Number(sample[column]));
  });
}

function scatterShape(rows, columns) {
  const numeric = numericColumns(rows, columns);
  if (numeric.length < 2) return null;
  const xs = rows.map((row) => Number(row[numeric[0]]));
  const ys = rows.map((row) => Number(row[numeric[1]]));
  if (xs.some((value) => !Number.isFinite(value)) || ys.some((value) => !Number.isFinite(value))) {
    return null;
  }
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const shapes = [
    axisShape(PLOT_X, PLOT_BOTTOM, PLOT_X + PLOT_W, PLOT_BOTTOM),
    axisShape(PLOT_X, PLOT_Y, PLOT_X, PLOT_BOTTOM),
  ];
  xs.forEach((x, index) => {
    const y = ys[index];
    const tx = spanX === 0 ? 0.5 : (x - minX) / spanX;
    const ty = spanY === 0 ? 0.5 : (y - minY) / spanY;
    const cx = PLOT_X + 16 + tx * (PLOT_W - 32);
    const cy = PLOT_BOTTOM - ty * (PLOT_H - 16);
    shapes.push({ tag: 'circle', attrs: { cx, cy, r: 4, class: 'point' } });
    shapes.push(labelShapes(cx, cy - 10, 'value-label', formatCell(y)));
    shapes.push(labelShapes(cx, PLOT_BOTTOM + 20, 'tick-label', formatCell(x).slice(0, 12)));
  });
  return { shapes, note: null };
}

function cartesianShape(mark, rows, columns) {
  const category = columns[0];
  const measure = measureColumn(rows, columns, category);
  if (category === undefined || measure === undefined) {
    return { shapes: [], note: 'The result set has no numeric measure to draw.' };
  }
  if (mark === 'scatter') {
    const scatter = scatterShape(rows, columns);
    if (scatter !== null) return scatter;
  }
  const values = rows.map((row) => numericValue(row[measure]));
  const labels = rows.map((row) => String(row[category]));
  const max = Math.max(1, ...values.map((value) => Math.abs(value)));
  const slot = PLOT_W / Math.max(1, values.length);
  const shapes = [axisShape(PLOT_X, PLOT_BOTTOM, PLOT_X + PLOT_W, PLOT_BOTTOM)];
  if (mark === 'line') {
    const points = values
      .map((value, index) => `${PLOT_X + slot * (index + 0.5)},${PLOT_BOTTOM - (Math.max(0, value) / max) * PLOT_H}`)
      .join(' ');
    shapes.push({ tag: 'polyline', attrs: { points, class: 'line', fill: 'none' } });
    values.forEach((value, index) => {
      const cx = PLOT_X + slot * (index + 0.5);
      const cy = PLOT_BOTTOM - (Math.max(0, value) / max) * PLOT_H;
      shapes.push({ tag: 'circle', attrs: { cx, cy, r: 4, class: 'point' } });
    });
  } else {
    values.forEach((value, index) => {
      const height = (Math.max(0, value) / max) * PLOT_H;
      const x = PLOT_X + slot * index + slot * 0.18;
      const width = slot * 0.64;
      shapes.push({
        tag: 'rect',
        attrs: { x, y: PLOT_BOTTOM - height, width, height, rx: 2, class: 'bar' },
      });
    });
  }
  values.forEach((value, index) => {
    const cx = PLOT_X + slot * (index + 0.5);
    shapes.push(labelShapes(cx, PLOT_BOTTOM + 20, 'tick-label', labels[index]?.slice(0, 12) ?? ''));
    shapes.push(
      labelShapes(
        cx,
        PLOT_BOTTOM - (Math.max(0, value) / max) * PLOT_H - 8,
        'value-label',
        formatCell(value),
      ),
    );
  });
  return { shapes, note: null };
}

/**
 * Build the SVG description for a chart. The returned `mark` is the mark that
 * will actually be drawn (unknown marks fall back to bars); an empty `shapes`
 * list with a `note` means there is nothing to plot and the caller should
 * render the note instead of an empty axis.
 */
export function buildChartShape(options) {
  const mark = normalizeChartMark(options.mark);
  const titleId = options.titleId;
  const alt = typeof options.alt === 'string' ? options.alt : 'Chart';
  const rows = Array.isArray(options.rows) ? options.rows : [];
  const columns = Array.isArray(options.columns) ? options.columns : [];
  if (rows.length === 0 || columns.length === 0) {
    return {
      mark,
      viewBox: CHART_VIEWBOX,
      titleId,
      shapes: [],
      note: 'The result set has no numeric measure to draw.',
    };
  }
  let drawn;
  if (mark === 'pie') {
    const category = columns[0];
    const measure = measureColumn(rows, columns, category);
    drawn =
      category === undefined || measure === undefined
        ? { shapes: [], note: 'The result set has no numeric measure to draw.' }
        : pieShape(rows.map((row) => numericValue(row[measure])));
  } else {
    drawn = cartesianShape(mark, rows, columns);
  }
  if (drawn.shapes.length === 0) {
    return { mark, viewBox: CHART_VIEWBOX, titleId, shapes: [], note: drawn.note };
  }
  return {
    mark,
    viewBox: CHART_VIEWBOX,
    titleId,
    shapes: [{ tag: 'title', attrs: { id: titleId }, text: alt }, ...drawn.shapes],
    note: null,
  };
}

import React from 'react';
import { createRoot } from 'react-dom/client';
import { Renderer, createLibrary, defineComponent } from '@openuidev/react-lang';
import { z } from 'zod/v4';

/**
 * Browser host for streamed OpenUI Lang programs. scripts/build-ui-vendor.mjs
 * bundles this module (with React, react-dom, @openuidev/react-lang and zod)
 * into openui-runtime.js, which the Workbench reference page imports on
 * demand. The server never imports the runtime, so headless deployments keep
 * their zero-framework footprint.
 */

const TenantContext = React.createContext('default');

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

function ChartFigure({ alt, rows, columns }) {
  const titleId = React.useId();
  const figureProps = { className: 'chart', 'data-openui-chart': 'bars' };
  const caption = React.createElement('figcaption', null, alt);
  const category = columns[0];
  const measure = measureColumn(rows, columns, category);
  if (category === undefined || measure === undefined || rows.length === 0) {
    return React.createElement(
      'figure',
      figureProps,
      caption,
      React.createElement('p', null, 'The result set has no numeric measure to draw.'),
    );
  }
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
  const bars = values.map((value, index) => {
    const height = (Math.max(0, value) / max) * plotH;
    const x = plotX + slot * index + slot * 0.18;
    const width = slot * 0.64;
    return React.createElement('rect', {
      key: `bar-${index}`,
      x,
      y: zeroY - height,
      width,
      height,
      rx: 2,
      className: 'bar',
    });
  });
  const marks = values.map((value, index) => {
    const cx = plotX + slot * (index + 0.5);
    const label = labels[index].slice(0, 12);
    return React.createElement(
      'g',
      { key: `label-${index}` },
      React.createElement(
        'text',
        { x: cx, y: zeroY + 20, textAnchor: 'middle', className: 'tick-label' },
        label,
      ),
      React.createElement(
        'text',
        {
          x: cx,
          y: zeroY - (Math.max(0, value) / max) * plotH - 8,
          textAnchor: 'middle',
          className: 'value-label',
        },
        formatCell(value),
      ),
    );
  });
  const svg = React.createElement(
    'svg',
    {
      viewBox: '0 0 640 300',
      role: 'img',
      'aria-labelledby': titleId,
      className: 'chart-svg',
    },
    React.createElement('title', { id: titleId }, alt),
    React.createElement('line', { x1: plotX, y1: zeroY, x2: plotX + plotW, y2: zeroY, className: 'axis' }),
    ...bars,
    ...marks,
  );
  return React.createElement('figure', figureProps, caption, svg);
}

function ChartTable({ alt, rows, columns }) {
  return React.createElement(
    'div',
    { className: 'table-wrap' },
    React.createElement(
      'table',
      null,
      React.createElement('caption', null, `Data for ${alt}`),
      React.createElement(
        'thead',
        null,
        React.createElement(
          'tr',
          null,
          columns.map((column) =>
            React.createElement('th', { key: column, scope: 'col' }, column),
          ),
        ),
      ),
      React.createElement(
        'tbody',
        null,
        rows.map((row, index) =>
          React.createElement(
            'tr',
            { key: `row-${index}` },
            columns.map((column) =>
              React.createElement('td', { key: column }, formatCell(row[column])),
            ),
          ),
        ),
      ),
    ),
  );
}

function Nl2ChartView({ props }) {
  const tenant = React.useContext(TenantContext);
  const queryRef = props.queryRef;
  const [payload, setPayload] = React.useState(null);
  const [failure, setFailure] = React.useState(null);
  React.useEffect(() => {
    let active = true;
    setPayload(null);
    setFailure(null);
    fetch(`/workbench/data/${encodeURIComponent(queryRef)}`, {
      headers: { 'x-nova-tenant': tenant },
    })
      .then(async (response) => {
        const body = await response.json().catch(() => null);
        if (!active) return;
        if (!response.ok) {
          const code =
            body !== null && typeof body === 'object' && typeof body.code === 'string'
              ? body.code
              : `HTTP ${response.status}`;
          setFailure(code);
          return;
        }
        setPayload(body !== null && typeof body === 'object' ? body.results : null);
      })
      .catch((error) => {
        if (active) setFailure(String(error));
      });
    return () => {
      active = false;
    };
  }, [queryRef, tenant]);
  const heading = typeof props.title === 'string' && props.title.length > 0 ? props.title : props.alt;
  const children = [React.createElement('h3', { key: 'heading' }, heading)];
  if (failure !== null) {
    children.push(React.createElement('p', { key: 'failure', role: 'alert' }, failure));
  }
  if (payload !== null && Array.isArray(payload.rows) && Array.isArray(payload.columns)) {
    children.push(
      React.createElement(ChartFigure, {
        key: 'figure',
        alt: props.alt,
        rows: payload.rows,
        columns: payload.columns,
      }),
    );
    if (payload.rows.length > 0) {
      children.push(
        React.createElement(ChartTable, {
          key: 'table',
          alt: props.alt,
          rows: payload.rows,
          columns: payload.columns,
        }),
      );
    }
  }
  return React.createElement(
    'article',
    { className: 'openui-view', 'data-openui-component': 'Nl2Chart', 'data-query-ref': queryRef },
    ...children,
  );
}

const Nl2Chart = defineComponent({
  name: 'Nl2Chart',
  description: 'Render a chart from a cached query result set.',
  props: z.object({
    queryRef: z.string(),
    alt: z.string(),
    title: z.string().optional(),
  }),
  component: Nl2ChartView,
});

const library = createLibrary({ components: [Nl2Chart], root: 'Nl2Chart' });

function Host({ program, streaming, tenant, onParseResult }) {
  return React.createElement(
    TenantContext.Provider,
    { value: tenant },
    React.createElement(Renderer, {
      response: program,
      library,
      isStreaming: streaming,
      onParseResult,
    }),
  );
}

/**
 * Mount the OpenUI runtime on a container element. The returned handle is a
 * small imperative surface: `update(program, streaming)` replaces the program
 * and parse state, `setTenant(tenant)` refreshes the tenant used for data
 * requests and `dispose()` unmounts React. Container `data-openui-*`
 * attributes expose parse and streaming state for styling and inspection.
 */
export function mountOpenUiHost(options) {
  if (options === null || typeof options !== 'object' || options.container === undefined || options.container === null) {
    throw new TypeError('E_OPENUI_HOST_OPTIONS: container is required');
  }
  const container = options.container;
  let tenant = typeof options.tenant === 'string' && options.tenant.length > 0 ? options.tenant : 'default';
  let program = '';
  let streaming = true;
  let updates = 0;
  let summary = { root: null, statements: 0, errors: 0 };
  const root = createRoot(container);
  const publish = () => {
    container.dataset.openuiState = streaming ? 'streaming' : 'ready';
    container.dataset.openuiStreaming = streaming ? 'true' : 'false';
    container.dataset.openuiUpdates = String(updates);
    container.dataset.openuiStatements = String(summary.statements);
    container.dataset.openuiErrors = String(summary.errors);
    container.dataset.openuiRoot = summary.root === null ? '' : summary.root;
  };
  const onParseResult = (result) => {
    const meta = result !== null && typeof result === 'object' ? result.meta : null;
    const parsedRoot = result !== null && typeof result === 'object' ? result.root : null;
    summary = {
      root:
        parsedRoot !== null &&
        typeof parsedRoot === 'object' &&
        typeof parsedRoot.typeName === 'string'
          ? parsedRoot.typeName
          : null,
      statements: meta !== null && typeof meta === 'object' && typeof meta.statementCount === 'number' ? meta.statementCount : 0,
      errors: meta !== null && typeof meta === 'object' && Array.isArray(meta.errors) ? meta.errors.length : 0,
    };
    publish();
  };
  const draw = () => {
    root.render(
      React.createElement(Host, { program, streaming, tenant, onParseResult }),
    );
  };
  publish();
  draw();
  return {
    update(nextProgram, nextStreaming) {
      program = typeof nextProgram === 'string' ? nextProgram : '';
      streaming = nextStreaming === true;
      updates += 1;
      publish();
      draw();
    },
    setTenant(nextTenant) {
      tenant = typeof nextTenant === 'string' && nextTenant.length > 0 ? nextTenant : 'default';
      draw();
    },
    dispose() {
      root.unmount();
    },
  };
}

export const OPENUI_HOST_COMPONENTS = Object.freeze(['Nl2Chart']);

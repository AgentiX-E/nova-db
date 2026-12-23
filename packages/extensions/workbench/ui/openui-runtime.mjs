import React from 'react';
import { createRoot } from 'react-dom/client';
import { Renderer, createLibrary, defineComponent } from '@openuidev/react-lang';
import { z } from 'zod/v4';
import { buildChartShape, normalizeChartMark } from './chart-shape.mjs';

/**
 * Browser host for streamed OpenUI Lang programs. scripts/build-ui-vendor.mjs
 * bundles this module (with React, react-dom, @openuidev/react-lang and zod)
 * into openui-runtime.js, which the Workbench reference page imports on
 * demand. The server never imports the runtime, so headless deployments keep
 * their zero-framework footprint.
 */

const TenantContext = React.createContext('default');
const MarkContext = React.createContext('bar');

const REACT_ATTRS = Object.freeze({
  class: 'className',
  'text-anchor': 'textAnchor',
  'stroke-width': 'strokeWidth',
});

function shapeElement(shape, index) {
  const attrs = { key: `${shape.tag}-${index}` };
  for (const [name, value] of Object.entries(shape.attrs ?? {})) {
    attrs[REACT_ATTRS[name] ?? name] = value;
  }
  return React.createElement(shape.tag, attrs, shape.text === undefined ? null : shape.text);
}

function formatCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function ChartFigure({ alt, rows, columns }) {
  const titleId = React.useId();
  const mark = React.useContext(MarkContext);
  const shape = buildChartShape({ mark, rows, columns, alt, titleId });
  const figureProps = { className: 'chart', 'data-openui-chart': shape.mark };
  const caption = React.createElement('figcaption', null, alt);
  if (shape.shapes.length === 0) {
    return React.createElement(
      'figure',
      figureProps,
      caption,
      React.createElement('p', null, shape.note ?? 'The result set has no numeric measure to draw.'),
    );
  }
  const svg = React.createElement(
    'svg',
    {
      viewBox: shape.viewBox,
      role: 'img',
      'aria-labelledby': titleId,
      className: 'chart-svg',
    },
    shape.shapes.map(shapeElement),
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

function Host({ program, streaming, tenant, mark, onParseResult }) {
  return React.createElement(
    TenantContext.Provider,
    { value: tenant },
    React.createElement(
      MarkContext.Provider,
      { value: mark },
      React.createElement(Renderer, {
        response: program,
        library,
        isStreaming: streaming,
        onParseResult,
      }),
    ),
  );
}

/**
 * Mount the OpenUI runtime on a container element. The returned handle is a
 * small imperative surface: `update(program, streaming)` replaces the program
 * and parse state, `setTenant(tenant)` refreshes the tenant used for data
 * requests, `setMark(mark)` supplies the server-chosen mark (bar, line, pie or
 * scatter; unknown marks fall back to bars) and `dispose()` unmounts React.
 * Container `data-openui-*` attributes expose parse, streaming and mark state
 * for styling and inspection.
 */
export function mountOpenUiHost(options) {
  if (options === null || typeof options !== 'object' || options.container === undefined || options.container === null) {
    throw new TypeError('E_OPENUI_HOST_OPTIONS: container is required');
  }
  const container = options.container;
  let tenant = typeof options.tenant === 'string' && options.tenant.length > 0 ? options.tenant : 'default';
  let mark = normalizeChartMark(options.mark);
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
    container.dataset.openuiMark = mark;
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
      React.createElement(Host, { program, streaming, tenant, mark, onParseResult }),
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
    setMark(nextMark) {
      const normalized = normalizeChartMark(nextMark);
      if (normalized === mark) return;
      mark = normalized;
      publish();
      draw();
    },
    dispose() {
      root.unmount();
    },
  };
}

export const OPENUI_HOST_COMPONENTS = Object.freeze(['Nl2Chart']);

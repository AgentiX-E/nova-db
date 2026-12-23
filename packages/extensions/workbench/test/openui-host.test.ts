import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod/v4';
import { createLibrary, createParser, defineComponent } from '@openuidev/lang-core';
import {
  compileChartBoard,
  openUiProgram,
  validateViewDescriptor,
} from '../src/index.ts';

const Nl2Chart = defineComponent({
  name: 'Nl2Chart',
  description: 'Render a chart from a query reference',
  props: z.object({
    queryRef: z.string(),
    alt: z.string(),
    title: z.string().optional(),
  }),
  component: () => null,
});

const library = createLibrary({ components: [Nl2Chart], root: 'Nl2Chart' });
const parser = createParser(library.toJSONSchema());

test('OpenUI host parser resolves the emitted chart program to the Nl2Chart element', () => {
  const compiled = compileChartBoard({
    question: 'Revenue by region',
    rows: [
      { region: 'East', revenue: 120 },
      { region: 'West', revenue: 80 },
      { region: 'North', revenue: 60 },
    ],
  });
  const program = openUiProgram(compiled.view);
  assert.equal(
    program,
    `root = Nl2Chart(${JSON.stringify(compiled.view.payload.queryRef)}, "Revenue by region")`,
  );
  const parsed = parser.parse(program);
  assert.deepEqual(parsed.meta.errors, []);
  assert.equal(parsed.meta.statementCount, 1);
  assert.equal(parsed.meta.incomplete, false);
  assert.ok(parsed.root !== null);
  assert.equal(parsed.root.typeName, 'Nl2Chart');
  assert.equal(parsed.root.props.queryRef, compiled.view.payload.queryRef);
  assert.equal(parsed.root.props.alt, 'Revenue by region');
  assert.equal(parsed.root.props.title, undefined);
  assert.equal(
    Object.values(parsed.root.props).some((value) => typeof value === 'number'),
    false,
  );
});

test('OpenUI host parser carries the optional title argument positionally', () => {
  const titled = validateViewDescriptor({
    kind: 'chart.board',
    title: 'Regional revenue',
    payload: { queryRef: 'query:fixed', alt: 'Revenue by region' },
  }).view;
  const parsed = parser.parse(openUiProgram(titled));
  assert.deepEqual(parsed.meta.errors, []);
  assert.ok(parsed.root !== null);
  assert.deepEqual(parsed.root.props, {
    queryRef: 'query:fixed',
    alt: 'Revenue by region',
    title: 'Regional revenue',
  });
});

test('OpenUI host parser rejects a rootless expression as incomplete input', () => {
  const parsed = parser.parse('Nl2Chart("query:fixed", "Revenue by region")');
  assert.equal(parsed.root, null);
  assert.equal(parsed.meta.statementCount, 0);
});

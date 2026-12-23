import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AguiStream,
  compileChartBoard,
  openUiProgram,
  splitOpenUiChunks,
} from '../src/index.ts';

function chartView() {
  return compileChartBoard({
    question: 'Revenue by region',
    title: 'Regional revenue',
    rows: [
      { region: 'East', revenue: 120 },
      { region: 'West', revenue: 80 },
    ],
    columns: ['region', 'revenue'],
  }).view;
}

test('splitOpenUiChunks reassembles the exact OpenUI program with bounded chunks', () => {
  const view = chartView();
  const program = openUiProgram(view);
  const chunks = splitOpenUiChunks(program);
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(''), program);
  for (const chunk of chunks) {
    assert.ok(chunk.length > 0 && chunk.length <= 24, `unexpected chunk length ${chunk.length}`);
  }
  assert.deepEqual(splitOpenUiChunks('root = Nl2Chart("q", "a")', 5), [
    'root ',
    '= ',
    'Nl2Ch',
    'art(',
    '"q", ',
    '"a")',
  ]);
  assert.deepEqual(splitOpenUiChunks('short', 24), ['short']);
});

test('splitOpenUiChunks prefers token edges outside string literals', () => {
  assert.deepEqual(splitOpenUiChunks('root = Nl2Chart("q", "a")', 14), [
    'root = ',
    'Nl2Chart("q", ',
    '"a")',
  ]);
  assert.deepEqual(splitOpenUiChunks('a = "x\\"y\\nz"\nb = 2\n', 12), [
    'a = ',
    '"x\\"y\\nz"\nb ',
    '= 2\n',
  ]);
  const longToken = '"abcdefghijklmnopqrstuvwxyz"';
  const longChunks = splitOpenUiChunks(longToken, 8);
  assert.deepEqual(longChunks, ['"abcdefg', 'hijklmno', 'pqrstuvw', 'xyz"']);
  assert.equal(longChunks.join(''), longToken);
  assert.deepEqual(splitOpenUiChunks('"abc', 2), ['"a', 'bc']);
  assert.deepEqual(splitOpenUiChunks('ab', 1), ['a', 'b']);
  const boundaryPattern = /[^A-Za-z0-9_$]$/;
  for (const program of [
    'root = Nl2Chart("q", "a")',
    'a = "x\\"y\\nz"\nb = 2\n',
    'root = Stack([Text("alpha"), Nl2Chart("q", "a", "T")])',
  ]) {
    const chunks = splitOpenUiChunks(program, 10);
    assert.equal(chunks.join(''), program);
    for (const chunk of chunks) {
      assert.ok(chunk.length > 0 && chunk.length <= 10);
      assert.ok(chunk.length === 10 || boundaryPattern.test(chunk), `chunk ${JSON.stringify(chunk)} is not a token edge`);
    }
  }
});

test('splitOpenUiChunks rejects non-program inputs and malformed chunk sizes', () => {
  assert.throws(
    () => splitOpenUiChunks(''),
    (error: unknown) => (error as { code?: string }).code === 'E_BAD_DESCRIPTOR',
  );
  assert.throws(
    () => splitOpenUiChunks(42 as never),
    (error: unknown) => (error as { code?: string }).code === 'E_BAD_DESCRIPTOR',
  );
  for (const size of [0, -1, 1.5, 2048, Number.NaN]) {
    assert.throws(
      () => splitOpenUiChunks('root = Nl2Chart("q", "a")', size),
      (error: unknown) => (error as { code?: string }).code === 'E_BAD_DESCRIPTOR',
    );
  }
});

test('AguiStream.textParts emits one content delta per chunk between message bounds', () => {
  const stream = new AguiStream('thread-t', 'run-r');
  stream.start();
  const events = stream.textParts(['root ', '= Nl2', 'Chart()']);
  stream.finish();
  assert.deepEqual(
    events.map((event) => event.type),
    [
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
    ],
  );
  assert.deepEqual(
    events
      .filter((event) => event.type === 'TEXT_MESSAGE_CONTENT')
      .map((event) => (event as { delta?: string }).delta),
    ['root ', '= Nl2', 'Chart()'],
  );
  const ids = new Set(events.map((event) => (event as { messageId?: string }).messageId));
  assert.equal(ids.size, 1);
  assert.deepEqual(
    stream.events.map((event) => event.seq),
    [1, 2, 3, 4, 5, 6, 7],
  );
});

test('AguiStream.text delegates to textParts with a single delta', () => {
  const stream = new AguiStream('thread-t', 'run-r');
  stream.start();
  const events = stream.text('hello');
  assert.equal(events.length, 3);
  assert.equal(events[1]!.type, 'TEXT_MESSAGE_CONTENT');
  assert.equal((events[1] as { delta?: string }).delta, 'hello');
});

test('AguiStream.textParts rejects empty and malformed parts', () => {
  const stream = new AguiStream('thread-t', 'run-r');
  stream.start();
  assert.throws(
    () => stream.textParts([]),
    (error: unknown) => (error as { code?: string }).code === 'E_BAD_DESCRIPTOR',
  );
  assert.throws(
    () => stream.textParts('not-an-array' as never),
    (error: unknown) => (error as { code?: string }).code === 'E_BAD_DESCRIPTOR',
  );
  assert.throws(
    () => stream.textParts(['ok', '']),
    (error: unknown) => (error as { code?: string }).code === 'E_BAD_DESCRIPTOR',
  );
  assert.throws(
    () => stream.textParts(['ok', 7 as never]),
    (error: unknown) => (error as { code?: string }).code === 'E_BAD_DESCRIPTOR',
  );
  assert.deepEqual(stream.events.map((event) => event.type), ['RUN_STARTED']);
});

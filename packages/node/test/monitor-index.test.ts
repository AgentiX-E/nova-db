import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer } from '../src/http/server.ts';

interface RunningServer {
  base: string;
  server: NovaServer;
}

async function start(dir: string): Promise<RunningServer> {
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config);
  const { host, port } = await server.listen();
  return { base: `http://${host}:${port}`, server };
}

async function writeText(base: string, body: string): Promise<void> {
  const response = await fetch(`${base}/ingestion/prometheus/text`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain; version=0.0.4' },
    body,
  });
  assert.equal(response.status, 200);
  await response.text();
}

async function query(base: string, path: string): Promise<unknown> {
  const response = await fetch(`${base}${path}`);
  assert.equal(response.status, 200);
  return response.json();
}

test('metrics index cache refreshes after writes and rebuilds after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-monitor-index-'));
  let running = await start(dir);
  try {
    const empty = await query(running.base, '/api/v1/query?query=m&time=1700000000');
    assert.deepEqual(empty, {
      status: 'success',
      data: { resultType: 'vector', result: [] },
    });

    await writeText(
      running.base,
      'm{job="a"} 1 1700000000000\nm{job="b"} 2 1700000000000\n',
    );
    const first = await query(running.base, '/api/v1/query?query=m&time=1700000000');
    assert.deepEqual(first, {
      status: 'success',
      data: {
        resultType: 'vector',
        result: [
          { metric: { __name__: 'm', job: 'a' }, value: [1_700_000_000, '1'] },
          { metric: { __name__: 'm', job: 'b' }, value: [1_700_000_000, '2'] },
        ],
      },
    });

    await writeText(running.base, 'm{job="a"} 3 1700000010000\n');
    const updated = await query(running.base, '/api/v1/query?query=m&time=1700000010');
    assert.deepEqual(updated, {
      status: 'success',
      data: {
        resultType: 'vector',
        result: [
          { metric: { __name__: 'm', job: 'a' }, value: [1_700_000_010, '3'] },
          { metric: { __name__: 'm', job: 'b' }, value: [1_700_000_010, '2'] },
        ],
      },
    });
    assert.deepEqual(
      await query(running.base, '/api/v1/label/job/values'),
      { status: 'success', data: ['a', 'b'] },
    );
    assert.deepEqual(
      await query(running.base, '/api/v1/series?match[]=m{job="a"}'),
      { status: 'success', data: [{ __name__: 'm', job: 'a' }] },
    );
    assert.deepEqual(
      await query(running.base, '/api/v1/labels?match[]=m{job="b"}'),
      { status: 'success', data: ['__name__', 'job'] },
    );

    const manualRow = {
      id: 'manual',
      name: 'm',
      value: 9,
      timestamp: '1700000020000000000',
      attributes: { job: 'c' },
    };
    const manualPut = await fetch(`${running.base}/tables/obs_metrics/items/manual`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(manualRow),
    });
    assert.equal(manualPut.status, 200);
    await manualPut.text();
    assert.deepEqual(
      await query(running.base, '/api/v1/query?query=m&time=1700000020'),
      {
        status: 'success',
        data: {
          resultType: 'vector',
          result: [
            { metric: { __name__: 'm', job: 'a' }, value: [1_700_000_020, '3'] },
            { metric: { __name__: 'm', job: 'b' }, value: [1_700_000_020, '2'] },
            { metric: { __name__: 'm', job: 'c' }, value: [1_700_000_020, '9'] },
          ],
        },
      },
    );
    const manualReplace = await fetch(`${running.base}/tables/obs_metrics/items/manual`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...manualRow, value: 11 }),
    });
    assert.equal(manualReplace.status, 200);
    await manualReplace.text();
    assert.deepEqual(
      await query(running.base, '/api/v1/query?query=sum%20by%20(job)%20(m)&time=1700000020'),
      {
        status: 'success',
        data: {
          resultType: 'vector',
          result: [
            { metric: { job: 'a' }, value: [1_700_000_020, '3'] },
            { metric: { job: 'b' }, value: [1_700_000_020, '2'] },
            { metric: { job: 'c' }, value: [1_700_000_020, '11'] },
          ],
        },
      },
    );
    const manualDelete = await fetch(`${running.base}/tables/obs_metrics/items/manual`, {
      method: 'DELETE',
    });
    assert.equal(manualDelete.status, 204);
    await manualDelete.text();
    assert.deepEqual(
      await query(running.base, '/api/v1/label/job/values'),
      { status: 'success', data: ['a', 'b'] },
    );

    await running.server.close();
    running = await start(dir);
    const restarted = await query(running.base, '/api/v1/query?query=m&time=1700000010');
    assert.deepEqual(restarted, updated);
    const ranged = await query(
      running.base,
      '/api/v1/query_range?query=m{job="a"}&start=1700000000&end=1700000010&step=10',
    );
    assert.deepEqual(ranged, {
      status: 'success',
      data: {
        resultType: 'matrix',
        result: [
          {
            metric: { __name__: 'm', job: 'a' },
            values: [
              [1_700_000_000, '1'],
              [1_700_000_010, '3'],
            ],
          },
        ],
      },
    });
    const rangedGrouped = await query(
      running.base,
      '/api/v1/query_range?query=sum%20by%20(job)%20(m)&start=1700000000&end=1700000010&step=10',
    );
    assert.deepEqual(rangedGrouped, {
      status: 'success',
      data: {
        resultType: 'matrix',
        result: [
          {
            metric: { job: 'a' },
            values: [
              [1_700_000_000, '1'],
              [1_700_000_010, '3'],
            ],
          },
          {
            metric: { job: 'b' },
            values: [
              [1_700_000_000, '2'],
              [1_700_000_010, '2'],
            ],
          },
        ],
      },
    });
  } finally {
    await running.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

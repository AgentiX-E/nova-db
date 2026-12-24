import { request as httpRequest } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { cpus, freemem, platform, release, totalmem } from 'node:os';
import { performance } from 'node:perf_hooks';
import process from 'node:process';

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) throw new Error(`unexpected argument ${token}`);
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) throw new Error(`missing value for --${key}`);
    args[key] = next;
    i += 1;
  }
  return args;
}

function numberArg(args, key, fallback) {
  if (args[key] === undefined) return fallback;
  const value = Number(args[key]);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--${key} must be a positive number`);
  return value;
}

function encodeVarint(value) {
  let v = BigInt(value);
  if (v < 0n) throw new Error('varint value must be non-negative');
  const bytes = [];
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (v > 0n);
  return Buffer.from(bytes);
}

function encodeStringField(fieldNumber, value) {
  const payload = Buffer.from(value, 'utf8');
  const tag = (fieldNumber << 3) | 2;
  return Buffer.concat([encodeVarint(tag), encodeVarint(payload.length), payload]);
}

function encodeLabel(name, value) {
  return Buffer.concat([encodeStringField(1, name), encodeStringField(2, value)]);
}

function encodeSample(value, timestampMs) {
  const fixed = Buffer.alloc(9);
  fixed[0] = (1 << 3) | 1;
  fixed.writeDoubleLE(value, 1);
  const timestamp = Buffer.concat([encodeVarint((2 << 3) | 0), encodeVarint(timestampMs)]);
  return Buffer.concat([fixed, timestamp]);
}

function encodeSeries(labels, value, timestampMs) {
  const parts = [];
  for (const [name, labelValue] of labels) {
    const label = encodeLabel(name, labelValue);
    parts.push(encodeVarint((1 << 3) | 2), encodeVarint(label.length), label);
  }
  const sample = encodeSample(value, timestampMs);
  parts.push(encodeVarint((2 << 3) | 2), encodeVarint(sample.length), sample);
  return Buffer.concat(parts);
}

function encodeWriteRequest(seriesList) {
  const parts = [];
  for (const series of seriesList) {
    parts.push(encodeVarint((1 << 3) | 2), encodeVarint(series.length), series);
  }
  return Buffer.concat(parts);
}

function snappyLiteral(data) {
  const parts = [encodeVarint(data.length)];
  let offset = 0;
  while (offset < data.length) {
    const chunk = Math.min(data.length - offset, 65536);
    if (chunk <= 60) {
      parts.push(Buffer.from([(chunk - 1) << 2]));
    } else if (chunk <= 256) {
      parts.push(Buffer.from([60 << 2, chunk - 1]));
    } else {
      const header = Buffer.alloc(3);
      header[0] = 61 << 2;
      header.writeUInt16LE(chunk - 1, 1);
      parts.push(header);
    }
    parts.push(data.subarray(offset, offset + chunk));
    offset += chunk;
  }
  return Buffer.concat(parts);
}

function makeRequest(method, url, body, headers) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function percentile(sorted, fraction) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return Number(sorted[index].toFixed(3));
}

function summarizeLatency(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    count: sorted.length,
    minMs: Number(sorted[0].toFixed(3)),
    p50Ms: percentile(sorted, 0.5),
    p95Ms: percentile(sorted, 0.95),
    p99Ms: percentile(sorted, 0.99),
    maxMs: Number(sorted[sorted.length - 1].toFixed(3)),
  };
}

async function ingestHighCardinality(args) {
  const baseUrl = args['base-url'] ?? 'http://127.0.0.1:18093';
  const seriesCount = numberArg(args, 'series', 1_340_000);
  const batchSize = numberArg(args, 'batch-size', 1000);
  const seed = numberArg(args, 'seed', 1);
  const metric = args.metric ?? 'hc_metric';
  const timestampMs =
    args['timestamp-ms'] === undefined
      ? Math.floor(Date.now() / 1000) * 1000
      : numberArg(args, 'timestamp-ms', Date.now());
  const writeUrl = `${baseUrl}/ingestion/prometheus/remote-write`;
  const latencies = [];
  let sent = 0;
  const started = performance.now();
  for (let start = 0; start < seriesCount; start += batchSize) {
    const end = Math.min(seriesCount, start + batchSize);
    const seriesList = [];
    for (let index = start; index < end; index += 1) {
      const labels = [
        ['__name__', metric],
        ['series', `${seed}-${index}`],
        ['shard', `${index % 1024}`],
      ];
      seriesList.push(encodeSeries(labels, 1, timestampMs));
    }
    const payload = snappyLiteral(encodeWriteRequest(seriesList));
    const requestStarted = performance.now();
    const response = await makeRequest('POST', writeUrl, payload, {
      'content-type': 'application/x-protobuf',
      'content-encoding': 'snappy',
      'x-prometheus-remote-write-version': '0.1.0',
      'content-length': String(payload.length),
    });
    latencies.push(performance.now() - requestStarted);
    if (response.status !== 204) {
      throw new Error(`remote-write failed with ${response.status}: ${response.body.slice(0, 200)}`);
    }
    sent += end - start;
  }
  const durationSeconds = (performance.now() - started) / 1000;
  return {
    series: seriesCount,
    samples: sent,
    batchSize,
    requests: latencies.length,
    durationSeconds: Number(durationSeconds.toFixed(3)),
    samplesPerSecond: Number((sent / durationSeconds).toFixed(2)),
    requestLatency: summarizeLatency(latencies),
    timestampMs,
  };
}

async function runQuery(args, defaultQuery) {
  const baseUrl = args['base-url'] ?? 'http://127.0.0.1:18093';
  const query = args.query ?? defaultQuery;
  const timeSeconds = args.time === undefined ? Math.floor(Date.now() / 1000) : numberArg(args, 'time', 0);
  const iterations = numberArg(args, 'iterations', 10);
  const latencies = [];
  let resultValue = null;
  for (let i = 0; i < iterations + 1; i += 1) {
    const url = `${baseUrl}/api/v1/query?query=${encodeURIComponent(query)}&time=${timeSeconds}`;
    const started = performance.now();
    const response = await makeRequest('GET', url);
    const elapsed = performance.now() - started;
    if (response.status !== 200) {
      throw new Error(`query failed with ${response.status}: ${response.body.slice(0, 200)}`);
    }
    const parsed = JSON.parse(response.body);
    if (parsed.status !== 'success') throw new Error(`query status ${parsed.status}`);
    const result = parsed.data?.result ?? [];
    if (result.length !== 1 || !Array.isArray(result[0].value)) {
      throw new Error(`query did not return a single scalar-like vector: ${JSON.stringify(parsed).slice(0, 200)}`);
    }
    resultValue = result[0].value[1];
    if (i > 0) latencies.push(elapsed);
  }
  return {
    query,
    timeSeconds,
    iterations,
    latency: summarizeLatency(latencies),
    resultValue,
  };
}

function environmentInfo() {
  return {
    node: process.version,
    platform: platform(),
    release: release(),
    cpus: cpus().length,
    totalMemoryBytes: totalmem(),
    freeMemoryBytes: freemem(),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mode = args.mode ?? 'high-cardinality';
  const output = args.output;
  let report;
  if (mode === 'high-cardinality') {
    const ingest = await ingestHighCardinality(args);
    const skipQuery = args['skip-query'] === '1';
    let query = null;
    if (!skipQuery) {
      query = await runQuery(
        {
          ...args,
          query: args.query ?? `count({__name__="${args.metric ?? 'hc_metric'}"})`,
          time: String(Math.ceil(ingest.timestampMs / 1000)),
          iterations: args.iterations ?? '10',
        },
        `count({__name__="${args.metric ?? 'hc_metric'}"})`,
      );
      if (query.resultValue !== String(ingest.series)) {
        throw new Error(`query count ${query.resultValue} does not equal ingested series ${ingest.series}`);
      }
    }
    report = {
      benchmark: 'monitor-high-cardinality',
      parameters: {
        series: ingest.series,
        batchSize: ingest.batchSize,
        seed: numberArg(args, 'seed', 1),
        iterations: query === null ? 0 : query.iterations,
      },
      ingest,
      query,
      verified: query !== null,
      environment: environmentInfo(),
    };
  } else if (mode === 'query') {
    const query = await runQuery(args, 'count({__name__=~".+"})');
    report = {
      benchmark: 'monitor-query-latency',
      parameters: { query: query.query, iterations: query.iterations },
      query,
      verified: true,
      environment: environmentInfo(),
    };
  } else if (mode === 'tsbs') {
    const resultsPath = args['tsbs-results'];
    const queryPath = args['query-file'];
    if (resultsPath === undefined) throw new Error('--tsbs-results is required for tsbs mode');
    if (queryPath === undefined) throw new Error('--query-file is required for tsbs mode');
    const results = JSON.parse(readFileSync(resultsPath, 'utf8'));
    const query = JSON.parse(readFileSync(queryPath, 'utf8'));
    const scale = numberArg(args, 'scale', 100);
    const hours = numberArg(args, 'hours', 1);
    const batchSize = numberArg(args, 'batch-size', 1000);
    const workers = numberArg(args, 'workers', 1);
    const seed = numberArg(args, 'seed', 123);
    const expectedSeries = Math.round(scale * 10);
    const expectedSamples = Math.round(scale * 10 * hours * 360);
    const durationMillis = Number(results.DurationMillis);
    const metricRate = Number(results.Totals?.metricRate);
    const rowRate = Number(results.Totals?.rowRate);
    if (!Number.isFinite(durationMillis) || durationMillis <= 0) {
      throw new Error('TSBS results missing a positive DurationMillis');
    }
    if (!Number.isFinite(metricRate) || metricRate <= 0) {
      throw new Error('TSBS results missing a positive Totals.metricRate');
    }
    if (!Number.isFinite(rowRate) || rowRate <= 0) {
      throw new Error('TSBS results missing a positive Totals.rowRate');
    }
    const resultValue = query.query?.resultValue;
    if (resultValue !== String(expectedSeries)) {
      throw new Error(`TSBS series count ${resultValue} does not equal expected ${expectedSeries}`);
    }
    report = {
      benchmark: 'monitor-tsbs-cpu-only',
      parameters: {
        useCase: 'cpu-only',
        format: 'prometheus',
        scale,
        hours,
        logIntervalSeconds: 10,
        seed,
        batchSize,
        workers,
        tsbsCommit: args['tsbs-commit'] ?? null,
      },
      dataset: {
        expectedSeries,
        expectedSamples,
        durationMillis,
        metricRate: Number(metricRate.toFixed(2)),
        rowRate: Number(rowRate.toFixed(2)),
      },
      ingest: {
        durationSeconds: Number((durationMillis / 1000).toFixed(3)),
        samplesPerSecond: Number(metricRate.toFixed(2)),
        rowRate: Number(rowRate.toFixed(2)),
      },
      query,
      verified: true,
      environment: environmentInfo(),
    };
  } else if (mode === 'merge') {
    const inputs = (args.inputs ?? '').split(',').filter((entry) => entry.length > 0);
    if (inputs.length === 0) throw new Error('--inputs is required for merge mode');
    const reports = inputs.map((path) => JSON.parse(readFileSync(path, 'utf8')));
    report = {
      benchmark: 'monitor-benchmark-suite',
      generatedAt: new Date().toISOString(),
      reports,
      environment: environmentInfo(),
    };
  } else {
    throw new Error(`unknown mode ${mode}`);
  }
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (output === undefined) process.stdout.write(text);
  else writeFileSync(output, text);
}

main().catch((error) => {
  process.stderr.write(`benchmark-monitor: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});

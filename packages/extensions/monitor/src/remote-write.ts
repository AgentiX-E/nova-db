import type { MonitorBatch } from './ingest.ts';
import { parsePrometheusContentType, PROMETHEUS_PROTO_V2, type PrometheusHeaders } from './wire.ts';
import { adaptPrometheusRemoteWrite } from './prometheus.ts';
import { adaptPrometheusRemoteWriteV2 } from './remote-write-v2.ts';

export type PrometheusRemoteWriteVersion = '1.0' | '2.0';

export interface PrometheusRemoteWriteResult {
  readonly version: PrometheusRemoteWriteVersion;
  readonly batch: MonitorBatch;
}

/**
 * Route a remote-write request to the schema negotiated by its Content-Type header:
 * the `io.prometheus.write.v2.Request` proto parameter selects Remote-Write 2.0,
 * anything else falls through to the Remote-Write 1.0 (deprecated) adapter, which
 * rejects mismatching `proto` parameters itself.
 */
export function adaptPrometheusRemoteWriteRequest(
  body: unknown,
  headers: PrometheusHeaders,
): PrometheusRemoteWriteResult {
  const contentType = parsePrometheusContentType(headers);
  if (contentType.proto === PROMETHEUS_PROTO_V2) {
    return { version: '2.0', batch: adaptPrometheusRemoteWriteV2(body, headers) };
  }
  return { version: '1.0', batch: adaptPrometheusRemoteWrite(body, headers) };
}

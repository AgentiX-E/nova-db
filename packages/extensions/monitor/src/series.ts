import { createHash } from 'node:crypto';
import type { MonitorItem } from './ingest.ts';
import { badPayload } from './wire.ts';

export interface PrometheusLabel {
  readonly name: string;
  readonly value: string;
}

export interface PrometheusSample {
  readonly value: number;
  readonly timestampMs: bigint;
  /** Sample creation timestamp when the wire format carries it (Remote-Write 2.0). */
  readonly startTimestampMs?: bigint;
  /** True when the wire value is the Prometheus staleness marker `StaleNaN`. */
  readonly stale?: boolean;
}

export interface PrometheusTimeSeries {
  readonly labels: readonly PrometheusLabel[];
  readonly samples: readonly PrometheusSample[];
}

/** IEEE-754 bit pattern Prometheus reserves for the staleness marker. */
export const PROMETHEUS_STALE_NAN_BITS = 0x7ff0000000000002n;

export const METRIC_NAME_PATTERN = /^[a-zA-Z_:][a-zA-Z0-9_:]*/;
export const LABEL_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*/;

/** Encode IEEE-754 specials as strings because JSON cannot represent NaN or infinities. */
export function storedSampleValue(sample: PrometheusSample): number | string {
  if (sample.stale === true) return 'StaleNaN';
  if (Number.isNaN(sample.value)) return 'NaN';
  if (sample.value === Number.POSITIVE_INFINITY) return '+Inf';
  if (sample.value === Number.NEGATIVE_INFINITY) return '-Inf';
  return sample.value;
}

function metricItem(
  name: string,
  labels: Readonly<Record<string, string>>,
  timestampMs: bigint,
  value: number | string,
): MonitorItem {
  const names = Object.keys(labels).sort();
  const attributes: Record<string, string> = {};
  const flat: string[] = [];
  for (const labelName of names) {
    const labelValue = labels[labelName]!;
    attributes[labelName] = labelValue;
    flat.push(labelName, labelValue);
  }
  const timestamp = (timestampMs * 1_000_000n).toString();
  const digest = createHash('sha256')
    .update(JSON.stringify([name, flat, timestamp, value]))
    .digest('hex')
    .slice(0, 16);
  return { id: `obs_metrics:${digest}`, api: 'Metrics', name, timestamp, value, attributes };
}

export interface CollectItemsOptions {
  /** Remote-Write 2.0 permits any non-empty UTF-8 label and metric names. */
  readonly allowUtf8Names?: boolean;
}

/**
 * Normalize decoded Prometheus time series into `obs_metrics` rows. IEEE-754
 * specials (and the staleness marker) are preserved with a tagged string value so
 * the batch stays valid JSON, and duplicate rows within one request collapse onto
 * the first occurrence.
 */
export function collectItems(
  entries: readonly PrometheusTimeSeries[],
  options: CollectItemsOptions = {},
): MonitorItem[] {
  const allowUtf8Names = options.allowUtf8Names === true;
  const items: MonitorItem[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    let name: string | undefined;
    const labels: Record<string, string> = {};
    for (const label of entry.labels) {
      if (label.name.length === 0) throw badPayload('label name is empty');
      if (!allowUtf8Names && !LABEL_NAME_PATTERN.test(label.name)) {
        throw badPayload(`label name ${label.name} is invalid`);
      }
      if (label.name === '__name__') {
        if (name !== undefined) throw badPayload('series has a duplicated __name__ label');
        if (label.value.length === 0) throw badPayload('metric name is empty');
        if (!allowUtf8Names && !METRIC_NAME_PATTERN.test(label.value)) {
          throw badPayload(`metric name ${label.value} is invalid`);
        }
        name = label.value;
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(labels, label.name)) {
        throw badPayload(`label name ${label.name} is duplicated`);
      }
      labels[label.name] = label.value;
    }
    if (name === undefined) throw badPayload('series is missing the __name__ label');
    for (const sample of entry.samples) {
      const item = metricItem(name, labels, sample.timestampMs, storedSampleValue(sample));
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
  }
  return items;
}

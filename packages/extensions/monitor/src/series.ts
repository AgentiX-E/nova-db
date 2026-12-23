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
}

export interface PrometheusTimeSeries {
  readonly labels: readonly PrometheusLabel[];
  readonly samples: readonly PrometheusSample[];
}

export const METRIC_NAME_PATTERN = /^[a-zA-Z_:][a-zA-Z0-9_:]*/;
export const LABEL_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*/;

function metricItem(
  name: string,
  labels: Readonly<Record<string, string>>,
  timestampMs: bigint,
  value: number,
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

/**
 * Normalize decoded Prometheus time series into `obs_metrics` rows. Non-finite samples
 * are skipped so senders keep an idempotent batch, and duplicate rows within one
 * request collapse onto the first occurrence.
 */
export function collectItems(entries: readonly PrometheusTimeSeries[]): MonitorItem[] {
  const items: MonitorItem[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    let name: string | undefined;
    const labels: Record<string, string> = {};
    for (const label of entry.labels) {
      if (!LABEL_NAME_PATTERN.test(label.name)) throw badPayload(`label name ${label.name} is invalid`);
      if (label.name === '__name__') {
        if (name !== undefined) throw badPayload('series has a duplicated __name__ label');
        if (!METRIC_NAME_PATTERN.test(label.value)) throw badPayload(`metric name ${label.value} is invalid`);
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
      if (!Number.isFinite(sample.value)) continue;
      const item = metricItem(name, labels, sample.timestampMs, sample.value);
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
  }
  return items;
}

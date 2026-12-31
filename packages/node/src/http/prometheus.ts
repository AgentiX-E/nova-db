/**
 * Shared helpers for the Prometheus text exposition format.
 *
 * Every exporter escapes label values the same way: a backslash, a double
 * quote and a line feed inside a label value are backslash-escaped, as the
 * text format version `0.0.4` requires.
 */

/** Escape one Prometheus label value (`\`, `"` and line breaks). */
export function escapePrometheusLabelValue(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n');
}

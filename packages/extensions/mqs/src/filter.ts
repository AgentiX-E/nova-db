/**
 * Subscription filter compiler for the MQS extension.
 *
 * A filter is a conjunction of clauses joined by `&&`. Each clause selects a
 * message attribute by name and compares its string value:
 *
 *   attributes.kind="order" && attributes.region=eu
 *
 * Values may be quoted with double quotes or written as bare tokens without
 * whitespace, quotes or ampersands. Malformed filters are rejected at compile
 * time with `E_MQS_BAD_REQUEST` so subscriptions never store unusable filters.
 */

import { NovaError } from './errors.ts';
import type { MqsMessageAttributes } from './store.ts';

export interface MqsFilterableMessage {
  readonly messageAttributes: MqsMessageAttributes | undefined;
}

export type MqsFilter = (message: MqsFilterableMessage) => boolean;

interface FilterClause {
  readonly name: string;
  readonly expected: string;
}

const NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;
const BARE_VALUE_PATTERN = /^[^\s"&]+$/;
const PREFIX = 'attributes.';

function parseClause(raw: string): FilterClause {
  const clause = raw.trim();
  const separator = clause.indexOf('=');
  if (separator < 0) {
    throw new NovaError('E_MQS_BAD_REQUEST', `filter clause ${clause} is missing '='`);
  }
  const key = clause.slice(0, separator).trim();
  if (!key.startsWith(PREFIX)) {
    throw new NovaError('E_MQS_BAD_REQUEST', `filter key ${key} must select a message attribute`);
  }
  const name = key.slice(PREFIX.length);
  if (!NAME_PATTERN.test(name)) {
    throw new NovaError('E_MQS_BAD_REQUEST', `filter attribute ${name} is invalid`);
  }
  const rawValue = clause.slice(separator + 1).trim();
  if (rawValue.startsWith('"')) {
    if (rawValue.length < 2 || !rawValue.endsWith('"')) {
      throw new NovaError('E_MQS_BAD_REQUEST', 'filter value has an unterminated quote');
    }
    const expected = rawValue.slice(1, -1);
    if (expected.includes('"')) {
      throw new NovaError('E_MQS_BAD_REQUEST', 'filter value must not contain a quote');
    }
    return { name, expected };
  }
  if (!BARE_VALUE_PATTERN.test(rawValue)) {
    throw new NovaError('E_MQS_BAD_REQUEST', 'filter value is invalid');
  }
  return { name, expected: rawValue };
}

export function compileFilter(text: string): MqsFilter {
  const clauses = text.split('&&').map(parseClause);
  return (message) =>
    clauses.every((clause) => {
      const attribute = message.messageAttributes?.[clause.name];
      return attribute !== undefined && attribute['StringValue'] === clause.expected;
    });
}

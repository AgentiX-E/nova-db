/**
 * Wire codecs for the SQS-compatible surface of the MQS extension.
 *
 * Two encodings share one action table: AWS JSON 1.0 (the encoding official
 * SDKs send, selected by `x-amz-target: AmazonSQS.<Action>`) and the legacy
 * Query encoding (`Action=<Action>` in a form body or query string, answered
 * with XML). Both project the same committed message log, so a message sent
 * through one encoding is readable through the other.
 */

export type SqsProtocol = 'json' | 'query';

export interface SqsInbound {
  readonly action: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly protocol: SqsProtocol;
  readonly requestId: string;
}

export interface SqsWireReply {
  readonly status: number;
  readonly contentType: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export class SqsWireError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'SqsWireError';
    this.code = code;
    this.status = status;
  }
}

export type HeaderBag = Readonly<Record<string, string | string[] | undefined>>;

export function readHeader(headers: HeaderBag | undefined, name: string): string | undefined {
  if (headers === undefined) return undefined;
  const direct = headers[name];
  const value = direct ?? headers[name.toLowerCase()];
  if (Array.isArray(value)) return value[0];
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function encodeRequestId(action: string, params: unknown): string {
  const seed = `${action}\n${JSON.stringify(params)}`;
  let hash = 2166136261;
  for (let index = 0; index < seed.length; index += 1) {
    hash ^= seed.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return `req-${hash.toString(16).padStart(8, '0')}`;
}

function collectIndexed(
  flat: Record<string, string>,
  pattern: RegExp,
  build: (index: number, rest: string, value: string) => void,
): void {
  for (const [key, value] of Object.entries(flat)) {
    const match = pattern.exec(key);
    if (match === null) continue;
    build(Number(match[1]), match[2] ?? '', value);
  }
}

function parseMessageAttributes(
  flat: Record<string, string>,
  prefix: string,
): Record<string, Record<string, string>> {
  const names = new Map<string, string>();
  const entries = new Map<string, Record<string, string>>();
  const namePattern = new RegExp(`^${prefix}(\\d+)\\.Name$`);
  const valuePattern = new RegExp(`^${prefix}(\\d+)\\.Value\\.(.+)$`);
  collectIndexed(flat, namePattern, (index, _rest, value) => {
    names.set(String(index), value);
  });
  collectIndexed(flat, valuePattern, (index, rest, value) => {
    const name = names.get(String(index));
    if (name === undefined) return;
    const entry = entries.get(name) ?? {};
    entry[rest] = value;
    entries.set(name, entry);
  });
  return Object.fromEntries(entries);
}

/** Convert flat Query parameters into the JSON-shaped action input. */
function decodeQueryParams(flat: Record<string, string>): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  const consumed = /^(Action|Version|MessageAttribute\.\d+\.|Attribute\.\d+\.|Tag\.\d+\.|TagKey\.\d+|TagKeys\.\d+|SendMessageBatchRequestEntry\.\d+\.|DeleteMessageBatchRequestEntry\.\d+\.|ChangeMessageVisibilityBatchRequestEntry\.\d+\.|AttributeName\.\d+|MessageSystemAttributeName\.\d+|MessageAttributeName\.\d+|AWSAccountId\.\d+|ActionName\.\d+)/;
  for (const [key, value] of Object.entries(flat)) {
    if (consumed.test(key)) continue;
    params[key] = value;
  }
  const attributes: Record<string, string> = {};
  collectIndexed(flat, /^Attribute\.(\d+)\.Name$/, (index, _rest, value) => {
    const bucket = `__attr_name_${index}`;
    params[bucket] = value;
  });
  collectIndexed(flat, /^Attribute\.(\d+)\.Value$/, (index, _rest, value) => {
    const name = params[`__attr_name_${index}`];
    if (typeof name === 'string') attributes[name] = value;
  });
  for (const key of Object.keys(params)) {
    if (key.startsWith('__attr_name_')) delete params[key];
  }
  if (Object.keys(attributes).length > 0) params['Attributes'] = attributes;

  const tags: Record<string, string> = {};
  const tagKeys = new Map<string, string>();
  collectIndexed(flat, /^Tag\.(\d+)\.Key$/, (index, _rest, value) => {
    tagKeys.set(String(index), value);
  });
  collectIndexed(flat, /^Tag\.(\d+)\.Value$/, (index, _rest, value) => {
    const name = tagKeys.get(String(index));
    if (name !== undefined) tags[name] = value;
  });
  if (Object.keys(tags).length > 0) params['Tags'] = tags;

  const tagKeyList: string[] = [];
  collectIndexed(flat, /^TagKey\.(\d+)$/, (_index, _rest, value) => {
    tagKeyList.push(value);
  });
  collectIndexed(flat, /^TagKeys\.(\d+)$/, (_index, _rest, value) => {
    tagKeyList.push(value);
  });
  if (tagKeyList.length > 0) params['TagKeys'] = tagKeyList;

  const attributeNames: string[] = [];
  collectIndexed(flat, /^AttributeName\.(\d+)$/, (_index, _rest, value) => {
    attributeNames.push(value);
  });
  if (attributeNames.length > 0) params['AttributeNames'] = attributeNames;

  const messageAttributeNames: string[] = [];
  collectIndexed(flat, /^MessageAttributeName\.(\d+)$/, (_index, _rest, value) => {
    messageAttributeNames.push(value);
  });
  if (messageAttributeNames.length > 0) params['MessageAttributeNames'] = messageAttributeNames;

  const attributesFromMessage = parseMessageAttributes(flat, 'MessageAttribute\\.');
  if (Object.keys(attributesFromMessage).length > 0) params['MessageAttributes'] = attributesFromMessage;

  const batchEntries = new Map<string, Record<string, unknown>>();
  collectIndexed(flat, /^SendMessageBatchRequestEntry\.(\d+)\.(.+)$/, (index, rest, value) => {
    if (rest.startsWith('MessageAttribute.')) return;
    const entry = batchEntries.get(String(index)) ?? {};
    entry[rest] = value;
    batchEntries.set(String(index), entry);
  });
  for (const [index, entry] of batchEntries) {
    const nested = parseMessageAttributes(
      flat,
      `SendMessageBatchRequestEntry\\.${index}\\.MessageAttribute\\.`,
    );
    if (Object.keys(nested).length > 0) entry['MessageAttributes'] = nested;
  }
  if (batchEntries.size > 0) {
    params['Entries'] = [...batchEntries.keys()]
      .sort((left, right) => Number(left) - Number(right))
      .map((key) => batchEntries.get(key));
  }

  const deleteEntries = new Map<string, Record<string, unknown>>();
  collectIndexed(flat, /^DeleteMessageBatchRequestEntry\.(\d+)\.(.+)$/, (index, rest, value) => {
    const entry = deleteEntries.get(String(index)) ?? {};
    entry[rest] = value;
    deleteEntries.set(String(index), entry);
  });
  if (deleteEntries.size > 0) {
    params['Entries'] = [...deleteEntries.keys()]
      .sort((left, right) => Number(left) - Number(right))
      .map((key) => deleteEntries.get(key));
  }

  const visibilityEntries = new Map<string, Record<string, unknown>>();
  collectIndexed(flat, /^ChangeMessageVisibilityBatchRequestEntry\.(\d+)\.(.+)$/, (index, rest, value) => {
    const entry = visibilityEntries.get(String(index)) ?? {};
    entry[rest] = value;
    visibilityEntries.set(String(index), entry);
  });
  if (visibilityEntries.size > 0) {
    params['Entries'] = [...visibilityEntries.keys()]
      .sort((left, right) => Number(left) - Number(right))
      .map((key) => visibilityEntries.get(key));
  }

  const accountIds = new Map<number, string>();
  collectIndexed(flat, /^AWSAccountId\.(\d+)$/, (index, _rest, value) => {
    accountIds.set(index, value);
  });
  if (accountIds.size > 0) {
    params['AWSAccountIds'] = [...accountIds.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, value]) => value);
  }
  const actionNames = new Map<number, string>();
  collectIndexed(flat, /^ActionName\.(\d+)$/, (index, _rest, value) => {
    actionNames.set(index, value);
  });
  if (actionNames.size > 0) {
    params['Actions'] = [...actionNames.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, value]) => value);
  }

  return params;
}

export function parseSqsInbound(
  headers: HeaderBag | undefined,
  body: unknown,
  url: URL | undefined,
): SqsInbound {
  const target = readHeader(headers, 'x-amz-target');
  if (typeof target === 'string' && target.length > 0) {
    if (!target.startsWith('AmazonSQS.')) {
      throw new SqsWireError('InvalidAction', `unsupported target ${target}`);
    }
    const action = target.slice('AmazonSQS.'.length);
    if (action.length === 0) {
      throw new SqsWireError('MissingAction', 'x-amz-target does not name an action');
    }
    if (body !== undefined && !isRecord(body)) {
      throw new SqsWireError('InvalidParameterValue', 'JSON protocol body must be an object');
    }
    const params = body === undefined ? {} : body;
    return {
      action,
      params,
      protocol: 'json',
      requestId: encodeRequestId(action, params),
    };
  }
  const flat: Record<string, string> = {};
  if (isRecord(body)) {
    for (const [key, value] of Object.entries(body)) {
      if (typeof value === 'string') flat[key] = value;
    }
  }
  if (url !== undefined) {
    for (const [key, value] of url.searchParams) {
      if (!(key in flat)) flat[key] = value;
    }
  }
  const action = flat['Action'];
  if (typeof action !== 'string' || action.length === 0) {
    throw new SqsWireError('MissingAction', 'Action is required for the Query protocol');
  }
  const params = decodeQueryParams(flat);
  return {
    action,
    params,
    protocol: 'query',
    requestId: encodeRequestId(action, params),
  };
}

export function encodeJsonReply(output: unknown, requestId: string): SqsWireReply {
  return {
    status: 200,
    contentType: 'application/x-amz-json-1.0',
    headers: { 'x-amzn-requestid': requestId },
    body: JSON.stringify(output ?? {}),
  };
}

export function encodeJsonError(error: SqsWireError, requestId: string): SqsWireReply {
  return {
    status: error.status,
    contentType: 'application/x-amz-json-1.0',
    headers: {
      'x-amzn-requestid': requestId,
      'x-amzn-query-error': `${error.code};Sender`,
    },
    body: JSON.stringify({
      __type: `com.amazonaws.sqs#${error.code}`,
      message: error.message,
      Message: error.message,
    }),
  };
}

export function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

const XML_LIST_ITEMS: Readonly<Record<string, string>> = {
  QueueUrls: 'QueueUrl',
  Messages: 'Message',
  Successful: 'member',
  Failed: 'BatchResultErrorEntry',
  TagKeys: 'member',
};

function encodeXmlEntry(name: string, value: unknown): string {
  if (Array.isArray(value)) {
    const item = XML_LIST_ITEMS[name] ?? 'member';
    return `<${name}>${value.map((entry) => encodeXmlEntry(item, entry)).join('')}</${name}>`;
  }
  if (isRecord(value)) {
    const inner = Object.entries(value)
      .filter(([, child]) => child !== undefined)
      .map(([key, child]) => encodeXmlField(key, child))
      .join('');
    return `<${name}>${inner}</${name}>`;
  }
  return `<${name}>${escapeXml(String(value))}</${name}>`;
}

function encodeXmlField(key: string, value: unknown): string {
  if (key === 'Attributes' && isRecord(value)) {
    const entries = Object.entries(value)
      .map(
        ([name, attribute]) =>
          `<Attribute><Name>${escapeXml(name)}</Name><Value>${escapeXml(String(attribute))}</Value></Attribute>`,
      )
      .join('');
    return `<Attributes>${entries}</Attributes>`;
  }
  if (key === 'MessageAttributes' && isRecord(value)) {
    const entries = Object.entries(value)
      .map(([name, attribute]) => {
        const fields = isRecord(attribute)
          ? Object.entries(attribute)
              .filter(([, child]) => child !== undefined)
              .map(([field, child]) => `<${field}>${escapeXml(String(child))}</${field}>`)
              .join('')
          : '';
        return `<MessageAttribute><Name>${escapeXml(name)}</Name><Value>${fields}</Value></MessageAttribute>`;
      })
      .join('');
    return `<MessageAttributes>${entries}</MessageAttributes>`;
  }
  if (key === 'Tags' && isRecord(value)) {
    const entries = Object.entries(value)
      .map(([name, tag]) => `<Tag><Key>${escapeXml(name)}</Key><Value>${escapeXml(String(tag))}</Value></Tag>`)
      .join('');
    return `<Tags>${entries}</Tags>`;
  }
  return encodeXmlEntry(key, value);
}

export function encodeXmlReply(action: string, result: unknown, requestId: string): SqsWireReply {
  const inner =
    isRecord(result) && Object.keys(result).length > 0
      ? Object.entries(result)
          .filter(([, value]) => value !== undefined)
          .map(([key, value]) => encodeXmlField(key, value))
          .join('')
      : '';
  const resultBlock = inner.length > 0 ? `<${action}Result>${inner}</${action}Result>` : '';
  return {
    status: 200,
    contentType: 'text/xml; charset=utf-8',
    headers: { 'x-amzn-requestid': requestId },
    body:
      `<?xml version="1.0"?>` +
      `<${action}Response xmlns="http://queue.amazonaws.com/doc/2012-11-05/">` +
      resultBlock +
      `<ResponseMetadata><RequestId>${escapeXml(requestId)}</RequestId></ResponseMetadata>` +
      `</${action}Response>`,
  };
}

export function encodeXmlError(error: SqsWireError, requestId: string): SqsWireReply {
  return {
    status: error.status,
    contentType: 'text/xml; charset=utf-8',
    headers: { 'x-amzn-requestid': requestId },
    body:
      `<?xml version="1.0"?>` +
      `<ErrorResponse xmlns="http://queue.amazonaws.com/doc/2012-11-05/">` +
      `<Error><Type>Sender</Type><Code>${escapeXml(error.code)}</Code>` +
      `<Message>${escapeXml(error.message)}</Message></Error>` +
      `<RequestId>${escapeXml(requestId)}</RequestId></ErrorResponse>`,
  };
}

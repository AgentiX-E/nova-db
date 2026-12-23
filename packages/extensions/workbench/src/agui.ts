import type { AgUiEvent, AgUiTokenUsage, JsonValue } from '@agentix-e/novadb-specs';
import { isPlainObject } from './support/primitives.ts';
import { NovaError } from './errors.ts';
import { isCoreAgUiEvent } from './descriptor.ts';

export type EventFamily = 'core' | 'extension' | 'unknown';

/** Classify an event name as a core AG-UI event, a `Namespace.VERB` extension or unknown. */
export function eventFamily(type: string): EventFamily {
  if (isCoreAgUiEvent(type)) return 'core';
  if (/^[A-Z][A-Za-z0-9]*\.[A-Z][A-Z0-9_]*$/.test(type)) return 'extension';
  return 'unknown';
}

/** Encode one event as an SSE frame (`id`, `event`, `data` lines and a blank line). */
export function formatSseFrame(event: AgUiEvent): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** Join the whole stream into SSE text in order. */
export function formatSseStream(events: readonly AgUiEvent[]): string {
  return events.map(formatSseFrame).join('');
}

/** Parse SSE text back into events, enforcing that `event` and `data.type` agree. */
export function parseSseFrames(text: string): readonly AgUiEvent[] {
  const frames = text.split('\n\n').filter((frame) => frame.length > 0);
  return frames.map((frame) => {
    let frameId: number | null = null;
    let eventName: string | null = null;
    let data: string | null = null;
    for (const line of frame.split('\n')) {
      if (line.startsWith('id: ')) {
        const rawId = line.slice('id: '.length);
        if (!/^[0-9]+$/.test(rawId)) throw new NovaError('E_BAD_DESCRIPTOR', 'SSE frame id must be a number');
        frameId = Number(rawId);
      } else if (line.startsWith('event: ')) eventName = line.slice('event: '.length);
      else if (line.startsWith('data: ')) data = line.slice('data: '.length);
      else throw new NovaError('E_BAD_DESCRIPTOR', 'SSE frame contains an unexpected line');
    }
    if (eventName === null || data === null) {
      throw new NovaError('E_BAD_DESCRIPTOR', 'SSE frame must contain both event and data lines');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      throw new NovaError('E_BAD_DESCRIPTOR', 'SSE frame data is not valid JSON');
    }
    if (!isPlainObject(parsed) || parsed.type !== eventName) {
      throw new NovaError('E_BAD_DESCRIPTOR', 'SSE event name and data.type must match');
    }
    if (frameId !== null && frameId !== parsed.seq) {
      throw new NovaError('E_BAD_DESCRIPTOR', 'SSE frame id must match the event sequence number');
    }
    return parsed as unknown as AgUiEvent;
  });
}

/**
 * One-line human-readable summary of an AG-UI event. Deterministic and free of
 * wall-clock fields so identical streams produce identical transcripts.
 */
export function summarizeAgUiEvent(event: AgUiEvent): string {
  switch (event.type) {
    case 'RUN_STARTED':
      return `Run ${event.runId} on thread ${event.threadId}`;
    case 'STEP_STARTED':
      return `Step ${event.stepName ?? ''} started`;
    case 'STEP_FINISHED':
      return `Step ${event.stepName ?? ''} finished`;
    case 'STATE_SNAPSHOT':
      return 'State snapshot applied';
    case 'STATE_DELTA':
      return `State delta with ${Array.isArray(event.delta) ? event.delta.length : 0} ops`;
    case 'TEXT_MESSAGE_START':
      return `Message ${event.messageId ?? ''} started`;
    case 'TEXT_MESSAGE_END':
      return `Message ${event.messageId ?? ''} ended`;
    case 'TEXT_MESSAGE_CONTENT':
      return typeof event.delta === 'string' ? event.delta : '';
    case 'CUSTOM':
      return `Custom ${event.name ?? ''}`;
    case 'RUN_FINISHED':
      return 'Run finished';
    case 'RUN_ERROR':
      return `Run error: ${event.message ?? ''}`;
    default:
      return '';
  }
}

/**
 * Render a deterministic Markdown transcript of an AG-UI event stream: an event
 * table (pipe-escaped summaries) followed by the concatenated text fragments.
 */
export function formatTranscriptText(viewId: string, events: readonly AgUiEvent[]): string {
  const lines = [
    '# NovaDB Workbench AG-UI transcript',
    '',
    `- View: ${viewId}`,
    `- Events: ${events.length}`,
    '',
    '| Seq | Type | Summary |',
    '| --- | --- | --- |',
  ];
  let transcript = '';
  for (const event of events) {
    const summary = summarizeAgUiEvent(event).replaceAll('|', '\\|');
    lines.push(`| ${event.seq} | ${event.type} | ${summary} |`);
    if (event.type === 'TEXT_MESSAGE_CONTENT' && typeof event.delta === 'string') transcript += event.delta;
  }
  lines.push('', '## Transcript', '', transcript, '');
  return lines.join('\n');
}

const JSON_PATCH_OPS: ReadonlySet<string> = new Set(['add', 'remove', 'replace', 'move', 'copy', 'test']);
const TOKEN_USAGE_KEYS: ReadonlySet<string> = new Set([
  'provider',
  'model',
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'reasoningTokens',
  'cachedInputTokens',
  'cacheWriteInputTokens',
]);
const TOKEN_USAGE_STRING_KEYS: readonly string[] = ['provider', 'model'];
const TOKEN_USAGE_COUNT_KEYS: readonly string[] = [
  'inputTokens',
  'outputTokens',
  'totalTokens',
  'reasoningTokens',
  'cachedInputTokens',
  'cacheWriteInputTokens',
];

/** Validate a state delta op list against the AG-UI JSON Patch operation set. */
function validateDelta(ops: unknown): readonly Readonly<Record<string, JsonValue>>[] {
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new NovaError('E_BAD_DESCRIPTOR', 'state delta must be a non-empty array of patch ops');
  }
  for (const op of ops) {
    if (
      !isPlainObject(op) ||
      typeof op.op !== 'string' ||
      typeof op.path !== 'string' ||
      !op.path.startsWith('/')
    ) {
      throw new NovaError('E_BAD_DESCRIPTOR', 'state delta ops need a string op and an absolute path');
    }
    if (!JSON_PATCH_OPS.has(op.op)) {
      throw new NovaError('E_BAD_DESCRIPTOR', `state delta op ${op.op} is not supported`, { op: op.op });
    }
    if (
      (op.op === 'add' || op.op === 'replace' || op.op === 'test') &&
      !Object.prototype.hasOwnProperty.call(op, 'value')
    ) {
      throw new NovaError('E_BAD_DESCRIPTOR', `state delta ${op.op} needs a value`);
    }
    if (
      (op.op === 'move' || op.op === 'copy') &&
      (typeof op.from !== 'string' || !op.from.startsWith('/'))
    ) {
      throw new NovaError('E_BAD_DESCRIPTOR', `state delta ${op.op} needs an absolute from path`);
    }
  }
  return ops as Readonly<Record<string, JsonValue>>[];
}

/** Validate one protocol-1.0 token usage entry emitted on `RUN_FINISHED`. */
function validateTokenUsage(value: unknown): AgUiTokenUsage {
  if (!isPlainObject(value)) throw new NovaError('E_BAD_DESCRIPTOR', 'token usage must be an object');
  for (const key of Object.keys(value)) {
    if (!TOKEN_USAGE_KEYS.has(key)) {
      throw new NovaError('E_BAD_DESCRIPTOR', `token usage field ${key} is not supported`, { field: key });
    }
  }
  const normalized: Record<string, string | number> = {};
  for (const key of TOKEN_USAGE_STRING_KEYS) {
    const raw = value[key];
    if (raw === undefined) continue;
    if (typeof raw !== 'string' || raw.length === 0) {
      throw new NovaError('E_BAD_DESCRIPTOR', `token usage ${key} must be a non-empty string`);
    }
    normalized[key] = raw;
  }
  for (const key of TOKEN_USAGE_COUNT_KEYS) {
    const raw = value[key];
    if (raw === undefined) continue;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
      throw new NovaError('E_BAD_DESCRIPTOR', `token usage ${key} must be a non-negative integer`);
    }
    normalized[key] = raw;
  }
  return normalized as AgUiTokenUsage;
}

/**
 * Dense-sequence AG-UI event stream. Sequence numbers start at 1 and increment
 * per event, with no wall-clock fields, so two identical runs serialise to the
 * same bytes.
 */
export class AguiStream {
  readonly #threadId: string;
  readonly #runId: string;
  readonly #events: AgUiEvent[] = [];
  #started = false;
  #finished = false;
  #messageCounter = 0;

  constructor(threadId: string, runId: string) {
    if (threadId.length === 0 || runId.length === 0) {
      throw new NovaError('E_BAD_DESCRIPTOR', 'threadId and runId must be non-empty');
    }
    this.#threadId = threadId;
    this.#runId = runId;
  }

  #ensureOpen(): void {
    if (!this.#started || this.#finished) {
      throw new NovaError('E_BAD_DESCRIPTOR', 'AG-UI stream is not open');
    }
  }

  #base(type: string): { readonly type: string; readonly seq: number; readonly threadId: string; readonly runId: string } {
    return { type, seq: this.#events.length + 1, threadId: this.#threadId, runId: this.#runId };
  }

  start(): AgUiEvent {
    if (this.#started) throw new NovaError('E_BAD_DESCRIPTOR', 'AG-UI run already started');
    this.#started = true;
    const event: AgUiEvent = this.#base('RUN_STARTED');
    this.#events.push(event);
    return event;
  }

  step(stepName: string): AgUiEvent {
    this.#ensureOpen();
    if (stepName.length === 0) throw new NovaError('E_BAD_DESCRIPTOR', 'step name must be non-empty');
    const event: AgUiEvent = { ...this.#base('STEP_STARTED'), stepName };
    this.#events.push(event);
    return event;
  }

  stepFinished(stepName: string): AgUiEvent {
    this.#ensureOpen();
    if (stepName.length === 0) throw new NovaError('E_BAD_DESCRIPTOR', 'step name must be non-empty');
    const event: AgUiEvent = { ...this.#base('STEP_FINISHED'), stepName };
    this.#events.push(event);
    return event;
  }

  snapshot(snapshot: Readonly<Record<string, JsonValue>>): AgUiEvent {
    this.#ensureOpen();
    const event: AgUiEvent = { ...this.#base('STATE_SNAPSHOT'), snapshot };
    this.#events.push(event);
    return event;
  }

  delta(ops: unknown): AgUiEvent {
    this.#ensureOpen();
    const event: AgUiEvent = { ...this.#base('STATE_DELTA'), delta: validateDelta(ops) };
    this.#events.push(event);
    return event;
  }

  text(content: string): readonly AgUiEvent[] {
    if (typeof content !== 'string') throw new NovaError('E_BAD_DESCRIPTOR', 'text content must be a string');
    return this.textParts([content]);
  }

  /**
   * Emit one text message whose content is delivered as an ordered sequence of
   * non-empty deltas. Signal order is START followed by one CONTENT delta per
   * part and a single END, all sharing one message id.
   */
  textParts(parts: readonly string[]): readonly AgUiEvent[] {
    this.#ensureOpen();
    if (!Array.isArray(parts) || parts.length === 0) {
      throw new NovaError('E_BAD_DESCRIPTOR', 'text parts must be a non-empty array');
    }
    for (const part of parts) {
      if (typeof part !== 'string' || part.length === 0) {
        throw new NovaError('E_BAD_DESCRIPTOR', 'every text part must be a non-empty string');
      }
    }
    this.#messageCounter += 1;
    const messageId = `msg-${this.#messageCounter}`;
    const events: AgUiEvent[] = [];
    const start: AgUiEvent = { ...this.#base('TEXT_MESSAGE_START'), messageId };
    this.#events.push(start);
    events.push(start);
    for (const part of parts) {
      const delta: AgUiEvent = { ...this.#base('TEXT_MESSAGE_CONTENT'), messageId, delta: part };
      this.#events.push(delta);
      events.push(delta);
    }
    const end: AgUiEvent = { ...this.#base('TEXT_MESSAGE_END'), messageId };
    this.#events.push(end);
    events.push(end);
    return events;
  }

  custom(name: string, value: JsonValue): AgUiEvent {
    this.#ensureOpen();
    if (name.length === 0) throw new NovaError('E_BAD_DESCRIPTOR', 'custom event name must be non-empty');
    const event: AgUiEvent = { ...this.#base('CUSTOM'), name, value };
    this.#events.push(event);
    return event;
  }

  finish(usage?: AgUiTokenUsage): AgUiEvent {
    this.#ensureOpen();
    const event: AgUiEvent = {
      ...this.#base('RUN_FINISHED'),
      usage: usage === undefined ? [] : [validateTokenUsage(usage)],
    };
    this.#events.push(event);
    this.#finished = true;
    return event;
  }

  fail(message: string): AgUiEvent {
    this.#ensureOpen();
    const event: AgUiEvent = { ...this.#base('RUN_ERROR'), message };
    this.#events.push(event);
    this.#finished = true;
    return event;
  }

  get events(): readonly AgUiEvent[] {
    return [...this.#events];
  }
}

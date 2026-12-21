import type { AgUiEvent, JsonValue } from '@agentix-e/novadb-specs';
import { isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';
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

/** Validate a state delta op list (RFC 6902 subset). */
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
  }
  return ops as Readonly<Record<string, JsonValue>>[];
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
    this.#ensureOpen();
    if (typeof content !== 'string') throw new NovaError('E_BAD_DESCRIPTOR', 'text content must be a string');
    this.#messageCounter += 1;
    const messageId = `msg-${this.#messageCounter}`;
    const start: AgUiEvent = { ...this.#base('TEXT_MESSAGE_START'), messageId };
    this.#events.push(start);
    const delta: AgUiEvent = { ...this.#base('TEXT_MESSAGE_CONTENT'), messageId, content };
    this.#events.push(delta);
    const end: AgUiEvent = { ...this.#base('TEXT_MESSAGE_END'), messageId };
    this.#events.push(end);
    return [start, delta, end];
  }

  custom(name: string, value: JsonValue): AgUiEvent {
    this.#ensureOpen();
    if (name.length === 0) throw new NovaError('E_BAD_DESCRIPTOR', 'custom event name must be non-empty');
    const event: AgUiEvent = { ...this.#base('CUSTOM'), name, value };
    this.#events.push(event);
    return event;
  }

  finish(usage?: Readonly<Record<string, number>>): AgUiEvent {
    this.#ensureOpen();
    const event: AgUiEvent = {
      ...this.#base('RUN_FINISHED'),
      usage: { eventCount: this.#events.length + 1, ...(usage ?? {}) },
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

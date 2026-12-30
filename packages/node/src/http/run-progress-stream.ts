/**
 * Server-sent event stream over the durable run progress journal.
 *
 * The stream replays recorded events after an exclusive sequence cursor and,
 * when following, forwards events appended by later mutations in this
 * process. Every frame carries `id: run-<seq>`, `event: <type>` and the full
 * event document as JSON, so clients reconnect with `Last-Event-ID` and never
 * receive duplicates. Backpressured frames are queued up to a fixed limit;
 * overflowing the queue ends the stream instead of dropping frames silently.
 */
import { NovaError } from '../errors.ts';
import {
  RUN_PROGRESS_ID_PATTERN,
  type RunProgressEvent,
  type RunProgressEventListener,
} from './run-progress.ts';

/** Query parameters accepted by the run progress stream endpoint. */
export const RUN_PROGRESS_STREAM_QUERY_KEYS: ReadonlySet<string> = new Set([
  'afterSeq',
  'runId',
  'follow',
  'maxEvents',
  'heartbeatMs',
  'timeoutMs',
]);

/** Prefix of stream event identifiers. */
export const RUN_PROGRESS_STREAM_ID_PREFIX = 'run-';

/** Pattern of stream event identifiers. */
export const RUN_PROGRESS_STREAM_ID_PATTERN = /^run-([0-9]+)$/;

/** Default and bounded heartbeat interval in milliseconds. */
export const DEFAULT_RUN_PROGRESS_STREAM_HEARTBEAT_MS = 15_000;
export const MIN_RUN_PROGRESS_STREAM_HEARTBEAT_MS = 100;
export const MAX_RUN_PROGRESS_STREAM_HEARTBEAT_MS = 600_000;

/** Largest accepted stream lifetime in milliseconds; `0` disables the limit. */
export const MAX_RUN_PROGRESS_STREAM_TIMEOUT_MS = 86_400_000;

/** Default and bounded frame budget per stream. */
export const DEFAULT_RUN_PROGRESS_STREAM_MAX_EVENTS = 1_000;
export const MIN_RUN_PROGRESS_STREAM_MAX_EVENTS = 1;
export const MAX_RUN_PROGRESS_STREAM_MAX_EVENTS = 10_000;

/** Number of backpressured frames retained before the stream is closed. */
export const RUN_PROGRESS_STREAM_QUEUE_LIMIT = 64;

/** Representative header written on every accepted stream. */
const RUN_PROGRESS_STREAM_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-store',
  'x-nova-run-progress-stream': 'sse',
  'x-accel-buffering': 'no',
});

/** Parsed query of one run progress stream request. */
export interface RunProgressStreamRequest {
  readonly afterSeq: number;
  readonly runId: string | null;
  readonly follow: boolean;
  readonly maxEvents: number;
  readonly heartbeatMs: number;
  readonly timeoutMs: number;
  readonly lastEventId: string | null;
}

/** Read surface of the run progress journal used by the stream. */
export interface RunProgressStreamSource {
  events(afterSeq?: number, runId?: string | null): readonly RunProgressEvent[];
  subscribe(listener: RunProgressEventListener): () => void;
}

/** Minimal response surface used by the run progress stream. */
export interface RunProgressStreamResponse {
  writeHead(status: number, headers: Readonly<Record<string, string>>): unknown;
  write(chunk: string): boolean;
  end(): void;
  on(event: 'close', listener: () => void): unknown;
  once(event: 'drain', listener: () => void): unknown;
  flushHeaders?(): void;
}

/** Format the resume token of one journal sequence number. */
export function formatRunProgressStreamId(seq: number): string {
  return `${RUN_PROGRESS_STREAM_ID_PREFIX}${seq}`;
}

/** Parse a resume token into its sequence number, or `null` when malformed. */
export function parseRunProgressStreamId(value: string): number | null {
  const match = RUN_PROGRESS_STREAM_ID_PATTERN.exec(value);
  if (match === null) return null;
  const seq = Number(match[1]);
  return Number.isSafeInteger(seq) ? seq : null;
}

/** Render one event as an SSE frame. */
export function formatRunProgressEventFrame(event: RunProgressEvent): string {
  return `id: ${formatRunProgressStreamId(event.seq)}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function parseIntegerParam(
  url: URL,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  if (!/^[0-9]+$/.test(raw)) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `query ${name} must be an integer in [${min}, ${max}]`,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new NovaError(
      'E_VALIDATION_FAILED',
      `query ${name} must be an integer in [${min}, ${max}]`,
    );
  }
  return value;
}

/**
 * Parse the query and optional `Last-Event-ID` header of one run progress
 * stream request. `Last-Event-ID` takes precedence over `afterSeq` so a
 * reconnecting client resumes exactly where its last delivered frame ended.
 */
export function parseRunProgressStreamRequest(
  url: URL,
  lastEventId?: string,
): RunProgressStreamRequest {
  let afterSeq = parseIntegerParam(url, 'afterSeq', 0, 0, Number.MAX_SAFE_INTEGER);
  let lastEventIdValue: string | null = null;
  if (lastEventId !== undefined) {
    const resumed = parseRunProgressStreamId(lastEventId);
    if (resumed === null) {
      throw new NovaError(
        'E_VALIDATION_FAILED',
        `Last-Event-ID ${JSON.stringify(lastEventId)} is not a run progress event id`,
        { lastEventId },
      );
    }
    afterSeq = resumed;
    lastEventIdValue = lastEventId;
  }
  const runIdRaw = url.searchParams.get('runId');
  let runId: string | null = null;
  if (runIdRaw !== null) {
    if (!RUN_PROGRESS_ID_PATTERN.test(runIdRaw)) {
      throw new NovaError('E_VALIDATION_FAILED', 'query runId must be a run identifier');
    }
    runId = runIdRaw;
  }
  const followRaw = url.searchParams.get('follow');
  let follow = true;
  if (followRaw !== null) {
    if (followRaw !== 'true' && followRaw !== 'false') {
      throw new NovaError('E_VALIDATION_FAILED', 'query follow must be "true" or "false"');
    }
    follow = followRaw === 'true';
  }
  const maxEvents = parseIntegerParam(
    url,
    'maxEvents',
    DEFAULT_RUN_PROGRESS_STREAM_MAX_EVENTS,
    MIN_RUN_PROGRESS_STREAM_MAX_EVENTS,
    MAX_RUN_PROGRESS_STREAM_MAX_EVENTS,
  );
  const heartbeatMs = parseIntegerParam(
    url,
    'heartbeatMs',
    DEFAULT_RUN_PROGRESS_STREAM_HEARTBEAT_MS,
    MIN_RUN_PROGRESS_STREAM_HEARTBEAT_MS,
    MAX_RUN_PROGRESS_STREAM_HEARTBEAT_MS,
  );
  const timeoutMs = parseIntegerParam(
    url,
    'timeoutMs',
    0,
    0,
    MAX_RUN_PROGRESS_STREAM_TIMEOUT_MS,
  );
  return Object.freeze({
    afterSeq,
    runId,
    follow,
    maxEvents,
    heartbeatMs,
    timeoutMs,
    lastEventId: lastEventIdValue,
  });
}

/**
 * Pipe one run progress SSE connection: replay recorded events after the
 * cursor, forward live mutations while following, keep the connection alive
 * with heartbeat comments and finish on the frame budget, the optional
 * lifetime, backpressure overflow or client disconnect.
 */
export function pipeRunProgressStream(
  source: RunProgressStreamSource,
  request: RunProgressStreamRequest,
  res: RunProgressStreamResponse,
): void {
  res.writeHead(200, RUN_PROGRESS_STREAM_HEADERS);
  res.flushHeaders?.();
  let closed = false;
  let emitted = 0;
  let lastWritten = request.afterSeq;
  let blocked = false;
  let unsubscribe: (() => void) | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  const queue: string[] = [];

  const finish = (endResponse: boolean): void => {
    if (closed) return;
    closed = true;
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (timeoutTimer !== null) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    if (unsubscribe !== null) {
      unsubscribe();
      unsubscribe = null;
    }
    if (endResponse) res.end();
  };

  const armDrain = (): void => {
    res.once('drain', () => {
      blocked = false;
      while (!closed && queue.length > 0) {
        const next = queue.shift()!;
        if (!res.write(next)) {
          blocked = true;
          armDrain();
          return;
        }
      }
    });
  };

  const emitFrame = (frame: string): void => {
    if (blocked) {
      if (queue.length >= RUN_PROGRESS_STREAM_QUEUE_LIMIT) {
        finish(true);
        return;
      }
      queue.push(frame);
      return;
    }
    if (!res.write(frame)) {
      blocked = true;
      armDrain();
    }
  };

  const accept = (event: RunProgressEvent): void => {
    if (event.seq <= lastWritten) return;
    if (request.runId !== null && event.runId !== request.runId) return;
    lastWritten = event.seq;
    emitted += 1;
    emitFrame(formatRunProgressEventFrame(event));
    if (!closed && emitted >= request.maxEvents) finish(true);
  };

  for (const event of source.events(request.afterSeq, request.runId)) {
    if (closed) break;
    accept(event);
  }
  if (!closed && !request.follow) {
    finish(true);
    return;
  }
  if (!closed) {
    unsubscribe = source.subscribe((events) => {
      for (const event of events) {
        if (closed) return;
        accept(event);
      }
    });
    heartbeatTimer = setInterval(() => {
      emitFrame(': keep-alive\n\n');
    }, request.heartbeatMs);
    if (request.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        finish(true);
      }, request.timeoutMs);
    }
    res.on('close', () => {
      finish(false);
    });
  }
}

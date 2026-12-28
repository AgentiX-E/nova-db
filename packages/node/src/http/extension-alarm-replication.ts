/**
 * Cross-node replication of extension approval alarm events.
 *
 * A node that configures remote alarm sources either polls each source's
 * replay page over HTTP on an interval or streams each source's Server-Sent
 * Events alarm feed (`mode: 'stream'`). Both transports start from a durable
 * per-source cursor and merge returned events into the local alarm stream by
 * sequence number. Replicated events reach local SSE subscribers and the
 * replay, export and retention routes exactly like locally published events.
 *
 * Each source keeps its own cursor: a failed pull records the error on the
 * report and leaves the cursor untouched so the next pull retries from the
 * same page, while a source whose remote stream reports a sequence below the
 * local cursor (a reset stream) is re-read from sequence zero. Cursors persist
 * best effort to a JSON file; losing the file never blocks replication.
 *
 * Streaming replication reconciles through `Last-Event-ID`, reconnects after
 * the remote stream closes or fails, resets its cursor when a peer refuses the
 * resume marker with HTTP 409, skips malformed or non-alarm frames and records
 * per-source connection state (connected flag, reconnects, last event and last
 * error) for observability.
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isPlainObject } from '../envelope.ts';
import { ConfigError, NovaError } from '../errors.ts';
import {
  DEFAULT_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT,
  MAX_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT,
  ExtensionApprovalAlarmStream,
  type ExtensionApprovalAlarmEvent,
} from './extension-alarm-stream.ts';
import { EXTENSION_APPROVAL_ALARM_ORIGIN_PATTERN } from './extension-alarm-sequence.ts';

/** Default interval between background replication pulls, in milliseconds. */
export const DEFAULT_EXTENSION_ALARM_REPLICATION_INTERVAL_MS = 1_000;

/** Shortest replication interval a node may configure, in milliseconds. */
export const MIN_EXTENSION_ALARM_REPLICATION_INTERVAL_MS = 20;

/** Longest replication interval a node may configure, in milliseconds. */
export const MAX_EXTENSION_ALARM_REPLICATION_INTERVAL_MS = 60_000;

/** Default number of replay pages one pull may read per source. */
export const DEFAULT_EXTENSION_ALARM_REPLICATION_MAX_PAGES = 10;

/** Largest number of replay pages one pull may read per source. */
export const MAX_EXTENSION_ALARM_REPLICATION_MAX_PAGES = 100;

/** Largest number of remote alarm sources one replicator may follow. */
export const MAX_EXTENSION_ALARM_REPLICATION_SOURCES = 16;

/** Schema version written into every alarm replication cursor document. */
export const EXTENSION_ALARM_REPLICATION_CURSOR_SCHEMA = 1;

/** How a replicator receives remote alarm events. */
export type ExtensionAlarmReplicationMode = 'poll' | 'stream';

/** Default replication transport, used when no mode is configured. */
export const DEFAULT_EXTENSION_ALARM_REPLICATION_MODE: ExtensionAlarmReplicationMode = 'poll';

/** Default delay before reconnecting a dropped alarm stream, in milliseconds. */
export const DEFAULT_EXTENSION_ALARM_REPLICATION_RETRY_MS = 250;

/** Shortest reconnect delay a streaming replicator may configure, in milliseconds. */
export const MIN_EXTENSION_ALARM_REPLICATION_RETRY_MS = 20;

/** Longest reconnect delay a streaming replicator may configure, in milliseconds. */
export const MAX_EXTENSION_ALARM_REPLICATION_RETRY_MS = 60_000;

/** Alarm frames per connection requested from a remote stream. */
export const EXTENSION_ALARM_REPLICATION_STREAM_MAX_EVENTS = 1_000;

/** Remote stream timeout, in milliseconds, requested per connection. */
export const EXTENSION_ALARM_REPLICATION_STREAM_TIMEOUT_MS = 30_000;

/** Remote stream heartbeat interval, in milliseconds, requested per connection. */
export const EXTENSION_ALARM_REPLICATION_STREAM_HEARTBEAT_MS = 15_000;

/** One remote NovaDB node whose alarm stream is replicated locally. */
export interface ExtensionApprovalAlarmReplicationSource {
  /** Stable source identifier matching `[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}`. */
  readonly id: string;
  /** Base URL of the remote node, for example `http://127.0.0.1:8080`. */
  readonly baseUrl: string;
  /** Extra request headers sent with every replay request. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Replication settings accepted by the lifecycle surface and server options. */
export interface ExtensionApprovalAlarmReplicationConfig {
  /** Remote alarm streams pulled in order on every replication round. */
  readonly sources: readonly ExtensionApprovalAlarmReplicationSource[];
  /** JSON file persisting one cursor per source; omitted keeps cursors in memory. */
  readonly cursorFile?: string;
  /** Background pull interval, in milliseconds; omitted disables the timer. */
  readonly intervalMs?: number;
  /** Events requested per replay page; defaults to 100 and never exceeds 1000. */
  readonly limit?: number;
  /** Replay pages read per source per round; defaults to 10 and never exceeds 100. */
  readonly maxPages?: number;
  /**
   * Transport: `'poll'` pulls replay pages on `intervalMs`, `'stream'`
   * follows each source's SSE alarm feed; defaults to `'poll'`.
   */
  readonly mode?: ExtensionAlarmReplicationMode;
  /**
   * Delay before reconnecting a closed or failed stream, in milliseconds;
   * defaults to 250 and requires `mode: 'stream'`.
   */
  readonly retryMs?: number;
}

/** Options for one alarm replicator; `fetch` is injectable for tests and hosts. */
export interface ExtensionApprovalAlarmReplicatorOptions
  extends ExtensionApprovalAlarmReplicationConfig {
  /** Local stream that receives replicated events. */
  readonly stream: ExtensionApprovalAlarmStream;
  /** Fetch implementation; defaults to the global `fetch`. */
  readonly fetch?: typeof fetch;
}

/** Outcome of replicating one source during one round. */
export interface ExtensionApprovalAlarmReplicationSourceResult {
  readonly sourceId: string;
  /** Whether every page was read and ingested without an error. */
  readonly ok: boolean;
  /** Cursor to resume from after this round. */
  readonly cursor: number;
  /** Number of events newly merged into the local stream. */
  readonly ingested: number;
  /** Number of replay pages read from the source. */
  readonly pages: number;
  /** Error message when `ok` is false. */
  readonly error?: string;
}

/** Outcome of one replication round over every configured source. */
export interface ExtensionApprovalAlarmReplicationReport {
  readonly at: number;
  readonly ingested: number;
  readonly sources: readonly ExtensionApprovalAlarmReplicationSourceResult[];
}

/** Live connection state of one streaming replication source. */
export interface ExtensionApprovalAlarmReplicationConnectionStatus {
  /** Configured source identifier. */
  readonly sourceId: string;
  /** Whether a stream is open and reading alarm frames right now. */
  readonly connected: boolean;
  /** Number of reconnection attempts made after the first connection. */
  readonly reconnects: number;
  /** Epoch ms of the newest event ingested from this source, or `null` before any. */
  readonly lastEventAt: number | null;
  /** Message of the latest stream failure, or `null` when the last read succeeded. */
  readonly lastError: string | null;
}

/** Observed replication state: followed sources, durable cursors and last round. */
export interface ExtensionApprovalAlarmReplicatorStatus {
  readonly sources: readonly string[];
  readonly cursors: readonly { readonly sourceId: string; readonly cursor: number }[];
  /** Configured transport, `'poll'` or `'stream'`. */
  readonly mode: ExtensionAlarmReplicationMode;
  /** Per-source streaming connection state; empty in poll mode. */
  readonly connections: readonly ExtensionApprovalAlarmReplicationConnectionStatus[];
  readonly lastReport: ExtensionApprovalAlarmReplicationReport | null;
}

interface ReplicationConnectionState {
  connected: boolean;
  reconnects: number;
  lastEventAt: number | null;
  lastError: string | null;
}

interface ReplicationPage {
  readonly events: readonly ExtensionApprovalAlarmEvent[];
  readonly nextAfter: number;
  readonly latestSeq: number;
  readonly more: boolean;
}

const REPLICATOR_OPTION_KEYS: ReadonlySet<string> = new Set([
  'stream',
  'sources',
  'cursorFile',
  'intervalMs',
  'limit',
  'maxPages',
  'mode',
  'retryMs',
  'fetch',
]);

function boundedInteger(
  value: unknown,
  path: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(path, `must be an integer in [${min}, ${max}]`);
  }
  return value;
}

function parseReplicationHeaders(
  value: unknown,
  path: string,
): Readonly<Record<string, string>> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw new ConfigError(path, 'must be an object of string header values');
  }
  const headers: Record<string, string> = {};
  for (const [name, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') {
      throw new ConfigError(`${path}.${name}`, 'must be a string');
    }
    headers[name] = entry;
  }
  return Object.freeze(headers);
}

function parseReplicationSources(
  value: unknown,
  path: string,
): readonly ExtensionApprovalAlarmReplicationSource[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_EXTENSION_ALARM_REPLICATION_SOURCES
  ) {
    throw new ConfigError(
      path,
      `must be an array of 1..${MAX_EXTENSION_ALARM_REPLICATION_SOURCES} replication sources`,
    );
  }
  const seen = new Set<string>();
  const sources: ExtensionApprovalAlarmReplicationSource[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const raw = value[index] as unknown;
    const itemPath = `${path}[${index}]`;
    if (!isPlainObject(raw)) throw new ConfigError(itemPath, 'must be an object');
    for (const key of Object.keys(raw)) {
      if (key !== 'id' && key !== 'baseUrl' && key !== 'headers') {
        throw new ConfigError(`${itemPath}.${key}`, 'is not a supported field');
      }
    }
    const id = raw['id'];
    if (typeof id !== 'string' || !EXTENSION_APPROVAL_ALARM_ORIGIN_PATTERN.test(id)) {
      throw new ConfigError(
        `${itemPath}.id`,
        'must match [A-Za-z0-9][A-Za-z0-9._:@-]{0,127}',
      );
    }
    if (seen.has(id)) throw new ConfigError(`${itemPath}.id`, 'must not repeat source ids');
    seen.add(id);
    const baseUrl = raw['baseUrl'];
    if (typeof baseUrl !== 'string' || baseUrl.length === 0) {
      throw new ConfigError(`${itemPath}.baseUrl`, 'must be an http(s) URL');
    }
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new ConfigError(`${itemPath}.baseUrl`, 'must be an http(s) URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new ConfigError(`${itemPath}.baseUrl`, 'must be an http(s) URL');
    }
    const headers = parseReplicationHeaders(raw['headers'], `${itemPath}.headers`);
    sources.push(
      Object.freeze({
        id,
        baseUrl: baseUrl.replace(/\/+$/, ''),
        ...(headers === undefined ? {} : { headers }),
      }),
    );
  }
  return Object.freeze(sources);
}

function parseReplicationPage(value: unknown): ReplicationPage {
  if (!isPlainObject(value)) {
    throw new NovaError('E_VALIDATION_FAILED', 'replay envelope must be an object');
  }
  const results = value['results'];
  if (!isPlainObject(results)) {
    throw new NovaError('E_VALIDATION_FAILED', 'replay envelope has no results object');
  }
  const events = results['events'];
  const nextAfter = results['nextAfter'];
  const latestSeq = results['latestSeq'];
  const more = results['more'];
  if (
    !Array.isArray(events) ||
    typeof nextAfter !== 'number' ||
    !Number.isSafeInteger(nextAfter) ||
    nextAfter < 0 ||
    typeof latestSeq !== 'number' ||
    !Number.isSafeInteger(latestSeq) ||
    latestSeq < 0 ||
    typeof more !== 'boolean'
  ) {
    throw new NovaError('E_VALIDATION_FAILED', 'replay envelope results are not a valid page');
  }
  return {
    events: events as readonly ExtensionApprovalAlarmEvent[],
    nextAfter,
    latestSeq,
    more,
  };
}

function failureMessage(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

/**
 * Pulls replay pages from remote alarm streams or follows their Server-Sent
 * Events feeds, merging events into one local stream with a durable cursor
 * per source.
 */
export class ExtensionApprovalAlarmReplicator {
  readonly #stream: ExtensionApprovalAlarmStream;
  readonly #sources: readonly ExtensionApprovalAlarmReplicationSource[];
  readonly #cursorFile: string | null;
  readonly #intervalMs: number | null;
  readonly #limit: number;
  readonly #maxPages: number;
  readonly #mode: ExtensionAlarmReplicationMode;
  readonly #retryMs: number;
  readonly #fetch: typeof fetch;
  readonly #cursors = new Map<string, number>();
  readonly #connections = new Map<string, ReplicationConnectionState>();
  readonly #abort = new AbortController();
  readonly #sleepTimers = new Set<() => void>();
  #lastReport: ExtensionApprovalAlarmReplicationReport | null = null;
  #timer: ReturnType<typeof setInterval> | null = null;
  #disposed = false;
  #writeSequence = 0;

  constructor(options: ExtensionApprovalAlarmReplicatorOptions) {
    if (!isPlainObject(options)) {
      throw new ConfigError('extensionApprovalAlarmReplicator', 'must be an object');
    }
    for (const key of Object.keys(options)) {
      if (!REPLICATOR_OPTION_KEYS.has(key)) {
        throw new ConfigError(
          `extensionApprovalAlarmReplicator.${key}`,
          'is not a supported field',
        );
      }
    }
    if (!(options.stream instanceof ExtensionApprovalAlarmStream)) {
      throw new ConfigError(
        'extensionApprovalAlarmReplicator.stream',
        'must be an alarm stream',
      );
    }
    this.#stream = options.stream;
    this.#sources = parseReplicationSources(
      options.sources,
      'extensionApprovalAlarmReplicator.sources',
    );
    const cursorFile = options.cursorFile;
    if (cursorFile !== undefined && (typeof cursorFile !== 'string' || cursorFile.length === 0)) {
      throw new ConfigError(
        'extensionApprovalAlarmReplicator.cursorFile',
        'must be a non-empty string',
      );
    }
    this.#cursorFile = cursorFile ?? null;
    const interval = options.intervalMs;
    this.#intervalMs =
      interval === undefined
        ? null
        : boundedInteger(
            interval,
            'extensionApprovalAlarmReplicator.intervalMs',
            DEFAULT_EXTENSION_ALARM_REPLICATION_INTERVAL_MS,
            MIN_EXTENSION_ALARM_REPLICATION_INTERVAL_MS,
            MAX_EXTENSION_ALARM_REPLICATION_INTERVAL_MS,
          );
    this.#limit = boundedInteger(
      options.limit,
      'extensionApprovalAlarmReplicator.limit',
      DEFAULT_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT,
      1,
      MAX_EXTENSION_APPROVAL_ALARM_REPLAY_LIMIT,
    );
    this.#maxPages = boundedInteger(
      options.maxPages,
      'extensionApprovalAlarmReplicator.maxPages',
      DEFAULT_EXTENSION_ALARM_REPLICATION_MAX_PAGES,
      1,
      MAX_EXTENSION_ALARM_REPLICATION_MAX_PAGES,
    );
    const modeValue = options.mode;
    if (modeValue !== undefined && modeValue !== 'poll' && modeValue !== 'stream') {
      throw new ConfigError(
        'extensionApprovalAlarmReplicator.mode',
        "must be 'poll' or 'stream'",
      );
    }
    const mode: ExtensionAlarmReplicationMode =
      modeValue ?? DEFAULT_EXTENSION_ALARM_REPLICATION_MODE;
    this.#mode = mode;
    if (mode === 'stream' && this.#intervalMs !== null) {
      throw new ConfigError(
        'extensionApprovalAlarmReplicator.intervalMs',
        "is not supported when mode is 'stream'",
      );
    }
    const retryValue = options.retryMs;
    if (retryValue !== undefined && mode !== 'stream') {
      throw new ConfigError(
        'extensionApprovalAlarmReplicator.retryMs',
        "requires mode 'stream'",
      );
    }
    this.#retryMs =
      retryValue === undefined
        ? DEFAULT_EXTENSION_ALARM_REPLICATION_RETRY_MS
        : boundedInteger(
            retryValue,
            'extensionApprovalAlarmReplicator.retryMs',
            DEFAULT_EXTENSION_ALARM_REPLICATION_RETRY_MS,
            MIN_EXTENSION_ALARM_REPLICATION_RETRY_MS,
            MAX_EXTENSION_ALARM_REPLICATION_RETRY_MS,
          );
    const fetchOption = options.fetch;
    if (fetchOption !== undefined && typeof fetchOption !== 'function') {
      throw new ConfigError('extensionApprovalAlarmReplicator.fetch', 'must be a function');
    }
    this.#fetch = fetchOption ?? globalThis.fetch;
    this.#loadCursors();
    if (this.#mode === 'stream') {
      for (const source of this.#sources) {
        this.#connections.set(source.id, {
          connected: false,
          reconnects: 0,
          lastEventAt: null,
          lastError: null,
        });
        void this.#runStream(source);
      }
    } else if (this.#intervalMs !== null) {
      this.#timer = setInterval(() => {
        void this.pullOnce();
      }, this.#intervalMs);
      this.#timer.unref();
    }
  }

  /** Followed source ids, cursors, transport, stream state and last report. */
  status(): ExtensionApprovalAlarmReplicatorStatus {
    return Object.freeze({
      sources: Object.freeze(this.#sources.map((source) => source.id)),
      cursors: Object.freeze(
        this.#sources.map((source) =>
          Object.freeze({ sourceId: source.id, cursor: this.#cursors.get(source.id) ?? 0 }),
        ),
      ),
      mode: this.#mode,
      connections: Object.freeze(
        this.#mode === 'stream'
          ? this.#sources.map((source) => {
              const state = this.#connections.get(source.id)!;
              return Object.freeze({
                sourceId: source.id,
                connected: state.connected,
                reconnects: state.reconnects,
                lastEventAt: state.lastEventAt,
                lastError: state.lastError,
              });
            })
          : [],
      ),
      lastReport: this.#lastReport,
    });
  }

  /**
   * Pull every configured source once and answer the round report. Source
   * failures are recorded on the report instead of thrown, so one broken peer
   * never blocks replication from the remaining sources.
   */
  async pullOnce(): Promise<ExtensionApprovalAlarmReplicationReport> {
    const results: ExtensionApprovalAlarmReplicationSourceResult[] = [];
    let ingested = 0;
    for (const source of this.#sources) {
      const result = await this.#pullSource(source);
      ingested += result.ingested;
      results.push(result);
    }
    const report: ExtensionApprovalAlarmReplicationReport = Object.freeze({
      at: Date.now(),
      ingested,
      sources: Object.freeze(results),
    });
    this.#lastReport = report;
    return report;
  }

  /** Stop the background timer and any open alarm stream; `pullOnce` stays usable. */
  dispose(): void {
    this.#disposed = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    this.#abort.abort();
    for (const finish of [...this.#sleepTimers]) finish();
    for (const state of this.#connections.values()) state.connected = false;
  }

  /** Reconnect one source's SSE stream until the replicator is disposed. */
  async #runStream(source: ExtensionApprovalAlarmReplicationSource): Promise<void> {
    const state = this.#connections.get(source.id)!;
    let attempts = 0;
    while (!this.#disposed) {
      if (attempts > 0) state.reconnects += 1;
      attempts += 1;
      try {
        await this.#consumeStream(source, state);
      } catch (failure) {
        if (!this.#disposed) state.lastError = failureMessage(failure);
      } finally {
        state.connected = false;
      }
      if (this.#disposed) break;
      await this.#sleep(this.#retryMs);
    }
  }

  /** Follow one source's SSE alarm feed until it closes, fails or disposes. */
  async #consumeStream(
    source: ExtensionApprovalAlarmReplicationSource,
    state: ReplicationConnectionState,
  ): Promise<void> {
    const cursor = this.#cursors.get(source.id) ?? 0;
    const headers: Record<string, string> = {
      accept: 'text/event-stream',
      ...source.headers,
      'last-event-id': String(cursor),
    };
    const url =
      `${source.baseUrl}/control/extensions/lifecycle/approvals/alarms/stream` +
      `?maxEvents=${EXTENSION_ALARM_REPLICATION_STREAM_MAX_EVENTS}` +
      `&timeoutMs=${EXTENSION_ALARM_REPLICATION_STREAM_TIMEOUT_MS}` +
      `&heartbeatMs=${EXTENSION_ALARM_REPLICATION_STREAM_HEARTBEAT_MS}`;
    let response: Response;
    try {
      response = await this.#fetch(url, { headers, signal: this.#abort.signal });
    } catch (failure) {
      if (this.#disposed) return;
      throw failure;
    }
    if (response.status === 409) {
      if (cursor !== 0) {
        this.#cursors.set(source.id, 0);
        this.#persistCursors();
      }
      state.lastError = 'remote alarm stream reset';
      return;
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const body = response.body;
    if (body === null) throw new Error('alarm stream response has no body');
    state.connected = true;
    state.lastError = null;
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          this.#handleStreamFrame(source, state, frame);
          boundary = buffer.indexOf('\n\n');
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  /** Parse one SSE frame and ingest its alarm event, advancing the cursor. */
  #handleStreamFrame(
    source: ExtensionApprovalAlarmReplicationSource,
    state: ReplicationConnectionState,
    frame: string,
  ): void {
    let eventName = 'message';
    let data: string | null = null;
    let id: number | null = null;
    for (const rawLine of frame.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.length === 0 || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'event') eventName = value;
      else if (field === 'data') data = data === null ? value : `${data}\n${value}`;
      else if (field === 'id' && /^\d+$/.test(value)) id = Number(value);
    }
    if (eventName !== 'alarm' || data === null) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      state.lastError = 'invalid alarm stream frame';
      return;
    }
    try {
      this.#stream.ingest([parsed as ExtensionApprovalAlarmEvent]);
    } catch (failure) {
      state.lastError = failureMessage(failure);
      return;
    }
    const eventSeq =
      id ?? (isPlainObject(parsed) && typeof parsed['seq'] === 'number' ? parsed['seq'] : null);
    const cursor = this.#cursors.get(source.id) ?? 0;
    if (eventSeq !== null && Number.isSafeInteger(eventSeq) && eventSeq > cursor) {
      this.#cursors.set(source.id, eventSeq);
      this.#persistCursors();
    }
    state.lastEventAt = Date.now();
  }

  /** Wait `ms` milliseconds, resolving early when the replicator disposes. */
  #sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      const finish = (): void => {
        clearTimeout(timer);
        this.#sleepTimers.delete(finish);
        resolve();
      };
      timer = setTimeout(finish, ms);
      timer.unref();
      this.#sleepTimers.add(finish);
    });
  }

  async #pullSource(
    source: ExtensionApprovalAlarmReplicationSource,
  ): Promise<ExtensionApprovalAlarmReplicationSourceResult> {
    let cursor = this.#cursors.get(source.id) ?? 0;
    let ingested = 0;
    let pages = 0;
    let error: string | null = null;
    const headers: Record<string, string> = { accept: 'application/json', ...source.headers };
    while (pages < this.#maxPages) {
      let response: Response;
      try {
        response = await this.#fetch(
          `${source.baseUrl}/control/extensions/lifecycle/approvals/alarms/replay?after=${cursor}&limit=${this.#limit}`,
          { headers },
        );
      } catch (failure) {
        error = failureMessage(failure);
        break;
      }
      if (!response.ok) {
        error = `HTTP ${response.status}`;
        break;
      }
      let page: ReplicationPage;
      try {
        page = parseReplicationPage(await response.json());
      } catch (failure) {
        error = failure instanceof NovaError ? failure.message : 'invalid replay response';
        break;
      }
      let fresh: readonly ExtensionApprovalAlarmEvent[];
      try {
        fresh = this.#stream.ingest(page.events);
      } catch (failure) {
        error = failureMessage(failure);
        break;
      }
      ingested += fresh.length;
      pages += 1;
      const previous = cursor;
      if (page.nextAfter > cursor) cursor = page.nextAfter;
      if (cursor !== previous) {
        this.#cursors.set(source.id, cursor);
        this.#persistCursors();
      }
      if (page.latestSeq < cursor) {
        cursor = 0;
        this.#cursors.set(source.id, 0);
        this.#persistCursors();
        continue;
      }
      if (!page.more || cursor === previous) break;
    }
    return Object.freeze({
      sourceId: source.id,
      ok: error === null,
      cursor,
      ingested,
      pages,
      ...(error === null ? {} : { error }),
    });
  }

  #loadCursors(): void {
    const file = this.#cursorFile;
    if (file === null) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return;
    }
    if (
      !isPlainObject(parsed) ||
      parsed['schema'] !== EXTENSION_ALARM_REPLICATION_CURSOR_SCHEMA ||
      !isPlainObject(parsed['cursors'])
    ) {
      return;
    }
    const cursors = parsed['cursors'];
    for (const source of this.#sources) {
      const value = cursors[source.id];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
        this.#cursors.set(source.id, value);
      }
    }
  }

  #persistCursors(): void {
    const file = this.#cursorFile;
    if (file === null) return;
    const temporary = `${file}.${process.pid}.${this.#writeSequence}.tmp`;
    this.#writeSequence += 1;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(
        temporary,
        `${JSON.stringify({
          schema: EXTENSION_ALARM_REPLICATION_CURSOR_SCHEMA,
          cursors: Object.fromEntries(this.#cursors),
        })}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
      renameSync(temporary, file);
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // The temporary file was never created, was already moved or is not removable.
      }
    }
  }
}

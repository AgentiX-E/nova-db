/** Shared JSON-over-HTTP transport for LLM and embedding providers. */

export interface AiRetryOptions {
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly retryBudgetMs: number;
}

export type TransportFailureKind =
  | 'timeout'
  | 'transport'
  | 'http'
  | 'quota'
  | 'bad_response';

export interface TransportFailureDetails {
  readonly status?: number;
  readonly retryAfterSeconds?: number;
  readonly body?: string;
}

export class TransportFailure extends Error {
  readonly kind: TransportFailureKind;
  readonly attempts: number;
  readonly status: number | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly body: string | undefined;

  constructor(
    kind: TransportFailureKind,
    message: string,
    attempts: number,
    details: TransportFailureDetails = {},
  ) {
    super(message);
    this.name = 'TransportFailure';
    this.kind = kind;
    this.attempts = attempts;
    this.status = details.status;
    this.retryAfterSeconds = details.retryAfterSeconds;
    this.body = details.body;
  }
}

export interface JsonPostResult {
  readonly status: number;
  readonly body: unknown;
  readonly attempts: number;
}

const ERROR_BODY_LIMIT = 200;
const BACKOFF_BASE_MS = 10;
const BACKOFF_CAP_MS = 1000;

/** Parse Retry-After as delta-seconds or an HTTP date into milliseconds. */
export function parseRetryAfterMs(value: string | null, nowMs: number = Date.now()): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.max(0, Math.round(Number(trimmed) * 1000));
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isNaN(parsedDate)) return null;
  return Math.max(0, parsedDate - nowMs);
}

function truncateErrorBody(text: string): string {
  return text.length > ERROR_BODY_LIMIT ? text.slice(0, ERROR_BODY_LIMIT) : text;
}

async function readErrorBody(response: Response): Promise<string> {
  try {
    return truncateErrorBody(await response.text());
  } catch {
    return '';
  }
}

function backoffFor(attempt: number): number {
  return Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** attempt);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * POST a JSON body and parse a JSON response. Retries HTTP 429 and 5xx within
 * the retry budget, honors Retry-After, and fails with a named failure kind.
 */
export async function postJson(
  url: string,
  headers: Readonly<Record<string, string>>,
  body: unknown,
  options: AiRetryOptions,
): Promise<JsonPostResult> {
  const started = Date.now();
  const payload = JSON.stringify(body);
  for (let attempt = 0; ; attempt += 1) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.timeoutMs);
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: payload,
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut) {
        throw new TransportFailure(
          'timeout',
          `provider request timed out after ${options.timeoutMs}ms`,
          attempt + 1,
        );
      }
      throw new TransportFailure('transport', String(error), attempt + 1);
    } finally {
      clearTimeout(timer);
    }
    if (response.status === 429) {
      const text = await readErrorBody(response);
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
      const remaining = options.retryBudgetMs - (Date.now() - started);
      if (attempt < options.maxRetries) {
        const delay = retryAfterMs ?? Math.min(remaining, backoffFor(attempt));
        if (remaining > 0 && delay <= remaining) {
          await sleep(delay);
          continue;
        }
      }
      throw new TransportFailure(
        'quota',
        `provider rate limited the request with HTTP 429${text.length > 0 ? `: ${text}` : ''}`,
        attempt + 1,
        {
          status: 429,
          ...(retryAfterMs === null ? {} : { retryAfterSeconds: Math.ceil(retryAfterMs / 1000) }),
        },
      );
    }
    if (response.status >= 500) {
      const text = await readErrorBody(response);
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
      const remaining = options.retryBudgetMs - (Date.now() - started);
      if (attempt < options.maxRetries) {
        const delay = retryAfterMs ?? Math.min(remaining, backoffFor(attempt));
        if (remaining > 0 && delay <= remaining) {
          await sleep(delay);
          continue;
        }
      }
      throw new TransportFailure(
        'http',
        `provider returned HTTP ${response.status}${text.length > 0 ? `: ${text}` : ''}`,
        attempt + 1,
        { status: response.status, body: text },
      );
    }
    if (!response.ok) {
      const text = await readErrorBody(response);
      throw new TransportFailure(
        'http',
        `provider returned HTTP ${response.status}${text.length > 0 ? `: ${text}` : ''}`,
        attempt + 1,
        { status: response.status, body: text },
      );
    }
    const raw = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new TransportFailure('bad_response', 'provider returned a non-JSON body', attempt + 1);
    }
    return { status: response.status, body: parsed, attempts: attempt + 1 };
  }
}

/**
 * Persisted runtime receiver inventory for Workbench overview alert delivery.
 *
 * One atomically replaced schema 1 document (`0600`) under `dataDir` holds the
 * complete runtime receiver list once a management write has happened. Until
 * then the store serves the receivers resolved from the `overviewAlertNotify`
 * server option. A missing, unreadable, malformed or duplicate-bearing
 * document falls back to the startup receivers without partial loading.
 * Creates reject duplicate names with 409 `E_VIEW_ALREADY_EXISTS`, a full
 * inventory with 422 `E_VIEW_BAD_INPUT`, and malformed bodies with 422
 * `E_VIEW_BAD_INPUT`; a failed write leaves memory unchanged and raises 500
 * `E_WORKBENCH_STATE_PERSIST_FAILED` so a management caller never sees a
 * success that was not persisted. Signing secrets rotate in place through
 * `replaceSecret`, which re-validates the full receiver. Secrets live only in
 * the `0600` document and in this store; management views expose them as
 * booleans.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS,
} from '@agentix-e/novadb-extension-workbench';
import { isPlainObject } from '../envelope.ts';
import { NovaError } from '../errors.ts';
import {
  parseWorkbenchOverviewAlertReceiver,
  type WorkbenchOverviewAlertReceiver,
} from './workbench-overview-alert-outbox.ts';

/** File inside `dataDir` holding the runtime alert receiver inventory. */
export const WORKBENCH_OVERVIEW_ALERT_RECEIVERS_FILE = 'workbench-overview-alert-receivers.json';

/** Schema version written to the receiver document. */
export const WORKBENCH_OVERVIEW_ALERT_RECEIVERS_SCHEMA = 1;

const DOCUMENT_KEYS: ReadonlySet<string> = new Set(['schema', 'receivers']);

/** Options accepted by {@link WorkbenchOverviewAlertReceiverStore}. */
export interface WorkbenchOverviewAlertReceiverStoreOptions {
  /** Startup receivers used until a persisted inventory document exists. */
  readonly baselines: readonly WorkbenchOverviewAlertReceiver[];
  /** Optional document path; when set, receivers are loaded and persisted there. */
  readonly filePath?: string;
}

function serializeReceiver(receiver: WorkbenchOverviewAlertReceiver): Record<string, unknown> {
  const email =
    receiver.email === null
      ? null
      : {
          host: receiver.email.host,
          port: receiver.email.port,
          security: receiver.email.security,
          from: receiver.email.from,
          to: receiver.email.to,
          ...(receiver.email.username === null
            ? {}
            : { username: receiver.email.username, password: receiver.email.password }),
          ...(receiver.email.ca === null ? {} : { ca: receiver.email.ca }),
          ...(receiver.email.subjectPrefix === null
            ? {}
            : { subjectPrefix: receiver.email.subjectPrefix }),
          heloDomain: receiver.email.heloDomain,
        };
  return {
    name: receiver.name,
    ...(receiver.url === null ? {} : { url: receiver.url }),
    ...(email === null ? {} : { email }),
    ...(receiver.token === null ? {} : { token: receiver.token }),
    ...(receiver.secret === null ? {} : { secret: receiver.secret }),
    timeoutMs: receiver.timeoutMs,
    maxAttempts: receiver.maxAttempts,
    baseDelayMs: receiver.baseDelayMs,
    retryJitterMs: receiver.retryJitterMs,
    format: receiver.format,
    repeatIntervalMs: receiver.repeatIntervalMs,
  };
}

function decodeReceiversDocument(value: unknown): readonly WorkbenchOverviewAlertReceiver[] | null {
  if (!isPlainObject(value)) return null;
  for (const key of Object.keys(value)) {
    if (!DOCUMENT_KEYS.has(key)) return null;
  }
  if (value['schema'] !== WORKBENCH_OVERVIEW_ALERT_RECEIVERS_SCHEMA) return null;
  const raw = value['receivers'];
  if (!Array.isArray(raw) || raw.length > MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS) return null;
  const receivers: WorkbenchOverviewAlertReceiver[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < raw.length; index += 1) {
    let receiver: WorkbenchOverviewAlertReceiver;
    try {
      receiver = parseWorkbenchOverviewAlertReceiver(raw[index], `receivers[${index}]`);
    } catch {
      return null;
    }
    if (seen.has(receiver.name)) return null;
    seen.add(receiver.name);
    receivers.push(receiver);
  }
  return Object.freeze(receivers);
}

/** Runtime alert receivers with one atomically replaced JSON document. */
export class WorkbenchOverviewAlertReceiverStore {
  readonly #filePath: string | null;
  #receivers: readonly WorkbenchOverviewAlertReceiver[];

  constructor(options: WorkbenchOverviewAlertReceiverStoreOptions) {
    this.#filePath = options.filePath ?? null;
    const restored = this.#restore();
    this.#receivers = restored ?? Object.freeze([...options.baselines]);
  }

  #restore(): readonly WorkbenchOverviewAlertReceiver[] | null {
    if (this.#filePath === null) return null;
    let text: string;
    try {
      text = readFileSync(this.#filePath, 'utf8');
    } catch {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    return decodeReceiversDocument(parsed);
  }

  #persist(next: readonly WorkbenchOverviewAlertReceiver[]): void {
    if (this.#filePath === null) return;
    const payload = `${JSON.stringify({
      schema: WORKBENCH_OVERVIEW_ALERT_RECEIVERS_SCHEMA,
      receivers: next.map(serializeReceiver),
    })}\n`;
    const temporary = `${this.#filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(this.#filePath), { recursive: true });
      writeFileSync(temporary, payload, { encoding: 'utf8', mode: 0o600 });
      renameSync(temporary, this.#filePath);
    } catch (cause) {
      try {
        unlinkSync(temporary);
      } catch {
        // A write that failed before creating the temporary file leaves nothing to remove.
      }
      const message = (cause as Error).message;
      throw new NovaError(
        'E_WORKBENCH_STATE_PERSIST_FAILED',
        `failed to persist alert receivers: ${message}`,
      );
    }
  }

  #parse(value: unknown, expectedName: string | undefined): WorkbenchOverviewAlertReceiver {
    let candidate = value;
    if (expectedName !== undefined) {
      if (!isPlainObject(value)) {
        throw new NovaError('E_VIEW_BAD_INPUT', 'body must be a JSON object');
      }
      const rawName = value['name'];
      if (rawName !== undefined && rawName !== expectedName) {
        throw new NovaError(
          'E_VIEW_BAD_INPUT',
          'body.name must match the receiver name in the path',
        );
      }
      if (rawName === undefined) candidate = { ...value, name: expectedName };
    }
    try {
      return parseWorkbenchOverviewAlertReceiver(candidate, 'body');
    } catch (cause) {
      throw new NovaError('E_VIEW_BAD_INPUT', (cause as Error).message);
    }
  }

  /** Frozen runtime receivers in configuration or creation order. */
  list(): readonly WorkbenchOverviewAlertReceiver[] {
    return this.#receivers;
  }

  /**
   * Append one validated receiver. Rejects a duplicate name with 409
   * `E_VIEW_ALREADY_EXISTS` and a full inventory with 422 `E_VIEW_BAD_INPUT`.
   */
  create(value: unknown): WorkbenchOverviewAlertReceiver {
    const receiver = this.#parse(value, undefined);
    if (this.#receivers.some((entry) => entry.name === receiver.name)) {
      throw new NovaError(
        'E_VIEW_ALREADY_EXISTS',
        `alert receiver ${receiver.name} already exists`,
      );
    }
    if (this.#receivers.length >= MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS) {
      throw new NovaError(
        'E_VIEW_BAD_INPUT',
        `at most ${MAX_WORKBENCH_OVERVIEW_ALERT_RECEIVERS} alert receivers are supported`,
      );
    }
    const next = Object.freeze([...this.#receivers, receiver]);
    this.#persist(next);
    this.#receivers = next;
    return receiver;
  }

  /**
   * Replace an existing receiver with a full configuration. The body may omit
   * `name` (the path name is used) or repeat the same name; missing optional
   * fields reset to defaults and omitted credentials are cleared. Returns
   * `null` when no receiver carries the path name.
   */
  replace(name: string, value: unknown): WorkbenchOverviewAlertReceiver | null {
    const index = this.#receivers.findIndex((entry) => entry.name === name);
    if (index === -1) return null;
    const receiver = this.#parse(value, name);
    const next = [...this.#receivers];
    next[index] = receiver;
    const frozen = Object.freeze(next);
    this.#persist(frozen);
    this.#receivers = frozen;
    return receiver;
  }

  /**
   * Replace the HMAC signing secret of one receiver in place, re-validating
   * the full receiver through the shared parser. Returns the updated receiver
   * or `null` when no receiver carries the name; a secret the parser rejects
   * raises 422 `E_VIEW_BAD_INPUT` and leaves the inventory untouched. A failed
   * write raises 500 `E_WORKBENCH_STATE_PERSIST_FAILED` and leaves memory
   * unchanged.
   */
  replaceSecret(name: string, secret: string): WorkbenchOverviewAlertReceiver | null {
    const index = this.#receivers.findIndex((entry) => entry.name === name);
    if (index === -1) return null;
    const existing = this.#receivers[index]!;
    let receiver: WorkbenchOverviewAlertReceiver;
    try {
      receiver = parseWorkbenchOverviewAlertReceiver(
        { ...serializeReceiver(existing), secret },
        'body',
      );
    } catch (cause) {
      throw new NovaError('E_VIEW_BAD_INPUT', (cause as Error).message);
    }
    const next = [...this.#receivers];
    next[index] = receiver;
    const frozen = Object.freeze(next);
    this.#persist(frozen);
    this.#receivers = frozen;
    return receiver;
  }

  /** Remove one receiver by name; returns whether it existed. */
  remove(name: string): boolean {
    const next = this.#receivers.filter((entry) => entry.name !== name);
    if (next.length === this.#receivers.length) return false;
    const frozen = Object.freeze(next);
    this.#persist(frozen);
    this.#receivers = frozen;
    return true;
  }
}

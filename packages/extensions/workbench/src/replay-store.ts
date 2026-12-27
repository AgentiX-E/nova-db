/**
 * Durable store for the Workbench observation and alarm replay windows.
 *
 * The stream replay logs live in memory, so a gateway restart would forget
 * the frames a reconnecting client still references with `Last-Event-ID`.
 * This store mirrors both retained windows and the alarm sequence counter
 * into one atomically replaced JSON file inside `dataDir`; a restarted
 * gateway restores the windows and resumes replaying from them.
 *
 * Reads are defensive: an unreadable, truncated or malformed file restores
 * nothing, and individual malformed entries are skipped by the replay logs.
 * Writes are best effort and skip identical payloads, so a failed or
 * redundant write never disturbs the live stream.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isPlainObject } from './support/primitives.ts';
import type {
  ExtensionAlarmReplayState,
  ExtensionObservationReplayState,
  WorkbenchExtensionAlarmEvent,
  WorkbenchExtensionAlarmReplayRecord,
  WorkbenchExtensionObservation,
  WorkbenchExtensionReplayRecord,
} from './observability.ts';

/** File inside `dataDir` holding the persisted replay windows. */
export const EXTENSION_REPLAY_STORE_FILENAME = 'extension-replay.json';

/** Schema version written to disk. */
export const EXTENSION_REPLAY_STORE_SCHEMA = 1;

/** Full replay state restored from (or written to) the store. */
export interface ExtensionReplayStoreState {
  readonly alarms: ExtensionAlarmReplayState;
  readonly observations: ExtensionObservationReplayState;
}

function readAlarmRecords(value: unknown): WorkbenchExtensionAlarmReplayRecord[] {
  if (!Array.isArray(value)) return [];
  const records: WorkbenchExtensionAlarmReplayRecord[] = [];
  for (const entry of value) {
    if (!isPlainObject(entry)) continue;
    records.push({
      sequence: entry.sequence as number,
      event: entry.event as WorkbenchExtensionAlarmEvent,
    });
  }
  return records;
}

function readAlarmState(value: unknown): ExtensionAlarmReplayState {
  if (!isPlainObject(value)) return { latestSequence: 0, records: [] };
  const latestSequence = typeof value.latestSequence === 'number' ? value.latestSequence : 0;
  return { latestSequence, records: readAlarmRecords(value.records) };
}

function readObservationRecords(value: unknown): WorkbenchExtensionReplayRecord[] {
  if (!Array.isArray(value)) return [];
  const records: WorkbenchExtensionReplayRecord[] = [];
  for (const entry of value) {
    if (!isPlainObject(entry)) continue;
    records.push({
      digest: entry.digest as string,
      observation: (entry.observation ?? null) as WorkbenchExtensionObservation | null,
    });
  }
  return records;
}

function readObservationState(value: unknown): ExtensionObservationReplayState {
  if (!isPlainObject(value)) return { records: [] };
  return { records: readObservationRecords(value.records) };
}

/**
 * Single-writer persistence for one gateway's replay windows. Each gateway
 * owns the file inside its `dataDir`, so writers never interleave; the file
 * is replaced through a temporary sibling and a rename.
 */
export class ExtensionReplayStore {
  readonly #filePath: string;
  #lastBody: string | null = null;

  constructor(filePath: string) {
    this.#filePath = filePath;
  }

  /**
   * Read the persisted replay windows. Returns `null` when the file is
   * missing, unreadable, not a JSON object or carries another schema version;
   * missing or malformed sections read as empty and individual malformed
   * entries are handed to the replay logs to validate and skip.
   */
  load(): ExtensionReplayStoreState | null {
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
    if (!isPlainObject(parsed) || parsed.schema !== EXTENSION_REPLAY_STORE_SCHEMA) return null;
    return {
      alarms: readAlarmState(parsed.alarms),
      observations: readObservationState(parsed.observations),
    };
  }

  /**
   * Atomically persist both replay windows. Identical payloads are skipped;
   * a write failure leaves the previous file untouched and is swallowed.
   */
  save(state: ExtensionReplayStoreState): void {
    const body = JSON.stringify({ alarms: state.alarms, observations: state.observations });
    if (body === this.#lastBody) return;
    const payload = `${JSON.stringify({
      schema: EXTENSION_REPLAY_STORE_SCHEMA,
      savedAt: Date.now(),
      alarms: state.alarms,
      observations: state.observations,
    })}\n`;
    const temporary = `${this.#filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(this.#filePath), { recursive: true });
      writeFileSync(temporary, payload, { encoding: 'utf8', mode: 0o600 });
      renameSync(temporary, this.#filePath);
      this.#lastBody = body;
    } catch {
      try {
        unlinkSync(temporary);
      } catch {
        // A write that failed before creating the temporary file leaves nothing to remove.
      }
    }
  }
}

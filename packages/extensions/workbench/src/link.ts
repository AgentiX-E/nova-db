import type {
  JsonValue,
  LinkChannelDeclaration,
  LinkChannelType,
  LinkChannelView,
  LinkDelivery,
  LinkError,
  LinkPublishRequest,
  LinkRebaseResult,
  LinkSnapshot,
} from '@agentix-e/novadb-specs';
import { isPlainObject } from './support/primitives.ts';
import { NovaError } from './errors.ts';
import {
  workbenchStateCorrupt,
  workbenchStateCount,
  workbenchStateRecord,
  workbenchStateText,
} from './state.ts';

export const LINK_CHANNEL_TYPES: readonly string[] = Object.freeze(['id', 'ids', 'filter', 'scalar']);
export const LINK_CHANNEL_PATTERN = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;

/** Subscriber callback; `reply` continues the lineage with a hop budget. */
export type LinkHandler = (value: JsonValue, reply: (channel: string, value: JsonValue) => void) => void;

export interface LinkBusOptions {
  readonly maxHops?: number;
  readonly epoch?: number;
  readonly channels?: readonly LinkChannelDeclaration[];
}

export interface LinkSubscribeOptions {
  readonly receiveOwn?: boolean;
}

/** Serializable link bus state: epoch fence, dense sequence and channel values. */
export interface PersistedLinkBusState {
  readonly epoch: number;
  readonly seq: number;
  readonly channels: readonly { readonly channel: string; readonly value: JsonValue }[];
}

interface Subscriber {
  readonly viewId: string;
  readonly handler: LinkHandler;
  readonly receiveOwn: boolean;
}

const DEFAULT_MAX_HOPS = 16;

function cloneJson<T extends JsonValue>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => cloneJson(item as JsonValue)) as unknown as T;
  if (isPlainObject(value)) {
    const out: Record<string, JsonValue> = {};
    for (const [key, child] of Object.entries(value)) out[key] = cloneJson(child as JsonValue);
    return out as T;
  }
  return value;
}

function freezeJson<T extends JsonValue>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) freezeJson(item as JsonValue);
    return Object.freeze(value) as T;
  }
  if (isPlainObject(value)) {
    for (const child of Object.values(value)) freezeJson(child as JsonValue);
    return Object.freeze(value) as T;
  }
  return value;
}

function isLinkChannelType(value: unknown): value is LinkChannelType {
  return typeof value === 'string' && LINK_CHANNEL_TYPES.includes(value);
}

function normalizeValue(channel: string, type: LinkChannelType, value: JsonValue): JsonValue {
  const fail = (): never => {
    throw new NovaError('E_LINK_TYPE_MISMATCH', `channel ${channel} expects a ${type} value`, { channel, type });
  };
  if (type === 'id') {
    if (typeof value !== 'string' || value.length === 0) return fail();
    return value;
  }
  if (type === 'ids') {
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length === 0)) return fail();
    return [...new Set(value as string[])].sort();
  }
  if (type === 'filter') {
    if (!isPlainObject(value)) return fail();
    const entries = Object.entries(value);
    if (entries.some(([, child]) => typeof child !== 'string' && typeof child !== 'number' && typeof child !== 'boolean')) {
      return fail();
    }
    entries.sort(([left], [right]) => (left < right ? -1 : 1));
    const out: Record<string, JsonValue> = {};
    for (const [key, child] of entries) out[key] = child as JsonValue;
    return out;
  }
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return fail();
}

/**
 * Session link bus: cross-view shared state that lives outside view descriptors.
 * Channels are declared with a closed type set, values are validated and
 * normalised without coercion, delivery order follows subscription order and
 * publishes carry a dense sequence number that survives epoch rebases.
 */
export class LinkBus {
  readonly #maxHops: number;
  readonly #channels = new Map<string, LinkChannelType>();
  readonly #values = new Map<string, JsonValue>();
  readonly #subscribers = new Map<string, Subscriber[]>();
  #epoch: number;
  #seq = 0;

  constructor(options: LinkBusOptions = {}) {
    const maxHops = options.maxHops ?? DEFAULT_MAX_HOPS;
    if (!Number.isInteger(maxHops) || maxHops < 1 || maxHops > 64) {
      throw new NovaError('E_LINK_BAD_INPUT', 'maxHops must be an integer in [1, 64]');
    }
    const epoch = options.epoch ?? 0;
    if (!Number.isInteger(epoch) || epoch < 0) {
      throw new NovaError('E_LINK_BAD_INPUT', 'epoch must be a non-negative integer');
    }
    this.#maxHops = maxHops;
    this.#epoch = epoch;
    for (const declaration of options.channels ?? []) {
      this.declare(declaration.channel, declaration.type);
    }
  }

  get epoch(): number {
    return this.#epoch;
  }

  get seq(): number {
    return this.#seq;
  }

  declare(channel: string, type: unknown): LinkChannelDeclaration {
    if (typeof channel !== 'string' || !LINK_CHANNEL_PATTERN.test(channel)) {
      throw new NovaError('E_LINK_BAD_INPUT', `channel ${String(channel)} must be a dotted lowercase name`);
    }
    if (!isLinkChannelType(type)) {
      throw new NovaError('E_LINK_BAD_INPUT', `channel ${channel} needs a type in [${LINK_CHANNEL_TYPES.join(', ')}]`);
    }
    const existing = this.#channels.get(channel);
    if (existing !== undefined && existing !== type) {
      throw new NovaError(
        'E_LINK_CHANNEL_CONFLICT',
        `channel ${channel} is declared as ${existing} and cannot be redeclared as ${type}`,
        { channel, existing, requested: type },
      );
    }
    this.#channels.set(channel, type);
    return { channel, type };
  }

  subscribe(channel: string, viewId: string, handler: LinkHandler, options: LinkSubscribeOptions = {}): () => void {
    if (!this.#channels.has(channel)) {
      throw new NovaError('E_LINK_UNKNOWN_CHANNEL', `channel ${channel} is not declared`, { channel });
    }
    if (typeof viewId !== 'string' || viewId.length === 0) {
      throw new NovaError('E_LINK_BAD_INPUT', 'viewId must be a non-empty string');
    }
    if (typeof handler !== 'function') {
      throw new NovaError('E_LINK_BAD_INPUT', 'link subscriber handler must be a function');
    }
    const subscriber: Subscriber = { viewId, handler, receiveOwn: options.receiveOwn === true };
    const list = this.#subscribers.get(channel);
    if (list === undefined) this.#subscribers.set(channel, [subscriber]);
    else list.push(subscriber);
    return () => {
      const current = this.#subscribers.get(channel)!;
      const index = current.indexOf(subscriber);
      if (index >= 0) current.splice(index, 1);
    };
  }

  publish(request: LinkPublishRequest): LinkDelivery {
    if (!isPlainObject(request)) {
      throw new NovaError('E_LINK_BAD_INPUT', 'link publish body must be an object');
    }
    if (!this.#channels.has(request.channel)) {
      throw new NovaError('E_LINK_UNKNOWN_CHANNEL', `channel ${request.channel} is not declared`, {
        channel: request.channel,
      });
    }
    if (typeof request.viewId !== 'string' || request.viewId.length === 0) {
      throw new NovaError('E_LINK_BAD_INPUT', 'viewId must be a non-empty string');
    }
    this.#checkEpoch(request.epoch);
    const type = this.#channels.get(request.channel)!;
    const value = normalizeValue(request.channel, type, request.value);
    this.#seq += 1;
    this.#values.set(request.channel, value);
    const delivered: string[] = [];
    const skipped: string[] = [];
    const errors: LinkError[] = [];
    this.#dispatch(request.channel, value, request.viewId, [request.channel], 0, delivered, skipped, errors);
    return {
      seq: this.#seq,
      channel: request.channel,
      value: cloneJson(value),
      delivered,
      skipped,
      errors,
    };
  }

  rebase(epoch: number): LinkRebaseResult {
    if (!Number.isInteger(epoch) || epoch < 0) {
      throw new NovaError('E_LINK_BAD_INPUT', 'epoch must be a non-negative integer');
    }
    if (epoch <= this.#epoch) {
      throw new NovaError('E_LINK_STALE_EPOCH', `epoch ${epoch} does not advance past ${this.#epoch}`, {
        current: this.#epoch,
        requested: epoch,
      });
    }
    const from = this.#epoch;
    const cleared = [...this.#values.keys()].sort();
    this.#values.clear();
    this.#epoch = epoch;
    return { from, epoch, cleared, seq: this.#seq };
  }

  read(): readonly LinkChannelView[] {
    return [...this.#channels.entries()]
      .sort(([left], [right]) => (left < right ? -1 : 1))
      .map(([channel, type]) => {
        const value = this.#values.get(channel);
        return { channel, type, value: value === undefined ? null : cloneJson(value) };
      });
  }

  snapshot(): LinkSnapshot {
    return { epoch: this.#epoch, seq: this.#seq, channels: this.read() };
  }

  exportState(): PersistedLinkBusState {
    const channels: { channel: string; value: JsonValue }[] = [];
    for (const channel of [...this.#channels.keys()].sort()) {
      const value = this.#values.get(channel);
      if (value === undefined) continue;
      channels.push({ channel, value: cloneJson(value) });
    }
    return { epoch: this.#epoch, seq: this.#seq, channels };
  }

  restoreState(value: unknown): void {
    const record = workbenchStateRecord(value, 'links');
    for (const key of Object.keys(record)) {
      if (key !== 'epoch' && key !== 'seq' && key !== 'channels') {
        throw workbenchStateCorrupt(`unknown links key ${key}`);
      }
    }
    const epoch = workbenchStateCount(record.epoch, 'links.epoch');
    const seq = workbenchStateCount(record.seq, 'links.seq');
    const rawChannels = record.channels;
    if (!Array.isArray(rawChannels)) throw workbenchStateCorrupt('links.channels must be an array');
    const restored = new Map<string, JsonValue>();
    for (let index = 0; index < rawChannels.length; index += 1) {
      const field = `links.channels[${index}]`;
      const item = workbenchStateRecord(rawChannels[index], field);
      for (const key of Object.keys(item)) {
        if (key !== 'channel' && key !== 'value') {
          throw workbenchStateCorrupt(`unknown ${field} key ${key}`);
        }
      }
      const channel = workbenchStateText(item.channel, `${field}.channel`);
      const type = this.#channels.get(channel);
      if (type === undefined) {
        throw workbenchStateCorrupt(`${field}: channel ${channel} is not declared`);
      }
      if (restored.has(channel)) throw workbenchStateCorrupt(`${field}: duplicate channel ${channel}`);
      if (!('value' in item)) throw workbenchStateCorrupt(`${field}.value is required`);
      let normalized: JsonValue;
      try {
        normalized = normalizeValue(channel, type, item.value as JsonValue);
      } catch (error) {
        throw workbenchStateCorrupt(`${field}: ${(error as Error).message}`);
      }
      restored.set(channel, normalized);
    }
    this.#epoch = epoch;
    this.#seq = seq;
    this.#values.clear();
    for (const [channel, stored] of restored) this.#values.set(channel, stored);
  }

  #checkEpoch(epoch: number | undefined): void {
    if (epoch === undefined) return;
    if (!Number.isInteger(epoch)) throw new NovaError('E_LINK_BAD_INPUT', 'epoch must be an integer');
    if (epoch < this.#epoch) {
      throw new NovaError('E_LINK_STALE_EPOCH', `epoch ${epoch} is behind session epoch ${this.#epoch}`, {
        current: this.#epoch,
        requested: epoch,
      });
    }
    if (epoch > this.#epoch) {
      throw new NovaError('E_LINK_EPOCH_AHEAD', `epoch ${epoch} is ahead of session epoch ${this.#epoch}`, {
        current: this.#epoch,
        requested: epoch,
      });
    }
  }

  #dispatch(
    channel: string,
    value: JsonValue,
    fromView: string,
    chain: readonly string[],
    hops: number,
    delivered: string[],
    skipped: string[],
    errors: LinkError[],
  ): void {
    const subscribers = this.#subscribers.get(channel) ?? [];
    for (const subscriber of subscribers) {
      if (subscriber.viewId === fromView && !subscriber.receiveOwn) {
        skipped.push(subscriber.viewId);
        continue;
      }
      delivered.push(subscriber.viewId);
      const frozen = freezeJson(cloneJson(value));
      const reply = (replyChannel: string, replyValue: JsonValue): void => {
        const type = this.#channels.get(replyChannel);
        if (type === undefined) {
          errors.push({
            view: subscriber.viewId,
            code: 'E_LINK_UNKNOWN_CHANNEL',
            message: `channel ${replyChannel} is not declared`,
          });
          return;
        }
        if (chain.includes(replyChannel)) {
          errors.push({
            view: subscriber.viewId,
            code: 'E_LINK_CYCLE',
            message: `link cycle ${[...chain, replyChannel].join(' -> ')}`,
            path: [...chain, replyChannel],
          });
          return;
        }
        if (hops >= this.#maxHops) {
          errors.push({
            view: subscriber.viewId,
            code: 'E_LINK_CASCADE_LIMIT',
            message: `link cascade exceeded ${this.#maxHops} hop(s)`,
          });
          return;
        }
        let normalized: JsonValue;
        try {
          normalized = normalizeValue(replyChannel, type, replyValue);
        } catch (error) {
          errors.push({
            view: subscriber.viewId,
            code: (error as NovaError).code,
            message: (error as Error).message,
          });
          return;
        }
        this.#values.set(replyChannel, normalized);
        this.#dispatch(replyChannel, normalized, subscriber.viewId, [...chain, replyChannel], hops + 1, delivered, skipped, errors);
      };
      try {
        subscriber.handler(frozen, reply);
      } catch (error) {
        const code = error instanceof NovaError ? error.code : 'E_LINK_HANDLER_FAILED';
        errors.push({
          view: subscriber.viewId,
          code,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}

import { makeHLC } from '@agentix-e/db-federation';
import {
  TcpSecureTransport,
  type TcpSecureTransportPeer,
} from '@agentix-e/db-federation/transport';
import { NovaError, isPlainObject } from '@agentix-e/novadb-node';
import {
  remoteStatusError,
  type FederationTlsCredentials,
  type ResolvedFederationPeer,
  type ResolvedFederationTls,
} from './federation.ts';

/** Wire protocol version of the mTLS federation RPC frames. */
export const FEDERATION_RPC_PROTOCOL = 1;
/** Transport message type stamped on every mTLS federation RPC frame. */
export const FEDERATION_RPC_TYPE = 'federation-rpc';

export type FederationRpcHandler = (
  path: string,
  body: unknown,
  authorization: string | undefined,
  header: string | undefined,
) => Promise<unknown>;

export interface FederationSecureTransportOptions {
  readonly clusterId: string;
  readonly tls: ResolvedFederationTls;
  readonly peers: readonly ResolvedFederationPeer[];
  readonly timeoutMs: number;
  readonly handler: FederationRpcHandler;
}

interface PendingRpc {
  readonly reject: (error: NovaError) => void;
  readonly resolve: (value: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function encodeRpc(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function decodeRpc(payload: Uint8Array): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payload).toString('utf8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function peerEndpoint(url: string): { readonly host: string; readonly port: number } {
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    port: parsed.port === '' ? 443 : Number(parsed.port),
  };
}

/**
 * Cross-datacenter federation transport over the base `TcpSecureTransport`
 * (TLS 1.3 with mutual certificate verification). Requests are JSON frames
 * correlated by message id; every request still carries the federation
 * bearer token and protocol header so the receiver applies the same origin,
 * allowlist and quota admission as the HTTP control bridge.
 *
 * The transport also supports an operator-driven credential rotation: the
 * replacement certificate is built into a fresh transport before the live one
 * is stopped, in-flight RPCs fail with `E_FEDERATION_UNAVAILABLE` (the durable
 * outbox retries them), the listener is rebound with the new material and all
 * peer channels are re-armed.
 */
export class FederationSecureTransport {
  readonly #clusterId: string;
  readonly #timeoutMs: number;
  readonly #handler: FederationRpcHandler;
  readonly #peerIds: readonly string[];
  readonly #pending = new Map<string, PendingRpc>();
  #transport: TcpSecureTransport;
  #tls: ResolvedFederationTls;
  #peers: TcpSecureTransportPeer[];
  #unsubscribe: (() => void) | null;
  #nextId = 1;
  #closed = false;

  constructor(options: FederationSecureTransportOptions) {
    this.#clusterId = options.clusterId;
    this.#timeoutMs = options.timeoutMs;
    this.#handler = options.handler;
    this.#peerIds = options.peers.map((peer) => peer.clusterId);
    this.#tls = options.tls;
    this.#peers = options.peers.map((peer) => {
      const endpoint = peerEndpoint(peer.url);
      return {
        nodeId: peer.clusterId,
        host: endpoint.host,
        port: endpoint.port,
        transportNodeId: options.tls.peerNodeIds[peer.clusterId] as number,
      };
    });
    this.#transport = this.#createTransport(this.#tls);
    this.#unsubscribe = this.#transport.onMessage((message) => {
      this.#onInbound(message.sourcePeerId, message.payload);
    });
  }

  #createTransport(tls: ResolvedFederationTls): TcpSecureTransport {
    return new TcpSecureTransport({
      nodeId: this.#clusterId,
      transportNodeId: tls.transportNodeId,
      listen: { host: tls.host, port: tls.port },
      peers: this.#peers,
      tls: { cert: tls.cert, key: tls.key, ca: tls.ca },
    });
  }

  /**
   * Rotate the PEM credentials used for federation peer mTLS. The replacement
   * transport is constructed first (a rejected configuration leaves the live
   * listener and channels untouched); in-flight requests then fail with
   * `E_FEDERATION_UNAVAILABLE`, the previous listener is stopped, the new one
   * binds the configured address and every peer channel is re-armed.
   */
  async reloadTls(credentials: FederationTlsCredentials): Promise<void> {
    if (this.#closed) {
      throw new NovaError('E_FEDERATION_UNAVAILABLE', 'federation mTLS transport is stopped');
    }
    const nextTls: ResolvedFederationTls = Object.freeze({ ...this.#tls, ...credentials });
    const next = this.#createTransport(nextTls);
    const previous = this.#transport;
    const unsubscribe = this.#unsubscribe;
    this.#unsubscribe = null;
    if (unsubscribe !== null) unsubscribe();
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(
        new NovaError('E_FEDERATION_UNAVAILABLE', 'federation mTLS transport credentials were rotated'),
      );
    }
    this.#pending.clear();
    await previous.stop();
    this.#transport = next;
    this.#tls = nextTls;
    this.#unsubscribe = next.onMessage((message) => {
      this.#onInbound(message.sourcePeerId, message.payload);
    });
    await next.start();
    for (const peerId of this.#peerIds) {
      await next.reconnect(peerId);
    }
  }

  /** Bind the mTLS listener and arm a connection attempt to every peer. */
  async start(): Promise<void> {
    await this.#transport.start();
    for (const peerId of this.#peerIds) {
      await this.#transport.reconnect(peerId);
    }
  }

  /** Stop the listener and reject every in-flight request. */
  async stop(): Promise<void> {
    this.#closed = true;
    const unsubscribe = this.#unsubscribe;
    this.#unsubscribe = null;
    if (unsubscribe !== null) unsubscribe();
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new NovaError('E_FEDERATION_UNAVAILABLE', 'federation mTLS transport stopped'));
    }
    this.#pending.clear();
    await this.#transport.stop();
  }

  /** Send one RPC request to a peer and wait for its correlated reply. */
  async post(peer: ResolvedFederationPeer, path: string, body: unknown): Promise<unknown> {
    if (this.#closed) {
      throw new NovaError('E_FEDERATION_UNAVAILABLE', 'federation mTLS transport is stopped', {
        peerId: peer.clusterId,
      });
    }
    const id = `${this.#clusterId}:${this.#nextId}`;
    this.#nextId += 1;
    const reply = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(
          new NovaError(
            'E_FEDERATION_UNAVAILABLE',
            `federation mTLS request to ${peer.clusterId} timed out`,
            { peerId: peer.clusterId },
          ),
        );
      }, this.#timeoutMs);
      timer.unref();
      this.#pending.set(id, { resolve, reject, timer });
    });
    const sent = await this.#transport.send({
      messageId: id,
      sourcePeerId: this.#clusterId,
      targetPeerId: peer.clusterId,
      payload: encodeRpc({
        protocol: FEDERATION_RPC_PROTOCOL,
        kind: 'request',
        id,
        path,
        authorization: `Bearer ${peer.authToken}`,
        header: '1',
        body,
      }),
      timestamp: makeHLC(BigInt(Date.now()), 0, this.#clusterId),
      createdAt: Date.now(),
      type: FEDERATION_RPC_TYPE,
    });
    if (!sent) {
      const pending = this.#pending.get(id);
      if (pending !== undefined) {
        clearTimeout(pending.timer);
        this.#pending.delete(id);
        const reason = this.#transport.getLastSendError() ?? 'peer unreachable';
        pending.reject(
          new NovaError(
            'E_FEDERATION_UNAVAILABLE',
            `federation mTLS peer ${peer.clusterId} is unreachable: ${reason}`,
            { peerId: peer.clusterId },
          ),
        );
      }
    }
    return reply;
  }

  #onInbound(sourcePeerId: string, payload: Uint8Array): void {
    const decoded = decodeRpc(payload);
    if (decoded === null || decoded['protocol'] !== FEDERATION_RPC_PROTOCOL) return;
    const kind = decoded['kind'];
    if (kind === 'reply') {
      this.#handleReply(decoded);
      return;
    }
    if (kind !== 'request') return;
    const id = decoded['id'];
    if (typeof id !== 'string' || id.length === 0) return;
    void this.#handleRequest(sourcePeerId, decoded);
  }

  #handleReply(reply: Record<string, unknown>): void {
    const id = reply['id'];
    if (typeof id !== 'string') return;
    const pending = this.#pending.get(id);
    if (pending === undefined) return;
    clearTimeout(pending.timer);
    this.#pending.delete(id);
    if (reply['ok'] === true) {
      pending.resolve(reply['result']);
      return;
    }
    const status = reply['status'];
    if (reply['ok'] === false && typeof status === 'number' && Number.isInteger(status)) {
      const detail = typeof reply['detail'] === 'string' ? reply['detail'] : 'federation peer rejected the rpc';
      pending.reject(remoteStatusError(status, detail));
      return;
    }
    pending.reject(
      new NovaError('E_FEDERATION_BAD_RESPONSE', 'federation peer returned a malformed rpc reply'),
    );
  }

  async #handleRequest(
    sourcePeerId: string,
    request: Record<string, unknown>,
  ): Promise<void> {
    const id = request['id'] as string;
    const path = typeof request['path'] === 'string' ? request['path'] : '';
    const authorization =
      typeof request['authorization'] === 'string' ? request['authorization'] : undefined;
    const header = typeof request['header'] === 'string' ? request['header'] : undefined;
    let reply: Record<string, unknown>;
    try {
      if (path.length === 0) {
        throw new NovaError('E_FEDERATION_PROTOCOL', 'federation rpc request requires a path');
      }
      const result = await this.#handler(path, request['body'], authorization, header);
      reply = { protocol: FEDERATION_RPC_PROTOCOL, kind: 'reply', id, ok: true, result };
    } catch (error) {
      const status = error instanceof NovaError ? error.status : 500;
      const detail =
        error instanceof NovaError
          ? `${error.code}: ${error.message}`
          : error instanceof Error
            ? error.message
            : String(error);
      reply = { protocol: FEDERATION_RPC_PROTOCOL, kind: 'reply', id, ok: false, status, detail };
    }
    await this.#transport.send({
      messageId: `reply:${id}`,
      sourcePeerId: this.#clusterId,
      targetPeerId: sourcePeerId,
      payload: encodeRpc(reply),
      timestamp: makeHLC(BigInt(Date.now()), 0, this.#clusterId),
      createdAt: Date.now(),
      type: FEDERATION_RPC_TYPE,
    });
  }
}

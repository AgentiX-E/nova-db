import { createServer, connect } from 'node:net';
import type { Server, Socket } from 'node:net';
import {
  CLUSTER_PROTOCOL_VERSION,
  ClusterFrameDecoder,
  encodeClusterFrame,
  type ClusterEnvelope,
  type ClusterMessage,
} from './protocol.ts';

/** Raised for any transport-level refusal; `code` is a stable machine-readable token. */
export class ClusterTransportError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ClusterTransportError';
    this.code = code;
  }
}

export interface ClusterTransportPeer {
  readonly nodeId: string;
  readonly host: string;
  readonly port: number;
}

export interface ClusterTransportOptions {
  readonly nodeId: string;
  readonly host: string;
  readonly port: number;
  readonly peers: readonly ClusterTransportPeer[];
  readonly handler: (from: string, message: ClusterMessage) => Promise<ClusterMessage | null>;
}

interface PendingCall {
  finish(error: ClusterTransportError | null, reply?: ClusterMessage): void;
}

/**
 * Length-prefixed CRC32 frame transport over real TCP sockets. Requests are
 * multiplexed per peer by rpcId; a dropped connection fails every pending
 * call on that peer, and the next call reconnects.
 */
export class ClusterTransport {
  readonly #nodeId: string;
  readonly #host: string;
  readonly #port: number;
  readonly #peers = new Map<string, ClusterTransportPeer>();
  readonly #handler: (from: string, message: ClusterMessage) => Promise<ClusterMessage | null>;
  readonly #sockets = new Set<Socket>();
  readonly #outgoing = new Map<string, Socket>();
  readonly #pending = new Map<string, Map<number, PendingCall>>();
  #server: Server | null = null;
  #boundPort: number | null = null;
  #nextRpcId = 1;

  constructor(options: ClusterTransportOptions) {
    this.#nodeId = options.nodeId;
    this.#host = options.host;
    this.#port = options.port;
    this.#handler = options.handler;
    for (const peer of options.peers) {
      this.#peers.set(peer.nodeId, peer);
    }
  }

  get boundPort(): number | null {
    return this.#boundPort;
  }

  start(): Promise<number> {
    if (this.#server !== null) {
      return Promise.reject(new ClusterTransportError('E_ALREADY_STARTED', 'transport is already started'));
    }
    return new Promise((resolve, reject) => {
      const server = createServer((socket) => {
        this.#sockets.add(socket);
        socket.on('close', () => this.#sockets.delete(socket));
        this.#attachIncoming(socket);
      });
      const onError = (error: Error): void => {
        server.off('listening', onListening);
        reject(new ClusterTransportError('E_LISTEN_FAILED', `transport listen failed: ${error.message}`));
      };
      const onListening = (): void => {
        const address = server.address() as { port: number };
        this.#boundPort = address.port;
        resolve(this.#boundPort);
      };
      server.on('error', onError);
      server.once('listening', onListening);
      server.listen(this.#port, this.#host);
      this.#server = server;
    });
  }

  async close(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    this.#boundPort = null;
    for (const pending of this.#pending.values()) {
      for (const call of pending.values()) {
        call.finish(new ClusterTransportError('E_CLOSED', 'transport closed'));
      }
    }
    this.#pending.clear();
    for (const socket of this.#outgoing.values()) socket.destroy();
    this.#outgoing.clear();
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
    if (server !== null) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  }

  request(peerId: string, message: ClusterMessage, timeoutMs: number): Promise<ClusterMessage> {
    return new Promise((resolve, reject) => {
      const rpcId = this.#nextRpcId;
      this.#nextRpcId += 1;
      let perPeer = this.#pending.get(peerId);
      if (perPeer === undefined) {
        perPeer = new Map();
        this.#pending.set(peerId, perPeer);
      }
      let settled = false;
      const call: PendingCall = {
        finish: (error, reply) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const map = this.#pending.get(peerId);
          if (map !== undefined) {
            map.delete(rpcId);
            if (map.size === 0) this.#pending.delete(peerId);
          }
          if (error !== null) reject(error);
          else resolve(reply as ClusterMessage);
        },
      };
      const timer = setTimeout(() => {
        call.finish(new ClusterTransportError('E_TIMEOUT', `request to ${peerId} timed out`));
      }, timeoutMs);
      perPeer.set(rpcId, call);
      this.#ensureSocket(peerId).then(
        (socket) => {
          if (settled) return;
          socket.write(
            encodeClusterFrame({
              version: CLUSTER_PROTOCOL_VERSION,
              from: this.#nodeId,
              rpcId,
              message,
            }),
          );
        },
        (error: ClusterTransportError) => {
          call.finish(error);
        },
      );
    });
  }

  /** Write one envelope without expecting a reply; failures reject before writing. */
  async send(peerId: string, message: ClusterMessage): Promise<void> {
    if (this.#server === null) {
      throw new ClusterTransportError('E_CLOSED', 'transport is not started');
    }
    const rpcId = this.#nextRpcId;
    this.#nextRpcId += 1;
    const frame = encodeClusterFrame({
      version: CLUSTER_PROTOCOL_VERSION,
      from: this.#nodeId,
      rpcId,
      message,
    });
    const socket = await this.#ensureSocket(peerId);
    if (socket.destroyed) {
      throw new ClusterTransportError('E_CLOSED', `connection to ${peerId} closed`);
    }
    socket.write(frame);
  }

  #ensureSocket(peerId: string): Promise<Socket> {
    if (this.#server === null) {
      return Promise.reject(new ClusterTransportError('E_CLOSED', 'transport is not started'));
    }
    const peer = this.#peers.get(peerId);
    if (peer === undefined) {
      return Promise.reject(new ClusterTransportError('E_UNKNOWN_PEER', `unknown peer ${peerId}`));
    }
    const existing = this.#outgoing.get(peerId);
    if (existing !== undefined && !existing.destroyed) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const socket = connect({ host: peer.host, port: peer.port });
      const onConnect = (): void => {
        socket.off('error', onError);
        this.#outgoing.set(peerId, socket);
        this.#attachOutgoing(peerId, socket);
        resolve(socket);
      };
      const onError = (error: Error): void => {
        socket.off('connect', onConnect);
        reject(new ClusterTransportError('E_CONNECT_FAILED', `connect to ${peerId} failed: ${error.message}`));
      };
      socket.once('connect', onConnect);
      socket.once('error', onError);
    });
  }

  #attachOutgoing(peerId: string, socket: Socket): void {
    const decoder = new ClusterFrameDecoder();
    socket.on('data', (chunk: Buffer) => {
      let envelopes;
      try {
        envelopes = decoder.push(chunk);
      } catch (error) {
        this.#failPeer(peerId, new ClusterTransportError('E_PROTOCOL', (error as Error).message));
        socket.destroy();
        return;
      }
      const pending = this.#pending.get(peerId);
      for (const envelope of envelopes) {
        const call = pending?.get(envelope.rpcId);
        if (call === undefined) continue;
        if (envelope.message.type === 'rpcError') {
          call.finish(new ClusterTransportError(envelope.message.code, envelope.message.detail));
        } else {
          call.finish(null, envelope.message);
        }
      }
    });
    socket.on('error', () => {
      // Errors surface through the close handler below.
    });
    socket.on('close', () => {
      if (this.#outgoing.get(peerId) === socket) this.#outgoing.delete(peerId);
      this.#failPeer(peerId, new ClusterTransportError('E_CLOSED', `connection to ${peerId} closed`));
    });
  }

  #attachIncoming(socket: Socket): void {
    const decoder = new ClusterFrameDecoder();
    socket.on('data', (chunk: Buffer) => {
      let envelopes;
      try {
        envelopes = decoder.push(chunk);
      } catch {
        socket.destroy();
        return;
      }
      for (const envelope of envelopes) {
        void this.#dispatchIncoming(socket, envelope);
      }
    });
    socket.on('error', () => {
      // The close handler owns socket cleanup.
    });
  }

  async #dispatchIncoming(socket: Socket, envelope: ClusterEnvelope): Promise<void> {
    let reply: ClusterMessage | null;
    try {
      reply = await this.#handler(envelope.from, envelope.message);
    } catch (error) {
      reply = {
        type: 'rpcError',
        code: 'E_INTERNAL',
        detail: error instanceof Error ? error.message : 'cluster handler failed',
      };
    }
    if (reply !== null && !socket.destroyed) {
      try {
        socket.write(
          encodeClusterFrame({
            version: CLUSTER_PROTOCOL_VERSION,
            from: this.#nodeId,
            rpcId: envelope.rpcId,
            message: reply,
          }),
        );
      } catch {
        socket.destroy();
      }
    }
  }

  #failPeer(peerId: string, error: ClusterTransportError): void {
    const pending = this.#pending.get(peerId);
    if (pending === undefined) return;
    for (const call of pending.values()) call.finish(error);
  }
}

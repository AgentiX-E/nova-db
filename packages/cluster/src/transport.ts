import { createServer, connect } from 'node:net';
import type { Server, Socket } from 'node:net';
import { createServer as createTlsServer, connect as connectTls } from 'node:tls';
import type { PeerCertificate, Server as TlsServer } from 'node:tls';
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

/** Inline PEM material enabling mutual TLS on the cluster consensus transport. */
export interface ClusterTransportTls {
  readonly cert: string;
  readonly key: string;
  readonly ca: string;
  /** Optional PEM-encoded X.509 revocation list enforced on both handshake directions. */
  readonly crl?: string;
}

export interface ClusterTransportOptions {
  readonly nodeId: string;
  readonly host: string;
  readonly port: number;
  readonly peers: readonly ClusterTransportPeer[];
  readonly handler: (from: string, message: ClusterMessage) => Promise<ClusterMessage | null>;
  readonly tls?: ClusterTransportTls;
}

interface PendingCall {
  finish(error: ClusterTransportError | null, reply?: ClusterMessage): void;
}

function peerCommonName(certificate: PeerCertificate): string | null {
  const commonName: unknown = certificate.subject?.['CN'];
  return typeof commonName === 'string' && commonName.length > 0 ? commonName : null;
}

function tlsMaterial(tls: ClusterTransportTls): {
  readonly cert: string;
  readonly key: string;
  readonly ca: string;
  readonly crl?: string;
} {
  return {
    cert: tls.cert,
    key: tls.key,
    ca: tls.ca,
    ...(tls.crl === undefined ? {} : { crl: tls.crl }),
  };
}

/**
 * Length-prefixed CRC32 frame transport over real TCP sockets. Requests are
 * multiplexed per peer by rpcId; a dropped connection fails every pending
 * call on that peer, and the next call reconnects. When `tls` is supplied the
 * listener and every dial require TLS 1.3 with CA-verified certificates whose
 * common name equals the peer's node id, and inbound frames must carry that
 * authenticated sender identity. TLS credentials may be hot-rotated through
 * `updateTls`, which swaps the listener context and drops existing connections.
 */
export class ClusterTransport {
  readonly #nodeId: string;
  readonly #host: string;
  readonly #port: number;
  readonly #peers = new Map<string, ClusterTransportPeer>();
  readonly #handler: (from: string, message: ClusterMessage) => Promise<ClusterMessage | null>;
  #tls: ClusterTransportTls | null;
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
    this.#tls = options.tls ?? null;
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
      const accept = (socket: Socket, peerId: string | null): void => {
        this.#sockets.add(socket);
        socket.on('close', () => this.#sockets.delete(socket));
        this.#attachIncoming(socket, peerId);
      };
      const listener =
        this.#tls === null
          ? createServer((socket) => accept(socket, null))
          : createTlsServer(
              {
                ...tlsMaterial(this.#tls),
                requestCert: true,
                rejectUnauthorized: true,
                minVersion: 'TLSv1.3',
              },
              (socket) => {
                const commonName = peerCommonName(socket.getPeerCertificate());
                if (!socket.authorized || commonName === null || !this.#peers.has(commonName)) {
                  socket.destroy();
                  return;
                }
                accept(socket, commonName);
              },
            );
      const server: Server = listener;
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

  /**
   * Atomically rotate TLS credentials on a TLS-enabled transport. The listener
   * switches to a fresh secure context, new dials use the updated material and
   * every existing socket is dropped so peers must re-authenticate. Pending
   * calls fail with `E_CLOSED`; a secure-context rejection leaves the previous
   * credentials active.
   */
  updateTls(tls: ClusterTransportTls): void {
    if (this.#tls === null) {
      throw new ClusterTransportError('E_TLS_NOT_CONFIGURED', 'transport is not configured with TLS');
    }
    const server = this.#server;
    if (server !== null) {
      (server as TlsServer).setSecureContext(tlsMaterial(tls));
    }
    this.#tls = tls;
    for (const pending of this.#pending.values()) {
      for (const call of pending.values()) {
        call.finish(new ClusterTransportError('E_CLOSED', 'TLS credentials were rotated'));
      }
    }
    for (const socket of this.#sockets) socket.destroy();
    this.#outgoing.clear();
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
    const tls = this.#tls;
    return new Promise((resolve, reject) => {
      const onError = (error: Error): void => {
        socket.off(readyEvent, onReady);
        reject(
          new ClusterTransportError(
            tls === null ? 'E_CONNECT_FAILED' : 'E_TLS_FAILED',
            `${tls === null ? 'connect to' : 'TLS handshake with'} ${peerId} failed: ${error.message}`,
          ),
        );
      };
      const onReady = (): void => {
        socket.off('error', onError);
        this.#outgoing.set(peerId, socket);
        this.#attachOutgoing(peerId, socket);
        resolve(socket);
      };
      const socket: Socket =
        tls === null
          ? connect({ host: peer.host, port: peer.port })
          : connectTls({
              host: peer.host,
              port: peer.port,
              ...tlsMaterial(tls),
              minVersion: 'TLSv1.3',
              rejectUnauthorized: true,
              checkServerIdentity: (_hostname, certificate) =>
                peerCommonName(certificate) === peer.nodeId
                  ? undefined
                  : new Error(`certificate common name does not match peer ${peer.nodeId}`),
            });
      this.#sockets.add(socket);
      socket.once('close', () => this.#sockets.delete(socket));
      const readyEvent = tls === null ? 'connect' : 'secureConnect';
      socket.once(readyEvent, onReady);
      socket.once('error', onError);
      socket.once('close', () => {
        reject(
          new ClusterTransportError(
            tls === null ? 'E_CONNECT_FAILED' : 'E_TLS_FAILED',
            `connection to ${peerId} closed before it was ready`,
          ),
        );
      });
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
      if (this.#outgoing.get(peerId) !== socket) return;
      this.#outgoing.delete(peerId);
      this.#failPeer(peerId, new ClusterTransportError('E_CLOSED', `connection to ${peerId} closed`));
    });
  }

  #attachIncoming(socket: Socket, peerId: string | null): void {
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
        void this.#dispatchIncoming(socket, envelope, peerId);
      }
    });
    socket.on('error', () => {
      // The close handler owns socket cleanup.
    });
  }

  async #dispatchIncoming(
    socket: Socket,
    envelope: ClusterEnvelope,
    peerId: string | null,
  ): Promise<void> {
    if (peerId !== null && envelope.from !== peerId) {
      socket.write(
        encodeClusterFrame({
          version: CLUSTER_PROTOCOL_VERSION,
          from: this.#nodeId,
          rpcId: envelope.rpcId,
          message: {
            type: 'rpcError',
            code: 'E_UNAUTHORIZED',
            detail: 'cluster frame sender does not match the authenticated TLS peer',
          },
        }),
      );
      return;
    }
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

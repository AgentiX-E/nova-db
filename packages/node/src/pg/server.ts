import { randomInt } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import type { PgConfig } from '@agentix-e/novadb-specs';
import type { Engine } from '../store/engine.ts';
import { PgSession } from './session.ts';

export interface PgServerOptions {
  readonly engine: Engine;
  readonly pg: PgConfig;
  readonly capabilities: readonly string[];
}

export interface PgServer {
  listen(): Promise<{ readonly host: string; readonly port: number }>;
  close(): Promise<void>;
}

interface CancelEntry {
  readonly secret: number;
  readonly session: PgSession;
}

/** PostgreSQL wire v3.0 read-only listener sharing the single query kernel. */
export function createPgServer(options: PgServerOptions): PgServer {
  const registry = new Map<number, CancelEntry>();
  const sockets = new Set<Socket>();
  let nextPid = 10_000;
  const server: Server = createServer((socket: Socket) => {
    sockets.add(socket);
    const pid = nextPid;
    nextPid += 1;
    const secret = randomInt(1, 2_147_483_647);
    const session = new PgSession({
      engine: options.engine,
      pg: options.pg,
      capabilities: options.capabilities,
      pid,
      secret,
      socket,
      remoteAddress: socket.remoteAddress as string,
      register: (id, key, target) => {
        registry.set(id, { secret: key, session: target });
      },
      unregister: (id) => {
        registry.delete(id);
      },
      cancel: (id, key) => {
        const entry = registry.get(id);
        if (entry === undefined || entry.secret !== key) return;
        entry.session.requestCancel();
      },
    });
    socket.setNoDelay(true);
    socket.on('data', (chunk) => {
      session.handleData(chunk);
    });
    socket.on('close', () => {
      sockets.delete(socket);
      session.close();
    });
    socket.on('error', () => {
      session.close();
    });
  });

  let closing: Promise<void> | null = null;
  const closeOnce = (): Promise<void> => {
    if (closing !== null) return closing;
    closing = new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
      for (const socket of sockets) socket.destroy();
    });
    return closing;
  };

  return {
    listen(): Promise<{ readonly host: string; readonly port: number }> {
      return new Promise((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = (): void => {
          server.off('error', onError);
          const address = server.address() as { port: number };
          resolve({ host: options.pg.host, port: address.port });
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(options.pg.port, options.pg.host);
      });
    },
    close: closeOnce,
  };
}

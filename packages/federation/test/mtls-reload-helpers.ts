import { spawn, type ChildProcess } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';

let portCursor = 64600;

/** Reserve a stable port above the kernel ephemeral range. */
export function freePort(): Promise<number> {
  for (;;) {
    const port = portCursor;
    portCursor += 1;
    if (port > 65500) throw new Error('no stable test port above the ephemeral range');
    const attempt = new Promise<number | null>((resolve) => {
      const server = createNetServer();
      server.once('error', () => resolve(null));
      server.listen(port, '127.0.0.1', () => server.close(() => resolve(port)));
    });
    return attempt.then((bound) => {
      if (bound !== null) return bound;
      return freePort();
    });
  }
}

export async function waitFor<T>(
  probe: () => Promise<T | null> | T | null,
  label: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== null) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export interface HttpReply {
  readonly status: number;
  readonly json: Record<string, unknown> | null;
}

export async function request(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<HttpReply> {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null) json = parsed as Record<string, unknown>;
  } catch {
    json = null;
  }
  return { status: response.status, json };
}

export function resultsOf(reply: HttpReply): Record<string, unknown> {
  return reply.json?.['results'] as Record<string, unknown>;
}

export function federationHeaders(): Record<string, string> {
  return { authorization: 'Bearer fed-secret', 'x-novadb-federation': '1' };
}

export function nodeHeaders(): Record<string, string> {
  return { authorization: 'Bearer node-secret' };
}

export interface SpawnedCli {
  readonly child: ChildProcess;
  readonly stdout: () => string;
  readonly stderr: () => string;
  readonly exit: () => Promise<number | null>;
}

export function spawnFederationCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): SpawnedCli {
  const child = spawn(
    process.execPath,
    ['packages/federation/bin/novadb-federation.ts', ...args],
    {
      cwd: new URL('../../..', import.meta.url).pathname,
      env: {
        ...env,
        NOVADB_FEDERATION_AUTH_TOKEN: 'fed-secret',
        NOVADB_CLUSTER_AUTH_TOKEN: 'node-secret',
      },
    },
  );
  let out = '';
  let err = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    err += chunk.toString('utf8');
  });
  return {
    child,
    stdout: () => out,
    stderr: () => err,
    exit: () => new Promise((resolve) => child.once('exit', (code: number | null) => resolve(code))),
  };
}

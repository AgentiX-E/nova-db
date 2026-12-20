#!/usr/bin/env node
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer } from '../src/http/server.ts';

function flagValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  return argv[index + 1];
}

function main(): void {
  const argv = process.argv.slice(2);
  const dataDir = flagValue(argv, '--data-dir') ?? process.env.NOVADB_DATA_DIR;
  if (dataDir === undefined) {
    process.stderr.write('usage: novadb --data-dir <path> [--host 127.0.0.1] [--port 8080]\n');
    process.exitCode = 2;
    return;
  }
  const host = flagValue(argv, '--host');
  const port = flagValue(argv, '--port');
  const profile = flagValue(argv, '--profile');
  const envTokens = (process.env.NOVADB_AUTH_TOKENS ?? '')
    .split(',')
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  let config;
  try {
    config = parseUserConfig({
      dataDir,
      ...(host === undefined && port === undefined
        ? {}
        : {
            listen: {
              ...(host === undefined ? {} : { host }),
              ...(port === undefined ? {} : { port: Number(port) }),
            },
          }),
      ...(profile === undefined ? {} : { profile }),
      ...(argv.includes('--no-fsync') ? { storage: { fsync: false } } : {}),
      ...(envTokens.length > 0 ? { auth: { mode: 'bearer', tokens: envTokens } } : {}),
    });
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'invalid configuration'}\n`);
    process.exitCode = 2;
    return;
  }
  const server = createNovaServer(config);
  void server.listen().then(({ host: boundHost, port: boundPort }) => {
    process.stdout.write(`novadb listening on http://${boundHost}:${boundPort}\n`);
  });
  const shutdown = (): void => {
    void server.close().then(() => {
      process.exit(0);
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main();

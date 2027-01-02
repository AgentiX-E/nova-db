#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseUserConfig } from '../src/config.ts';
import { verifyAuditArchives } from '../src/http/audit-archive-verify.ts';
import { createNovaServer } from '../src/http/server.ts';

const USAGE =
  'usage: novadb --data-dir <path> [--host 127.0.0.1] [--port 8080] [--config <file>]\n' +
  '       novadb verify-audit --data-dir <path>\n';

function flagValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  return argv[index + 1];
}

function verifyAuditCommand(argv: readonly string[]): void {
  const rest = argv.slice(1);
  let dataDir: string | undefined = process.env.NOVADB_DATA_DIR;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (arg !== '--data-dir') {
      process.stderr.write(`verify-audit: unknown argument ${arg}\n`);
      process.exitCode = 2;
      return;
    }
    const value = rest[index + 1];
    if (value === undefined || value.length === 0) {
      process.stderr.write('usage: novadb verify-audit --data-dir <path>\n');
      process.exitCode = 2;
      return;
    }
    dataDir = value;
    index += 1;
  }
  if (dataDir === undefined || dataDir.length === 0) {
    process.stderr.write('usage: novadb verify-audit --data-dir <path>\n');
    process.exitCode = 2;
    return;
  }
  const report = verifyAuditArchives(dataDir);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = report.ok ? 0 : 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mergeSection(
  base: Record<string, unknown>,
  key: string,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  if (Object.keys(patch).length === 0) return base;
  const existing = base[key];
  if (existing !== undefined && !isRecord(existing)) return base;
  return { ...base, [key]: { ...(existing ?? {}), ...patch } };
}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv[0] === 'verify-audit') {
    verifyAuditCommand(argv);
    return;
  }
  const configPath = flagValue(argv, '--config') ?? process.env.NOVADB_CONFIG;
  let base: Record<string, unknown> = {};
  if (configPath !== undefined) {
    if (configPath.length === 0) {
      process.stderr.write('configuration: --config requires a file path\n');
      process.exitCode = 2;
      return;
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(configPath, 'utf8'));
      if (!isRecord(parsed)) {
        process.stderr.write('configuration: config file must contain a JSON object\n');
        process.exitCode = 2;
        return;
      }
      base = parsed;
    } catch (error) {
      process.stderr.write(
        `configuration: cannot read ${configPath}: ${error instanceof Error ? error.message : 'invalid file'}\n`,
      );
      process.exitCode = 2;
      return;
    }
  }
  const dataDir = flagValue(argv, '--data-dir') ?? process.env.NOVADB_DATA_DIR ?? (typeof base['dataDir'] === 'string' ? base['dataDir'] : undefined);
  if (dataDir === undefined) {
    process.stderr.write(USAGE);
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
  let input = mergeSection(base, 'listen', {
    ...(host === undefined ? {} : { host }),
    ...(port === undefined ? {} : { port: Number(port) }),
  });
  input = { ...input, dataDir };
  if (profile !== undefined) input = { ...input, profile };
  if (argv.includes('--no-fsync')) input = mergeSection(input, 'storage', { fsync: false });
  if (envTokens.length > 0) {
    input = { ...input, auth: { mode: 'bearer', tokens: envTokens } };
  }
  let config;
  try {
    config = parseUserConfig(input);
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

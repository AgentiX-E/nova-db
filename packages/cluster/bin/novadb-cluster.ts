#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import type { ClusterPeerConfig } from '@agentix-e/novadb-specs';
import {
  ClusterNode,
  type ClusterHttpTlsConfig,
  type ClusterNodeConfig,
  type ClusterTlsConfig,
  type RaftConfig,
} from '@agentix-e/novadb-cluster';

function flagValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  return argv[index + 1];
}

function integerFlag(value: string | undefined, flag: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw new Error(`${flag} must be an integer in [${min}, ${max}]`);
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${flag} must be an integer in [${min}, ${max}]`);
  }
  return parsed;
}

function parsePeers(raw: string | undefined): ClusterPeerConfig[] {
  if (raw === undefined || raw.length === 0) return [];
  return raw.split(',').map((entry) => {
    const match = /^([A-Za-z0-9][A-Za-z0-9_-]{0,63})@([^:\s]+):(\d+)$/.exec(entry.trim());
    if (match === null) throw new Error(`peer ${entry} must be <nodeId>@<host>:<port>`);
    return { nodeId: match[1] as string, host: match[2] as string, port: Number(match[3]) };
  });
}

function parseRaftFlags(argv: readonly string[]): Partial<RaftConfig> {
  const raft: { -readonly [K in keyof RaftConfig]?: number } = {};
  const entries: readonly (readonly [keyof RaftConfig, string, number, number])[] = [
    ['electionTimeoutMs', '--election-timeout-ms', 20, 60_000],
    ['heartbeatIntervalMs', '--heartbeat-ms', 5, 10_000],
    ['rpcTimeoutMs', '--rpc-timeout-ms', 5, 60_000],
    ['leaseDurationMs', '--lease-duration-ms', 1, 60_000],
    ['snapshotThresholdEntries', '--snapshot-threshold', 1, 1_000_000],
    ['tickIntervalMs', '--tick-interval-ms', 1, 10_000],
  ];
  for (const [key, flag, min, max] of entries) {
    const value = integerFlag(flagValue(argv, flag), flag, min, max);
    if (value !== undefined) raft[key] = value;
  }
  return raft;
}

function tlsFile(argv: readonly string[], flag: string): string | undefined {
  const path = flagValue(argv, flag);
  if (path === undefined) return undefined;
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`${flag}: cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function parseTlsFlags(argv: readonly string[]): ClusterTlsConfig | undefined {
  const cert = tlsFile(argv, '--tls-cert');
  const key = tlsFile(argv, '--tls-key');
  const ca = tlsFile(argv, '--tls-ca');
  const crl = tlsFile(argv, '--tls-crl');
  const provided = [cert, key, ca].filter((value) => value !== undefined).length;
  if (provided === 0) {
    if (crl !== undefined) throw new Error('--tls-crl requires --tls-cert, --tls-key and --tls-ca');
    return undefined;
  }
  if (provided !== 3) {
    throw new Error('--tls-cert, --tls-key and --tls-ca must be given together');
  }
  return {
    cert: cert as string,
    key: key as string,
    ca: ca as string,
    ...(crl === undefined ? {} : { crl }),
  };
}

function parseHttpTlsFlags(argv: readonly string[]): ClusterHttpTlsConfig | undefined {
  const cert = tlsFile(argv, '--http-tls-cert');
  const key = tlsFile(argv, '--http-tls-key');
  const ca = tlsFile(argv, '--http-tls-ca');
  const crl = tlsFile(argv, '--http-tls-crl');
  if (cert === undefined && key === undefined && ca === undefined && crl === undefined) {
    return undefined;
  }
  if (cert === undefined || key === undefined) {
    throw new Error('--http-tls-cert and --http-tls-key must be given together');
  }
  if (crl !== undefined && ca === undefined) {
    throw new Error('--http-tls-crl requires --http-tls-ca');
  }
  return {
    cert,
    key,
    ...(ca === undefined ? {} : { ca }),
    ...(crl === undefined ? {} : { crl }),
  };
}

interface CliReload {
  readonly onSuccess: string;
  readonly onFailure: string;
  readonly apply: () => void;
}

function main(): void {
  const argv = process.argv.slice(2);
  const dataDir = flagValue(argv, '--data-dir');
  const nodeId = flagValue(argv, '--node-id');
  if (dataDir === undefined || nodeId === undefined) {
    process.stderr.write(
      'usage: novadb-cluster --node-id <id> --data-dir <path> --raft-port <port> [--http-port 8080] [--host 127.0.0.1] [--groups 1] [--peers id@host:port,...] [--tls-cert <pem> --tls-key <pem> --tls-ca <pem> [--tls-crl <pem>]] [--http-tls-cert <pem> --http-tls-key <pem> [--http-tls-ca <pem> [--http-tls-crl <pem>]]]\n',
    );
    process.exitCode = 2;
    return;
  }
  let config: ClusterNodeConfig;
  let tls: ClusterTlsConfig | undefined;
  let httpTls: ClusterHttpTlsConfig | undefined;
  try {
    const raftPort = integerFlag(flagValue(argv, '--raft-port'), '--raft-port', 1, 65535) ?? 7100;
    const httpPort = integerFlag(flagValue(argv, '--http-port'), '--http-port', 0, 65535) ?? 8080;
    const groups = integerFlag(flagValue(argv, '--groups'), '--groups', 1, 1024) ?? 1;
    const authToken = process.env.NOVADB_CLUSTER_AUTH_TOKEN;
    tls = parseTlsFlags(argv);
    httpTls = parseHttpTlsFlags(argv);
    config = {
      nodeId,
      dataDir,
      host: flagValue(argv, '--host') ?? '127.0.0.1',
      raftPort,
      httpPort,
      groups,
      peers: parsePeers(flagValue(argv, '--peers')),
      raft: parseRaftFlags(argv),
      ...(authToken === undefined || authToken.length === 0 ? {} : { authToken }),
      ...(tls === undefined ? {} : { tls }),
      ...(httpTls === undefined ? {} : { httpTls }),
    };
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'invalid cluster configuration'}\n`);
    process.exitCode = 2;
    return;
  }
  let node: ClusterNode;
  try {
    node = new ClusterNode(config);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'invalid cluster configuration'}\n`);
    process.exitCode = 2;
    return;
  }
  void node.start().then(
    (address) => {
      const scheme = httpTls === undefined ? 'http' : 'https';
      process.stdout.write(
        `novadb-cluster listening on ${scheme}://${address.host}:${address.httpPort} raft port ${address.raftPort}\n`,
      );
    },
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : 'cluster node failed to start'}\n`);
      process.exit(1);
    },
  );
  const shutdown = (): void => {
    void node.close().then(() => {
      process.exit(0);
    });
  };
  const reloads: CliReload[] = [];
  if (tls !== undefined) {
    reloads.push({
      onSuccess: 'novadb-cluster reloaded TLS credentials\n',
      onFailure: 'novadb-cluster TLS reload failed: ',
      apply: () => {
        const reloaded = parseTlsFlags(argv);
        if (reloaded === undefined) throw new Error('TLS flags are missing');
        node.reloadTls(reloaded);
      },
    });
  }
  if (httpTls !== undefined) {
    reloads.push({
      onSuccess: 'novadb-cluster reloaded HTTP TLS credentials\n',
      onFailure: 'novadb-cluster HTTP TLS reload failed: ',
      apply: () => {
        const reloaded = parseHttpTlsFlags(argv);
        if (reloaded === undefined) throw new Error('HTTP TLS flags are missing');
        node.reloadHttpTls(reloaded);
      },
    });
  }
  if (reloads.length > 0) {
    process.on('SIGHUP', () => {
      for (const reload of reloads) {
        try {
          reload.apply();
          process.stdout.write(reload.onSuccess);
        } catch (error) {
          process.stderr.write(
            `${reload.onFailure}${error instanceof Error ? error.message : String(error)}\n`,
          );
        }
      }
    });
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main();

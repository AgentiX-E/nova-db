#!/usr/bin/env node
import type { ClusterPeerConfig } from '@agentix-e/novadb-specs';
import { ClusterNode, type RaftConfig } from '../src/cluster/index.ts';
import type { ClusterNodeConfig } from '../src/cluster/node.ts';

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
    ['snapshotChunkBytes', '--snapshot-chunk-bytes', 1024, 8 * 1024 * 1024],
    ['maxAppendEntries', '--max-append-entries', 1, 1024],
    ['tickIntervalMs', '--tick-interval-ms', 1, 10_000],
  ];
  for (const [key, flag, min, max] of entries) {
    const value = integerFlag(flagValue(argv, flag), flag, min, max);
    if (value !== undefined) raft[key] = value;
  }
  return raft;
}

function main(): void {
  const argv = process.argv.slice(2);
  const dataDir = flagValue(argv, '--data-dir');
  const nodeId = flagValue(argv, '--node-id');
  if (dataDir === undefined || nodeId === undefined) {
    process.stderr.write(
      'usage: novadb-cluster --node-id <id> --data-dir <path> --raft-port <port> [--http-port 8080] [--host 127.0.0.1] [--groups 1] [--peers id@host:port,...]\n',
    );
    process.exitCode = 2;
    return;
  }
  let config: ClusterNodeConfig;
  try {
    const raftPort = integerFlag(flagValue(argv, '--raft-port'), '--raft-port', 1, 65535) ?? 7100;
    const httpPort = integerFlag(flagValue(argv, '--http-port'), '--http-port', 0, 65535) ?? 8080;
    const groups = integerFlag(flagValue(argv, '--groups'), '--groups', 1, 1024) ?? 1;
    const authToken = process.env.NOVADB_CLUSTER_AUTH_TOKEN;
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
      process.stdout.write(
        `novadb-cluster listening on http://${address.host}:${address.httpPort} raft port ${address.raftPort}\n`,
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
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main();

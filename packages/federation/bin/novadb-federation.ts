#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import type { ClusterPeerConfig, FederationConfig, FederationTlsConfig } from '@agentix-e/novadb-specs';
import {
  ClusterNode,
  type ClusterHttpTlsConfig,
  type ClusterNodeConfig,
  type ClusterTlsConfig,
  type RaftConfig,
} from '@agentix-e/novadb-cluster';
import { createFederationExtension } from '../src/extension.ts';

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

function parseFederationTlsFlags(argv: readonly string[]): FederationTlsConfig | undefined {
  const cert = tlsFile(argv, '--federation-tls-cert');
  const key = tlsFile(argv, '--federation-tls-key');
  const ca = tlsFile(argv, '--federation-tls-ca');
  const port = integerFlag(flagValue(argv, '--federation-tls-port'), '--federation-tls-port', 1, 65535);
  const host = flagValue(argv, '--federation-tls-host');
  const provided = [cert, key, ca].filter((value) => value !== undefined).length;
  if (provided === 0) {
    if (port !== undefined || host !== undefined) {
      throw new Error('--federation-tls-port and --federation-tls-host require --federation-tls-cert/key/ca');
    }
    return undefined;
  }
  if (provided !== 3 || port === undefined) {
    throw new Error('--federation-tls-cert, --federation-tls-key, --federation-tls-ca and --federation-tls-port must be given together');
  }
  return {
    cert: cert as string,
    key: key as string,
    ca: ca as string,
    ...(host === undefined ? {} : { host }),
    port,
  };
}

function parseFederationFlags(argv: readonly string[]): FederationConfig | undefined {
  const clusterId = flagValue(argv, '--federation-cluster-id');
  if (clusterId === undefined) return undefined;
  const authToken = process.env.NOVADB_FEDERATION_AUTH_TOKEN;
  if (authToken === undefined || authToken.length === 0) {
    throw new Error('NOVADB_FEDERATION_AUTH_TOKEN is required when --federation-cluster-id is set');
  }
  const topologyRaw = flagValue(argv, '--federation-topology') ?? 'primary-standby';
  if (topologyRaw !== 'active-active' && topologyRaw !== 'primary-standby') {
    throw new Error("--federation-topology must be 'active-active' or 'primary-standby'");
  }
  const acceptRaw = flagValue(argv, '--federation-accept-local-writes') ?? 'true';
  if (acceptRaw !== 'true' && acceptRaw !== 'false') {
    throw new Error('--federation-accept-local-writes must be true or false');
  }
  const acceptLocalWrites = acceptRaw === 'true';
  const peerRaw = flagValue(argv, '--federation-peer');
  const peers =
    peerRaw === undefined || peerRaw.length === 0
      ? []
      : peerRaw.split(',').map((entry) => {
          const match = /^([A-Za-z0-9][A-Za-z0-9_-]{0,63})@(https?:\/\/\S+)$/.exec(entry.trim());
          if (match === null) throw new Error(`--federation-peer ${entry} must be <clusterId>@<http-url>`);
          return { clusterId: match[1] as string, url: match[2] as string, authToken };
        });
  const allowRaw = flagValue(argv, '--federation-allow');
  const allow =
    allowRaw === undefined || allowRaw.length === 0
      ? undefined
      : allowRaw.split(',').map((entry) => entry.trim());
  const numeric = (flag: string, min: number, max: number): number | undefined =>
    integerFlag(flagValue(argv, flag), flag, min, max);
  const timeoutMs = numeric('--federation-timeout-ms', 1, 600_000);
  const quotaPerMinute = numeric('--federation-quota-per-minute', 1, 1_000_000);
  const maxAttempts = numeric('--federation-max-attempts', 1, 50);
  const dispatchIntervalMs = numeric('--federation-dispatch-ms', 5, 600_000);
  const antiEntropyIntervalMs = numeric('--federation-anti-entropy-ms', 5, 600_000);
  const buckets = numeric('--federation-buckets', 1, 256);
  const batchSize = numeric('--federation-batch-size', 1, 256);
  const transportNodeId = numeric('--federation-transport-node-id', 1, 2_147_483_647);
  const tls = parseFederationTlsFlags(argv);
  return {
    clusterId,
    authToken,
    topology: topologyRaw,
    acceptLocalWrites,
    peers,
    ...(allow === undefined ? {} : { allow }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(quotaPerMinute === undefined ? {} : { quotaPerMinute }),
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
    ...(dispatchIntervalMs === undefined ? {} : { dispatchIntervalMs }),
    ...(antiEntropyIntervalMs === undefined ? {} : { antiEntropyIntervalMs }),
    ...(buckets === undefined ? {} : { buckets }),
    ...(batchSize === undefined ? {} : { batchSize }),
    ...(transportNodeId === undefined ? {} : { transportNodeId }),
    ...(tls === undefined ? {} : { tls }),
  };
}

function parseClusterTlsFlags(argv: readonly string[]): ClusterTlsConfig | undefined {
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

function main(): void {
  const argv = process.argv.slice(2);
  const dataDir = flagValue(argv, '--data-dir');
  const nodeId = flagValue(argv, '--node-id');
  if (dataDir === undefined || nodeId === undefined) {
    process.stderr.write(
      'usage: novadb-federation --node-id <id> --data-dir <path> --raft-port <port> [--http-port 8080] [--host 127.0.0.1] [--groups 1] [--peers id@host:port,...] [--tls-cert <pem> --tls-key <pem> --tls-ca <pem> [--tls-crl <pem>]] [--federation-cluster-id <id> [--federation-topology active-active|primary-standby] [--federation-accept-local-writes true|false] [--federation-peer id@http://host:port,...] [--federation-allow id,...] [--federation-transport-node-id <n>] [--federation-tls-cert <pem> --federation-tls-key <pem> --federation-tls-ca <pem> --federation-tls-port <port> [--federation-tls-host 127.0.0.1]]]\n',
    );
    process.exitCode = 2;
    return;
  }
  let config: ClusterNodeConfig;
  let clusterTls: ClusterTlsConfig | undefined;
  let httpTls: ClusterHttpTlsConfig | undefined;
  let federation: FederationConfig | undefined;
  try {
    const raftPort = integerFlag(flagValue(argv, '--raft-port'), '--raft-port', 1, 65535) ?? 7100;
    const httpPort = integerFlag(flagValue(argv, '--http-port'), '--http-port', 0, 65535) ?? 8080;
    const groups = integerFlag(flagValue(argv, '--groups'), '--groups', 1, 1024) ?? 1;
    const authToken = process.env.NOVADB_CLUSTER_AUTH_TOKEN;
    federation = parseFederationFlags(argv);
    clusterTls = parseClusterTlsFlags(argv);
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
      ...(clusterTls === undefined ? {} : { tls: clusterTls }),
      ...(httpTls === undefined ? {} : { httpTls }),
      ...(federation === undefined ? {} : { federation: createFederationExtension(federation) }),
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
        `novadb-federation listening on ${scheme}://${address.host}:${address.httpPort} raft port ${address.raftPort}\n`,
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
  if (clusterTls !== undefined) {
    process.on('SIGHUP', () => {
      try {
        const reloaded = parseClusterTlsFlags(argv);
        if (reloaded === undefined) throw new Error('TLS flags are missing');
        node.reloadTls(reloaded);
        process.stdout.write('novadb-federation reloaded TLS credentials\n');
      } catch (error) {
        process.stderr.write(
          `novadb-federation TLS reload failed: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    });
  }
  if (httpTls !== undefined) {
    process.on('SIGHUP', () => {
      try {
        const reloaded = parseHttpTlsFlags(argv);
        if (reloaded === undefined) throw new Error('HTTP TLS flags are missing');
        node.reloadHttpTls(reloaded);
        process.stdout.write('novadb-federation reloaded HTTP TLS credentials\n');
      } catch (error) {
        process.stderr.write(
          `novadb-federation HTTP TLS reload failed: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    });
  }
  if (federation?.tls !== undefined) {
    process.on('SIGHUP', () => {
      void (async () => {
        try {
          const cert = tlsFile(argv, '--federation-tls-cert');
          const key = tlsFile(argv, '--federation-tls-key');
          const ca = tlsFile(argv, '--federation-tls-ca');
          if (cert === undefined || key === undefined || ca === undefined) {
            throw new Error('--federation-tls-cert/--federation-tls-key/--federation-tls-ca are required');
          }
          await node.reloadFederationTls({ cert, key, ca });
          process.stdout.write('novadb-federation reloaded federation TLS credentials\n');
        } catch (error) {
          process.stderr.write(
            `novadb-federation federation TLS reload failed: ${error instanceof Error ? error.message : String(error)}\n`,
          );
        }
      })();
    });
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main();

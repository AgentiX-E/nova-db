import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { parseUserConfig } from '../src/config.ts';
import { createNovaServer, type NovaServer, type NovaServerOptions } from '../src/http/server.ts';
import type { ExtensionLifecycleGate } from '../src/http/extension-approvals.ts';
import {
  EXTENSION_APPROVAL_ALARM_JOURNAL_FILE,
  ExtensionApprovalAlarmStream,
} from '../src/http/extension-alarm-stream.ts';
import type { ExtensionUpgradePorts } from '../src/http/extension-upgrades.ts';

interface HttpResult {
  status: number;
  json: Record<string, unknown> | null;
  text: string;
}

interface TestServer {
  base: string;
  server: NovaServer;
  dir: string;
  close(): Promise<void>;
}

interface Registry {
  readonly url: string;
  readonly requests: readonly string[];
  publish(packageName: string, version: string, files: Readonly<Record<string, string>>): void;
  close(): Promise<void>;
}

function tarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, Math.min(Buffer.byteLength(name), 100), 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.write('        ', 148, 8, 'ascii');
  header.write('0', 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function makeTarball(files: Readonly<Record<string, string>>): Buffer {
  const chunks: Buffer[] = [];
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, 'utf8');
    chunks.push(tarHeader(`package/${name}`, data.length));
    chunks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
}

function extensionSource(version: string): string {
  return `const VERSION = ${JSON.stringify(version)};
export function beforeLoad(context, scope) {
  scope.resources.register({ name: 'standby-before-' + VERSION, kind: 'handle', release() {} });
}
export function load(context, scope) {
  return { loaded: scope.version };
}
export function beforeStart(context, scope) {
  scope.resources.register({ name: 'serving-before-' + VERSION, kind: 'pool', release() {} });
}
export function activate(context) {
  return { slot: 'observed', version: VERSION };
}
export function beforeStop(context, scope, activation) {}
export function deactivate(context, activation) {}
export function afterStop(context, scope) {}
export function beforeUnload(context, scope) {}
export function unload(context, scope) {}
export function afterUnload(context, scope) {}
`;
}

async function startRegistry(): Promise<Registry> {
  const packages = new Map<string, Map<string, { readonly tarball: Buffer; readonly integrity: string }>>();
  const tarballs = new Map<string, Buffer>();
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    requests.push(url.pathname);
    if (url.pathname.startsWith('/tarballs/')) {
      const key = decodeURIComponent(url.pathname.slice('/tarballs/'.length));
      const bytes = tarballs.get(key);
      if (bytes === undefined) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(bytes);
      return;
    }
    const name = decodeURIComponent(url.pathname.slice(1));
    const versions = packages.get(name);
    if (versions === undefined) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"not_found"}');
      return;
    }
    const origin = `http://${req.headers.host ?? ''}`;
    const document = {
      name,
      versions: Object.fromEntries(
        [...versions.entries()].map(([version, info]) => [
          version,
          {
            name,
            version,
            dist: {
              tarball: `${origin}/tarballs/${encodeURIComponent(`${name}@${version}`)}`,
              integrity: info.integrity,
            },
          },
        ]),
      ),
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(document));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = server.address();
  assert.ok(typeof address === 'object' && address !== null);
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    publish(packageName: string, version: string, files: Readonly<Record<string, string>>): void {
      const manifest = JSON.stringify({ name: packageName, version, module: 'index.js', type: 'module' });
      const tarball = makeTarball({ 'package.json': manifest, ...files });
      const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`;
      let versions = packages.get(packageName);
      if (versions === undefined) {
        versions = new Map();
        packages.set(packageName, versions);
      }
      versions.set(version, { tarball, integrity });
      tarballs.set(`${packageName}@${version}`, tarball);
    },
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      });
    },
  };
}

async function startServer(options: NovaServerOptions = {}): Promise<TestServer> {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-ext-'));
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config, options);
  const { host, port } = await server.listen();
  return {
    base: `http://${host}:${port}`,
    server,
    dir,
    async close(): Promise<void> {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function call(
  base: string,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    (init.headers as Record<string, string>)['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  let json: Record<string, unknown> | null = null;
  if (text.length > 0) json = JSON.parse(text) as Record<string, unknown>;
  return { status: response.status, json, text };
}

function resultsOf(result: HttpResult, status = 200): Record<string, unknown> {
  assert.equal(result.status, status, result.text);
  const results = result.json?.['results'];
  assert.ok(typeof results === 'object' && results !== null);
  return results as Record<string, unknown>;
}

function recordsOf(value: unknown): Record<string, unknown>[] {
  assert.ok(Array.isArray(value));
  return value as Record<string, unknown>[];
}

function assertProblem(result: HttpResult, status: number, code: string): void {
  assert.equal(result.status, status, result.text);
  assert.ok(result.json !== null);
  assert.equal(result.json['code'], code);
  assert.equal(result.json['status'], status);
}

async function overview(base: string, query = ''): Promise<Record<string, unknown>> {
  return resultsOf(await call(base, 'GET', `/workbench/extensions${query}`));
}

function slotOf(overviewResults: Record<string, unknown>, slotId: string): Record<string, unknown> {
  const slot = recordsOf(overviewResults['slots']).find((entry) => entry['slotId'] === slotId);
  assert.ok(slot !== undefined, `slot ${slotId} missing from observation`);
  return slot;
}

test('workbench extension observation reports unavailable without an extension surface', async () => {
  const ts = await startServer();
  try {
    const results = await overview(ts.base);
    assert.equal(results['available'], false);
    assert.deepEqual(results['slots'], []);
    assert.deepEqual(results['rollouts'], []);
    assert.deepEqual(results['events'], []);
    assert.deepEqual(results['approvals'], []);
    assert.deepEqual(results['leases'], []);
    assert.equal(results['releases'], null);
    assert.deepEqual(results['audits'], []);
    assert.deepEqual(results['alarmSubscribers'], []);
    assert.deepEqual(results['alarmSubscriberQuotas'], []);
    const summary = results['summary'] as Record<string, unknown>;
    assert.equal(summary['available'], false);
    assert.equal(summary['audits'], 0);
    assert.equal(summary['failedAudits'], 0);
    assert.equal(summary['nodeId'], null);
    assert.equal(summary['alarmSubscribers'], 0);
    assert.equal(summary['leasedAlarmSubscribers'], 0);
    assert.equal(summary['alarmSubscriberTenants'], 0);
    assert.deepEqual(summary['slots'], { total: 0, busy: 0, stateCounts: {} });

    const events = resultsOf(await call(ts.base, 'GET', '/workbench/extensions/events'));
    assert.equal(events['available'], false);
    assert.deepEqual(events['events'], []);
    const approvals = resultsOf(await call(ts.base, 'GET', '/workbench/extensions/approvals?state=pending'));
    assert.equal(approvals['available'], false);
    assert.deepEqual(approvals['approvals'], []);
    const audits = resultsOf(await call(ts.base, 'GET', '/workbench/extensions/audits?slotId=ai'));
    assert.equal(audits['available'], false);
    assert.deepEqual(audits['audits'], []);
    assert.deepEqual(audits['page'], {
      limit: 50,
      total: 0,
      before: null,
      after: null,
      hasOlder: false,
      hasNewer: false,
      olderCursor: null,
      newerCursor: null,
    });

    assertProblem(
      await call(ts.base, 'GET', '/workbench/extensions/slots/ai'),
      404,
      'E_NOT_FOUND',
    );
  } finally {
    await ts.close();
  }
});

test('workbench extension observation follows real lifecycle actions, upgrade leases and query bounds', async () => {
  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  registry.publish('ai', '2.0.0', { 'index.js': extensionSource('2.0.0') });
  const upgrades: ExtensionUpgradePorts = {
    configuredVersion: (slotId: string) => (slotId === 'ai' ? '1.0.0' : undefined),
    load: async () => {},
  };
  const ts = await startServer({
    extensionLifecycle: {
      nodeId: 'node-observed',
      registries: [{ url: registry.url }],
    },
    extensionUpgrades: upgrades,
  });
  try {
    const initial = await overview(ts.base);
    assert.equal(initial['available'], true);
    const initialSummary = initial['summary'] as Record<string, unknown>;
    assert.equal(initialSummary['nodeId'], 'node-observed');
    const initialSlots = recordsOf(initial['slots']);
    assert.equal(initialSlots.length, 7);
    for (const slot of initialSlots) assert.equal(slot['state'], 'absent');
    assert.equal(recordsOf(initial['leases']).length, 7);
    assert.equal(initial['releases'], null);
    assert.equal((initialSummary['slots'] as Record<string, unknown>)['total'], 7);
    assert.deepEqual((initialSummary['slots'] as Record<string, unknown>)['stateCounts'], { absent: 7 });

    const installed = resultsOf(
      await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/install', { version: '1.0.0' }),
    );
    assert.equal((installed['snapshot'] as Record<string, unknown>)['state'], 'installed');

    const afterInstall = await overview(ts.base);
    const aiInstalled = slotOf(afterInstall, 'ai');
    assert.equal(aiInstalled['state'], 'installed');
    assert.equal(aiInstalled['version'], '1.0.0');
    assert.equal(aiInstalled['activeVersion'], null);
    assert.deepEqual(aiInstalled['installedVersions'], ['1.0.0']);
    assert.equal(aiInstalled['busy'], false);
    assert.deepEqual(aiInstalled['resources'], []);
    const started = recordsOf(afterInstall['events']).map((event) => event['type']);
    assert.equal(started.includes('install_started'), true);
    assert.equal(started.includes('installed'), true);

    const slotDetail = resultsOf(await call(ts.base, 'GET', '/workbench/extensions/slots/ai?limit=2'));
    assert.equal(slotDetail['available'], true);
    assert.equal((slotDetail['slot'] as Record<string, unknown>)['state'], 'installed');
    assert.equal(recordsOf(slotDetail['events']).length, 2);
    assert.equal(
      recordsOf(slotDetail['events']).every((event) => event['slotId'] === 'ai'),
      true,
    );
    assert.deepEqual(slotDetail['lease'], {
      slotId: 'ai',
      active: null,
      retiring: null,
      revoked: [],
      activeSince: null,
      retiringSince: null,
      history: [],
    });
    assert.equal(slotDetail['rollout'], null);
    assert.deepEqual(slotDetail['audits'], []);

    await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/load', { version: '1.0.0' });
    await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/start', { version: '1.0.0' });
    const afterStart = await overview(ts.base);
    const aiActive = slotOf(afterStart, 'ai');
    assert.equal(aiActive['state'], 'active');
    assert.equal(aiActive['activeVersion'], '1.0.0');
    const resources = recordsOf(aiActive['resources']);
    assert.equal(
      resources.some(
        (resource) =>
          resource['name'] === 'serving-before-1.0.0' && resource['kind'] === 'pool' && resource['phase'] === 'start',
      ),
      true,
    );
    assert.equal(
      recordsOf(afterStart['events']).some((event) => event['type'] === 'started'),
      true,
    );

    const absentDetail = resultsOf(await call(ts.base, 'GET', '/workbench/extensions/slots/gcp'));
    assert.equal((absentDetail['slot'] as Record<string, unknown>)['state'], 'absent');
    assert.deepEqual(absentDetail['events'], []);
    assert.deepEqual(absentDetail['approvals'], []);

    const upgraded = await call(ts.base, 'POST', '/control/extensions/ai/upgrade', { version: '2.0.0' });
    assert.equal(upgraded.status === 200 || upgraded.status === 202, true, upgraded.text);
    const afterUpgrade = await overview(ts.base);
    const aiLease = recordsOf(afterUpgrade['leases']).find((lease) => lease['slotId'] === 'ai');
    assert.ok(aiLease !== undefined);
    assert.equal(aiLease['active'], '2.0.0');
    assert.equal(aiLease['retiring'], null);
    const upgradeDetail = resultsOf(await call(ts.base, 'GET', '/workbench/extensions/slots/ai'));
    const upgradeLease = upgradeDetail['lease'] as Record<string, unknown>;
    const timestampOrValue = (value: unknown): unknown =>
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? 'timestamp' : value;
    assert.deepEqual(
      {
        ...upgradeLease,
        activeSince: timestampOrValue(upgradeLease['activeSince']),
        history: (upgradeLease['history'] as Array<Record<string, unknown>>).map((entry) => ({
          ...entry,
          since: timestampOrValue(entry['since']),
          until: timestampOrValue(entry['until']),
        })),
      },
      {
        slotId: 'ai',
        active: '2.0.0',
        retiring: null,
        revoked: ['1.0.0'],
        activeSince: 'timestamp',
        retiringSince: null,
        history: [],
      },
    );
    const upgradeAudits = recordsOf(afterUpgrade['audits']);
    assert.equal(upgradeAudits.length, 1);
    assert.equal(upgradeAudits[0]?.['slotId'], 'ai');
    assert.equal(upgradeAudits[0]?.['action'], 'upgrade');
    assert.equal(upgradeAudits[0]?.['ok'], true);
    assert.equal(upgradeAudits[0]?.['errorCode'], null);
    assert.equal(typeof upgradeAudits[0]?.['seq'], 'number');
    assert.equal(Array.isArray(upgradeAudits[0]?.['events']), true);
    assert.equal((upgradeAudits[0]?.['events'] as unknown[]).length > 0, true);
    assert.equal((afterUpgrade['summary'] as Record<string, unknown>)['audits'], 1);
    assert.equal((afterUpgrade['summary'] as Record<string, unknown>)['failedAudits'], 0);
    assert.deepEqual(upgradeDetail['audits'], upgradeAudits);

    const auditTimestamp = upgradeAudits[0]?.['timestamp'];
    assert.equal(typeof auditTimestamp, 'number');
    const auditAt = resultsOf(
      await call(
        ts.base,
        'GET',
        `/workbench/extensions/audits?slotId=ai&since=${auditTimestamp as number}&until=${auditTimestamp as number}`,
      ),
    );
    assert.equal(recordsOf(auditAt['audits']).length, 1);
    const auditAfter = resultsOf(
      await call(
        ts.base,
        'GET',
        `/workbench/extensions/audits?slotId=ai&since=${(auditTimestamp as number) + 1}`,
      ),
    );
    assert.deepEqual(auditAfter['audits'], []);
    const eventsBeforeAudit = resultsOf(
      await call(ts.base, 'GET', `/workbench/extensions/events?until=${auditTimestamp as number}`),
    );
    assert.equal(recordsOf(eventsBeforeAudit['events']).length >= 1, true);
    const overviewAfterAudit = resultsOf(
      await call(ts.base, 'GET', `/workbench/extensions?since=${(auditTimestamp as number) + 1}`),
    );
    assert.equal(overviewAfterAudit['available'], true);
    assert.deepEqual(overviewAfterAudit['events'], []);
    assert.deepEqual(overviewAfterAudit['approvals'], []);
    assert.deepEqual(overviewAfterAudit['audits'], []);
    assert.equal(recordsOf(overviewAfterAudit['slots']).length, 7);

    const aiAudits = resultsOf(
      await call(ts.base, 'GET', '/workbench/extensions/audits?slotId=ai&limit=1'),
    );
    assert.equal(aiAudits['available'], true);
    assert.equal(recordsOf(aiAudits['audits']).length, 1);
    assert.equal(recordsOf(aiAudits['audits'])[0]?.['action'], 'upgrade');
    const otherAudits = resultsOf(
      await call(ts.base, 'GET', '/workbench/extensions/audits?slotId=workbench'),
    );
    assert.equal(otherAudits['available'], true);
    assert.deepEqual(otherAudits['audits'], []);

    for (let step = 0; step < 3; step += 1) {
      const rollback = await call(ts.base, 'POST', '/control/extensions/ai/rollback');
      assert.equal(rollback.status, 200, rollback.text);
    }
    const latestPage = resultsOf(
      await call(ts.base, 'GET', '/workbench/extensions/audits?limit=2&slotId=ai'),
    );
    assert.deepEqual(
      recordsOf(latestPage['audits']).map((audit) => audit['seq']),
      [3, 4],
    );
    assert.deepEqual(latestPage['page'], {
      limit: 2,
      total: 4,
      before: null,
      after: null,
      hasOlder: true,
      hasNewer: false,
      olderCursor: 3,
      newerCursor: null,
    });
    const olderPage = resultsOf(
      await call(ts.base, 'GET', '/workbench/extensions/audits?limit=2&slotId=ai&before=3'),
    );
    assert.deepEqual(
      recordsOf(olderPage['audits']).map((audit) => audit['seq']),
      [1, 2],
    );
    assert.deepEqual(olderPage['page'], {
      limit: 2,
      total: 4,
      before: 3,
      after: null,
      hasOlder: false,
      hasNewer: true,
      olderCursor: null,
      newerCursor: 2,
    });
    const newerPage = resultsOf(
      await call(ts.base, 'GET', '/workbench/extensions/audits?limit=1&slotId=ai&after=2'),
    );
    assert.deepEqual(
      recordsOf(newerPage['audits']).map((audit) => audit['seq']),
      [3],
    );
    assert.deepEqual(newerPage['page'], {
      limit: 1,
      total: 4,
      before: null,
      after: 2,
      hasOlder: true,
      hasNewer: true,
      olderCursor: 3,
      newerCursor: 3,
    });
    const boundedPage = resultsOf(
      await call(
        ts.base,
        'GET',
        '/workbench/extensions/audits?limit=2&slotId=ai&after=1&before=4',
      ),
    );
    assert.deepEqual(
      recordsOf(boundedPage['audits']).map((audit) => audit['seq']),
      [2, 3],
    );
    assert.deepEqual(boundedPage['page'], {
      limit: 2,
      total: 4,
      before: 4,
      after: 1,
      hasOlder: true,
      hasNewer: true,
      olderCursor: 2,
      newerCursor: 3,
    });
    const emptyPage = resultsOf(
      await call(ts.base, 'GET', '/workbench/extensions/audits?slotId=ai&before=1'),
    );
    assert.deepEqual(emptyPage['audits'], []);
    assert.deepEqual(emptyPage['page'], {
      limit: 50,
      total: 4,
      before: 1,
      after: null,
      hasOlder: false,
      hasNewer: false,
      olderCursor: null,
      newerCursor: null,
    });
    const unknownSlot = resultsOf(
      await call(ts.base, 'GET', '/workbench/extensions/audits?slotId=unknown&limit=1'),
    );
    assert.equal(unknownSlot['available'], true);
    assert.deepEqual(unknownSlot['audits'], []);
    assert.equal((unknownSlot['page'] as Record<string, unknown>)['total'], 0);
    assertProblem(
      await call(ts.base, 'GET', '/workbench/extensions/audits?before=0'),
      422,
      'E_VIEW_BAD_INPUT',
    );
    assertProblem(
      await call(ts.base, 'GET', '/workbench/extensions/audits?after=-1'),
      422,
      'E_VIEW_BAD_INPUT',
    );
    assertProblem(
      await call(ts.base, 'GET', '/workbench/extensions/audits?after=2&before=2'),
      422,
      'E_VIEW_BAD_INPUT',
    );
    assertProblem(
      await call(ts.base, 'GET', '/workbench/extensions/audits?limit=0'),
      422,
      'E_VIEW_BAD_INPUT',
    );
    assertProblem(
      await call(ts.base, 'GET', '/workbench/extensions/audits?slotId='),
      422,
      'E_VIEW_BAD_INPUT',
    );
    assertProblem(
      await call(ts.base, 'GET', '/workbench/extensions/audits?extra=1'),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'GET', '/workbench/extensions?since=abc'),
      422,
      'E_VIEW_BAD_INPUT',
    );
    assertProblem(
      await call(ts.base, 'GET', '/workbench/extensions?since=20&until=10'),
      422,
      'E_VIEW_BAD_INPUT',
    );
    assertProblem(
      await call(ts.base, 'GET', '/workbench/extensions/events?until=9007199254740992'),
      422,
      'E_VIEW_BAD_INPUT',
    );

    const limited = await overview(ts.base, '?limit=2');
    assert.equal(recordsOf(limited['events']).length, 2);
    assertProblem(
      await call(ts.base, 'GET', '/workbench/extensions?limit=201'),
      422,
      'E_VIEW_BAD_INPUT',
    );
    assertProblem(
      await call(ts.base, 'GET', '/workbench/extensions/approvals?state=cancelled'),
      422,
      'E_VIEW_BAD_INPUT',
    );
    assertProblem(
      await call(ts.base, 'GET', '/workbench/extensions/events?limit=0'),
      422,
      'E_VIEW_BAD_INPUT',
    );
    assertProblem(
      await call(ts.base, 'GET', '/workbench/extensions/slots/gadget'),
      404,
      'E_NOT_FOUND',
    );
  } finally {
    await ts.close();
    await registry.close();
  }
});

test('workbench extension observation shows pending approvals and reflects approval replay', async () => {
  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  let decision: 'pending' | 'allow' = 'pending';
  const gate: ExtensionLifecycleGate = {
    authorize: () =>
      decision === 'pending' ? { decision: 'pending', reason: 'change ticket CH-1' } : { decision: 'allow' },
  };
  const ts = await startServer({
    extensionLifecycle: {
      nodeId: 'node-approval',
      registries: [{ url: registry.url }],
      approvals: { gate },
    },
  });
  try {
    const pending = await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/install', {
      version: '1.0.0',
    });
    assert.equal(pending.status, 202, pending.text);
    const approval = resultsOf(pending, 202)['approval'] as Record<string, unknown>;
    assert.equal(approval['state'], 'pending');
    assert.equal(registry.requests.length, 0);

    const pendingList = resultsOf(
      await call(ts.base, 'GET', '/workbench/extensions/approvals?state=pending&limit=5'),
    );
    assert.equal(pendingList['available'], true);
    const pendingRecords = recordsOf(pendingList['approvals']);
    assert.equal(pendingRecords.length, 1);
    assert.equal(pendingRecords[0]?.['id'], approval['id']);
    assert.equal(pendingRecords[0]?.['slotId'], 'ai');
    assert.equal(pendingRecords[0]?.['action'], 'install');
    assert.equal(pendingRecords[0]?.['version'], '1.0.0');
    assert.equal(pendingRecords[0]?.['state'], 'pending');
    assert.equal(pendingRecords[0]?.['requestReason'], 'change ticket CH-1');
    assert.equal(pendingRecords[0]?.['decidedAt'], null);
    assert.equal(pendingRecords[0]?.['details'], undefined);

    const beforeApprove = await overview(ts.base);
    const beforeSummary = beforeApprove['summary'] as Record<string, unknown>;
    assert.equal(beforeSummary['pendingApprovals'], 1);
    assert.equal(beforeSummary['approvals'], 1);
    assert.equal(slotOf(beforeApprove, 'ai')['state'], 'absent');
    const slotPending = resultsOf(await call(ts.base, 'GET', '/workbench/extensions/slots/ai'));
    assert.equal(recordsOf(slotPending['approvals']).length, 1);
    assert.equal((slotPending['slot'] as Record<string, unknown>)['state'], 'absent');

    decision = 'allow';
    const approved = await call(
      ts.base,
      'POST',
      `/control/extensions/lifecycle/approvals/${String(approval['id'])}/approve`,
      { decidedBy: 'operator', reason: 'approved in change review' },
    );
    assert.equal(approved.status, 200, approved.text);
    assert.equal(registry.requests.length > 0, true);

    const afterApprove = await overview(ts.base);
    const afterSummary = afterApprove['summary'] as Record<string, unknown>;
    assert.equal(afterSummary['pendingApprovals'], 0);
    assert.equal(afterSummary['approvals'], 1);
    assert.equal(slotOf(afterApprove, 'ai')['state'], 'installed');
    const approvedRecord = recordsOf(afterApprove['approvals'])[0];
    assert.equal(approvedRecord?.['state'], 'approved');
    assert.equal(approvedRecord?.['decidedBy'], 'operator');
    assert.equal(approvedRecord?.['reason'], 'approved in change review');
    assert.equal(typeof approvedRecord?.['executedAt'], 'number');

    const approvedOnly = resultsOf(
      await call(ts.base, 'GET', '/workbench/extensions/approvals?state=approved'),
    );
    assert.equal(recordsOf(approvedOnly['approvals']).length, 1);
    const failedOnly = resultsOf(
      await call(ts.base, 'GET', '/workbench/extensions/approvals?state=failed'),
    );
    assert.deepEqual(failedOnly['approvals'], []);
  } finally {
    await ts.close();
    await registry.close();
  }
});

interface SseFrame {
  readonly id: string | null;
  readonly event: string;
  readonly data: string;
}

function parseSseFrame(raw: string): SseFrame {
  let id: string | null = null;
  let event = 'message';
  let data = '';
  for (const line of raw.split('\n')) {
    if (line.startsWith('id: ')) id = line.slice(4);
    else if (line.startsWith('event: ')) event = line.slice(7);
    else if (line.startsWith('data: ')) data += line.slice(6);
  }
  return { id, event, data };
}

async function collectSse(
  response: Response,
  afterFirst?: () => Promise<void>,
): Promise<SseFrame[]> {
  if (response.status !== 200) {
    throw new Error(`stream answered ${response.status}: ${await response.text()}`);
  }
  assert.ok(response.body !== null);
  assert.ok((response.headers.get('content-type') ?? '').startsWith('text/event-stream'));
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const frames: SseFrame[] = [];
  let buffer = '';
  let triggered = afterFirst === undefined;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let index = buffer.indexOf('\n\n');
    while (index >= 0) {
      const raw = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      if (raw.length > 0) frames.push(parseSseFrame(raw));
      if (!triggered && frames.length === 1) {
        triggered = true;
        await afterFirst!();
      }
      index = buffer.indexOf('\n\n');
    }
  }
  return frames;
}

test('workbench extension approval routes approve and reject pending actions on the real surface', async () => {
  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  let decision: 'pending' | 'allow' = 'pending';
  const gate: ExtensionLifecycleGate = {
    authorize: () => ({ decision }),
  };
  const ts = await startServer({
    extensionLifecycle: {
      nodeId: 'node-wb-control',
      registries: [{ url: registry.url }],
      approvals: { gate },
    },
  });
  try {
    const pending = await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/install', {
      version: '1.0.0',
    });
    assert.equal(pending.status, 202, pending.text);
    const approvalId = String(
      (resultsOf(pending, 202)['approval'] as Record<string, unknown>)['id'],
    );
    assert.equal(registry.requests.length, 0);

    const approved = await call(
      ts.base,
      'POST',
      `/workbench/extensions/approvals/${encodeURIComponent(approvalId)}/approve`,
      { decidedBy: 'workbench-operator', reason: 'reviewed change CH-7' },
    );
    const approvedResults = resultsOf(approved);
    const approval = approvedResults['approval'] as Record<string, unknown>;
    assert.equal(approval['state'], 'approved');
    assert.equal(approval['decidedBy'], 'workbench-operator');
    assert.equal(approval['reason'], 'reviewed change CH-7');
    assert.equal(typeof approval['executedAt'], 'number');
    assert.equal((approvedResults['snapshot'] as Record<string, unknown>)['state'], 'installed');
    assert.equal(registry.requests.length > 0, true);
    assert.equal(typeof approved.json?.['applied'], 'number');

    assertProblem(
      await call(
        ts.base,
        'POST',
        `/workbench/extensions/approvals/${encodeURIComponent(approvalId)}/approve`,
        { decidedBy: 'workbench-operator' },
      ),
      409,
      'E_EXTENSION_APPROVAL_STATE',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/extensions/approvals/unknown/approve', {}),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(
        ts.base,
        'POST',
        `/workbench/extensions/approvals/${encodeURIComponent(approvalId)}/approve`,
        { extra: true },
      ),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(
        ts.base,
        'POST',
        `/workbench/extensions/approvals/${encodeURIComponent(approvalId)}/approve?force=true`,
        {},
      ),
      400,
      'E_VALIDATION_FAILED',
    );

    const pendingLoad = await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/load', {
      version: '1.0.0',
    });
    assert.equal(pendingLoad.status, 202, pendingLoad.text);
    const loadApprovalId = String(
      (resultsOf(pendingLoad, 202)['approval'] as Record<string, unknown>)['id'],
    );
    const rejected = await call(
      ts.base,
      'POST',
      `/workbench/extensions/approvals/${encodeURIComponent(loadApprovalId)}/reject`,
      { reason: 'not this window' },
    );
    const rejectedRecord = resultsOf(rejected)['approval'] as Record<string, unknown>;
    assert.equal(rejectedRecord['state'], 'rejected');
    assert.equal(rejectedRecord['reason'], 'not this window');
    // Without governance settings the authenticated principal is recorded as the decider.
    assert.equal(rejectedRecord['decidedBy'], 'root@platform');

    const slot = resultsOf(await call(ts.base, 'GET', '/workbench/extensions/slots/ai'));
    assert.equal((slot['slot'] as Record<string, unknown>)['state'], 'installed');
    const pendingList = resultsOf(
      await call(ts.base, 'GET', '/workbench/extensions/approvals?state=pending'),
    );
    assert.deepEqual(pendingList['approvals'], []);
    const rejectedList = resultsOf(
      await call(ts.base, 'GET', '/workbench/extensions/approvals?state=rejected'),
    );
    assert.equal(recordsOf(rejectedList['approvals']).length, 1);

    const unconfigured = await startServer();
    try {
      assertProblem(
        await call(unconfigured.base, 'POST', '/workbench/extensions/approvals/any/approve', {}),
        503,
        'E_EXTENSION_LIFECYCLE_UNAVAILABLE',
      );
      assertProblem(
        await call(unconfigured.base, 'POST', '/workbench/extensions/approvals/any/reject', {}),
        503,
        'E_EXTENSION_LIFECYCLE_UNAVAILABLE',
      );
    } finally {
      await unconfigured.close();
    }
  } finally {
    await ts.close();
    await registry.close();
  }
});

test('workbench extension lifecycle routes run real actions and pending approvals through the gate', async () => {
  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  registry.publish('mqs', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  registry.publish('mqs', '2.0.0', { 'index.js': extensionSource('2.0.0') });
  let decision: 'allow' | 'pending' = 'pending';
  const gate: ExtensionLifecycleGate = {
    authorize: () => ({ decision }),
  };
  const ts = await startServer({
    extensionLifecycle: {
      nodeId: 'node-wb-actions',
      registries: [{ url: registry.url }],
      approvals: { gate },
    },
  });
  try {
    const pendingInstall = await call(ts.base, 'POST', '/workbench/extensions/slots/ai/install', {
      version: '1.0.0',
    });
    const pendingApproval = resultsOf(pendingInstall, 202)['approval'] as Record<string, unknown>;
    assert.equal(pendingApproval['state'], 'pending');
    assert.equal(pendingApproval['action'], 'install');
    assert.equal(pendingApproval['slotId'], 'ai');
    assert.equal(pendingApproval['requestedBy'], 'root@platform');
    assert.equal(registry.requests.length, 0);

    const pendingList = resultsOf(
      await call(ts.base, 'GET', '/workbench/extensions/approvals?state=pending'),
    );
    const pendingRecords = recordsOf(pendingList['approvals']);
    assert.equal(pendingRecords.length, 1);
    assert.equal(pendingRecords[0]?.['requestedBy'], 'root@platform');

    decision = 'allow';
    const approved = resultsOf(
      await call(
        ts.base,
        'POST',
        `/workbench/extensions/approvals/${String(pendingApproval['id'])}/approve`,
        { decidedBy: 'workbench-operator', reason: 'reviewed change CH-9' },
      ),
    );
    assert.equal((approved['approval'] as Record<string, unknown>)['state'], 'approved');
    assert.equal((approved['snapshot'] as Record<string, unknown>)['state'], 'installed');
    assert.equal(registry.requests.length > 0, true);

    assert.equal(
      (resultsOf(await call(ts.base, 'POST', '/workbench/extensions/slots/ai/load', { version: '1.0.0' }))['snapshot'] as Record<string, unknown>)['state'],
      'loaded',
    );
    assert.equal(
      (resultsOf(await call(ts.base, 'POST', '/workbench/extensions/slots/ai/start', { version: '1.0.0' }))['snapshot'] as Record<string, unknown>)['state'],
      'active',
    );
    assert.equal(
      (resultsOf(await call(ts.base, 'POST', '/workbench/extensions/slots/ai/restart', {}))['snapshot'] as Record<string, unknown>)['state'],
      'active',
    );
    assert.equal(
      (resultsOf(await call(ts.base, 'POST', '/workbench/extensions/slots/ai/stop', { version: '1.0.0' }))['snapshot'] as Record<string, unknown>)['state'],
      'loaded',
    );
    assert.equal(
      (resultsOf(await call(ts.base, 'POST', '/workbench/extensions/slots/ai/unload', { version: '1.0.0' }))['snapshot'] as Record<string, unknown>)['state'],
      'installed',
    );
    assert.equal(
      (resultsOf(await call(ts.base, 'POST', '/workbench/extensions/slots/ai/uninstall', { version: '1.0.0' }))['snapshot'] as Record<string, unknown>)['state'],
      'absent',
    );

    assert.equal(
      (resultsOf(await call(ts.base, 'POST', '/workbench/extensions/slots/mqs/install', { version: '1.0.0' }))['snapshot'] as Record<string, unknown>)['state'],
      'installed',
    );
    assert.equal(
      (resultsOf(await call(ts.base, 'POST', '/workbench/extensions/slots/mqs/start', { version: '1.0.0' }))['snapshot'] as Record<string, unknown>)['state'],
      'active',
    );
    decision = 'pending';
    const pendingRollout = resultsOf(
      await call(ts.base, 'POST', '/workbench/extensions/slots/mqs/rolling-update', {
        version: '2.0.0',
        nodes: ['node-wb-actions'],
      }),
      202,
    )['approval'] as Record<string, unknown>;
    assert.equal(pendingRollout['state'], 'pending');
    assert.equal(pendingRollout['action'], 'rollingUpdate');
    assert.equal(pendingRollout['version'], '2.0.0');
    decision = 'allow';
    const rejectedRollout = resultsOf(
      await call(
        ts.base,
        'POST',
        `/workbench/extensions/approvals/${String(pendingRollout['id'])}/reject`,
        { reason: 'deferred to next window' },
      ),
    )['approval'] as Record<string, unknown>;
    assert.equal(rejectedRollout['state'], 'rejected');
    const rollout = resultsOf(
      await call(ts.base, 'POST', '/workbench/extensions/slots/mqs/rolling-update', {
        version: '2.0.0',
        nodes: ['node-wb-actions'],
      }),
    )['rollout'] as Record<string, unknown>;
    assert.equal(rollout['promoted'], true);
    assert.equal((rollout['snapshot'] as Record<string, unknown>)['activeVersion'], '2.0.0');

    assertProblem(
      await call(ts.base, 'POST', '/workbench/extensions/slots/mqs/load', {}),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/extensions/slots/mqs/load?force=true', { version: '1.0.0' }),
      400,
      'E_VALIDATION_FAILED',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/extensions/slots/gadget/load', { version: '1.0.0' }),
      404,
      'E_NOT_FOUND',
    );
    assertProblem(
      await call(ts.base, 'POST', '/workbench/extensions/slots/mqs/bogus', { version: '1.0.0' }),
      404,
      'E_NOT_FOUND',
    );

    const unconfigured = await startServer();
    try {
      assertProblem(
        await call(unconfigured.base, 'POST', '/workbench/extensions/slots/ai/install', { version: '1.0.0' }),
        503,
        'E_EXTENSION_LIFECYCLE_UNAVAILABLE',
      );
    } finally {
      await unconfigured.close();
    }
  } finally {
    await ts.close();
    await registry.close();
  }
});

test('workbench extension stream emits snapshots on real lifecycle changes and closes on max events', async () => {
  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const ts = await startServer({
    extensionLifecycle: {
      nodeId: 'node-wb-stream',
      registries: [{ url: registry.url }],
    },
  });
  try {
    const response = await fetch(
      `${ts.base}/workbench/extensions/stream?intervalMs=50&timeoutMs=5000&maxEvents=2&limit=3&delta=false`,
    );
    const frames = await collectSse(response, async () => {
      const installed = await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/install', {
        version: '1.0.0',
      });
      assert.equal(installed.status, 200, installed.text);
    });
    assert.equal(frames.length, 3);
    assert.equal(frames[0]?.event, 'snapshot');
    const first = JSON.parse(frames[0]!.data) as {
      digest: string;
      overview: Record<string, unknown>;
    };
    assert.equal(frames[0]?.id, first.digest);
    assert.match(first.digest, /^[0-9a-f]{64}$/);
    assert.equal(first.overview['available'], true);
    assert.equal(
      recordsOf(first.overview['slots']).every((slot) => slot['state'] === 'absent'),
      true,
    );
    assert.equal(frames[1]?.event, 'snapshot');
    const second = JSON.parse(frames[1]!.data) as {
      digest: string;
      overview: Record<string, unknown>;
    };
    assert.equal(frames[1]?.id, second.digest);
    assert.notEqual(second.digest, first.digest);
    assert.equal(slotOf(second.overview, 'ai')['state'], 'installed');
    assert.equal(slotOf(second.overview, 'ai')['version'], '1.0.0');
    const secondEvents = recordsOf(second.overview['events']).map((event) => event['type']);
    assert.equal(secondEvents.includes('installed'), true);
    assert.equal(secondEvents.length <= 3, true);
    assert.equal(frames[2]?.event, 'closed');
    assert.equal(frames[2]?.id, null);
    assert.deepEqual(JSON.parse(frames[2]!.data), { reason: 'max_events' });

    assertProblem(
      await call(ts.base, 'GET', '/workbench/extensions/stream?intervalMs=10'),
      422,
      'E_VIEW_BAD_INPUT',
    );
    assertProblem(
      await call(ts.base, 'GET', '/workbench/extensions/stream?follow=true'),
      400,
      'E_VALIDATION_FAILED',
    );
  } finally {
    await ts.close();
    await registry.close();
  }

  const unconfigured = await startServer();
  try {
    const response = await fetch(
      `${unconfigured.base}/workbench/extensions/stream?maxEvents=1&timeoutMs=1000`,
    );
    const frames = await collectSse(response);
    assert.equal(frames.length, 2);
    const snapshot = JSON.parse(frames[0]!.data) as { digest: string; overview: Record<string, unknown> };
    assert.equal(frames[0]?.id, snapshot.digest);
    assert.equal(snapshot.overview['available'], false);
    assert.deepEqual(snapshot.overview['slots'], []);
    assert.deepEqual(JSON.parse(frames[1]!.data), { reason: 'max_events' });
  } finally {
    await unconfigured.close();
  }
});

test('workbench extension stream rejects invalid resume markers and falls back to snapshots', async () => {
  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const ts = await startServer({
    extensionLifecycle: {
      nodeId: 'node-wb-resume',
      registries: [{ url: registry.url }],
    },
  });
  try {
    const invalid = await call(
      ts.base,
      'GET',
      '/workbench/extensions/stream?delta=true',
      undefined,
      { 'last-event-id': 'not-a-digest' },
    );
    assertProblem(invalid, 409, 'E_RESUME_UNAVAILABLE');
    assert.match(String(invalid.json?.['detail']), /resume marker/);
    const context = invalid.json?.['context'] as Record<string, unknown>;
    assert.equal(context['lastEventId'], 'not-a-digest');

    const stale = '0'.repeat(64);
    const response = await fetch(
      `${ts.base}/workbench/extensions/stream?intervalMs=50&timeoutMs=2000&maxEvents=1&delta=true`,
      { headers: { 'last-event-id': stale } },
    );
    const frames = await collectSse(response);
    assert.equal(frames.length, 2);
    assert.equal(frames[0]?.event, 'snapshot');
    const snapshot = JSON.parse(frames[0]!.data) as {
      digest: string;
      overview: Record<string, unknown>;
    };
    assert.match(snapshot.digest, /^[0-9a-f]{64}$/);
    assert.notEqual(snapshot.digest, stale);
    assert.equal(frames[0]?.id, snapshot.digest);
    assert.equal(snapshot.overview['available'], true);
    assert.equal(slotOf(snapshot.overview, 'ai')['state'], 'absent');
    assert.equal(frames[1]?.event, 'closed');
    assert.equal(frames[1]?.id, null);
    assert.deepEqual(JSON.parse(frames[1]!.data), { reason: 'max_events' });

    assertProblem(
      await call(ts.base, 'GET', '/workbench/extensions/stream?delta=maybe'),
      422,
      'E_VIEW_BAD_INPUT',
    );
  } finally {
    await ts.close();
    await registry.close();
  }
});

test('workbench extension stream resumes by digest and emits field deltas', async () => {
  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const ts = await startServer({
    extensionLifecycle: {
      nodeId: 'node-wb-delta',
      registries: [{ url: registry.url }],
    },
  });
  try {
    const baselineResponse = await fetch(
      `${ts.base}/workbench/extensions/stream?maxEvents=1&timeoutMs=2000`,
    );
    const baselineFrames = await collectSse(baselineResponse);
    assert.equal(baselineFrames.length, 2);
    const baseline = JSON.parse(baselineFrames[0]!.data) as {
      digest: string;
      overview: Record<string, unknown>;
    };
    assert.equal(baselineFrames[0]?.id, baseline.digest);
    assert.equal(baselineFrames[1]?.event, 'closed');

    const resumedResponse = await fetch(
      `${ts.base}/workbench/extensions/stream?intervalMs=50&timeoutMs=3000&maxEvents=1&delta=true`,
      { headers: { 'last-event-id': baseline.digest } },
    );
    const install = await call(
      ts.base,
      'POST',
      '/control/extensions/lifecycle/ai/install',
      { version: '1.0.0' },
    );
    assert.equal(install.status, 200, install.text);
    const frames = await collectSse(resumedResponse);
    assert.equal(frames.length, 2);
    assert.equal(frames[0]?.event, 'delta');
    const delta = JSON.parse(frames[0]!.data) as {
      from: string;
      digest: string;
      changed: string[];
      patch: Record<string, unknown>;
    };
    assert.equal(frames[0]?.id, delta.digest);
    assert.equal(delta.from, baseline.digest);
    assert.notEqual(delta.digest, baseline.digest);
    assert.match(delta.digest, /^[0-9a-f]{64}$/);
    assert.deepEqual(delta.changed, ['summary', 'slots', 'events']);
    assert.deepEqual(Object.keys(delta.patch), ['summary', 'slots', 'events']);
    assert.equal(delta.patch['available'], undefined);
    assert.equal(slotOf(delta.patch, 'ai')['state'], 'installed');
    assert.equal(slotOf(delta.patch, 'ai')['version'], '1.0.0');
    assert.equal(
      (delta.patch['summary'] as Record<string, unknown>)['available'],
      true,
    );
    const merged = { ...baseline.overview, ...delta.patch };
    const currentResponse = await fetch(
      `${ts.base}/workbench/extensions/stream?maxEvents=1&timeoutMs=2000`,
    );
    const currentFrames = await collectSse(currentResponse);
    const current = JSON.parse(currentFrames[0]!.data) as {
      digest: string;
      overview: Record<string, unknown>;
    };
    assert.equal(current.digest, delta.digest);
    assert.deepEqual(current.overview, merged);
    assert.equal(currentFrames[0]?.id, delta.digest);
    assert.equal(frames[1]?.event, 'closed');
    assert.equal(frames[1]?.id, null);
    assert.deepEqual(JSON.parse(frames[1]!.data), { reason: 'max_events' });
  } finally {
    await ts.close();
    await registry.close();
  }
});

test('workbench extension stream emits heartbeat comments over real HTTP', async () => {
  const ts = await startServer();
  try {
    const response = await fetch(
      `${ts.base}/workbench/extensions/stream?intervalMs=1000&timeoutMs=360&maxEvents=5&heartbeatMs=80`,
    );
    assert.equal(response.headers.get('x-accel-buffering'), 'no');
    const frames = await collectSse(response);
    assert.equal(frames[0]?.event, 'snapshot');
    const heartbeats = frames.filter((frame) => frame.event === 'message' && frame.data === '');
    assert.ok(heartbeats.length >= 2, `heartbeats: ${heartbeats.length}`);
    assert.equal(heartbeats.every((frame) => frame.id === null), true);
    assert.equal(frames.filter((frame) => frame.event === 'snapshot').length, 1);
    const closed = frames[frames.length - 1]!;
    assert.equal(closed.event, 'closed');
    assert.deepEqual(JSON.parse(closed.data), { reason: 'timeout' });
  } finally {
    await ts.close();
  }
});

test('workbench extension stream replays retained deltas after reconnect over real HTTP', async () => {
  const registry = await startRegistry();
  registry.publish('ai', '1.0.0', { 'index.js': extensionSource('1.0.0') });
  const ts = await startServer({
    extensionLifecycle: {
      nodeId: 'node-wb-replay',
      registries: [{ url: registry.url }],
    },
  });
  try {
    const baselineFrames = await collectSse(
      await fetch(`${ts.base}/workbench/extensions/stream?maxEvents=1&timeoutMs=2000`),
    );
    const baseline = JSON.parse(baselineFrames[0]!.data) as {
      digest: string;
      overview: Record<string, unknown>;
    };
    const installed = await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/install', {
      version: '1.0.0',
    });
    assert.equal(installed.status, 200, installed.text);
    const loaded = await call(ts.base, 'POST', '/control/extensions/lifecycle/ai/load', {
      version: '1.0.0',
    });
    assert.equal(loaded.status, 200, loaded.text);

    const replayResponse = await fetch(
      `${ts.base}/workbench/extensions/stream?intervalMs=500&timeoutMs=3000&maxEvents=1&delta=true`,
      { headers: { 'last-event-id': baseline.digest } },
    );
    const replayFrames = await collectSse(replayResponse);
    assert.equal(replayFrames.length, 2);
    assert.equal(replayFrames[0]?.event, 'delta');
    const delta = JSON.parse(replayFrames[0]!.data) as {
      from: string;
      digest: string;
      changed: string[];
      patch: Record<string, unknown>;
    };
    assert.equal(delta.from, baseline.digest);
    assert.notEqual(delta.digest, baseline.digest);
    assert.equal(replayFrames[0]?.id, delta.digest);
    assert.deepEqual(delta.changed, ['summary', 'slots', 'events']);
    assert.equal(slotOf(delta.patch, 'ai')['state'], 'loaded');

    const currentFrames = await collectSse(
      await fetch(`${ts.base}/workbench/extensions/stream?maxEvents=1&timeoutMs=2000`),
    );
    const current = JSON.parse(currentFrames[0]!.data) as {
      digest: string;
      overview: Record<string, unknown>;
    };
    assert.equal(current.digest, delta.digest);
    assert.deepEqual({ ...baseline.overview, ...delta.patch }, current.overview);
    assert.equal(replayFrames[1]?.event, 'closed');
    assert.deepEqual(JSON.parse(replayFrames[1]!.data), { reason: 'max_events' });
  } finally {
    await ts.close();
    await registry.close();
  }
});

test('workbench extension observation projects named alarm subscribers, leases and quota usage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'novadb-wb-subs-'));
  const journalPath = join(dir, EXTENSION_APPROVAL_ALARM_JOURNAL_FILE);
  const seed = new ExtensionApprovalAlarmStream({ journalFile: journalPath });
  seed.publish({ type: 'alarm.enqueued', approvalId: 'a1', kind: 'near-due', deadlineAt: 5_000 });
  seed.publish({ type: 'alarm.delivered', approvalId: 'a1', kind: 'near-due', deadlineAt: 5_000 });
  seed.dispose();
  const config = parseUserConfig({
    dataDir: dir,
    listen: { host: '127.0.0.1', port: 0 },
    storage: { fsync: false },
  });
  const server = createNovaServer(config, {
    extensionLifecycle: {
      nodeId: 'node-subscribers',
      rootDirectory: join(dir, 'root'),
      registries: [{ url: 'http://127.0.0.1:9' }],
    },
  });
  const listening = await server.listen();
  const base = `http://${listening.host}:${listening.port}`;
  const prefix = '/control/extensions/lifecycle/approvals/alarms';
  try {
    const declared = await call(base, 'PUT', `${prefix}/subscribers/tenant-a/dash`, {
      types: ['alarm.enqueued'],
      cursor: 0,
    });
    assert.equal(declared.status, 200, declared.text);
    const claimed = await call(base, 'POST', `${prefix}/subscribers/tenant-a/dash/lease`, {
      owner: 'worker-1',
      ttlMs: 60_000,
    });
    assert.equal(claimed.status, 200, claimed.text);
    const read = await call(base, 'GET', `${prefix}/subscribers/tenant-a/dash/events?limit=1`);
    assert.equal(read.status, 200, read.text);

    const results = await overview(base);
    const subscribers = recordsOf(results['alarmSubscribers']);
    assert.equal(subscribers.length, 1);
    const subscriber = subscribers[0]!;
    assert.equal(subscriber['tenant'], 'tenant-a');
    assert.equal(subscriber['name'], 'dash');
    assert.equal(subscriber['cursor'], 0);
    assert.deepEqual(subscriber['types'], ['alarm.enqueued']);
    assert.equal(typeof subscriber['createdAt'], 'number');
    assert.equal(typeof subscriber['updatedAt'], 'number');
    assert.equal(subscriber['leaseEpoch'], 1);
    const lease = subscriber['lease'] as Record<string, unknown>;
    assert.equal(lease['owner'], 'worker-1');
    assert.equal(typeof lease['expiresAt'], 'number');

    const quotas = recordsOf(results['alarmSubscriberQuotas']);
    assert.equal(quotas.length, 1);
    const quota = quotas[0]!;
    assert.equal(quota['tenant'], 'tenant-a');
    assert.equal(quota['subscribers'], 32);
    assert.equal(quota['eventsPerMinute'], 600);
    assert.equal(quota['subscriberCount'], 1);
    assert.equal(quota['eventsUsed'], 1);
    assert.equal(typeof quota['windowResetAt'], 'number');

    const summary = results['summary'] as Record<string, unknown>;
    assert.equal(summary['alarmSubscribers'], 1);
    assert.equal(summary['leasedAlarmSubscribers'], 1);
    assert.equal(summary['alarmSubscriberTenants'], 1);

    // A release clears the stored lease while keeping the subscriber and its quota row.
    const released = await call(
      base,
      'DELETE',
      `${prefix}/subscribers/tenant-a/dash/lease?owner=worker-1`,
    );
    assert.equal(released.status, 200, released.text);
    const afterRelease = await overview(base);
    const releasedSubscriber = recordsOf(afterRelease['alarmSubscribers'])[0]!;
    assert.equal(releasedSubscriber['lease'], null);
    assert.equal(releasedSubscriber['leaseEpoch'], 2);
    assert.equal((afterRelease['summary'] as Record<string, unknown>)['leasedAlarmSubscribers'], 0);

    // Limit bounds both projected lists while the summary always counts the full observation.
    const second = await call(base, 'PUT', `${prefix}/subscribers/tenant-b/audit`, { cursor: 0 });
    assert.equal(second.status, 200, second.text);
    const limited = await overview(base, '?limit=1');
    assert.equal(recordsOf(limited['alarmSubscribers']).length, 1);
    assert.equal(recordsOf(limited['alarmSubscriberQuotas']).length, 1);
    assert.equal((limited['summary'] as Record<string, unknown>)['alarmSubscribers'], 2);
    assert.equal((limited['summary'] as Record<string, unknown>)['alarmSubscriberTenants'], 2);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventType } from '@ag-ui/core';
import { EventEncoder } from '@ag-ui/encoder';
import type { AgUiEvent, JsonValue, LinkError, WorkbenchAuditEntry } from '@agentix-e/novadb-specs';
import { NovaError } from '../src/errors.ts';
import {
  AguiStream,
  formatSseFrame,
  formatTranscriptText,
  parseSseFrames,
  summarizeAgUiEvent,
} from '@agentix-e/novadb-extension-workbench';
import { AGUI_CORE_EVENTS } from '@agentix-e/novadb-extension-workbench';
import {
  AUDIT_GENESIS,
  WorkbenchAuditLog,
  canonicalJson,
  digestResult,
  replayAudit,
  verifyAuditChain,
} from '@agentix-e/novadb-extension-workbench';
import { LinkBus } from '@agentix-e/novadb-extension-workbench';
import {
  TRANSPORTS,
  classifyEvent,
  filterEvents,
  negotiateTransport,
  resumeFrom,
  transportCatalog,
} from '@agentix-e/novadb-extension-workbench';

function captureError(fn: () => unknown): NovaError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof NovaError, `expected NovaError, got ${String(error)}`);
    return error;
  }
  throw new Error('expected function to throw');
}

function assertCode(fn: () => unknown, code: string, status?: number): NovaError {
  const error = captureError(fn);
  assert.equal(error.code, code);
  if (status !== undefined) assert.equal(error.status, status);
  return error;
}

test('link bus declares typed channels and validates publish values without coercion', () => {
  const defaults = new LinkBus();
  assert.deepEqual(defaults.snapshot(), { epoch: 0, seq: 0, channels: [] });
  assertCode(() => new LinkBus({ maxHops: 0 }), 'E_LINK_BAD_INPUT');
  assertCode(() => new LinkBus({ maxHops: 65 }), 'E_LINK_BAD_INPUT');
  assertCode(() => new LinkBus({ maxHops: 1.5 }), 'E_LINK_BAD_INPUT');
  assertCode(() => new LinkBus({ epoch: -1 }), 'E_LINK_BAD_INPUT');
  assertCode(() => new LinkBus({ epoch: 2.5 }), 'E_LINK_BAD_INPUT');

  const bus = new LinkBus({
    channels: [
      { channel: 'selection.class', type: 'id' },
      { channel: 'filter.region', type: 'filter' },
    ],
  });
  assert.equal(bus.epoch, 0);
  assert.equal(bus.seq, 0);
  assert.deepEqual(bus.declare('selection.class', 'id'), { channel: 'selection.class', type: 'id' });
  assertCode(() => bus.declare('Bad', 'id'), 'E_LINK_BAD_INPUT');
  assertCode(() => bus.declare('a.b', 'set'), 'E_LINK_BAD_INPUT');
  assertCode(() => bus.declare('selection.class', 'scalar'), 'E_LINK_CHANNEL_CONFLICT');
  assertCode(() => bus.subscribe('missing.channel', 'view-a', () => {}), 'E_LINK_UNKNOWN_CHANNEL');
  assertCode(() => bus.subscribe('selection.class', '', () => {}), 'E_LINK_BAD_INPUT');
  assertCode(() => bus.subscribe('selection.class', 'view-a', 'nope' as never), 'E_LINK_BAD_INPUT');

  const kinds = new LinkBus({
    channels: [
      { channel: 'ids.rows', type: 'ids' },
      { channel: 'filter.tags', type: 'filter' },
      { channel: 'scalar.flag', type: 'scalar' },
      { channel: 'id.only', type: 'id' },
    ],
  });
  assert.deepEqual(kinds.publish({ channel: 'ids.rows', value: ['b', 'a', 'b'], viewId: 'v' }).value, ['a', 'b']);
  const filtered = kinds.publish({ channel: 'filter.tags', value: { z: 1, a: 'x', m: true }, viewId: 'v' });
  assert.deepEqual(filtered.value, { a: 'x', m: true, z: 1 });
  assert.deepEqual(Object.keys(filtered.value as object), ['a', 'm', 'z']);
  assert.equal(kinds.publish({ channel: 'scalar.flag', value: 3.5, viewId: 'v' }).value, 3.5);
  assert.equal(kinds.publish({ channel: 'scalar.flag', value: 'yes', viewId: 'v' }).value, 'yes');
  assert.equal(kinds.publish({ channel: 'scalar.flag', value: false, viewId: 'v' }).value, false);
  assert.equal(kinds.publish({ channel: 'id.only', value: 'x', viewId: 'v' }).value, 'x');

  const mismatches: readonly [string, JsonValue][] = [
    ['ids.rows', 'nope'],
    ['ids.rows', ['a', 1]],
    ['ids.rows', ['ok', '']],
    ['filter.tags', null],
    ['filter.tags', { a: null }],
    ['filter.tags', { a: { b: 1 } }],
    ['filter.tags', { a: [1] }],
    ['scalar.flag', null],
    ['scalar.flag', {}],
    ['scalar.flag', Number.NaN],
    ['scalar.flag', [1]],
    ['id.only', ''],
    ['id.only', 5],
  ];
  for (const [channel, value] of mismatches) {
    assertCode(() => kinds.publish({ channel, value, viewId: 'v' }), 'E_LINK_TYPE_MISMATCH');
  }

  assertCode(() => kinds.publish('nope' as never), 'E_LINK_BAD_INPUT');
  assertCode(() => kinds.publish({ channel: 'missing.channel', value: 1, viewId: 'v' }), 'E_LINK_UNKNOWN_CHANNEL');
  assertCode(() => kinds.publish({ channel: 'scalar.flag', value: 1, viewId: '' }), 'E_LINK_BAD_INPUT');
  assertCode(() => kinds.publish({ channel: 'scalar.flag', value: 1, viewId: 'v', epoch: 1.5 }), 'E_LINK_BAD_INPUT');
});

test('link bus cascades replies with lineage, isolates failures and freezes delivered values', () => {
  const bus = new LinkBus({
    channels: [
      { channel: 'selection.class', type: 'id' },
      { channel: 'echo.class', type: 'id' },
    ],
  });
  const seen: string[] = [];
  bus.subscribe('selection.class', 'view-a', (value, reply) => {
    seen.push(`a:${String(value)}`);
    reply('echo.class', `${String(value)}:echo`);
  });
  bus.subscribe('selection.class', 'view-b', (value) => {
    seen.push(`b:${String(value)}`);
  });
  bus.subscribe('echo.class', 'view-c', (value) => {
    seen.push(`c:${String(value)}`);
  });
  const offB = bus.subscribe('selection.class', 'view-b', () => {
    seen.push('never');
  });
  offB();
  offB();
  const delivery = bus.publish({ channel: 'selection.class', value: 'cust-1', viewId: 'view-b' });
  assert.equal(delivery.seq, 1);
  assert.equal(delivery.channel, 'selection.class');
  assert.equal(delivery.value, 'cust-1');
  assert.deepEqual(delivery.delivered, ['view-a', 'view-c']);
  assert.deepEqual(delivery.skipped, ['view-b']);
  assert.deepEqual(delivery.errors, []);
  assert.deepEqual(seen, ['a:cust-1', 'c:cust-1:echo']);

  const feedback = new LinkBus({
    channels: [
      { channel: 'selection.class', type: 'id' },
      { channel: 'echo.class', type: 'id' },
    ],
  });
  const received: string[] = [];
  feedback.subscribe(
    'selection.class',
    'view-self',
    (value) => {
      received.push(String(value));
    },
    { receiveOwn: true },
  );
  const selfDelivery = feedback.publish({ channel: 'selection.class', value: 'x', viewId: 'view-self' });
  assert.deepEqual(selfDelivery.delivered, ['view-self']);
  assert.deepEqual(selfDelivery.skipped, []);
  assert.deepEqual(received, ['x']);

  const filters = new LinkBus({
    channels: [
      { channel: 'filter.region', type: 'filter' },
      { channel: 'ids.rows', type: 'ids' },
    ],
  });
  filters.subscribe('ids.rows', 'view-ids', (value) => {
    assert.ok(Array.isArray(value));
    assert.ok(Object.isFrozen(value));
    assert.throws(() => {
      (value as unknown as string[]).push('tampered');
    }, TypeError);
  });
  const idsResult = filters.publish({ channel: 'ids.rows', value: ['b', 'a'], viewId: 'view-p' });
  assert.deepEqual(idsResult.errors, []);
  assert.deepEqual(idsResult.value, ['a', 'b']);
  assert.deepEqual(idsResult.delivered, ['view-ids']);
  filters.subscribe('filter.region', 'view-f', (value) => {
    assert.ok(Object.isFrozen(value));
    assert.throws(() => {
      (value as unknown as Record<string, JsonValue>).region = 'tampered';
    }, TypeError);
  });
  const filterPublish = filters.publish({
    channel: 'filter.region',
    value: { region: 'east', active: true },
    viewId: 'view-p',
  });
  assert.deepEqual(filterPublish.errors, []);
  assert.deepEqual(Object.keys(filterPublish.value as object), ['active', 'region']);
  assert.deepEqual(filterPublish.delivered, ['view-f']);
  const snapshot = filters.snapshot();
  assert.equal(snapshot.epoch, 0);
  assert.equal(snapshot.seq, 2);
  const channelView = snapshot.channels.find((entry) => entry.channel === 'filter.region')!;
  (channelView.value as Record<string, JsonValue>).region = 'mutated';
  assert.equal(
    (filters.read().find((entry) => entry.channel === 'filter.region')!.value as Record<string, JsonValue>).region,
    'east',
  );
  assert.deepEqual(filters.read().map((entry) => entry.channel), ['filter.region', 'ids.rows']);
});

test('link bus isolates handler failures and rejects unknown replies, cycles, type mismatches and hop overruns', () => {
  const bus = new LinkBus({
    channels: [
      { channel: 'err.class', type: 'scalar' },
      { channel: 'cyc.a', type: 'id' },
      { channel: 'cyc.b', type: 'id' },
      { channel: 'sc.class', type: 'scalar' },
    ],
  });
  bus.subscribe('err.class', 'view-boom', () => {
    throw new NovaError('E_VIEW_BAD_INPUT', 'boom');
  });
  bus.subscribe('err.class', 'view-plain', () => {
    throw new Error('plain');
  });
  bus.subscribe('err.class', 'view-string', () => {
    throw 'oops';
  });
  bus.subscribe('err.class', 'view-ok', (value) => {
    assert.equal(value, 7);
  });
  const failed = bus.publish({ channel: 'err.class', value: 7, viewId: 'view-pub' });
  assert.deepEqual(
    failed.errors.map((entry) => [entry.view, entry.code, entry.message]),
    [
      ['view-boom', 'E_VIEW_BAD_INPUT', 'boom'],
      ['view-plain', 'E_LINK_HANDLER_FAILED', 'plain'],
      ['view-string', 'E_LINK_HANDLER_FAILED', 'oops'],
    ],
  );
  assert.deepEqual(failed.delivered, ['view-boom', 'view-plain', 'view-string', 'view-ok']);

  const errors: LinkError[] = [];
  bus.subscribe('cyc.a', 'view-a', (_value, reply) => {
    reply('missing.channel', 'x');
    reply('sc.class', { a: true });
    reply('cyc.a', 'self');
    reply('cyc.b', 'ok');
  });
  bus.subscribe('cyc.b', 'view-b', (_value, reply) => {
    reply('cyc.a', 'back');
  });
  const cyclic = bus.publish({ channel: 'cyc.a', value: 'start', viewId: 'view-pub' });
  for (const entry of cyclic.errors) errors.push(entry);
  assert.equal(errors.length, 4);
  assert.deepEqual(errors[0], {
    view: 'view-a',
    code: 'E_LINK_UNKNOWN_CHANNEL',
    message: 'channel missing.channel is not declared',
  });
  assert.equal(errors[1]?.code, 'E_LINK_TYPE_MISMATCH');
  assert.equal(errors[2]?.code, 'E_LINK_CYCLE');
  assert.deepEqual(errors[2]?.path, ['cyc.a', 'cyc.a']);
  assert.match(errors[2]?.message ?? '', /cyc\.a -> cyc\.a/);
  assert.equal(errors[3]?.view, 'view-b');
  assert.equal(errors[3]?.code, 'E_LINK_CYCLE');
  assert.deepEqual(errors[3]?.path, ['cyc.a', 'cyc.b', 'cyc.a']);
  assert.deepEqual(cyclic.skipped, []);
  assert.equal(bus.snapshot().channels.find((entry) => entry.channel === 'cyc.b')?.value, 'ok');
  assert.equal(bus.snapshot().channels.find((entry) => entry.channel === 'cyc.a')?.value, 'start');

  const hops = new LinkBus({
    maxHops: 1,
    channels: [
      { channel: 'hop.one', type: 'id' },
      { channel: 'hop.two', type: 'id' },
      { channel: 'hop.three', type: 'id' },
    ],
  });
  hops.subscribe('hop.one', 'view-1', (_value, reply) => reply('hop.two', 'two'));
  hops.subscribe('hop.two', 'view-2', (_value, reply) => reply('hop.three', 'three'));
  const limited = hops.publish({ channel: 'hop.one', value: 'one', viewId: 'view-pub' });
  assert.deepEqual(limited.errors.map((entry) => [entry.view, entry.code]), [['view-2', 'E_LINK_CASCADE_LIMIT']]);
  assert.equal(hops.snapshot().channels.find((entry) => entry.channel === 'hop.three')?.value, null);
  assert.equal(hops.snapshot().channels.find((entry) => entry.channel === 'hop.two')?.value, 'two');
});

test('link bus fences epochs, clears channels on rebase and keeps sequence numbers dense', () => {
  const bus = new LinkBus({
    channels: [
      { channel: 'selection.class', type: 'id' },
      { channel: 'unused.channel', type: 'id' },
    ],
  });
  assert.equal(bus.publish({ channel: 'selection.class', value: 'a', viewId: 'v' }).seq, 1);
  assertCode(() => bus.publish({ channel: 'selection.class', value: 'a', viewId: 'v', epoch: -1 }), 'E_LINK_STALE_EPOCH');
  assertCode(() => bus.publish({ channel: 'selection.class', value: 'a', viewId: 'v', epoch: 1 }), 'E_LINK_EPOCH_AHEAD');
  assert.deepEqual(bus.rebase(1), { from: 0, epoch: 1, cleared: ['selection.class'], seq: 1 });
  assert.equal(bus.epoch, 1);
  assert.deepEqual(bus.read().map((entry) => [entry.channel, entry.value]), [
    ['selection.class', null],
    ['unused.channel', null],
  ]);
  assertCode(() => bus.rebase(1), 'E_LINK_STALE_EPOCH');
  assertCode(() => bus.rebase(0), 'E_LINK_STALE_EPOCH');
  assertCode(() => bus.rebase(-1), 'E_LINK_BAD_INPUT');
  assertCode(() => bus.rebase(1.5), 'E_LINK_BAD_INPUT');
  assert.equal(bus.publish({ channel: 'selection.class', value: 'b', viewId: 'v' }).seq, 2);
  assert.equal(bus.publish({ channel: 'selection.class', value: 'c', viewId: 'v', epoch: 1 }).seq, 3);
  assert.equal(bus.snapshot().epoch, 1);
  assert.equal(bus.snapshot().seq, 3);
});

test('transport catalog negotiates capabilities and transport failure codes stay distinct', () => {
  const catalog = transportCatalog();
  assert.equal(TRANSPORTS.length, 3);
  assert.deepEqual(catalog.transports.map((entry) => entry.name), ['sse', 'long-poll', 'websocket']);
  assert.deepEqual(catalog.eventFamilies, ['core', 'extension']);
  assert.deepEqual(catalog.offered, [
    'transport.backpressure',
    'transport.bidirectional',
    'transport.binary',
    'transport.proxy',
    'transport.resume',
    'transport.text',
  ]);
  assert.deepEqual(transportCatalog(['long-poll']).transports.map((entry) => entry.name), ['long-poll']);
  assert.deepEqual(transportCatalog(['sse', 'sse']).transports.map((entry) => entry.name), ['sse']);
  assertCode(() => transportCatalog(['bogus']), 'E_TRANSPORT_UNKNOWN');
  assertCode(() => transportCatalog([]), 'E_TRANSPORT_MALFORMED');

  const defaults = negotiateTransport();
  assert.equal(defaults.transport.name, 'sse');
  assert.equal(defaults.considered, 3);
  assert.equal(defaults.degraded, undefined);
  (defaults.transport.capabilities as unknown as string[]).push('tampered');
  assert.equal(TRANSPORTS[0]!.capabilities.length, 2);

  const accepted = negotiateTransport({ accept: ['websocket', 'long-poll', 'websocket'] });
  assert.equal(accepted.transport.name, 'websocket');
  assert.equal(accepted.considered, 2);
  const constrained = negotiateTransport({}, { offered: ['sse', 'long-poll'] });
  assert.equal(constrained.transport.name, 'sse');
  assert.equal(constrained.considered, 2);
  const deployAccept = negotiateTransport({}, { accept: ['long-poll'] });
  assert.equal(deployAccept.transport.name, 'long-poll');
  assert.equal(deployAccept.considered, 1);

  assertCode(() => negotiateTransport({ accept: ['bogus'] }), 'E_TRANSPORT_UNKNOWN');
  assertCode(() => negotiateTransport({ accept: ['bogus'] }, { offered: ['sse'] }), 'E_TRANSPORT_UNKNOWN');
  assertCode(() => negotiateTransport({ accept: 'sse' as unknown as string[] }), 'E_TRANSPORT_MALFORMED');
  assertCode(() => negotiateTransport({ accept: [1 as unknown as string] }), 'E_TRANSPORT_MALFORMED');
  assertCode(() => negotiateTransport({ require: ['Bad'] }), 'E_TRANSPORT_MALFORMED');
  assertCode(() => negotiateTransport({ prefer: ['Bad'] }), 'E_TRANSPORT_MALFORMED');
  assertCode(() => negotiateTransport({}, { require: ['Bad'] }), 'E_TRANSPORT_MALFORMED');
  assertCode(() => negotiateTransport({ mode: 'loose' as never }), 'E_TRANSPORT_MALFORMED');
  assertCode(() => negotiateTransport({}, { mode: 'loose' as never }), 'E_TRANSPORT_MALFORMED');

  const unsatisfied = assertCode(
    () => negotiateTransport({ accept: ['websocket'], require: ['transport.resume'] }),
    'E_TRANSPORT_CAPABILITY_UNSATISFIED',
  );
  assert.deepEqual(unsatisfied.context?.required, ['transport.resume']);
  const degraded = negotiateTransport({ accept: ['websocket'], require: ['transport.resume'], mode: 'degrade' });
  assert.equal(degraded.transport.name, 'websocket');
  assert.deepEqual(degraded.degraded, { unsatisfied: ['transport.resume'], considered: 1 });
  const floor = negotiateTransport(
    { accept: ['sse', 'websocket'], require: ['transport.resume'] },
    { require: ['transport.bidirectional'], mode: 'degrade' },
  );
  assert.equal(floor.transport.name, 'sse');
  assert.deepEqual(floor.degraded, { unsatisfied: ['transport.bidirectional'], considered: 2 });

  assert.equal(negotiateTransport({ accept: ['sse', 'long-poll', 'websocket'], prefer: ['transport.bidirectional'] }).transport.name, 'websocket');
  assert.equal(negotiateTransport({ accept: ['sse', 'long-poll'], prefer: ['transport.resume'] }).transport.name, 'sse');
  assert.equal(negotiateTransport({ accept: ['sse', 'long-poll'], prefer: ['transport.proxy'] }).transport.name, 'long-poll');
  const merged = negotiateTransport({ accept: ['sse', 'websocket'], require: ['transport.text'] }, { require: ['transport.resume'] });
  assert.equal(merged.transport.name, 'sse');
});

test('event classification keeps four families and stream filtering counts dropped extensions', () => {
  assert.equal(classifyEvent('RUN_STARTED'), 'core');
  assert.equal(classifyEvent('Ontology.CANDIDATE_PUBLISHED'), 'extension');
  assert.equal(classifyEvent('STATE_PATCHED'), 'unknown');
  assert.equal(classifyEvent('state_patched'), 'malformed');
  assert.equal(classifyEvent('Ontology.candidate'), 'malformed');
  assert.equal(classifyEvent('Ontology.CANDIDATE'), 'extension');

  const events: readonly AgUiEvent[] = [
    { type: 'RUN_STARTED', seq: 1, threadId: 't', runId: 'r' },
    { type: 'Ontology.CANDIDATE_PUBLISHED', seq: 2, threadId: 't', runId: 'r' },
    { type: 'Ontology.CANDIDATE_PUBLISHED', seq: 3, threadId: 't', runId: 'r' },
    { type: 'Ontology.OTHER', seq: 4, threadId: 't', runId: 'r' },
    { type: 'RUN_FINISHED', seq: 5, threadId: 't', runId: 'r' },
  ];
  const accepted = filterEvents(events, ['Ontology']);
  assert.deepEqual(accepted.events.map((event) => event.seq), [1, 2, 3, 4, 5]);
  assert.deepEqual(accepted.discarded, []);
  const dropped = filterEvents(events, []);
  assert.deepEqual(dropped.events.map((event) => event.seq), [1, 5]);
  assert.deepEqual(dropped.discarded, [
    { type: 'Ontology.CANDIDATE_PUBLISHED', count: 2 },
    { type: 'Ontology.OTHER', count: 1 },
  ]);
  const otherNamespace = filterEvents(events, ['Quality']);
  assert.deepEqual(otherNamespace.events.map((event) => event.seq), [1, 5]);
  assertCode(() => filterEvents(events, ['bad']), 'E_EVENT_TYPE_MALFORMED');
  assertCode(
    () => filterEvents([{ type: 'STATE_PATCHED', seq: 1, threadId: 't', runId: 'r' }]),
    'E_EVENT_TYPE_UNKNOWN',
  );
  assertCode(
    () => filterEvents([{ type: 'state_patched', seq: 1, threadId: 't', runId: 'r' }]),
    'E_EVENT_TYPE_MALFORMED',
  );
  assert.deepEqual(filterEvents([], []), { events: [], discarded: [] });
  const mixed: readonly AgUiEvent[] = [
    { type: 'Zeta.THIRD', seq: 1, threadId: 't', runId: 'r' },
    { type: 'Alpha.FIRST', seq: 2, threadId: 't', runId: 'r' },
    { type: 'Mu.SECOND', seq: 3, threadId: 't', runId: 'r' },
  ];
  assert.deepEqual(filterEvents(mixed, []).discarded, [
    { type: 'Alpha.FIRST', count: 1 },
    { type: 'Mu.SECOND', count: 1 },
    { type: 'Zeta.THIRD', count: 1 },
  ]);

  assertCode(
    () => parseSseFrames('id: x\nevent: RUN_STARTED\ndata: {"type":"RUN_STARTED","seq":1}\n\n'),
    'E_BAD_DESCRIPTOR',
  );
  assertCode(
    () => parseSseFrames('id: 1\nevent: RUN_STARTED\ndata: {"type":"RUN_STARTED","seq":2}\n\n'),
    'E_BAD_DESCRIPTOR',
  );
  const withId = parseSseFrames(formatSseFrame({ type: 'RUN_STARTED', seq: 1, threadId: 't', runId: 'r' }));
  assert.equal(withId[0]?.seq, 1);

  assert.deepEqual(resumeFrom(events, '2').map((event) => event.seq), [3, 4, 5]);
  assert.deepEqual(resumeFrom(events, '5'), []);
  assert.deepEqual(resumeFrom(events, '1').map((event) => event.seq), [2, 3, 4, 5]);
  for (const marker of ['0', '01', 'abc', '']) {
    assertCode(() => resumeFrom(events, marker), 'E_RESUME_UNAVAILABLE');
  }
  assertCode(() => resumeFrom(events, '6'), 'E_RESUME_UNAVAILABLE');
});

test('audit log hash-chains result digests and replay names the first divergence', () => {
  assert.equal(canonicalJson(null), 'null');
  assert.equal(canonicalJson([1, 'a', true]), '[1,"a",true]');
  assert.equal(canonicalJson({ b: 1, a: { d: null, c: [1] } }), '{"a":{"c":[1],"d":null},"b":1}');
  const firstDigest = digestResult({ b: 1, a: 2 });
  assert.equal(firstDigest, digestResult({ a: 2, b: 1 }));
  assert.match(firstDigest, /^[0-9a-f]{64}$/);
  assert.notEqual(firstDigest, digestResult({ a: 2, b: 2 }));

  const log = new WorkbenchAuditLog();
  assert.equal(log.length, 0);
  assert.equal(log.head, AUDIT_GENESIS);
  assert.deepEqual(log.entries(), []);
  assert.deepEqual(log.verify(), { ok: true });
  assertCode(() => log.append({ tick: -1, op: 'view.stream', target: 'v', result: 'x' }), 'E_VIEW_BAD_INPUT');
  assertCode(() => log.append({ tick: 1.5, op: 'view.stream', target: 'v', result: 'x' }), 'E_VIEW_BAD_INPUT');
  assertCode(() => log.append({ tick: 0, op: '', target: 'v', result: 'x' }), 'E_VIEW_BAD_INPUT');
  assertCode(() => log.append({ tick: 0, op: 'view.stream', target: '', result: 'x' }), 'E_VIEW_BAD_INPUT');
  const first = log.append({ tick: 0, op: 'view.stream', target: 'view-1', result: 'frame-a' });
  const second = log.append({
    tick: 1,
    op: 'view.stream',
    target: 'view-2',
    roles: ['analyst'],
    result: { nested: [1, 2] },
  });
  assert.equal(first.seq, 1);
  assert.equal(first.prev, AUDIT_GENESIS);
  assert.deepEqual(first.roles, []);
  assert.equal(second.seq, 2);
  assert.equal(second.prev, first.hash);
  assert.deepEqual(second.roles, ['analyst']);
  assert.equal(log.length, 2);
  assert.equal(log.head, second.hash);
  assert.deepEqual(log.verify(), { ok: true });
  const cloned = log.entries() as unknown as { seq: number; roles: string[] }[];
  cloned[1]!.roles.push('tampered');
  assert.deepEqual(log.entries()[1]!.roles, ['analyst']);
  assert.deepEqual(log.entries(), [first, second]);

  const base = log.entries();
  const clone = (): WorkbenchAuditEntry[] => base.map((entry) => ({ ...entry, roles: [...entry.roles] }));
  const badDigest = clone();
  badDigest[1] = { ...badDigest[1]!, digest: '0'.repeat(64) };
  assert.deepEqual(verifyAuditChain(badDigest), { ok: false, brokenAt: 2 });
  const badPrev = clone();
  badPrev[0] = { ...badPrev[0]!, prev: 'f'.repeat(64) };
  assert.deepEqual(verifyAuditChain(badPrev), { ok: false, brokenAt: 1 });
  const badSeq = clone();
  badSeq[1] = { ...badSeq[1]!, seq: 5 };
  assert.deepEqual(verifyAuditChain(badSeq), { ok: false, brokenAt: 2 });
  const badHash = clone();
  badHash[0] = { ...badHash[0]!, hash: 'a'.repeat(64) };
  assert.deepEqual(verifyAuditChain(badHash), { ok: false, brokenAt: 1 });
  const badRoles = clone();
  (badRoles[0] as { roles: unknown }).roles = null;
  assert.deepEqual(verifyAuditChain(badRoles), { ok: false, brokenAt: 1 });

  const replay = replayAudit(base, (entry) => (entry.seq === 1 ? 'frame-a' : { nested: [1, 2] }));
  assert.equal(replay.ok, true);
  assert.equal(replay.applied, 2);
  assert.equal(replay.head, second.hash);
  assert.deepEqual(
    replay.trail.map((step) => [step.seq, step.tick, step.op, step.target, step.digest]),
    [
      [1, 0, 'view.stream', 'view-1', first.digest],
      [2, 1, 'view.stream', 'view-2', second.digest],
    ],
  );

  let called = 0;
  assert.deepEqual(
    replayAudit([], () => {
      called += 1;
      return null;
    }),
    { ok: true, applied: 0, trail: [], head: AUDIT_GENESIS },
  );
  assert.equal(called, 0);
  assertCode(
    () =>
      replayAudit(badDigest, () => {
        called += 1;
        return 'x';
      }),
    'E_AUDIT_CHAIN_BROKEN',
  );
  assert.equal(called, 0);
  const diverged = assertCode(() => replayAudit(base, () => 'other'), 'E_REPLAY_DIVERGED');
  assert.equal(diverged.context?.seq, 1);
  const failed = assertCode(
    () =>
      replayAudit(base, (entry) => {
        if (entry.seq === 2) throw new Error('boom');
        return 'frame-a';
      }),
    'E_REPLAY_DIVERGED',
  );
  assert.match(failed.message, /replay failed at seq 2: boom/);
});

test('official AG-UI packages accept NovaDB event shapes and the reference SSE binding', () => {
  const officialTypes = new Set<string>(Object.values(EventType));
  for (const type of AGUI_CORE_EVENTS) {
    assert.ok(officialTypes.has(type), `${type} must exist in @ag-ui/core EventType`);
  }
  assert.equal(AGUI_CORE_EVENTS.includes('REASONING_START'), false);
  assert.equal(AGUI_CORE_EVENTS.includes('SUBAGENT_STARTED'), false);

  const encoder = new EventEncoder();
  assert.equal(encoder.getContentType(), 'text/event-stream');
  const started = { type: EventType.RUN_STARTED, threadId: 't-1', runId: 'r-1' };
  const officialFrame = encoder.encodeSSE(started);
  assert.match(officialFrame, /^data: /);
  const officialPayload = JSON.parse(officialFrame.slice('data: '.length).trim()) as Record<string, unknown>;
  const stream = new AguiStream('t-1', 'r-1');
  const startedEvent = stream.start();
  const startedData = formatSseFrame(startedEvent)
    .split('\n')
    .find((line) => line.startsWith('data: '))!;
  const ourPayload = JSON.parse(startedData.slice('data: '.length)) as Record<string, unknown>;
  const { seq: startedSeq, ...startedRest } = ourPayload;
  assert.equal(startedSeq, 1);
  assert.deepEqual(startedRest, officialPayload);
  assert.equal(classifyEvent(EventType.RUN_STARTED), 'core');
  assert.equal(classifyEvent(EventType.REASONING_START), 'unknown');

  const deltaEvent = stream.delta([{ op: 'replace', path: '/state', value: 'READY' }]);
  const officialDelta = encoder.encodeSSE({
    type: EventType.STATE_DELTA,
    threadId: 't-1',
    runId: 'r-1',
    delta: [{ op: 'replace', path: '/state', value: 'READY' }],
  });
  const officialDeltaPayload = JSON.parse(officialDelta.slice('data: '.length).trim()) as Record<string, unknown>;
  const ourDeltaData = formatSseFrame(deltaEvent)
    .split('\n')
    .find((line) => line.startsWith('data: '))!;
  const { seq: deltaSeq, ...deltaRest } = JSON.parse(ourDeltaData.slice('data: '.length)) as Record<
    string,
    unknown
  >;
  assert.equal(deltaSeq, 2);
  assert.deepEqual(deltaRest, officialDeltaPayload);
  assert.deepEqual(
    filterEvents([startedEvent, deltaEvent], []).events.map((event) => event.type),
    ['RUN_STARTED', 'STATE_DELTA'],
  );
});

test('AG-UI event summaries and Markdown transcripts are deterministic and pipe-safe', () => {
  const event = (overrides: Partial<AgUiEvent> & { type: string }, seq = 1): AgUiEvent => ({
    seq,
    threadId: 'thread-1',
    runId: 'run-1',
    ...overrides,
  });
  assert.equal(
    summarizeAgUiEvent(event({ type: 'RUN_STARTED' })),
    'Run run-1 on thread thread-1',
  );
  assert.equal(summarizeAgUiEvent(event({ type: 'STEP_STARTED', stepName: 'render' })), 'Step render started');
  assert.equal(summarizeAgUiEvent(event({ type: 'STEP_STARTED' })), 'Step  started');
  assert.equal(summarizeAgUiEvent(event({ type: 'STEP_FINISHED', stepName: 'render' })), 'Step render finished');
  assert.equal(summarizeAgUiEvent(event({ type: 'STEP_FINISHED' })), 'Step  finished');
  assert.equal(summarizeAgUiEvent(event({ type: 'STATE_SNAPSHOT', snapshot: {} })), 'State snapshot applied');
  assert.equal(
    summarizeAgUiEvent(event({ type: 'STATE_DELTA', delta: [{ op: 'add', path: '/a', value: 1 }] })),
    'State delta with 1 ops',
  );
  assert.equal(summarizeAgUiEvent(event({ type: 'STATE_DELTA' })), 'State delta with 0 ops');
  assert.equal(summarizeAgUiEvent(event({ type: 'TEXT_MESSAGE_START', messageId: 'msg-1' })), 'Message msg-1 started');
  assert.equal(summarizeAgUiEvent(event({ type: 'TEXT_MESSAGE_START' })), 'Message  started');
  assert.equal(summarizeAgUiEvent(event({ type: 'TEXT_MESSAGE_END', messageId: 'msg-1' })), 'Message msg-1 ended');
  assert.equal(summarizeAgUiEvent(event({ type: 'TEXT_MESSAGE_END' })), 'Message  ended');
  assert.equal(summarizeAgUiEvent(event({ type: 'TEXT_MESSAGE_CONTENT', delta: 'hello' })), 'hello');
  assert.equal(
    summarizeAgUiEvent(event({ type: 'TEXT_MESSAGE_CONTENT', delta: [{ op: 'add', path: '/a', value: 1 }] })),
    '',
  );
  assert.equal(summarizeAgUiEvent(event({ type: 'CUSTOM', name: 'workbench.action' })), 'Custom workbench.action');
  assert.equal(summarizeAgUiEvent(event({ type: 'CUSTOM' })), 'Custom ');
  assert.equal(summarizeAgUiEvent(event({ type: 'RUN_FINISHED' })), 'Run finished');
  assert.equal(summarizeAgUiEvent(event({ type: 'RUN_ERROR', message: 'boom' })), 'Run error: boom');
  assert.equal(summarizeAgUiEvent(event({ type: 'RUN_ERROR' })), 'Run error: ');
  assert.equal(summarizeAgUiEvent(event({ type: 'Namespace.VERB' })), '');

  const transcript = formatTranscriptText('view-1', [
    event({ type: 'RUN_STARTED' }, 1),
    event({ type: 'TEXT_MESSAGE_CONTENT', delta: 'Hello ' }, 2),
    event({ type: 'TEXT_MESSAGE_CONTENT', delta: 'world | wide' }, 3),
    event({ type: 'RUN_ERROR', message: 'boom | bang' }, 4),
  ]);
  assert.equal(
    transcript,
    [
      '# NovaDB Workbench AG-UI transcript',
      '',
      '- View: view-1',
      '- Events: 4',
      '',
      '| Seq | Type | Summary |',
      '| --- | --- | --- |',
      '| 1 | RUN_STARTED | Run run-1 on thread thread-1 |',
      '| 2 | TEXT_MESSAGE_CONTENT | Hello  |',
      '| 3 | TEXT_MESSAGE_CONTENT | world \\| wide |',
      '| 4 | RUN_ERROR | Run error: boom \\| bang |',
      '',
      '## Transcript',
      '',
      'Hello world | wide',
      '',
    ].join('\n'),
  );
  assert.equal(formatTranscriptText('empty', []).includes('- Events: 0'), true);
  assert.equal(formatTranscriptText('empty', []).includes('## Transcript\n\n\n'), true);
});

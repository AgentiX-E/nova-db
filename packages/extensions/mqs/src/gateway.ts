import type { MqsPlane } from './plane.ts';
import { createMqsPlane } from './plane.ts';
import type { SqsPlane } from './sqs.ts';
import { SqsActionError, createSqsPlane } from './sqs.ts';
import { createMqsStore, type MqsStore } from './store.ts';
import type { HeaderBag, SqsProtocol, SqsWireReply } from './wire.ts';
import {
  SqsWireError,
  encodeJsonError,
  encodeJsonReply,
  encodeXmlError,
  encodeXmlReply,
  parseSqsInbound,
  readHeader,
} from './wire.ts';

export interface MqsHttpContext {
  readonly tenant: string;
  readonly body: unknown;
  readonly headers?: HeaderBag;
  readonly url?: URL;
}

export interface MqsRawReply {
  readonly status: number;
  readonly contentType: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface MqsHttpReply {
  readonly status: number;
  readonly results?: unknown;
  readonly applied: number;
  readonly raw?: MqsRawReply;
}

export interface MqsGatewayHost {
  add(
    method: string,
    pattern: string,
    handler: (params: Record<string, string>, ctx: MqsHttpContext) => MqsHttpReply,
  ): void;
  lsn(): number;
}

export interface MqsGatewayOptions {
  readonly now?: () => number;
  readonly statePath?: string;
}

export interface MqsGateway {
  readonly capability: 'mqs';
  readonly plane: MqsPlane;
  readonly sqs: SqsPlane;
  readonly store: MqsStore;
  register(host: MqsGatewayHost): void;
}

type SubscriptionAction = (
  plane: MqsPlane,
  tenant: string,
  project: string,
  id: string,
  body: unknown,
) => unknown;

const SUBSCRIPTION_ACTIONS: Readonly<Record<string, SubscriptionAction>> = Object.freeze({
  ':seek': (plane, tenant, project, id, body) => plane.seekSubscription(tenant, project, id, body),
  ':pull': (plane, tenant, project, id, body) => plane.pullSubscription(tenant, project, id, body),
  ':acknowledge': (plane, tenant, project, id, body) => plane.acknowledgeSubscription(tenant, project, id, body),
  ':modifyAckDeadline': (plane, tenant, project, id, body) => plane.modifyAckDeadline(tenant, project, id, body),
});

function rawReply(reply: SqsWireReply, applied: number): MqsHttpReply {
  return {
    status: reply.status,
    applied,
    raw: {
      status: reply.status,
      contentType: reply.contentType,
      headers: reply.headers,
      body: reply.body,
    },
  };
}

function toWireError(error: unknown): SqsWireError {
  if (error instanceof SqsWireError) return error;
  if (error instanceof SqsActionError) return new SqsWireError(error.code, error.message, error.status);
  return new SqsWireError('InternalError', error instanceof Error ? error.message : 'Internal server error', 500);
}

export function createMqsGateway(
  plane?: MqsPlane,
  sqs?: SqsPlane,
  options: MqsGatewayOptions = {},
): MqsGateway {
  const store = createMqsStore(options);
  const resolvedPlane = plane ?? createMqsPlane(store);
  const resolvedSqs = sqs ?? createSqsPlane({ store });
  return {
    capability: 'mqs',
    plane: resolvedPlane,
    sqs: resolvedSqs,
    store,
    register(host: MqsGatewayHost): void {
      const reply = (results: unknown): MqsHttpReply => ({ status: 200, results, applied: host.lsn() });
      host.add('POST', '/v1/projects/:project/topics/:topic', (params, ctx) => {
        const topic = resolvedPlane.createTopic(ctx.tenant, params['project']!, params['topic']!);
        return reply({ project: params.project, topic: topic.topic, created: topic.created });
      });
      host.add('POST', '/v1/projects/:project/subscriptions', (params, ctx) =>
        reply(resolvedPlane.createSubscription(ctx.tenant, params['project']!, undefined, ctx.body)),
      );
      host.add('POST', '/v1/projects/:project/subscriptions/:id', (params, ctx) => {
        const id = params['id']!;
        const colon = id.lastIndexOf(':');
        if (colon > 0) {
          const action = SUBSCRIPTION_ACTIONS[id.slice(colon)];
          if (action !== undefined) {
            return reply(action(resolvedPlane, ctx.tenant, params['project']!, id.slice(0, colon), ctx.body));
          }
        }
        return reply(resolvedPlane.createSubscription(ctx.tenant, params['project']!, id, ctx.body));
      });
      host.add('GET', '/v1/projects/:project/subscriptions', (params, ctx) =>
        reply({ subscriptions: resolvedPlane.listSubscriptions(ctx.tenant, params['project']!) }),
      );
      host.add('GET', '/v1/projects/:project/subscriptions/:id', (params, ctx) =>
        reply(resolvedPlane.getSubscription(ctx.tenant, params['project']!, params['id']!)),
      );
      host.add('PATCH', '/v1/projects/:project/subscriptions/:id', (params, ctx) =>
        reply(resolvedPlane.updateSubscription(ctx.tenant, params['project']!, params['id']!, ctx.body)),
      );
      host.add('DELETE', '/v1/projects/:project/subscriptions/:id', (params, ctx) =>
        reply(resolvedPlane.deleteSubscription(ctx.tenant, params['project']!, params['id']!)),
      );
      host.add('POST', '/v1/projects/:project/snapshots/:name', (params, ctx) =>
        reply(resolvedPlane.createSnapshot(ctx.tenant, params['project']!, params['name']!, ctx.body)),
      );
      host.add('GET', '/control/mqs/policies', (_params, ctx) => reply(resolvedPlane.getPolicy(ctx.tenant)));
      host.add('PUT', '/control/mqs/policies', (_params, ctx) => reply(resolvedPlane.setPolicy(ctx.tenant, ctx.body)));
      host.add('GET', '/control/mqs/principals', (_params, ctx) =>
        reply({ principals: resolvedPlane.listPrincipals(ctx.tenant) }),
      );
      host.add('POST', '/control/mqs/principals', (_params, ctx) =>
        reply({ principals: resolvedPlane.addPrincipal(ctx.tenant, ctx.body) }),
      );
      host.add('POST', '/', (_params, ctx) => {
        const target = readHeader(ctx.headers, 'x-amz-target');
        let protocol: SqsProtocol = typeof target === 'string' && target.length > 0 ? 'json' : 'query';
        let requestId = 'req-00000000';
        try {
          const inbound = parseSqsInbound(ctx.headers, ctx.body, ctx.url);
          protocol = inbound.protocol;
          requestId = inbound.requestId;
          const requestHost = readHeader(ctx.headers, 'host') ?? 'localhost';
          const result = resolvedSqs.dispatch(ctx.tenant, requestHost, inbound.action, inbound.params);
          const wire =
            inbound.protocol === 'json'
              ? encodeJsonReply(result, inbound.requestId)
              : encodeXmlReply(inbound.action, result, inbound.requestId);
          return rawReply(wire, host.lsn());
        } catch (error) {
          const wireError = toWireError(error);
          const wire =
            protocol === 'json'
              ? encodeJsonError(wireError, requestId)
              : encodeXmlError(wireError, requestId);
          return rawReply(wire, host.lsn());
        }
      });
    },
  };
}

import type { MqsPlane } from './plane.ts';
import { createMqsPlane } from './plane.ts';

export interface MqsHttpContext {
  readonly tenant: string;
  readonly body: unknown;
}

export interface MqsHttpReply {
  readonly status: number;
  readonly results: unknown;
  readonly applied: number;
}

export interface MqsGatewayHost {
  add(
    method: string,
    pattern: string,
    handler: (params: Record<string, string>, ctx: MqsHttpContext) => MqsHttpReply,
  ): void;
  lsn(): number;
}

export interface MqsGateway {
  readonly capability: 'mqs';
  readonly plane: MqsPlane;
  register(host: MqsGatewayHost): void;
}

export function createMqsGateway(plane: MqsPlane = createMqsPlane()): MqsGateway {
  return {
    capability: 'mqs',
    plane,
    register(host: MqsGatewayHost): void {
      const reply = (results: unknown): MqsHttpReply => ({ status: 200, results, applied: host.lsn() });
      host.add('POST', '/v1/projects/:project/topics/:topic', (params, ctx) => {
        const topic = plane.createTopic(ctx.tenant, params['project']!, params['topic']!);
        return reply({ project: params.project, topic: topic.topic, created: topic.created });
      });
      host.add('POST', '/v1/projects/:project/subscriptions', (params, ctx) =>
        reply(plane.createSubscription(ctx.tenant, params['project']!, undefined, ctx.body)),
      );
      host.add('POST', '/v1/projects/:project/subscriptions/:id', (params, ctx) =>
        reply(plane.createSubscription(ctx.tenant, params['project']!, params['id']!, ctx.body)),
      );
      host.add('GET', '/v1/projects/:project/subscriptions', (params, ctx) =>
        reply({ subscriptions: plane.listSubscriptions(ctx.tenant, params['project']!) }),
      );
      host.add('GET', '/v1/projects/:project/subscriptions/:id', (params, ctx) =>
        reply(plane.getSubscription(ctx.tenant, params['project']!, params['id']!)),
      );
      host.add('PATCH', '/v1/projects/:project/subscriptions/:id', (params, ctx) =>
        reply(plane.updateSubscription(ctx.tenant, params['project']!, params['id']!, ctx.body)),
      );
      host.add('DELETE', '/v1/projects/:project/subscriptions/:id', (params, ctx) =>
        reply(plane.deleteSubscription(ctx.tenant, params['project']!, params['id']!)),
      );
      host.add('POST', '/v1/projects/:project/snapshots/:name', (params, ctx) =>
        reply(plane.createSnapshot(ctx.tenant, params['project']!, params['name']!, ctx.body)),
      );
      host.add('GET', '/control/mqs/policies', (_params, ctx) => reply(plane.getPolicy(ctx.tenant)));
      host.add('PUT', '/control/mqs/policies', (_params, ctx) => reply(plane.setPolicy(ctx.tenant, ctx.body)));
      host.add('GET', '/control/mqs/principals', (_params, ctx) => reply({ principals: plane.listPrincipals(ctx.tenant) }));
      host.add('POST', '/control/mqs/principals', (_params, ctx) =>
        reply({ principals: plane.addPrincipal(ctx.tenant, ctx.body) }),
      );
    },
  };
}

/**
 * HTTP gateway for the MQS extension: the Pub/Sub project plane, the SQS wire
 * endpoint, the super-admin governance plane and the shared-store bindings.
 *
 * Every data-plane operation is evaluated against the tenant's governance
 * document before state changes: SQS denials answer with the protocol's
 * `AccessDenied` error, project-plane denials raise `E_ACCESS_DENIED`, and
 * governance routes require a log-materialized super admin.
 */

import { NovaError } from './errors.ts';
import {
  MQS_ALGORITHMS,
  MQS_DEFAULT_PRINCIPAL,
  MQS_QUEUE_TYPE,
  MQS_SUBSCRIPTION_TYPE,
  createMqsGovernance,
  queueResourceId,
  subscriptionResourceId,
  type MqsAuthzPrimitives,
  type MqsGovernance,
} from './governance.ts';
import type { MqsPlane } from './plane.ts';
import { createMqsPlane } from './plane.ts';
import type { SqsPlane, SqsRequestContext } from './sqs.ts';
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
  readonly principal?: string;
  readonly remoteAddress?: string;
  readonly secure?: boolean;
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
    handler: (params: Record<string, string>, ctx: MqsHttpContext) => MqsHttpReply | Promise<MqsHttpReply>,
  ): void;
  lsn(): number;
}

export interface MqsGatewayOptions {
  readonly now?: () => number;
  readonly statePath?: string;
  readonly authorization: MqsAuthzPrimitives;
}

export interface MqsGateway {
  readonly capability: 'mqs';
  readonly plane: MqsPlane;
  readonly sqs: SqsPlane;
  readonly store: MqsStore;
  readonly governance: MqsGovernance;
  register(host: MqsGatewayHost): void;
}

type SubscriptionAction = (
  plane: MqsPlane,
  tenant: string,
  project: string,
  id: string,
  body: unknown,
) => unknown;

const SUBSCRIPTION_ACTIONS: Readonly<
  Record<string, { readonly operation: string; readonly run: SubscriptionAction }>
> = Object.freeze({
  ':seek': {
    operation: 'mqs.subscription:seek',
    run: (plane, tenant, project, id, body) => plane.seekSubscription(tenant, project, id, body),
  },
  ':pull': {
    operation: 'mqs.subscription:receive',
    run: (plane, tenant, project, id, body) => plane.pullSubscription(tenant, project, id, body),
  },
  ':acknowledge': {
    operation: 'mqs.subscription:ack',
    run: (plane, tenant, project, id, body) => plane.acknowledgeSubscription(tenant, project, id, body),
  },
  ':modifyAckDeadline': {
    operation: 'mqs.subscription:ack',
    run: (plane, tenant, project, id, body) => plane.modifyAckDeadline(tenant, project, id, body),
  },
});

function decisionPageNumber(raw: string | null, name: string): number | undefined {
  if (raw === null) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new NovaError('E_MQS_BAD_REQUEST', `${name} must be a non-negative integer`);
  }
  return Number(raw);
}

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function bodyString(body: unknown, field: string): string {
  return isRecord(body) && typeof body[field] === 'string' ? (body[field] as string) : '';
}

export function createMqsGateway(
  plane?: MqsPlane,
  sqs?: SqsPlane,
  options?: MqsGatewayOptions,
): MqsGateway {
  if (options === undefined) {
    throw new NovaError('E_MQS_BAD_REQUEST', 'createMqsGateway requires authorization primitives');
  }
  const store = createMqsStore(options);
  const governance = createMqsGovernance(store, options.authorization);
  const resolvedPlane = plane ?? createMqsPlane(store, governance);
  const resolvedSqs = sqs ?? createSqsPlane({ store, governance });
  const actorOf = (ctx: MqsHttpContext): string => ctx.principal ?? MQS_DEFAULT_PRINCIPAL;
  const requireSuperAdmin = (ctx: MqsHttpContext): string => {
    const principal = actorOf(ctx);
    if (!governance.isSuperAdmin(ctx.tenant, principal)) {
      throw new NovaError(
        'E_SUPERADMIN_REQUIRED',
        `principal ${principal} is not a log-materialized super admin`,
        { principal },
      );
    }
    return principal;
  };
  const requireAccess = (
    ctx: MqsHttpContext,
    operation: string,
    resourceType: string,
    resourceId: string,
  ): void => {
    const decision = governance.enforce(ctx.tenant, {
      principal: actorOf(ctx),
      operation,
      resourceId,
      resourceType,
    });
    if (!decision.allowed) {
      throw new NovaError('E_ACCESS_DENIED', `not authorized: ${decision.code}`, {
        operation,
        resourceId,
        code: decision.code,
      });
    }
  };
  const guardSubscription = (ctx: MqsHttpContext, project: string, id: string, operation: string): void => {
    const location = resolvedPlane.locateSubscription(ctx.tenant, project, id);
    if (location === null) return;
    requireAccess(ctx, operation, MQS_SUBSCRIPTION_TYPE, subscriptionResourceId(project, location.queue, id));
  };
  return {
    capability: 'mqs',
    plane: resolvedPlane,
    sqs: resolvedSqs,
    store,
    governance,
    register(host: MqsGatewayHost): void {
      const reply = (results: unknown, status = 200): MqsHttpReply => ({ status, results, applied: host.lsn() });
      host.add('POST', '/v1/projects/:project/topics/:topic', (params, ctx) => {
        const project = params['project']!;
        const topic = params['topic']!;
        requireAccess(ctx, 'mqs.queue:create', MQS_QUEUE_TYPE, queueResourceId(project, topic));
        const created = resolvedPlane.createTopic(ctx.tenant, project, topic);
        return reply({ project, topic: created.topic, created: created.created });
      });
      host.add('POST', '/v1/projects/:project/subscriptions', (params, ctx) => {
        const project = params['project']!;
        requireAccess(
          ctx,
          'mqs.subscription:create',
          MQS_SUBSCRIPTION_TYPE,
          subscriptionResourceId(project, bodyString(ctx.body, 'topic'), bodyString(ctx.body, 'id')),
        );
        return reply(resolvedPlane.createSubscription(ctx.tenant, project, undefined, ctx.body));
      });
      host.add('POST', '/v1/projects/:project/subscriptions/:id', (params, ctx) => {
        const project = params['project']!;
        const id = params['id']!;
        const colon = id.lastIndexOf(':');
        if (colon > 0) {
          const action = SUBSCRIPTION_ACTIONS[id.slice(colon)];
          if (action !== undefined) {
            const subscriptionId = id.slice(0, colon);
            guardSubscription(ctx, project, subscriptionId, action.operation);
            return reply(action.run(resolvedPlane, ctx.tenant, project, subscriptionId, ctx.body));
          }
        }
        requireAccess(
          ctx,
          'mqs.subscription:create',
          MQS_SUBSCRIPTION_TYPE,
          subscriptionResourceId(project, bodyString(ctx.body, 'topic'), id),
        );
        return reply(resolvedPlane.createSubscription(ctx.tenant, project, id, ctx.body));
      });
      host.add('GET', '/v1/projects/:project/subscriptions', (params, ctx) => {
        const project = params['project']!;
        const actor = actorOf(ctx);
        const visible = resolvedPlane.listSubscriptions(ctx.tenant, project).filter(
          (view) =>
            governance.enforce(ctx.tenant, {
              principal: actor,
              operation: 'mqs.subscription:describe',
              resourceId: subscriptionResourceId(project, view.topic, view.id),
              resourceType: MQS_SUBSCRIPTION_TYPE,
            }).allowed,
        );
        return reply({ subscriptions: visible });
      });
      host.add('GET', '/v1/projects/:project/subscriptions/:id', (params, ctx) => {
        const project = params['project']!;
        const id = params['id']!;
        guardSubscription(ctx, project, id, 'mqs.subscription:describe');
        return reply(resolvedPlane.getSubscription(ctx.tenant, project, id));
      });
      host.add('PATCH', '/v1/projects/:project/subscriptions/:id', (params, ctx) => {
        const project = params['project']!;
        const id = params['id']!;
        guardSubscription(ctx, project, id, 'mqs.subscription:filter');
        return reply(resolvedPlane.updateSubscription(ctx.tenant, project, id, ctx.body));
      });
      host.add('DELETE', '/v1/projects/:project/subscriptions/:id', (params, ctx) => {
        const project = params['project']!;
        const id = params['id']!;
        guardSubscription(ctx, project, id, 'mqs.subscription:delete');
        return reply(resolvedPlane.deleteSubscription(ctx.tenant, project, id));
      });
      host.add('POST', '/v1/projects/:project/snapshots/:name', (params, ctx) => {
        const project = params['project']!;
        guardSubscription(ctx, project, bodyString(ctx.body, 'subscription'), 'mqs.subscription:snapshot');
        return reply(resolvedPlane.createSnapshot(ctx.tenant, project, params['name']!, ctx.body));
      });
      host.add('GET', '/control/mqs/quotas', (_params, ctx) => {
        requireSuperAdmin(ctx);
        return reply(resolvedPlane.getPolicy(ctx.tenant));
      });
      host.add('PUT', '/control/mqs/quotas', (_params, ctx) => {
        requireSuperAdmin(ctx);
        return reply(resolvedPlane.setPolicy(ctx.tenant, ctx.body));
      });
      host.add('GET', '/control/mqs/policies', (_params, ctx) => {
        requireSuperAdmin(ctx);
        return reply({ policy: governance.policy(ctx.tenant), algorithms: MQS_ALGORITHMS });
      });
      host.add('PUT', '/control/mqs/policies', (_params, ctx) => {
        requireSuperAdmin(ctx);
        const declared = governance.setPolicy(ctx.tenant, ctx.body);
        return reply({ declared: true, policyId: declared.policy.id, digest: declared.digest });
      });
      host.add('GET', '/control/mqs/principals', (_params, ctx) => {
        requireSuperAdmin(ctx);
        return reply({ superAdmins: [...governance.superAdmins(ctx.tenant)], logMaterialized: true });
      });
      host.add('POST', '/control/mqs/principals', (_params, ctx) => {
        requireSuperAdmin(ctx);
        return reply({ declared: true, superAdmins: governance.setSuperAdmin(ctx.tenant, ctx.body) });
      });
      host.add('GET', '/control/mqs/resources', (_params, ctx) => {
        requireSuperAdmin(ctx);
        const resources = governance.resources(ctx.tenant);
        return reply({ resources, total: resources.length });
      });
      host.add('POST', '/control/mqs/resources', (_params, ctx) => {
        requireSuperAdmin(ctx);
        return reply({ declared: true, resource: governance.registerResource(ctx.tenant, ctx.body) }, 201);
      });
      host.add('DELETE', '/control/mqs/resources/:id', (params, ctx) => {
        requireSuperAdmin(ctx);
        return reply({ removed: governance.unregisterResource(ctx.tenant, params['id']!) });
      });
      host.add('GET', '/control/mqs/bindings', (_params, ctx) => {
        requireSuperAdmin(ctx);
        const bindings = governance.bindings(ctx.tenant);
        return reply({ bindings, total: bindings.length });
      });
      host.add('POST', '/control/mqs/bindings', (_params, ctx) => {
        requireSuperAdmin(ctx);
        return reply(governance.bindOperations(ctx.tenant, ctx.body), 201);
      });
      host.add('GET', '/control/mqs/decisions', (_params, ctx) => {
        requireSuperAdmin(ctx);
        const query = ctx.url?.searchParams;
        const limit = decisionPageNumber(query?.get('limit') ?? null, 'decisions.limit');
        const before = decisionPageNumber(query?.get('before') ?? null, 'decisions.before');
        const after = decisionPageNumber(query?.get('after') ?? null, 'decisions.after');
        const chain = governance.auditChainValid(ctx.tenant);
        const page = governance.decisionsPage(ctx.tenant, {
          ...(limit === undefined ? {} : { limit }),
          ...(before === undefined ? {} : { before }),
          ...(after === undefined ? {} : { after }),
        });
        return reply({
          chainValid: chain.valid,
          length: chain.length,
          headDigest: chain.headDigest,
          entries: page.entries,
          page: {
            limit: page.limit,
            before: page.before,
            after: page.after,
            hasMore: page.hasMore,
            nextBefore: page.nextBefore,
            nextAfter: page.nextAfter,
          },
          ...(query?.get('replay') === '1' ? { replayValid: chain.valid } : {}),
        });
      });
      host.add('POST', '/control/mqs/validate', (_params, ctx) => {
        requireSuperAdmin(ctx);
        return reply(governance.validate(ctx.body));
      });
      host.add('GET', '/control/mqs/summary', (_params, ctx) => {
        requireSuperAdmin(ctx);
        return reply(governance.summary(ctx.tenant));
      });
      host.add('POST', '/', (_params, ctx) => {
        const target = readHeader(ctx.headers, 'x-amz-target');
        let protocol: SqsProtocol = typeof target === 'string' && target.length > 0 ? 'json' : 'query';
        let requestId = 'req-00000000';
        const failure = (error: unknown): MqsHttpReply => {
          const wireError = toWireError(error);
          const wire =
            protocol === 'json'
              ? encodeJsonError(wireError, requestId)
              : encodeXmlError(wireError, requestId);
          return rawReply(wire, host.lsn());
        };
        try {
          const inbound = parseSqsInbound(ctx.headers, ctx.body, ctx.url);
          protocol = inbound.protocol;
          requestId = inbound.requestId;
          const requestHost = readHeader(ctx.headers, 'host') ?? 'localhost';
          const userAgent = readHeader(ctx.headers, 'user-agent');
          const sqsContext: SqsRequestContext = {
            secure: ctx.secure === true,
            ...(ctx.remoteAddress === undefined ? {} : { sourceIp: ctx.remoteAddress }),
            ...(userAgent === undefined || userAgent.length === 0 ? {} : { userAgent }),
          };
          const dispatched = resolvedSqs.dispatch(
            ctx.tenant,
            requestHost,
            inbound.action,
            inbound.params,
            actorOf(ctx),
            sqsContext,
          );
          const encode = (result: unknown): MqsHttpReply => {
            const wire =
              inbound.protocol === 'json'
                ? encodeJsonReply(result, inbound.requestId)
                : encodeXmlReply(inbound.action, result, inbound.requestId);
            return rawReply(wire, host.lsn());
          };
          if (dispatched instanceof Promise) {
            return dispatched.then(encode, failure);
          }
          return encode(dispatched);
        } catch (error) {
          return failure(error);
        }
      });
    },
  };
}

/**
 * Test adapter that binds the MQS vocabulary to the installed db-stack
 * primitives from `@agentix-e/db-node`. Tests import this harness instead of
 * mocking authorization so vocabulary checks, operation-set judging and the
 * access check exercised by the suite are the real primitives.
 */

import {
  assignOperationSets,
  checkTenancyAccessWith,
  defineTenancyVocabulary,
  judgeOperationSet,
  registerResource,
  validateBindingWith,
  validateResourceAttributesWith,
  type Condition,
  type TenancyBinding,
} from '@agentix-e/db-node/auth';
import { canonicalJson, chainDigest } from '@agentix-e/db-node/audit';
import type {
  MqsGateway,
  MqsHttpContext,
  MqsHttpReply,
} from '../src/index.ts';
import {
  MQS_QUEUE_ATTRIBUTES,
  MQS_QUEUE_OPERATIONS,
  MQS_QUEUE_TYPE,
  MQS_SUBSCRIPTION_ATTRIBUTES,
  MQS_SUBSCRIPTION_OPERATIONS,
  MQS_SUBSCRIPTION_TYPE,
  type MqsAccessCheckInput,
  type MqsAssignmentItem,
  type MqsAssignmentResult,
  type MqsAuthzPrimitives,
  type MqsOperationVerdict,
  type MqsResourceRegistration,
  type MqsTenancyBinding,
} from '../src/governance.ts';

export const TEST_VOCABULARY = defineTenancyVocabulary({
  resourceTypes: {
    [MQS_QUEUE_TYPE]: { operations: MQS_QUEUE_OPERATIONS, attributes: MQS_QUEUE_ATTRIBUTES },
    [MQS_SUBSCRIPTION_TYPE]: {
      operations: MQS_SUBSCRIPTION_OPERATIONS,
      attributes: MQS_SUBSCRIPTION_ATTRIBUTES,
    },
  },
});

function toTenancyBinding(binding: MqsTenancyBinding): TenancyBinding {
  return {
    selector: {
      type: binding.type,
      ...(binding.condition === undefined ? {} : { resource: binding.condition as unknown as Condition }),
    },
    effect: binding.effect,
    ...(binding.mask === undefined
      ? {}
      : { mask: binding.mask as unknown as NonNullable<TenancyBinding['mask']> }),
  };
}

export function testAuthzPrimitives(): MqsAuthzPrimitives {
  return {
    operations: TEST_VOCABULARY.operations,
    validateResourceAttributes(resourceType, attributes) {
      validateResourceAttributesWith(TEST_VOCABULARY, resourceType, attributes);
    },
    validateBinding(binding) {
      validateBindingWith(TEST_VOCABULARY, toTenancyBinding(binding));
    },
    registerResource(registration: MqsResourceRegistration) {
      registerResource({
        resourceId: registration.resourceId,
        operations: [...registration.operations],
        source: registration.source,
        integrity: registration.integrity,
      });
    },
    judgeOperationSet(registered, selected, options): MqsOperationVerdict {
      const verdict = judgeOperationSet([...registered], [...selected], { contiguous: options.contiguous });
      return { code: verdict.code, units: verdict.units };
    },
    assignOperationSets(items: readonly MqsAssignmentItem[]): MqsAssignmentResult {
      const result = assignOperationSets(
        items.map((item) => ({
          roleId: item.roleId,
          resourceId: item.resourceId,
          operationSet: [...item.operationSet],
          registered: [...item.registered],
          ...(item.grantorOperations === undefined
            ? {}
            : { grantorOperations: [...item.grantorOperations] }),
        })),
      );
      return {
        code: result.code,
        materialized: result.materialized,
        ...(result.units === undefined ? {} : { units: result.units }),
      };
    },
    checkAccess(input: MqsAccessCheckInput) {
      const verdict = checkTenancyAccessWith(TEST_VOCABULARY, {
        tenant: { status: 'active' },
        operation: input.operation,
        role:
          input.roleOperations.length === 0
            ? null
            : {
                operations: [...input.roleOperations],
                attributes: {
                  principal: input.principal,
                  role: input.principal,
                  clearance: 'internal',
                  region: 'eu',
                },
              },
        resource: {
          type: input.resourceType,
          id: input.resourceId,
          attributes: input.resourceAttributes,
        },
        bindings: input.bindings.map(toTenancyBinding),
        context: { principal: input.principal },
      });
      return {
        allowed: verdict.allowed,
        ...(verdict.code === undefined ? {} : { code: verdict.code }),
        masked: verdict.checks.masked,
      };
    },
    canonicalize: (value) => canonicalJson(value),
    digest: (preimage) => chainDigest(preimage),
  };
}

/** Gateway options wired to the real db-stack primitives. */
export function testGatewayOptions(extra: { readonly now?: () => number; readonly statePath?: string } = {}): {
  readonly authorization: MqsAuthzPrimitives;
  readonly now?: () => number;
  readonly statePath?: string;
} {
  return { authorization: testAuthzPrimitives(), ...extra };
}

/**
 * Mount a gateway on a synchronous host for route-level tests. Long-polling
 * SQS receives return a Promise; synchronous tests assert that those paths
 * are exercised through dedicated asynchronous tests instead.
 */
export function mountMqsGateway(
  gateway: MqsGateway,
  lsn = 1,
): Map<string, (params: Record<string, string>, ctx: MqsHttpContext) => MqsHttpReply> {
  const routes = new Map<string, (params: Record<string, string>, ctx: MqsHttpContext) => MqsHttpReply>();
  gateway.register({
    lsn: () => lsn,
    add(method, pattern, handler) {
      routes.set(`${method} ${pattern}`, (params, ctx) => {
        const result = handler(params, ctx);
        if (result instanceof Promise) {
          throw new Error('async MQS route invoked through the synchronous test host');
        }
        return result;
      });
    },
  });
  return routes;
}

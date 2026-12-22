/**
 * db-stack tenancy and audit primitives bound to the MQS resource vocabulary.
 *
 * The MQS extension owns the resource types and operation verbs; this module
 * feeds them into `defineTenancyVocabulary` and wraps the `@agentix-e/db-node`
 * validation, judging, assignment, access-check and chain-digest primitives so
 * the composition root can inject them into the extension without any runtime
 * dependency from the extension back to the node package.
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
} from '@agentix-e/novadb-extension-mqs';

/** Closed MQS vocabulary: two host resource types and eighteen operations. */
export const MQS_VOCABULARY = defineTenancyVocabulary({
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

/** Build the MQS authorization port backed by the installed db-node package. */
export function createMqsAuthzPrimitives(): MqsAuthzPrimitives {
  return {
    operations: MQS_VOCABULARY.operations,
    validateResourceAttributes(resourceType, attributes) {
      validateResourceAttributesWith(MQS_VOCABULARY, resourceType, attributes);
    },
    validateBinding(binding) {
      validateBindingWith(MQS_VOCABULARY, toTenancyBinding(binding));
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
      const verdict = checkTenancyAccessWith(MQS_VOCABULARY, {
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

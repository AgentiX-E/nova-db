/**
 * Validation for the `overviewAlertSilenceRoles` server option.
 *
 * The option lists the roles permitted to create and delete Workbench
 * overview alert silences. An absent option leaves silence mutations open to
 * any caller; a present list must name 1..8 distinct printable role names of
 * at most 64 characters each. Invalid values are rejected with `ConfigError`
 * at startup.
 */
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_ROLES,
  MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_ROLE_LENGTH,
} from '@agentix-e/novadb-extension-workbench';
import { ConfigError } from '../errors.ts';

const ROLE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]*$/;

/**
 * Validate the optional `overviewAlertSilenceRoles` server option. Returns a
 * frozen role list or `null` when the option is absent.
 */
export function parseWorkbenchOverviewAlertSilenceRoles(
  value: unknown,
): readonly string[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value)) {
    throw new ConfigError('overviewAlertSilenceRoles', 'must be an array of role names');
  }
  if (value.length === 0) {
    throw new ConfigError('overviewAlertSilenceRoles', 'must contain at least one role');
  }
  if (value.length > MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_ROLES) {
    throw new ConfigError(
      'overviewAlertSilenceRoles',
      `must contain at most ${MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_ROLES} roles`,
    );
  }
  const roles: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const role = value[index];
    if (
      typeof role !== 'string' ||
      role.length > MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_ROLE_LENGTH ||
      !ROLE_PATTERN.test(role)
    ) {
      throw new ConfigError(
        `overviewAlertSilenceRoles[${index}]`,
        `must be a role name of at most ${MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_ROLE_LENGTH} printable characters`,
      );
    }
    if (seen.has(role)) {
      throw new ConfigError(`overviewAlertSilenceRoles[${index}]`, 'duplicates an earlier role');
    }
    seen.add(role);
    roles.push(role);
  }
  return Object.freeze(roles);
}

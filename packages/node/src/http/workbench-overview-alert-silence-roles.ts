/**
 * Validation for the overview alert role options.
 *
 * `overviewAlertSilenceRoles` lists the roles permitted to create, edit and
 * delete Workbench overview alert silences, `overviewAlertReceiverRoles`
 * lists the roles permitted to create, replace and remove runtime alert
 * receivers, and `overviewAlertReadRoles` lists the roles permitted to read
 * alert rules, silences, receivers and deliveries (including replaying dead
 * deliveries). An absent option leaves the guarded operations open to any
 * caller; a present list must name 1..8 distinct printable role names of at
 * most 64 characters each. Invalid values are rejected with `ConfigError` at
 * startup.
 */
import {
  MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_ROLES,
  MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_ROLE_LENGTH,
} from '@agentix-e/novadb-extension-workbench';
import { ConfigError } from '../errors.ts';

const ROLE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]*$/;

/**
 * Validate one optional role list server option named `option`. Returns a
 * frozen role list or `null` when the option is absent.
 */
export function parseWorkbenchOverviewAlertRoles(
  value: unknown,
  option: string,
): readonly string[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value)) {
    throw new ConfigError(option, 'must be an array of role names');
  }
  if (value.length === 0) {
    throw new ConfigError(option, 'must contain at least one role');
  }
  if (value.length > MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_ROLES) {
    throw new ConfigError(
      option,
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
        `${option}[${index}]`,
        `must be a role name of at most ${MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_ROLE_LENGTH} printable characters`,
      );
    }
    if (seen.has(role)) {
      throw new ConfigError(`${option}[${index}]`, 'duplicates an earlier role');
    }
    seen.add(role);
    roles.push(role);
  }
  return Object.freeze(roles);
}

/**
 * Validate the optional `overviewAlertSilenceRoles` server option. Returns a
 * frozen role list or `null` when the option is absent.
 */
export function parseWorkbenchOverviewAlertSilenceRoles(
  value: unknown,
): readonly string[] | null {
  return parseWorkbenchOverviewAlertRoles(value, 'overviewAlertSilenceRoles');
}

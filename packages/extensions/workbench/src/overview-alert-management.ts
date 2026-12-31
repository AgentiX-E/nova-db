/**
 * Workbench overview alert management views: sanitized receiver inventory
 * and route-tree counts.
 *
 * Everything in this module is pure. Receiver URLs are reduced to their
 * scheme, host and path so credentials, query strings and fragments never
 * leave the node, and secrets are exposed only as booleans stating whether a
 * bearer token or HMAC secret is configured. Counts summarise the validated
 * route tree for the Workbench management panel.
 */
import {
  type WorkbenchOverviewAlertReceiverFormat,
} from './overview-alert-chat.ts';
import type {
  WorkbenchOverviewAlertGroupingSettings,
} from './overview-alert-grouping.ts';
import type {
  WorkbenchOverviewAlertRoute,
} from './overview-alert-routing.ts';

/** Maximum number of roles that may be allowed to mutate alert silences. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_ROLES = 8;

/** Maximum length of one role name allowed to mutate alert silences. */
export const MAX_WORKBENCH_OVERVIEW_ALERT_SILENCE_ROLE_LENGTH = 64;

/** SMTP facts of an email receiver exposed to management views. */
export interface WorkbenchOverviewAlertEmailDetails {
  readonly host: string;
  readonly port: number;
  readonly username: string | null;
}

/** Validated receiver settings from which a management view is derived. */
export interface WorkbenchOverviewAlertReceiverDetails {
  readonly name: string;
  readonly url: string | null;
  readonly email?: WorkbenchOverviewAlertEmailDetails | null;
  readonly token: string | null;
  readonly secret: string | null;
  readonly timeoutMs: number;
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly retryJitterMs: number;
  readonly format: WorkbenchOverviewAlertReceiverFormat;
  readonly repeatIntervalMs: number;
}

/** Sanitized receiver inventory entry shown in the Workbench management panel. */
export interface WorkbenchOverviewAlertReceiverView {
  readonly name: string;
  /** Scheme, host and path of the receiver URL with credentials, query and fragment removed. */
  readonly endpoint: string;
  readonly format: WorkbenchOverviewAlertReceiverFormat;
  readonly timeoutMs: number;
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly retryJitterMs: number;
  readonly repeatIntervalMs: number;
  /** Whether the receiver sends a bearer token. */
  readonly authenticated: boolean;
  /** Whether the receiver signs deliveries with an HMAC-SHA256 secret. */
  readonly signed: boolean;
}

/** Inputs of {@link buildWorkbenchOverviewAlertManagementView}. */
export interface WorkbenchOverviewAlertManagementInput {
  readonly receivers: readonly WorkbenchOverviewAlertReceiverDetails[];
  readonly routes: readonly WorkbenchOverviewAlertRoute[];
  readonly inhibitionCount: number;
  readonly grouping: WorkbenchOverviewAlertGroupingSettings;
}

/** Management summary of the configured receivers, routing and grouping. */
export interface WorkbenchOverviewAlertManagementView {
  readonly receivers: readonly WorkbenchOverviewAlertReceiverView[];
  readonly receiverCount: number;
  /** Total route nodes across every nesting level. */
  readonly routeCount: number;
  readonly inhibitionCount: number;
  readonly grouping: WorkbenchOverviewAlertGroupingSettings;
}

/**
 * Reduce a receiver URL to `scheme://host[:port][/path]`, stripping embedded
 * credentials, query strings and fragments. Returns an empty string for an
 * unparseable URL so a management view never echoes raw input.
 */
export function sanitizeWorkbenchOverviewAlertEndpoint(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return '';
  }
  const pathname = parsed.pathname === '/' ? '' : parsed.pathname;
  return `${parsed.protocol}//${parsed.host}${pathname}`;
}

/**
 * Project one validated receiver into a frozen, sanitized view. Secrets are
 * replaced by the booleans `authenticated` and `signed`.
 */
export function buildWorkbenchOverviewAlertReceiverView(
  receiver: WorkbenchOverviewAlertReceiverDetails,
): WorkbenchOverviewAlertReceiverView {
  const email = receiver.email ?? null;
  const endpoint =
    email !== null
      ? `smtp://${email.host}:${email.port}`
      : receiver.url === null
        ? ''
        : sanitizeWorkbenchOverviewAlertEndpoint(receiver.url);
  return Object.freeze({
    name: receiver.name,
    endpoint,
    format: receiver.format,
    timeoutMs: receiver.timeoutMs,
    maxAttempts: receiver.maxAttempts,
    baseDelayMs: receiver.baseDelayMs,
    retryJitterMs: receiver.retryJitterMs,
    repeatIntervalMs: receiver.repeatIntervalMs,
    authenticated: receiver.token !== null || (email !== null && email.username !== null),
    signed: receiver.secret !== null,
  });
}

/** Count every node of a route tree, including nested children. */
export function countWorkbenchOverviewAlertRoutes(
  routes: readonly WorkbenchOverviewAlertRoute[],
): number {
  let count = 0;
  for (const route of routes) {
    count += 1 + countWorkbenchOverviewAlertRoutes(route.children);
  }
  return count;
}

/**
 * Whether any node of a route tree (at any nesting depth) names `receiver`.
 * A referenced receiver cannot be removed from the runtime receiver store
 * while the static route tree still dispatches to it.
 */
export function isWorkbenchOverviewAlertReceiverReferenced(
  routes: readonly WorkbenchOverviewAlertRoute[],
  receiver: string,
): boolean {
  for (const route of routes) {
    if (route.receiver === receiver) return true;
    if (isWorkbenchOverviewAlertReceiverReferenced(route.children, receiver)) return true;
  }
  return false;
}

/**
 * Build the frozen management view: sanitized receivers, total route node
 * count, inhibition count and the root grouping settings.
 */
export function buildWorkbenchOverviewAlertManagementView(
  input: WorkbenchOverviewAlertManagementInput,
): WorkbenchOverviewAlertManagementView {
  const receivers = Object.freeze(
    input.receivers.map((receiver) => buildWorkbenchOverviewAlertReceiverView(receiver)),
  );
  return Object.freeze({
    receivers,
    receiverCount: receivers.length,
    routeCount: countWorkbenchOverviewAlertRoutes(input.routes),
    inhibitionCount: input.inhibitionCount,
    grouping: Object.freeze({
      groupBy: Object.freeze([...input.grouping.groupBy]),
      groupWaitMs: input.grouping.groupWaitMs,
      groupIntervalMs: input.grouping.groupIntervalMs,
      repeatIntervalMs: input.grouping.repeatIntervalMs,
    }),
  });
}

import type { RouteMatch, Router } from './router.ts';

/** Normalised envelope returned by a control-plane route invoked in process. */
export interface ControlPlaneReply {
  readonly status: number;
  readonly results?: unknown;
}

/** Address a caller asked to execute inside the control plane. */
export interface ControlPlaneFailure {
  readonly endpoint: string;
  readonly method: string;
}

/**
 * Resolve a route for an internally forwarded control-plane call. A missing
 * path or a method mismatch is reported through the caller-supplied failure
 * factory so the host owns the error catalogue applied to it.
 */
export function resolveControlPlaneRoute<C, R>(
  router: Pick<Router<C, R>, 'match'>,
  method: string,
  pathname: string,
  fail: (failure: ControlPlaneFailure) => Error,
): RouteMatch<C, R> {
  const matched = router.match(method, pathname);
  if (matched === null || 'allowed' in matched) throw fail({ endpoint: pathname, method });
  return matched;
}

/** Execute a matched route handler and normalise its reply envelope. */
export async function executeControlPlaneRoute<
  C,
  R extends { readonly status: number; readonly results?: unknown },
>(match: RouteMatch<C, R>, context: C): Promise<ControlPlaneReply> {
  const reply = await match.handler(match.params, context);
  return {
    status: reply.status,
    ...(reply.results === undefined ? {} : { results: reply.results }),
  };
}

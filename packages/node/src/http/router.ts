export type RouteHandler<C, R> = (
  params: Record<string, string>,
  context: C,
) => Promise<R> | R;

interface RouteEntry<C, R> {
  readonly method: string;
  readonly pattern: string;
  readonly route: string;
  readonly segments: readonly string[];
  readonly handler: RouteHandler<C, R>;
}

export interface RouteMatch<C, R> {
  readonly handler: RouteHandler<C, R>;
  readonly params: Record<string, string>;
  /** Matched route template, e.g. `GET /tables/:table`. */
  readonly route: string;
}

export interface RouteMiss {
  readonly allowed: readonly string[];
}

/** Segment-based router with `:param` placeholders and method-aware misses. */
export class Router<C, R> {
  readonly #routes: RouteEntry<C, R>[] = [];

  add(method: string, pattern: string, handler: RouteHandler<C, R>): this {
    const segments = pattern.split('/').filter((s) => s.length > 0);
    const shape = segments.map((s) => (s.startsWith(':') ? ':' : s)).join('/');
    const key = `${method} ${shape}`;
    const existing = this.#routes.some(
      (r) =>
        r.method === method &&
        r.segments.map((s) => (s.startsWith(':') ? ':' : s)).join('/') === shape,
    );
    if (existing) {
      throw new Error(`duplicate route ${method} ${pattern}`);
    }
    this.#routes.push({ method, pattern, route: `${method} ${pattern}`, segments, handler });
    return this;
  }

  match(method: string, pathname: string): RouteMatch<C, R> | RouteMiss | null {
    const parts = pathname.split('/').filter((s) => s.length > 0);
    const allowed: string[] = [];
    let pathMatched = false;
    for (const route of this.#routes) {
      if (route.segments.length !== parts.length) continue;
      const params: Record<string, string> = {};
      let matched = true;
      for (let i = 0; i < route.segments.length; i += 1) {
        const pattern = route.segments[i]!;
        const actual = parts[i]!;
        if (pattern.startsWith(':')) {
          try {
            params[pattern.slice(1)] = decodeURIComponent(actual);
          } catch {
            matched = false;
            break;
          }
        } else if (pattern !== actual) {
          matched = false;
          break;
        }
      }
      if (!matched) continue;
      pathMatched = true;
      if (route.method !== method) {
        if (!allowed.includes(route.method)) allowed.push(route.method);
        continue;
      }
      return { handler: route.handler, params, route: route.route };
    }
    return pathMatched ? { allowed } : null;
  }
}

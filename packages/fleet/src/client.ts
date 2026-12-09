import { Octokit } from '@octokit/rest';
import { retry } from '@octokit/plugin-retry';
import { throttling } from '@octokit/plugin-throttling';
import { CACHE_DIR_ENV, createEtagStore, withEtagCache, type EtagStore } from './etag-cache.js';

/**
 * Minimal Octokit-like surface. All GitHub I/O in this package goes through it
 * so tests can inject a mock. `route` is an Octokit route string such as
 * `GET /repos/{owner}/{repo}/actions/secrets`.
 */
export interface GitHubClient {
  request(route: string, params?: Record<string, unknown>): Promise<{ status: number; data: any }>;
  /** Follows pagination and returns the flattened items (wrapped payloads such as `{secrets: []}` are unwrapped). */
  paginate(route: string, params?: Record<string, unknown>): Promise<any[]>;
  /**
   * Optional GraphQL transport used to batch reads. On partial failure it rejects with an error carrying the
   * partial `data` and the `errors` list (as Octokit's GraphqlResponseError does).
   */
  graphql?(query: string, variables?: Record<string, unknown>): Promise<any>;
}

export function tokenFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const t = env.GITHUB_TOKEN || env.GH_TOKEN;
  if (!t) throw new Error('No GitHub token: set GITHUB_TOKEN or GH_TOKEN.');
  return t;
}

/** Rate-limit retries before giving up (applies to primary and secondary limits). */
export const MAX_RATE_LIMIT_RETRIES = 2;

export interface CreateClientOptions {
  /** Directory for the opt-in on-disk ETag cache (default: env CIKICK_FLEET_CACHE_DIR, else memory only). */
  cacheDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Warning sink (default: stderr). Never receives credentials. */
  warn?: (message: string) => void;
  /** Custom fetch (tests). */
  fetch?: typeof fetch;
  store?: EtagStore;
}

const FleetOctokit = Octokit.plugin(throttling, retry);

export function createClient(token: string = tokenFromEnv(), opts: CreateClientOptions = {}): GitHubClient {
  const warn = opts.warn ?? ((m: string) => console.error(m));
  const cacheDir = opts.cacheDir ?? (opts.env ?? process.env)[CACHE_DIR_ENV] ?? undefined;
  const store = opts.store ?? createEtagStore(cacheDir || undefined);
  const onLimit = (kind: string) => (retryAfter: number, options: any, _octokit: unknown, retryCount: number) => {
    const again = retryCount < MAX_RATE_LIMIT_RETRIES;
    warn(
      `cikick-fleet: ${kind} for ${options.method} ${options.url}; ` +
        (again ? `retrying in ${retryAfter}s (retry ${retryCount + 1}/${MAX_RATE_LIMIT_RETRIES})` : 'giving up'),
    );
    return again;
  };
  const octokit = new FleetOctokit({
    auth: token,
    userAgent: 'cikick-fleet',
    // request errors (incl. 304 revalidations) are surfaced to callers; do not also print them
    log: { debug: () => {}, info: () => {}, warn: (m: string) => warn(m), error: () => {} },
    ...(opts.fetch ? { request: { fetch: opts.fetch } } : {}),
    throttle: { onRateLimit: onLimit('rate limit'), onSecondaryRateLimit: onLimit('secondary rate limit') },
    // 304 is a conditional-request hit handled by the ETag cache, not a failure to retry
    retry: { doNotRetry: [400, 401, 403, 404, 410, 422, 451, 304] },
  });
  octokit.hook.wrap('request', (request: any, options: any) => {
    const { method, url } = octokit.request.endpoint.parse(options);
    // Octokit hooks bind the original options to `request`, so headers must be set on that object in place.
    const send = (o: any) => {
      options.headers = o.headers;
      return request(options);
    };
    return withEtagCache(send, options, `${method} ${url}`, store);
  });
  return {
    request: (route, params) => octokit.request(route, params as any) as Promise<{ status: number; data: any }>,
    paginate: (route, params) => octokit.paginate(route, { per_page: 100, ...params } as any) as Promise<any[]>,
    graphql: (query, variables) => octokit.graphql(query, variables as any) as Promise<any>,
  };
}

export function errorStatus(e: unknown): number | undefined {
  return typeof e === 'object' && e !== null && 'status' in e ? Number((e as { status: unknown }).status) : undefined;
}

/** Run a GET and map 404 to `undefined`. */
export async function getOrUndefined(
  client: GitHubClient,
  route: string,
  params?: Record<string, unknown>,
): Promise<any | undefined> {
  try {
    return (await client.request(route, params)).data;
  } catch (e) {
    if (errorStatus(e) === 404) return undefined;
    throw e;
  }
}

export function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

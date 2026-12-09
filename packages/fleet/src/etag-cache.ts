import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Environment variable that opts in to an on-disk ETag cache at the given directory. */
export const CACHE_DIR_ENV = 'CIKICK_FLEET_CACHE_DIR';

export interface CachedResponse {
  etag: string;
  status: number;
  headers: Record<string, string>;
  data: unknown;
}

export interface EtagStore {
  get(key: string): CachedResponse | undefined;
  set(key: string, entry: CachedResponse): void;
}

/** In-memory store, optionally backed by files in `dir` (one JSON file per key). Disk errors are ignored. */
export function createEtagStore(dir?: string): EtagStore {
  const mem = new Map<string, CachedResponse>();
  const file = (key: string) => (dir ? join(dir, createHash('sha256').update(key).digest('hex') + '.json') : undefined);
  let dirReady = false;
  return {
    get(key) {
      const hit = mem.get(key);
      if (hit) return hit;
      const f = file(key);
      if (!f) return undefined;
      try {
        const entry = JSON.parse(readFileSync(f, 'utf8')) as CachedResponse & { key?: string };
        if (entry.key !== key || typeof entry.etag !== 'string') return undefined;
        mem.set(key, entry);
        return entry;
      } catch {
        return undefined;
      }
    },
    set(key, entry) {
      mem.set(key, entry);
      const f = file(key);
      if (!f) return;
      try {
        if (!dirReady) {
          mkdirSync(dir!, { recursive: true, mode: 0o700 });
          dirReady = true;
        }
        writeFileSync(f, JSON.stringify({ key, ...entry }), { mode: 0o600 });
      } catch {
        // the cache is best-effort
      }
    },
  };
}

interface ReqOptions {
  method?: string;
  headers?: Record<string, unknown>;
}
interface Res {
  status: number;
  headers: Record<string, unknown>;
  data: unknown;
}

const isNotModified = (e: unknown) =>
  typeof e === 'object' && e !== null && 'status' in e && (e as { status: unknown }).status === 304;

function plainHeaders(h: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h ?? {})) if (typeof v === 'string') out[k] = v;
  return out;
}

/**
 * Pure conditional-request wrapper. For GETs it sends `If-None-Match` when an ETag is cached and returns the cached
 * response on 304 (Octokit throws a 304 error, a resolved 304 response is handled too). Non-GET requests pass through
 * untouched and are never cached. `key` identifies the fully expanded request (method + URL).
 */
export async function withEtagCache<O extends ReqOptions, R extends Res>(
  send: (options: O) => Promise<R>,
  options: O,
  key: string,
  store: EtagStore,
): Promise<R> {
  if ((options.method ?? 'GET').toUpperCase() !== 'GET') return send(options);
  const cached = store.get(key);
  const withHeader = cached ? { ...options, headers: { ...options.headers, 'if-none-match': cached.etag } } : options;
  const fromCache = () => ({ status: cached!.status, headers: { ...cached!.headers }, data: cached!.data }) as R;
  let res: R;
  try {
    res = await send(withHeader);
  } catch (e) {
    if (cached && isNotModified(e)) return fromCache();
    throw e;
  }
  if (cached && res.status === 304) return fromCache();
  const etag = res.headers?.etag;
  if (res.status === 200 && typeof etag === 'string' && etag)
    store.set(key, { etag, status: res.status, headers: plainHeaders(res.headers), data: res.data });
  return res;
}

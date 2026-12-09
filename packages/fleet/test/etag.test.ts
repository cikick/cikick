import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createClient, createEtagStore, withEtagCache } from '../src/index.js';

type Opts = { method?: string; headers?: Record<string, unknown> };
const res = (status: number, data: unknown, headers: Record<string, string> = {}) => ({ status, headers, data });
const notModified = () => Object.assign(new Error('Not modified'), { status: 304 });

describe('withEtagCache', () => {
  it('stores ETag on 200, sends If-None-Match, and serves cached data on a thrown 304', async () => {
    const store = createEtagStore();
    const seen: Opts[] = [];
    const send = async (o: Opts) => {
      seen.push(o);
      if (o.headers?.['if-none-match'] === '"v1"') throw notModified();
      return res(200, { n: 1 }, { etag: '"v1"', link: '<next>; rel="next"' });
    };
    const first = await withEtagCache(send, { method: 'GET' }, 'GET /x', store);
    expect(first.data).toEqual({ n: 1 });
    expect(seen[0].headers?.['if-none-match']).toBeUndefined();
    const second = await withEtagCache(send, { method: 'GET' }, 'GET /x', store);
    expect(seen[1].headers?.['if-none-match']).toBe('"v1"');
    expect(second).toEqual({ status: 200, data: { n: 1 }, headers: { etag: '"v1"', link: '<next>; rel="next"' } });
  });

  it('handles a resolved 304 and refreshes the entry when the resource changed', async () => {
    const store = createEtagStore();
    let step = 0;
    const send = async (_o: Opts) => {
      step++;
      if (step === 1) return res(200, 'a', { etag: '"a"' });
      if (step === 2) return res(304, undefined, {});
      return res(200, 'b', { etag: '"b"' });
    };
    await withEtagCache(send, {}, 'k', store);
    expect((await withEtagCache(send, {}, 'k', store)).data).toBe('a');
    expect((await withEtagCache(send, {}, 'k', store)).data).toBe('b');
    expect(store.get('k')?.etag).toBe('"b"');
  });

  it('never caches or conditions non-GET requests', async () => {
    const store = createEtagStore();
    const seen: Opts[] = [];
    const send = async (o: Opts) => {
      seen.push(o);
      return res(200, 'x', { etag: '"p"' });
    };
    await withEtagCache(send, { method: 'PUT' }, 'PUT /x', store);
    await withEtagCache(send, { method: 'PUT' }, 'PUT /x', store);
    expect(store.get('PUT /x')).toBeUndefined();
    expect(seen.every((o) => o.headers?.['if-none-match'] === undefined)).toBe(true);
  });

  it('does not cache responses without an ETag and propagates other errors', async () => {
    const store = createEtagStore();
    await withEtagCache(async () => res(200, 1), {}, 'k', store);
    expect(store.get('k')).toBeUndefined();
    await expect(
      withEtagCache(async () => Promise.reject(Object.assign(new Error('nope'), { status: 404 })), {}, 'k', store),
    ).rejects.toThrow('nope');
    // a 304 with nothing cached is not swallowed
    await expect(withEtagCache(async () => Promise.reject(notModified()), {}, 'k', store)).rejects.toThrow(
      'Not modified',
    );
  });

  it('persists to disk and reloads in a fresh store', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'fleet-cache-')), 'nested');
    const a = createEtagStore(dir);
    a.set('GET /y', { etag: '"e"', status: 200, headers: { etag: '"e"' }, data: [1] });
    expect(readdirSync(dir)).toHaveLength(1);
    const b = createEtagStore(dir);
    expect(b.get('GET /y')?.data).toEqual([1]);
    expect(b.get('GET /other')).toBeUndefined();
  });
});

describe('createClient (fake fetch)', () => {
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(status === 304 ? null : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
    });

  it('revalidates GETs with ETags (304 -> cached data, no retries) and never sends it for PUT', async () => {
    const calls: { method: string; inm: string | null }[] = [];
    const fetchFn = (async (url: any, init: any) => {
      const h = new Headers(init.headers);
      calls.push({ method: init.method, inm: h.get('if-none-match') });
      if (init.method === 'PUT') return json(201, {});
      return h.get('if-none-match') === '"v1"'
        ? json(304, null, { etag: '"v1"' })
        : json(200, { ok: true }, { etag: '"v1"' });
    }) as typeof fetch;
    const client = createClient('tok', { fetch: fetchFn, warn: () => {}, env: {} });
    const a = await client.request('GET /repos/{owner}/{repo}', { owner: 'o', repo: 'r' });
    const b = await client.request('GET /repos/{owner}/{repo}', { owner: 'o', repo: 'r' });
    expect(a.data).toEqual({ ok: true });
    expect(b.data).toEqual({ ok: true });
    expect(calls.map((c) => c.inm)).toEqual([null, '"v1"']);
    await client.request('PUT /repos/{owner}/{repo}/actions/secrets/{secret_name}', {
      owner: 'o',
      repo: 'r',
      secret_name: 'S',
      encrypted_value: 'x',
      key_id: 'k',
    });
    expect(calls[2]).toEqual({ method: 'PUT', inm: null });
  });

  it('retries a primary rate limit, warning on stderr without credentials', async () => {
    const warnings: string[] = [];
    let n = 0;
    const fetchFn = (async () => {
      n++;
      return n === 1
        ? json(
            403,
            { message: 'API rate limit exceeded' },
            { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000)) },
          )
        : json(200, { ok: n });
    }) as typeof fetch;
    const client = createClient('super-secret-token', { fetch: fetchFn, warn: (m) => warnings.push(m), env: {} });
    const r = await client.request('GET /repos/{owner}/{repo}', { owner: 'o', repo: 'r' });
    expect(r.data).toEqual({ ok: 2 });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/rate limit/);
    expect(warnings.join('')).not.toContain('super-secret-token');
  }, 15000);
});

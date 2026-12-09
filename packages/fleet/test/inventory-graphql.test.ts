import { describe, expect, it } from 'vitest';
import { GENERATED_HEADER } from '@cikick/core';
import { GRAPHQL_CHUNK_SIZE, inventory } from '../src/inventory.js';
import { b64, mockClient, notFound, withGraphql } from './mock.js';

const lockJson = (v: string) => JSON.stringify({ version: 1, actions: {}, packages: { '@cikick/core': v } });
const wfText = `${GENERATED_HEADER}\n- uses: a/b@v1\n`;

interface Fx {
  lock?: string;
  wf?: Record<string, string>;
}
const FIXTURE: Record<string, Fx> = {
  a: { lock: lockJson('1.2.0'), wf: { 'ci.yml': wfText, 'notes.txt': 'x', 'b.YAML': 'name: b\n' } },
  b: { lock: lockJson('1.0.0'), wf: {} },
  c: {},
};

const restClient = () =>
  mockClient({
    'GET /repos/{owner}/{repo}/contents/{path}': (p: any) => {
      const fx = FIXTURE[p.repo];
      if (!fx) return notFound();
      if (p.path === 'cikick.lock.json')
        return fx.lock ? { type: 'file', encoding: 'base64', content: b64(fx.lock) } : notFound();
      if (p.path === '.github/workflows')
        return fx.wf
          ? Object.keys(fx.wf).map((name) => ({ type: 'file', name, path: `.github/workflows/${name}` }))
          : notFound();
      const name = p.path.split('/').pop();
      return { type: 'file', encoding: 'base64', content: b64(fx.wf![name]) };
    },
  });

const blob = (text: string) => ({ text, isTruncated: false, isBinary: false });
const node = (fx: Fx | undefined) =>
  fx && {
    lock: fx.lock ? blob(fx.lock) : null,
    wf: fx.wf
      ? {
          entries: Object.entries(fx.wf).map(([name, text]) => ({
            name,
            path: `.github/workflows/${name}`,
            type: 'blob',
            mode: 33188,
            object: blob(text),
          })),
        }
      : null,
  };

/** GraphQL mock resolving aliases against FIXTURE (repo name == fixture key). */
const resolve = (_q: string, v: Record<string, any>) => {
  const data: Record<string, any> = {};
  for (let i = 0; v[`n${i}`] !== undefined; i++) data[`r${i}`] = node(FIXTURE[v[`n${i}`]]) ?? null;
  return data;
};

describe('inventory via GraphQL', () => {
  it('matches the REST path and uses one query', async () => {
    const targets = ['acme/a', 'acme/b', 'acme/c'];
    const rest = await inventory(restClient(), targets);
    const gqlClient = withGraphql(restClient(), resolve);
    const res = await inventory(gqlClient, targets);
    expect(JSON.stringify(res)).toBe(JSON.stringify(rest));
    expect(gqlClient.gql).toHaveLength(1);
    expect(gqlClient.calls).toHaveLength(0);
    expect(gqlClient.gql[0].query).toContain('HEAD:cikick.lock.json');
  });

  it('chunks repositories', async () => {
    const targets = Array.from({ length: 60 }, (_, i) => `acme/${['a', 'b', 'c'][i % 3]}`);
    const client = withGraphql(restClient(), resolve);
    const res = await inventory(client, targets, { concurrency: 2 });
    expect(GRAPHQL_CHUNK_SIZE).toBe(25);
    expect(client.gql.map((g) => Object.keys(g.variables).length / 2)).toEqual([25, 25, 10]);
    expect(res.repos).toHaveLength(60);
    expect(res.repos.map((r) => r.adopted)).toEqual(targets.map((t) => t !== 'acme/c'));
  });

  it('handles missing repos from partial errors like REST, and falls back for other errors', async () => {
    const targets = ['acme/a', 'acme/gone', 'acme/c'];
    const rest = await inventory(restClient(), targets);
    const client = withGraphql(restClient(), (q, v) =>
      Promise.reject(
        Object.assign(new Error('partial'), {
          data: resolve(q, v),
          errors: [{ type: 'NOT_FOUND', path: ['r1'], message: 'Could not resolve' }],
        }),
      ),
    );
    const res = await inventory(client, targets);
    expect(JSON.stringify(res)).toBe(JSON.stringify(rest));
    expect(client.calls).toHaveLength(0);

    const other = withGraphql(restClient(), (q, v) =>
      Promise.reject(
        Object.assign(new Error('partial'), {
          data: { ...resolve(q, v), r2: null },
          errors: [{ type: 'FORBIDDEN', path: ['r2'], message: 'nope' }],
        }),
      ),
    );
    const res2 = await inventory(other, targets);
    expect(JSON.stringify(res2)).toBe(JSON.stringify(rest));
    expect(other.calls.length).toBeGreaterThan(0); // c re-read via REST
  });

  it('falls back to REST for truncated and binary blobs', async () => {
    const targets = ['acme/a'];
    const rest = await inventory(restClient(), targets);
    const client = withGraphql(restClient(), (q, v) => {
      const data = resolve(q, v);
      data.r0.lock = { text: '{', isTruncated: true, isBinary: false };
      data.r0.wf.entries[0].object = { text: null, isTruncated: false, isBinary: true };
      return data;
    });
    const res = await inventory(client, targets);
    expect(JSON.stringify(res)).toBe(JSON.stringify(rest));
    const paths = client.calls.map((c) => c.params.path).sort();
    expect(paths).toEqual(['.github/workflows/b.YAML'.replace('b.YAML', 'ci.yml'), 'cikick.lock.json']);
  });

  it('falls back to REST when the whole query fails', async () => {
    const targets = ['acme/a', 'acme/b', 'acme/c'];
    const rest = await inventory(restClient(), targets);
    const client = withGraphql(restClient(), () => Promise.reject(new Error('boom')));
    expect(JSON.stringify(await inventory(client, targets))).toBe(JSON.stringify(rest));
  });

  it('uses REST when graphql is absent', async () => {
    const client = restClient();
    expect(client.graphql).toBeUndefined();
    const res = await inventory(client, ['acme/a']);
    expect(res.repos[0].workflows.map((w) => w.path)).toEqual(['.github/workflows/ci.yml', '.github/workflows/b.YAML']);
  });
});

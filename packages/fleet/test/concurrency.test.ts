import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { GENERATED_HEADER } from '@cikick/core';
import {
  DEFAULT_CONCURRENCY,
  buildProgram,
  inventory,
  mapLimit,
  resolveConcurrency,
  secretsReport,
  selectNonInteractive,
  settingsDiff,
  validateConfig,
  type FleetConfig,
  type GitHubClient,
} from '../src/index.js';
import { b64, mockClient, notFound } from './mock.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wraps a client with jittered latency and tracks peak in-flight requests. */
function slow<C extends GitHubClient>(inner: C) {
  let inflight = 0;
  const stats = { peak: 0 };
  const track = async <T>(fn: () => Promise<T>): Promise<T> => {
    inflight++;
    stats.peak = Math.max(stats.peak, inflight);
    try {
      await sleep(Math.random() * 8);
      return await fn();
    } finally {
      inflight--;
    }
  };
  const client: GitHubClient = {
    request: (r, p) => track(() => inner.request(r, p)),
    paginate: (r, p) => track(() => inner.paginate(r, p)),
  };
  return { client, stats };
}

describe('mapLimit', () => {
  it('preserves input order regardless of completion order', async () => {
    const out = await mapLimit([30, 1, 15, 2, 8], 3, async (ms, i) => {
      await sleep(ms);
      return `${i}:${ms}`;
    });
    expect(out).toEqual(['0:30', '1:1', '2:15', '3:2', '4:8']);
  });

  it('never exceeds the limit and uses it fully', async () => {
    let inflight = 0;
    let peak = 0;
    await mapLimit(
      Array.from({ length: 20 }, (_, i) => i),
      4,
      async () => {
        inflight++;
        peak = Math.max(peak, inflight);
        await sleep(3);
        inflight--;
      },
    );
    expect(peak).toBe(4);
  });

  it('handles empty input, limit above length, and limit 1 (sequential)', async () => {
    expect(await mapLimit([], 5, async (x) => x)).toEqual([]);
    expect(await mapLimit([1, 2], 50, async (x) => x * 2)).toEqual([2, 4]);
    const order: number[] = [];
    await mapLimit([1, 2, 3], 1, async (x) => {
      await sleep(5 - x);
      order.push(x);
    });
    expect(order).toEqual([1, 2, 3]);
  });

  it('rejects with the first error and stops starting new work', async () => {
    const started: number[] = [];
    await expect(
      mapLimit([1, 2, 3, 4, 5, 6], 1, async (x) => {
        started.push(x);
        if (x === 2) throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(started).toEqual([1, 2]);
  });

  it('rejects invalid limits', async () => {
    await expect(mapLimit([1], 0, async (x) => x)).rejects.toThrow(/concurrency/);
    await expect(mapLimit([1], 1.5, async (x) => x)).rejects.toThrow(/concurrency/);
  });

  it('resolves flag > config > default', () => {
    expect(resolveConcurrency(undefined, undefined)).toBe(DEFAULT_CONCURRENCY);
    expect(resolveConcurrency(undefined, 3)).toBe(3);
    expect(resolveConcurrency(2, 3)).toBe(2);
  });
});

describe('parallel scans stay deterministic', () => {
  const repos = ['acme/a', 'acme/b', 'acme/c', 'acme/d', 'acme/e'];

  it('inventory: same result for concurrency 1 and 8, bounded in-flight', async () => {
    const lock = b64(JSON.stringify({ version: 1, actions: {}, packages: { '@cikick/core': '1.0.0' } }));
    const handlers = {
      'GET /repos/{owner}/{repo}/contents/{path}': (p: any) => {
        if (p.path === 'cikick.lock.json')
          return p.repo === 'c' ? notFound() : { type: 'file', encoding: 'base64', content: lock };
        if (p.path === '.github/workflows')
          return ['z', 'a', 'm'].map((n) => ({ type: 'file', name: `${n}.yml`, path: `.github/workflows/${n}.yml` }));
        return { type: 'file', encoding: 'base64', content: b64(`${GENERATED_HEADER}\n- uses: x/${p.repo}@v1\n`) };
      },
    };
    const seq = await inventory(mockClient(handlers), repos, { concurrency: 1 });
    const s = slow(mockClient(handlers));
    const par = await inventory(s.client, repos, { concurrency: 8 });
    expect(par).toEqual(seq);
    expect(par.repos.map((r) => r.repo)).toEqual(repos);
    expect(par.repos[0].workflows.map((w) => w.path)).toEqual([
      '.github/workflows/z.yml',
      '.github/workflows/a.yml',
      '.github/workflows/m.yml',
    ]);
    expect(s.stats.peak).toBeGreaterThan(1);
    const s2 = slow(mockClient(handlers));
    await inventory(s2.client, repos, { concurrency: 1 });
    // one repo at a time; inside it the lock read and the directory listing overlap (2 requests)
    expect(s2.stats.peak).toBeLessThanOrEqual(2);
  });

  it('settings: ruleset details and independent reads in parallel, same diff as sequential', async () => {
    const handlers = {
      'GET /repos/{owner}/{repo}/actions/permissions': (p: any) =>
        p.repo === 'b' ? notFound() : { enabled: true, allowed_actions: 'selected' },
      'GET /repos/{owner}/{repo}/actions/permissions/workflow': {
        default_workflow_permissions: 'write',
        can_approve_pull_request_reviews: true,
      },
      'GET /repos/{owner}/{repo}/actions/permissions/selected-actions': {
        github_owned_allowed: true,
        verified_allowed: false,
        patterns_allowed: ['a/*'],
      },
      'GET /repos/{owner}/{repo}/rulesets': [
        { id: 1, enforcement: 'active', target: 'branch' },
        { id: 2, enforcement: 'disabled', target: 'branch' },
        { id: 3, enforcement: 'active', target: 'branch' },
        { id: 4, enforcement: 'active', target: 'tag' },
      ],
      'GET /repos/{owner}/{repo}/rulesets/{ruleset_id}': (p: any) => ({
        conditions: { ref_name: { include: p.ruleset_id === 1 ? ['refs/heads/other'] : ['~DEFAULT_BRANCH'] } },
      }),
      'GET /repos/{owner}/{repo}/branches/{branch}/protection': notFound,
    };
    const policy = {
      defaultWorkflowPermissions: 'read' as const,
      selectedActions: { verifiedAllowed: true },
      requireRuleset: { branch: 'main' },
    };
    const seq = await settingsDiff(mockClient(handlers), repos, policy, { concurrency: 1 });
    const s = slow(mockClient(handlers));
    const par = await settingsDiff(s.client, repos, policy, { concurrency: 8 });
    expect(par).toEqual(seq);
    expect(par.map((r) => r.repo)).toEqual(repos);
    expect(par[1].error).toMatch(/Not Found/);
    expect(par[0].diffs.find((d) => d.key === 'ruleset(main)')).toMatchObject({ status: 'ok', actual: 'ruleset' });
  });

  it('secrets report: same rows for concurrency 1 and 8, errors stay in order', async () => {
    const cfg: FleetConfig = {
      repos,
      secretPolicies: [
        { name: 'T', scope: 'repo', maxAgeDays: 10 },
        { name: 'K', scope: 'env', environment: 'prod', maxAgeDays: 10 },
      ],
    };
    const handlers = {
      'GET /repos/{owner}/{repo}/actions/secrets': (p: any) =>
        p.repo === 'b' ? notFound() : [{ name: 'T', updated_at: '2026-05-30T00:00:00Z' }],
      'GET /repos/{owner}/{repo}/environments': [{ name: 'prod' }, { name: 'dev' }],
      'GET /repos/{owner}/{repo}/environments/{environment_name}/secrets': (p: any) => [
        { name: p.environment_name === 'prod' ? 'K' : 'D', updated_at: '2026-05-30T00:00:00Z' },
      ],
    };
    const now = new Date('2026-06-01T00:00:00Z');
    const seq = await secretsReport(mockClient(handlers), cfg, repos, { now, concurrency: 1 });
    const par = await secretsReport(slow(mockClient(handlers)).client, cfg, repos, { now, concurrency: 8 });
    expect(par).toEqual(seq);
    expect(par.errors.map((e) => e.repo)).toEqual(['acme/b']);
    const names = par.rows.filter((r) => r.repo === 'acme/a').map((r) => `${r.scope}:${r.environment ?? ''}:${r.name}`);
    expect(names).toEqual(['repo::T', 'env:prod:K', 'env:dev:D']);
  });

  it('select --add: reports the first failure in input order', async () => {
    const client = mockClient({
      'GET /repos/{owner}/{repo}': (p: any) => ({ permissions: { admin: p.repo !== 'x' && p.repo !== 'y' } }),
    });
    const s = slow(client);
    await expect(
      selectNonInteractive(s.client, { repos: [] }, { add: ['acme/ok', 'acme/x', 'acme/y'] }, { concurrency: 3 }),
    ).rejects.toThrow('acme/x');
    const cfg = await selectNonInteractive(s.client, { repos: [] }, { add: ['acme/ok', 'acme/z'] });
    expect(cfg.repos).toEqual(['acme/ok', 'acme/z']);
  });
});

describe('environment scan skipping', () => {
  const now = new Date('2026-06-01T00:00:00Z');
  const handlers = {
    'GET /repos/{owner}/{repo}/actions/secrets': [{ name: 'T', updated_at: '2026-05-30T00:00:00Z' }],
    'GET /repos/{owner}/{repo}/environments': [{ name: 'prod' }],
    'GET /repos/{owner}/{repo}/environments/{environment_name}/secrets': [
      { name: 'K', updated_at: '2026-05-30T00:00:00Z' },
    ],
  };
  const envCalls = (c: { calls: { route: string }[] }) => c.calls.filter((x) => x.route.includes('environments'));

  it('skips environments when no policy for the repo has env scope', async () => {
    const client = mockClient(handlers);
    const cfg: FleetConfig = { repos: ['acme/a'], secretPolicies: [{ name: 'T', scope: 'repo', maxAgeDays: 10 }] };
    const rep = await secretsReport(client, cfg, cfg.repos, { now });
    expect(envCalls(client)).toHaveLength(0);
    expect(rep.rows.map((r) => r.name)).toEqual(['T']);
    expect(rep.envSkipped).toEqual(['acme/a']);
  });

  it('allEnvs scans every repo and reports nothing skipped', async () => {
    const client = mockClient(handlers);
    const rep = await secretsReport(client, { repos: ['acme/a'] }, ['acme/a'], { now, allEnvs: true });
    expect(envCalls(client).length).toBeGreaterThan(0);
    expect(rep.envSkipped).toEqual([]);
    expect(rep.rows.some((r) => r.scope === 'env' && r.status === 'untracked')).toBe(true);
  });

  it('skips environments when no policies exist at all', async () => {
    const client = mockClient(handlers);
    await secretsReport(client, { repos: ['acme/a'] }, ['acme/a'], { now });
    expect(envCalls(client)).toHaveLength(0);
  });

  it('only scans repos an env policy applies to', async () => {
    const client = mockClient(handlers);
    const cfg: FleetConfig = {
      repos: ['acme/a', 'acme/b'],
      secretPolicies: [{ name: 'K', scope: 'env', environment: 'prod', maxAgeDays: 10, repos: ['acme/a'] }],
    };
    await secretsReport(client, cfg, cfg.repos, { now });
    const scanned = new Set(envCalls(client).map((c) => c.params.repo));
    expect([...scanned]).toEqual(['a']);
    expect((await secretsReport(mockClient(handlers), cfg, cfg.repos, { now })).envSkipped).toEqual(['acme/b']);
  });
});

describe('concurrency config and flag', () => {
  it('validates the config option', () => {
    expect(validateConfig({ repos: ['a/b'], concurrency: 4 }).concurrency).toBe(4);
    expect(() => validateConfig({ repos: ['a/b'], concurrency: 0 })).toThrow(/concurrency/);
    expect(() => validateConfig({ repos: ['a/b'], concurrency: 'x' })).toThrow(/concurrency/);
  });

  it('--concurrency limits in-flight inventory requests; invalid values are rejected', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-'));
    const file = join(dir, 'cikick.fleet.json');
    const names = Array.from({ length: 10 }, (_, i) => `acme/r${i}`);
    writeFileSync(file, JSON.stringify({ repos: names }));
    const lines: string[] = [];
    const run = (client: GitHubClient, extra: string[]) =>
      buildProgram({ client, out: (s) => lines.push(s) }).parseAsync(['node', 'x', '-c', file, 'inventory', ...extra]);
    // each repo issues 2 parallel requests (lock + dir listing); notFound after a delay
    const s = slow(mockClient({ 'GET /repos/{owner}/{repo}/contents/{path}': notFound }));
    await run(s.client, ['--concurrency', '1']);
    expect(s.stats.peak).toBeLessThanOrEqual(2);
    const s3 = slow(mockClient({ 'GET /repos/{owner}/{repo}/contents/{path}': notFound }));
    await run(s3.client, ['--concurrency', '5']);
    expect(s3.stats.peak).toBeGreaterThan(2);
    expect(s3.stats.peak).toBeLessThanOrEqual(10);
    const exit = vi.spyOn(process, 'exit').mockImplementation(((c?: number) => {
      throw new Error(`exit ${c}`);
    }) as never);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await expect(run(s.client, ['--concurrency', '0'])).rejects.toThrow('exit 1');
      expect(err.mock.calls.join('')).toMatch(/integer >= 1/);
    } finally {
      exit.mockRestore();
      err.mockRestore();
    }
  });
});

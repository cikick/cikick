import sodium from 'libsodium-wrappers';
import { errMessage, getOrUndefined, type GitHubClient } from './client.js';
import { mapLimit, normalizeConcurrency, type ScanOptions } from './concurrency.js';
import { parseRepo, resolveTargets } from './selection.js';
import { sh, type SecretDef } from '@cikick/core';
import type { FleetConfig, Rotation, SecretPolicy } from './types.js';

/** Tagged template for Markdown text: strips the common indentation (and re-indents interpolated multi-line values). */
export const md = sh;

/** Rotation as display lines: arrays become a numbered list, strings are kept as written. */
export function formatRotation(r: Rotation): string[] {
  return typeof r === 'string' ? r.split('\n') : r.map((s, i) => `${i + 1}. ${s}`);
}

export interface FromSecretOptions {
  /** Repos this policy targets (owner/repo). Omit (with `group`) for every selected repo. */
  repos?: string[];
  group?: string;
  /** Override the secret name, e.g. when a workflow was configured with a custom secret name. */
  name?: string;
  environment?: string;
  /** Fleet-side max age. Acts as a ceiling: the stricter of this and the definition's value wins. */
  maxAgeDays?: number;
  /** Replace the definition's rotation steps (e.g. with org-specific steps). */
  rotation?: Rotation;
}

/**
 * Build a fleet `SecretPolicy` from a secret definition exported by a workflow package
 * (`defineSecret(...)` in `@cikick/core`), so max age and rotation steps live with the workflow.
 */
export function fromSecret(def: SecretDef, opts: FromSecretOptions = {}): SecretPolicy {
  const scope = def.scope ?? 'repo';
  if (scope === 'org')
    throw new Error(`fromSecret(${def.name}): org-scoped secrets are not supported by fleet policies`);
  const environment = opts.environment ?? def.environment;
  if (scope === 'env' && !environment)
    throw new Error(`fromSecret(${def.name}): env-scoped secret needs an environment`);
  const ages = [def.maxAgeDays, opts.maxAgeDays].filter((n): n is number => n !== undefined);
  const maxAgeDays = ages.length ? Math.min(...ages) : DEFAULT_MAX_AGE_DAYS;
  const rotation = opts.rotation ?? def.rotation;
  const p: SecretPolicy = { name: opts.name ?? def.name, scope, maxAgeDays };
  if (scope === 'env') p.environment = environment;
  if (rotation !== undefined) p.rotation = typeof rotation === 'string' ? rotation : [...rotation];
  if (opts.repos) p.repos = opts.repos;
  if (opts.group) p.group = opts.group;
  return p;
}

export const DEFAULT_MAX_AGE_DAYS = 180;
const DAY = 86_400_000;

export type SecretStatus = 'ok' | 'stale' | 'missing' | 'untracked' | 'untracked-stale';

export interface SecretRow {
  repo: string;
  name: string;
  scope: 'repo' | 'env';
  environment?: string;
  updatedAt?: string;
  ageDays?: number;
  maxAgeDays?: number;
  /** Rotation steps from the matching policy, if any. */
  rotation?: Rotation;
  status: SecretStatus;
}

export interface SecretsReport {
  now: string;
  rows: SecretRow[];
  errors: { repo: string; error: string }[];
  /** Repos whose environment secrets were not listed (no env-scoped policy applies; pass `allEnvs` to scan them). */
  envSkipped: string[];
}

interface FoundSecret {
  name: string;
  scope: 'repo' | 'env';
  environment?: string;
  updated_at: string;
}

export interface ListSecretsOptions extends ScanOptions {
  /** List environments and their secrets (default true). Skipped when no policy needs them. */
  includeEnvironments?: boolean;
}

export async function listRepoSecrets(
  client: GitHubClient,
  full: string,
  opts: ListSecretsOptions = {},
): Promise<FoundSecret[]> {
  const { owner, repo } = parseRepo(full);
  const found: FoundSecret[] = [];
  const envsP =
    opts.includeEnvironments === false
      ? Promise.resolve([] as any[])
      : client.paginate('GET /repos/{owner}/{repo}/environments', { owner, repo }).catch((e) => {
          if ((e as { status?: number }).status !== 404) throw e;
          return [] as any[];
        });
  const [repoSecrets, envs] = await Promise.all([
    client.paginate('GET /repos/{owner}/{repo}/actions/secrets', { owner, repo }),
    envsP,
  ]);
  for (const s of repoSecrets) found.push({ name: s.name, scope: 'repo', updated_at: s.updated_at });
  const envSecrets = await mapLimit(envs, normalizeConcurrency(opts.concurrency), (env) =>
    client.paginate('GET /repos/{owner}/{repo}/environments/{environment_name}/secrets', {
      owner,
      repo,
      environment_name: env.name,
    }),
  );
  envs.forEach((env, i) => {
    for (const s of envSecrets[i])
      found.push({ name: s.name, scope: 'env', environment: env.name, updated_at: s.updated_at });
  });
  return found;
}

export function policyTargets(config: FleetConfig, policy: SecretPolicy, targets: string[]): string[] {
  const scoped = resolveTargets(config, { repos: policy.repos, group: policy.group });
  const t = new Set(targets);
  return scoped.filter((r) => t.has(r));
}

function age(updatedAt: string, now: Date): number {
  return Math.floor((now.getTime() - new Date(updatedAt).getTime()) / DAY);
}

export async function secretsReport(
  client: GitHubClient,
  config: FleetConfig,
  targets: string[],
  opts: { now?: Date; maxAgeDays?: number; concurrency?: number; allEnvs?: boolean } = {},
): Promise<SecretsReport> {
  const now = opts.now ?? new Date();
  const defaultMax = opts.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS;
  const policies = config.secretPolicies ?? [];
  const perRepo = await mapLimit(targets, normalizeConcurrency(opts.concurrency), async (repo) => {
    const rows: SecretRow[] = [];
    let found: FoundSecret[];
    let includeEnvironments = false;
    try {
      // environments are only listed when some policy for this repo targets env scope
      includeEnvironments =
        opts.allEnvs === true || policies.some((p) => p.scope === 'env' && policyTargets(config, p, [repo]).length > 0);
      found = await listRepoSecrets(client, repo, { includeEnvironments, concurrency: opts.concurrency });
    } catch (e) {
      return { rows, error: errMessage(e), envSkipped: false };
    }
    const matched = new Set<FoundSecret>();
    for (const p of policies) {
      if (!policyTargets(config, p, [repo]).length) continue;
      const hit = found.find(
        (s) => s.name === p.name && s.scope === p.scope && (p.scope === 'repo' || s.environment === p.environment),
      );
      const base = {
        repo,
        name: p.name,
        scope: p.scope,
        environment: p.environment,
        maxAgeDays: p.maxAgeDays,
        ...(p.rotation ? { rotation: p.rotation } : {}),
      } as const;
      if (!hit) {
        rows.push({ ...base, status: 'missing' });
        continue;
      }
      matched.add(hit);
      const a = age(hit.updated_at, now);
      rows.push({ ...base, updatedAt: hit.updated_at, ageDays: a, status: a > p.maxAgeDays ? 'stale' : 'ok' });
    }
    for (const s of found) {
      if (matched.has(s)) continue;
      const a = age(s.updated_at, now);
      rows.push({
        repo,
        name: s.name,
        scope: s.scope,
        environment: s.environment,
        updatedAt: s.updated_at,
        ageDays: a,
        maxAgeDays: defaultMax,
        status: a > defaultMax ? 'untracked-stale' : 'untracked',
      });
    }
    return { rows, error: undefined as string | undefined, envSkipped: !includeEnvironments };
  });
  const rows = perRepo.flatMap((r) => r.rows);
  const errors: SecretsReport['errors'] = [];
  perRepo.forEach((r, i) => {
    if (r.error !== undefined) errors.push({ repo: targets[i], error: r.error });
  });
  const envSkipped = targets.filter((_, i) => perRepo[i].envSkipped);
  return { now: now.toISOString(), rows, errors, envSkipped };
}

/** Rotation steps of the first policy matching this secret (name, scope/environment) for any of the targets. */
export function rotationSteps(
  config: FleetConfig,
  targets: string[],
  name: string,
  environment?: string,
): Rotation | undefined {
  return (config.secretPolicies ?? []).find(
    (p) =>
      p.rotation &&
      p.name === name &&
      (environment ? p.scope === 'env' && p.environment === environment : p.scope === 'repo') &&
      policyTargets(config, p, targets).length,
  )?.rotation;
}

/** Rows needing attention (stale/missing/untracked-stale). */
export const needsAttention = (r: SecretRow) =>
  r.status === 'stale' || r.status === 'missing' || r.status === 'untracked-stale';

export async function sealSecret(publicKeyB64: string, value: string): Promise<string> {
  await sodium.ready;
  const key = sodium.from_base64(publicKeyB64, sodium.base64_variants.ORIGINAL);
  const sealed = sodium.crypto_box_seal(sodium.from_string(value), key);
  return sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL);
}

export interface RotateOptions {
  name: string;
  environment?: string;
  value: string;
  dryRun: boolean;
}

export interface RotateResult {
  repo: string;
  name: string;
  scope: 'repo' | 'env';
  environment?: string;
  status: 'planned' | 'updated' | 'created' | 'failed';
  error?: string;
}

/** Rotate a secret across the given (already resolved) targets. The value is never included in results. */
export async function rotateSecret(
  client: GitHubClient,
  targets: string[],
  opts: RotateOptions,
): Promise<RotateResult[]> {
  const scope: 'repo' | 'env' = opts.environment ? 'env' : 'repo';
  const results: RotateResult[] = [];
  for (const full of targets) {
    const base = { repo: full, name: opts.name, scope, environment: opts.environment };
    if (opts.dryRun) {
      results.push({ ...base, status: 'planned' });
      continue;
    }
    const { owner, repo } = parseRepo(full);
    const pk = opts.environment
      ? 'GET /repos/{owner}/{repo}/environments/{environment_name}/secrets/public-key'
      : 'GET /repos/{owner}/{repo}/actions/secrets/public-key';
    const put = opts.environment
      ? 'PUT /repos/{owner}/{repo}/environments/{environment_name}/secrets/{secret_name}'
      : 'PUT /repos/{owner}/{repo}/actions/secrets/{secret_name}';
    const params = { owner, repo, environment_name: opts.environment, secret_name: opts.name };
    try {
      const key = await getOrUndefined(client, pk, params);
      if (!key)
        throw new Error(opts.environment ? `environment "${opts.environment}" not found` : 'public key not found');
      const encrypted_value = await sealSecret(key.key, opts.value);
      const res = await client.request(put, { ...params, encrypted_value, key_id: key.key_id });
      results.push({ ...base, status: res.status === 201 ? 'created' : 'updated' });
    } catch (e) {
      results.push({ ...base, status: 'failed', error: errMessage(e) });
    }
  }
  return results;
}

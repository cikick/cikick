import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createJiti } from 'jiti';
import type { FleetConfig, SecretPolicy, SettingsPolicy } from './types.js';

export const DEFAULT_CONFIG_PATH = 'cikick.fleet.json';
/** Looked up in order when no explicit path is given. */
export const CONFIG_NAMES = ['cikick.fleet.ts', 'cikick.fleet.mts', 'cikick.fleet.json'];

const isScript = (path: string) => /\.[mc]?[jt]s$/.test(path);

/** Explicit path wins; otherwise the first existing CONFIG_NAMES entry, else cikick.fleet.json. */
export function resolveConfigPath(explicit?: string, exists: (p: string) => boolean = existsSync): string {
  if (explicit) return explicit;
  return CONFIG_NAMES.find(exists) ?? DEFAULT_CONFIG_PATH;
}

/** Identity helper for typed `cikick.fleet.ts` files: `export default defineFleet({ ... })`. */
export const defineFleet = (config: FleetConfig): FleetConfig => config;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export class ConfigError extends Error {}

export function isRepoName(s: unknown): s is string {
  return typeof s === 'string' && REPO_RE.test(s);
}

function fail(path: string, msg: string): never {
  throw new ConfigError(`Invalid fleet config: ${path}: ${msg}`);
}

function repoList(v: unknown, path: string): string[] {
  if (!Array.isArray(v)) fail(path, 'expected an array of "owner/repo" strings');
  v.forEach((r, i) => {
    if (!isRepoName(r)) fail(`${path}[${i}]`, `expected "owner/repo", got ${JSON.stringify(r)}`);
  });
  return v as string[];
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function oneOf(v: unknown, path: string, allowed: string[]): void {
  if (!allowed.includes(v as string)) fail(path, `expected one of ${allowed.join(', ')}`);
}

function optBool(v: unknown, path: string): void {
  if (v !== undefined && typeof v !== 'boolean') fail(path, 'expected boolean');
}

function validateSettingsPolicy(p: unknown): SettingsPolicy {
  if (!isObj(p)) fail('settingsPolicy', 'expected an object');
  if (p.defaultWorkflowPermissions !== undefined)
    oneOf(p.defaultWorkflowPermissions, 'settingsPolicy.defaultWorkflowPermissions', ['read', 'write']);
  optBool(p.canApprovePullRequestReviews, 'settingsPolicy.canApprovePullRequestReviews');
  if (p.allowedActions !== undefined)
    oneOf(p.allowedActions, 'settingsPolicy.allowedActions', ['all', 'local_only', 'selected']);
  if (p.selectedActions !== undefined) {
    const s = p.selectedActions;
    if (!isObj(s)) fail('settingsPolicy.selectedActions', 'expected an object');
    optBool(s.githubOwnedAllowed, 'settingsPolicy.selectedActions.githubOwnedAllowed');
    optBool(s.verifiedAllowed, 'settingsPolicy.selectedActions.verifiedAllowed');
    if (
      s.patternsAllowed !== undefined &&
      !(Array.isArray(s.patternsAllowed) && s.patternsAllowed.every((x) => typeof x === 'string'))
    )
      fail('settingsPolicy.selectedActions.patternsAllowed', 'expected string[]');
  }
  if (p.requireRuleset !== undefined) {
    const r = p.requireRuleset;
    if (!isObj(r) || typeof r.branch !== 'string' || !r.branch)
      fail('settingsPolicy.requireRuleset', 'expected { branch: string }');
  }
  return p as SettingsPolicy;
}

function validateSecretPolicy(
  p: unknown,
  i: number,
  config: { repos: string[]; groups: Record<string, string[]> },
): SecretPolicy {
  const at = `secretPolicies[${i}]`;
  if (!isObj(p)) fail(at, 'expected an object');
  if (typeof p.name !== 'string' || !p.name) fail(`${at}.name`, 'expected non-empty string');
  oneOf(p.scope, `${at}.scope`, ['repo', 'env']);
  if (p.scope === 'env' && (typeof p.environment !== 'string' || !p.environment))
    fail(`${at}.environment`, 'required when scope is "env"');
  if (typeof p.maxAgeDays !== 'number' || !(p.maxAgeDays > 0)) fail(`${at}.maxAgeDays`, 'expected positive number');
  if (
    p.rotation !== undefined &&
    !(typeof p.rotation === 'string' && p.rotation.trim()) &&
    (!Array.isArray(p.rotation) || !p.rotation.length || p.rotation.some((s) => typeof s !== 'string' || !s))
  )
    fail(`${at}.rotation`, 'expected a non-empty string or array of non-empty strings');
  if (p.repos !== undefined) {
    for (const r of repoList(p.repos, `${at}.repos`))
      if (!config.repos.includes(r)) fail(`${at}.repos`, `${r} is not in "repos"`);
  }
  if (p.group !== undefined && (typeof p.group !== 'string' || !config.groups[p.group]))
    fail(`${at}.group`, `unknown group ${JSON.stringify(p.group)}`);
  return p as unknown as SecretPolicy;
}

export function validateConfig(raw: unknown): FleetConfig {
  if (!isObj(raw)) fail('$', 'expected an object');
  const repos = repoList(raw.repos, 'repos');
  const groups: Record<string, string[]> = {};
  if (raw.groups !== undefined) {
    if (!isObj(raw.groups)) fail('groups', 'expected an object of name -> repo[]');
    for (const [g, list] of Object.entries(raw.groups)) {
      groups[g] = repoList(list, `groups.${g}`);
      for (const r of groups[g]) if (!repos.includes(r)) fail(`groups.${g}`, `${r} is not in "repos"`);
    }
  }
  const cfg: FleetConfig = { repos };
  if (raw.groups !== undefined) cfg.groups = groups;
  if (raw.settingsPolicy !== undefined) cfg.settingsPolicy = validateSettingsPolicy(raw.settingsPolicy);
  if (raw.secretPolicies !== undefined) {
    if (!Array.isArray(raw.secretPolicies)) fail('secretPolicies', 'expected an array');
    cfg.secretPolicies = raw.secretPolicies.map((p, i) => validateSecretPolicy(p, i, { repos, groups }));
  }
  if (raw.concurrency !== undefined) {
    if (typeof raw.concurrency !== 'number' || !Number.isInteger(raw.concurrency) || raw.concurrency < 1)
      fail('concurrency', 'expected an integer >= 1');
    cfg.concurrency = raw.concurrency;
  }
  return cfg;
}

export async function loadConfig(path: string = resolveConfigPath()): Promise<FleetConfig> {
  if (!existsSync(path))
    throw new ConfigError(`Cannot read fleet config at ${path}. Run "cikick-fleet select" to create one.`);
  if (isScript(path)) {
    const jiti = createJiti(import.meta.url, { moduleCache: false, fsCache: false, interopDefault: true });
    let mod: unknown;
    try {
      // jiti resolves relative ids against import.meta.url (this package), not the cwd.
      mod = await jiti.import(resolve(path), { default: true });
    } catch (e) {
      throw new ConfigError(`Invalid fleet config: cannot load ${path} (${(e as Error).message})`);
    }
    return validateConfig(mod);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new ConfigError(`Invalid fleet config: ${path} is not valid JSON (${(e as Error).message})`);
  }
  return validateConfig(raw);
}

export async function loadConfigOrEmpty(path: string = resolveConfigPath()): Promise<FleetConfig> {
  return existsSync(path) ? loadConfig(path) : { repos: [] };
}

export function saveConfig(path: string, config: FleetConfig): void {
  if (isScript(path))
    throw new ConfigError(
      `${path} is code and is not rewritten: edit its "repos"/"groups" by hand (or use cikick.fleet.json with select).`,
    );
  const ordered: FleetConfig = { repos: [...config.repos].sort() };
  if (config.groups && Object.keys(config.groups).length) ordered.groups = config.groups;
  if (config.settingsPolicy) ordered.settingsPolicy = config.settingsPolicy;
  if (config.secretPolicies) ordered.secretPolicies = config.secretPolicies;
  if (config.concurrency !== undefined) ordered.concurrency = config.concurrency;
  writeFileSync(path, JSON.stringify(ordered, null, 2) + '\n');
}

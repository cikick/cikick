import { GENERATED_HEADER, LOCKFILE_NAME, type Lockfile } from '@cikick/core';
import { getOrUndefined, errMessage, type GitHubClient } from './client.js';
import { mapLimit, normalizeConcurrency, type ScanOptions } from './concurrency.js';
import { parseRepo } from './selection.js';

export interface WorkflowInfo {
  path: string;
  generated: boolean;
  usesRefs: string[];
  unpinned: string[];
}

export interface RepoInventory {
  repo: string;
  adopted: boolean;
  lock?: Lockfile;
  packages: Record<string, string>;
  workflows: WorkflowInfo[];
  unpinnedCount: number;
  error?: string;
}

export interface PackageSummary {
  name: string;
  max: string;
  versions: Record<string, string[]>; // version -> repos
  outdated: { repo: string; version: string }[];
}

export interface InventoryResult {
  repos: RepoInventory[];
  packages: PackageSummary[];
}

const SHA_RE = /^[0-9a-f]{40}$/;

/** Extract `uses:` references from workflow YAML text. Local and docker refs are ignored. */
export function extractUses(yaml: string): string[] {
  const out: string[] = [];
  for (const line of yaml.split('\n')) {
    const m = /^\s*(?:-\s+)?uses:\s*(?:"([^"]+)"|'([^']+)'|([^\s#]+))/.exec(line);
    if (!m) continue;
    const ref = m[1] ?? m[2] ?? m[3];
    if (ref.startsWith('./') || ref.startsWith('docker://')) continue;
    out.push(ref);
  }
  return out;
}

export function isUnpinned(ref: string): boolean {
  const at = ref.lastIndexOf('@');
  if (at < 0) return true;
  return !SHA_RE.test(ref.slice(at + 1));
}

export function hasGeneratedHeader(text: string): boolean {
  return text.trimStart().startsWith(GENERATED_HEADER);
}

export function analyzeWorkflow(path: string, text: string): WorkflowInfo {
  const usesRefs = extractUses(text);
  return { path, generated: hasGeneratedHeader(text), usesRefs, unpinned: usesRefs.filter(isUnpinned) };
}

function decodeFile(data: any): string {
  return Buffer.from(String(data.content ?? ''), (data.encoding as BufferEncoding) || 'base64').toString('utf8');
}

async function readText(client: GitHubClient, owner: string, repo: string, path: string): Promise<string | undefined> {
  const data = await getOrUndefined(client, 'GET /repos/{owner}/{repo}/contents/{path}', { owner, repo, path });
  if (!data || Array.isArray(data) || data.type === 'dir') return undefined;
  return decodeFile(data);
}

interface WorkflowFile {
  path: string;
  /** Text when already known (GraphQL); otherwise read via REST. */
  text?: string;
}

/** Shared by the REST and GraphQL paths so both produce identical results. */
async function buildInventory(
  full: string,
  lockText: string | undefined,
  files: WorkflowFile[],
  readFile: (path: string) => Promise<string | undefined>,
  concurrency: number,
): Promise<RepoInventory> {
  const res: RepoInventory = { repo: full, adopted: false, packages: {}, workflows: [], unpinnedCount: 0 };
  try {
    if (lockText !== undefined) {
      try {
        const lock = JSON.parse(lockText) as Lockfile;
        res.adopted = true;
        res.lock = lock;
        res.packages = lock.packages ?? {};
      } catch {
        res.error = `${LOCKFILE_NAME} is not valid JSON`;
      }
    }
    res.workflows = await mapLimit(files, concurrency, async (f) =>
      analyzeWorkflow(f.path, f.text ?? (await readFile(f.path)) ?? ''),
    );
    res.unpinnedCount = res.workflows.reduce((n, w) => n + w.unpinned.length, 0);
  } catch (e) {
    res.error = errMessage(e);
  }
  return res;
}

export async function inventoryRepo(
  client: GitHubClient,
  full: string,
  opts: ScanOptions = {},
): Promise<RepoInventory> {
  const { owner, repo } = parseRepo(full);
  const concurrency = normalizeConcurrency(opts.concurrency);
  const read = (path: string) => readText(client, owner, repo, path);
  let lockText: string | undefined;
  let files: WorkflowFile[] = [];
  try {
    const [lock, dir] = await Promise.all([
      read(LOCKFILE_NAME),
      getOrUndefined(client, 'GET /repos/{owner}/{repo}/contents/{path}', { owner, repo, path: '.github/workflows' }),
    ]);
    lockText = lock;
    files = (Array.isArray(dir) ? dir : [])
      .filter((f: any) => f.type === 'file' && /\.ya?ml$/i.test(f.name))
      .map((f: any) => ({ path: f.path ?? `.github/workflows/${f.name}` }));
  } catch (e) {
    return { repo: full, adopted: false, packages: {}, workflows: [], unpinnedCount: 0, error: errMessage(e) };
  }
  return buildInventory(full, lockText, files, read, concurrency);
}

/** Repositories per GraphQL query. Nodes stay far below GitHub's limits and a query costs ~1 point. */
export const GRAPHQL_CHUNK_SIZE = 25;

const BLOB = 'text isTruncated isBinary';

function chunkQuery(n: number): string {
  const vars = Array.from({ length: n }, (_, i) => `$o${i}: String!, $n${i}: String!`).join(', ');
  const body = Array.from(
    { length: n },
    (_, i) =>
      `r${i}: repository(owner: $o${i}, name: $n${i}) { ` +
      `lock: object(expression: "HEAD:${LOCKFILE_NAME}") { ... on Blob { ${BLOB} } } ` +
      `wf: object(expression: "HEAD:.github/workflows") { ... on Tree { entries { name path type mode ` +
      `object { ... on Blob { ${BLOB} } } } } } }`,
  ).join(' ');
  return `query(${vars}) { ${body} }`;
}

const SYMLINK_MODE = 0o120000;

/** A blob's text, or `undefined` when it must be re-read via REST (truncated / binary / missing text). */
function blobText(blob: any): string | undefined {
  if (!blob || blob.isTruncated || blob.isBinary || typeof blob.text !== 'string') return undefined;
  return blob.text;
}

async function inventoryChunk(
  client: GitHubClient,
  graphql: NonNullable<GitHubClient['graphql']>,
  targets: string[],
  opts: ScanOptions,
): Promise<RepoInventory[]> {
  const parsed = targets.map((t) => parseRepo(t));
  const variables: Record<string, unknown> = {};
  parsed.forEach((p, i) => {
    variables[`o${i}`] = p.owner;
    variables[`n${i}`] = p.repo;
  });
  let data: any;
  let errors: any[] = [];
  try {
    data = await graphql(chunkQuery(targets.length), variables);
  } catch (e: any) {
    // Partial result (GraphqlResponseError): keep the data, reconcile per repo. Anything else: use REST.
    if (e && typeof e === 'object' && e.data && typeof e.data === 'object') {
      data = e.data;
      errors = Array.isArray(e.errors) ? e.errors : [];
    } else {
      return mapLimit(targets, normalizeConcurrency(opts.concurrency), (t) => inventoryRepo(client, t, opts));
    }
  }
  const concurrency = normalizeConcurrency(opts.concurrency);
  return Promise.all(
    targets.map(async (full, i) => {
      const alias = `r${i}`;
      const node = data?.[alias];
      const own = errors.filter((er) => Array.isArray(er?.path) && er.path[0] === alias);
      const fallback = () => inventoryRepo(client, full, opts);
      if (node === null || node === undefined) {
        // REST maps a missing repository to an empty (not adopted, no error) result.
        if (own.length > 0 && own.every((er) => er.type === 'NOT_FOUND')) {
          return { repo: full, adopted: false, packages: {}, workflows: [], unpinnedCount: 0 } as RepoInventory;
        }
        return fallback();
      }
      if (own.length > 0) return fallback();
      const { owner, repo } = parsed[i];
      const read = (path: string) => readText(client, owner, repo, path);
      let lockText: string | undefined;
      try {
        if (node.lock && 'text' in node.lock) {
          lockText = blobText(node.lock);
          if (lockText === undefined) lockText = await read(LOCKFILE_NAME);
        }
      } catch (e) {
        return { repo: full, adopted: false, packages: {}, workflows: [], unpinnedCount: 0, error: errMessage(e) };
      }
      const entries: any[] = Array.isArray(node.wf?.entries) ? node.wf.entries : [];
      const files = entries
        .filter((f) => f.type === 'blob' && f.mode !== SYMLINK_MODE && /\.ya?ml$/i.test(f.name))
        .map((f): WorkflowFile => ({ path: f.path ?? `.github/workflows/${f.name}`, text: blobText(f.object) }));
      return buildInventory(full, lockText, files, read, concurrency);
    }),
  );
}

/** Compare dotted numeric versions (prerelease suffix ignored beyond numeric core). */
export function compareVersions(a: string, b: string): number {
  const pa = a
    .split(/[-+]/)[0]
    .split('.')
    .map((x) => parseInt(x, 10) || 0);
  const pb = b
    .split(/[-+]/)[0]
    .split('.')
    .map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

export function summarizePackages(repos: RepoInventory[]): PackageSummary[] {
  const byName = new Map<string, Map<string, string[]>>();
  for (const r of repos) {
    for (const [name, version] of Object.entries(r.packages)) {
      const vm = byName.get(name) ?? new Map<string, string[]>();
      vm.set(version, [...(vm.get(version) ?? []), r.repo]);
      byName.set(name, vm);
    }
  }
  return [...byName.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, vm]) => {
      const versions = [...vm.keys()].sort(compareVersions);
      const max = versions[versions.length - 1];
      return {
        name,
        max,
        versions: Object.fromEntries(versions.map((v) => [v, vm.get(v)!])),
        outdated: versions
          .filter((v) => compareVersions(v, max) < 0)
          .flatMap((v) => vm.get(v)!.map((repo) => ({ repo, version: v }))),
      };
    });
}

export async function inventory(
  client: GitHubClient,
  targets: string[],
  opts: ScanOptions = {},
): Promise<InventoryResult> {
  const concurrency = normalizeConcurrency(opts.concurrency);
  const { graphql } = client;
  let repos: RepoInventory[];
  if (graphql) {
    const bound = graphql.bind(client);
    const chunks: string[][] = [];
    for (let i = 0; i < targets.length; i += GRAPHQL_CHUNK_SIZE) chunks.push(targets.slice(i, i + GRAPHQL_CHUNK_SIZE));
    repos = (await mapLimit(chunks, concurrency, (c) => inventoryChunk(client, bound, c, opts))).flat();
  } else {
    repos = await mapLimit(targets, concurrency, (t) => inventoryRepo(client, t, opts));
  }
  return { repos, packages: summarizePackages(repos) };
}

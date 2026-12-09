import { readFileSync } from 'node:fs';
import { Command, InvalidArgumentError } from 'commander';
import pc from 'picocolors';
import { createClient, type GitHubClient } from './client.js';
import { resolveConcurrency } from './concurrency.js';
import { loadConfig, loadConfigOrEmpty, resolveConfigPath, saveConfig } from './config.js';
import { inventory } from './inventory.js';
import { withLoader } from './loader.js';
import { writeHtmlReport } from './report.js';
import {
  DEFAULT_MAX_AGE_DAYS,
  needsAttention,
  formatRotation,
  rotateSecret,
  rotationSteps,
  secretsReport,
} from './secrets.js';
import { applyChosen, listAdminRepos, selectNonInteractive } from './select.js';
import { resolveTargets } from './selection.js';
import { settingsApply, settingsDiff } from './settings.js';

export interface CliDeps {
  client?: GitHubClient;
  out?: (s: string) => void;
  readStdin?: () => string;
  env?: NodeJS.ProcessEnv;
  /** interactive checkbox: returns chosen repo names */
  choose?: (choices: { name: string; checked: boolean }[]) => Promise<string[]>;
  /** interactive prompts for `secrets rotate` (default: @inquirer/prompts). Presence forces interactive mode. */
  prompts?: RotatePrompts;
}

export interface RotatePrompts {
  input(message: string): Promise<string>;
  /** masked input */
  password(message: string): Promise<string>;
  /** multi-select; returns the chosen values */
  checkbox(message: string, choices: string[]): Promise<string[]>;
  confirm(message: string): Promise<boolean>;
}

async function inquirerPrompts(): Promise<RotatePrompts> {
  const p = await import('@inquirer/prompts');
  return {
    input: (message) => p.input({ message }),
    password: (message) => p.password({ message, mask: '*' }),
    checkbox: (message, choices) =>
      p.checkbox({ message, pageSize: 20, choices: choices.map((c) => ({ value: c, name: c })) }),
    confirm: (message) => p.confirm({ message, default: false }),
  };
}

const parseConcurrency = (v: string): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError('expected an integer >= 1');
  return n;
};

const list = (v: string, prev: string[] = []) => [
  ...prev,
  ...v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
];

export function buildProgram(deps: CliDeps = {}): Command {
  const out = deps.out ?? ((s: string) => console.log(s));
  const client = () => (deps.client ??= createClient());
  const program = new Command('cikick-fleet').description(
    'Fleet control plane for a user-selected set of repositories',
  );
  program.option('-c, --config <path>', 'fleet config (default: cikick.fleet.ts, else cikick.fleet.json)');
  const cfgPath = () => resolveConfigPath(program.opts().config as string | undefined);
  const narrow = (c: Command) =>
    c
      .option('--repos <names...>', 'narrow to these selected repos (owner/repo)')
      .option('--group <name>', 'narrow to a group');
  const targets = async (o: { repos?: string[]; group?: string }) => {
    const repos = o.repos?.flatMap((r) => r.split(',')).filter(Boolean);
    return resolveTargets(await loadConfig(cfgPath()), { repos, group: o.group });
  };
  /** Commands that scan many repos in parallel. */
  const scan = (c: Command) =>
    c.option(
      '--concurrency <n>',
      'max parallel GitHub lookups (default: "concurrency" in the fleet config, else 8)',
      parseConcurrency,
    );
  const conc = (o: { concurrency?: number }, cfg: { concurrency?: number }) =>
    resolveConcurrency(o.concurrency, cfg.concurrency);

  program
    .command('select')
    .description('choose the repositories the fleet operates on (writes cikick.fleet.json)')
    .option('--owner <owner>', 'only list repos of this owner')
    .option('--filter <glob>', 'only list repos matching this glob')
    .option('--add <repos...>', 'add repos non-interactively', list)
    .option('--remove <repos...>', 'remove repos non-interactively', list)
    .option('--group <name>', 'also assign to / edit this group')
    .option('--concurrency <n>', 'max parallel repository checks (default 8)', parseConcurrency)
    .action(async (o) => {
      if (/\.[mc]?[jt]s$/.test(cfgPath()))
        throw new Error(`${cfgPath()} is code: edit "repos"/"groups" there by hand; select only writes JSON configs.`);
      const cfg = await loadConfigOrEmpty(cfgPath());
      let next;
      if (o.add || o.remove) {
        next = await withLoader('Checking repositories on GitHub…', () =>
          selectNonInteractive(
            client(),
            cfg,
            { add: o.add, remove: o.remove, group: o.group },
            { concurrency: conc(o, cfg) },
          ),
        );
      } else {
        const admin = await withLoader('Fetching repositories from GitHub…', () =>
          listAdminRepos(client(), { owner: o.owner, filter: o.filter }),
        );
        const current = new Set(o.group ? (cfg.groups?.[o.group] ?? []) : cfg.repos);
        const choices = admin.map((r) => ({ name: r.full_name, checked: current.has(r.full_name) }));
        const chosen = deps.choose
          ? await deps.choose(choices)
          : await (
              await import('@inquirer/prompts')
            ).checkbox({
              message: 'Select repositories',
              pageSize: 20,
              choices: choices.map((c) => ({ value: c.name, name: c.name, checked: c.checked })),
            });
        // keep previously selected repos that were not listed (filtered out) so a filter never silently drops them
        const listed = new Set(admin.map((r) => r.full_name));
        const kept = (o.group ? (cfg.groups?.[o.group] ?? []) : cfg.repos).filter((r) => !listed.has(r));
        next = applyChosen(cfg, [...kept, ...chosen], o.group);
      }
      saveConfig(cfgPath(), next);
      out(`Selected ${next.repos.length} repositor${next.repos.length === 1 ? 'y' : 'ies'} in ${cfgPath()}`);
    });

  scan(
    narrow(
      program
        .command('inventory')
        .description('lock files, workflows, unpinned actions')
        .option('--json', 'JSON output'),
    ),
  ).action(async (o) => {
    const cfg = await loadConfig(cfgPath());
    const ts = await targets(o);
    const res = await withLoader(`Fetching inventory for ${ts.length} repositories from GitHub…`, () =>
      inventory(client(), ts, { concurrency: conc(o, cfg) }),
    );
    if (o.json) return out(JSON.stringify(res, null, 2));
    for (const r of res.repos) {
      const state = r.error ? pc.red(`error: ${r.error}`) : r.adopted ? pc.green('adopted') : pc.dim('not adopted');
      out(`${pc.bold(r.repo)}  ${state}`);
      for (const w of r.workflows) {
        out(
          `  ${w.path}  ${w.generated ? 'generated' : 'hand-written'}${w.unpinned.length ? pc.yellow(`  ${w.unpinned.length} unpinned`) : ''}`,
        );
        for (const u of w.unpinned) out(`    ${pc.yellow('unpinned')} ${u}`);
      }
    }
    out('\ncikick packages:');
    if (!res.packages.length) out('  (none)');
    for (const p of res.packages) {
      out(`  ${p.name} (max ${p.max})`);
      for (const [v, repos] of Object.entries(p.versions))
        out(`    ${v === p.max ? pc.green(v) : pc.yellow(v + ' outdated')}: ${repos.join(', ')}`);
    }
  });

  const settings = program.command('settings').description('settings drift against settingsPolicy');
  scan(narrow(settings.command('diff').description('show drift'))).action(async (o) => {
    const cfg = await loadConfig(cfgPath());
    const ts = await targets(o);
    const diffs = await withLoader('Fetching repository settings from GitHub…', () =>
      settingsDiff(client(), ts, cfg.settingsPolicy, { concurrency: conc(o, cfg) }),
    );
    for (const r of diffs) {
      out(pc.bold(r.repo) + (r.error ? pc.red(`  error: ${r.error}`) : ''));
      for (const d of r.diffs) {
        const mark =
          d.status === 'ok' ? pc.green('ok   ') : d.status === 'drift' ? pc.yellow('drift') : pc.dim('info ');
        out(`  ${mark} ${d.key}: desired ${JSON.stringify(d.desired)}, actual ${JSON.stringify(d.actual)}`);
      }
    }
  });
  scan(
    narrow(
      settings.command('apply').description('apply policy (dry-run unless --yes)').option('--yes', 'actually apply'),
    ),
  ).action(async (o) => {
    const cfg = await loadConfig(cfgPath());
    const ts = await targets(o);
    const res = await withLoader(o.yes ? 'Applying settings on GitHub…' : 'Checking settings on GitHub…', () =>
      settingsApply(client(), ts, cfg.settingsPolicy, { dryRun: !o.yes, concurrency: conc(o, cfg) }),
    );
    if (res.dryRun) out(pc.dim('Dry run: nothing changed. Re-run with --yes to apply.'));
    for (const a of res.actions)
      out(
        `${res.dryRun ? 'would set' : a.error ? pc.red('failed') : 'set'} ${a.repo}: ${a.description}${a.error ? ` (${a.error})` : ''}`,
      );
    for (const r of res.report) out(pc.dim(`report-only ${r.repo}: ${r.key} is ${JSON.stringify(r.actual)}`));
    if (!res.actions.length) out('No changes needed.');
    if (res.actions.some((a) => a.error)) process.exitCode = 1;
  });

  const secrets = program.command('secrets').description('secret age report and rotation');
  scan(
    narrow(
      secrets
        .command('report')
        .description('secret staleness')
        .option('--json', 'JSON output')
        .option('--max-age <days>', 'max age for untracked secrets', String(DEFAULT_MAX_AGE_DAYS))
        .option('--all-envs', 'also list environment secrets for repos without an env-scoped policy'),
    ),
  ).action(async (o) => {
    const cfg = await loadConfig(cfgPath());
    const ts = await targets(o);
    const rep = await withLoader('Fetching secrets metadata from GitHub…', () =>
      secretsReport(client(), cfg, ts, {
        maxAgeDays: Number(o.maxAge),
        concurrency: conc(o, cfg),
        allEnvs: o.allEnvs === true,
      }),
    );
    if (o.json) return out(JSON.stringify(rep, null, 2));
    for (const r of rep.rows) {
      const c =
        r.status === 'ok' ? pc.green : r.status === 'untracked' ? pc.dim : r.status === 'missing' ? pc.red : pc.yellow;
      out(
        `${c(r.status.padEnd(15))} ${r.repo}  ${r.scope === 'env' ? `env:${r.environment}/` : ''}${r.name}  ${r.ageDays !== undefined ? `${r.ageDays}d (max ${r.maxAgeDays})` : ''}`,
      );
      if (r.rotation && needsAttention(r)) for (const l of formatRotation(r.rotation)) out(pc.dim(`    ${l}`));
    }
    for (const e of rep.errors) out(pc.red(`error ${e.repo}: ${e.error}`));
    if (rep.envSkipped.length)
      out(pc.dim(`environment secrets skipped (no env-scoped policy; use --all-envs): ${rep.envSkipped.join(', ')}`));
    if (rep.rows.some(needsAttention)) process.exitCode = 1;
  });
  narrow(
    secrets
      .command('rotate [name]')
      .description(
        'seal and PUT a secret value to each target (dry-run unless --yes; prompts when run without a value)',
      )
      .option('--env <environment>', 'environment-scoped secret')
      .option('--value-from-env <var>', 'read the value from this environment variable')
      .option('--value-from-stdin', 'read the value from stdin')
      .option('--yes', 'actually write'),
  ).action(async (nameArg: string | undefined, o) => {
    if (o.valueFromEnv && o.valueFromStdin)
      throw new Error('Specify exactly one of --value-from-env or --value-from-stdin');
    const hasValue = !!o.valueFromEnv || !!o.valueFromStdin;
    const interactive = !hasValue && (!!deps.prompts || !!process.stdin.isTTY);
    if (!hasValue && !interactive)
      throw new Error(
        'Specify exactly one of --value-from-env or --value-from-stdin (or run in a terminal to be prompted)',
      );
    const ask = interactive ? (deps.prompts ?? (await inquirerPrompts())) : undefined;

    let name = nameArg;
    let environment: string | undefined = o.env;
    if (!name && ask) {
      name = (await ask.input('Secret name')).trim();
      if (environment === undefined)
        environment = (await ask.input('Environment (blank for repo-scoped)')).trim() || undefined;
    }
    if (!name) throw new Error('Secret name is required');

    const cfg = await loadConfig(cfgPath());
    let ts: string[];
    if (ask && !o.repos?.length && !o.group) {
      // nothing narrowed on the command line: let the user pick which selected repos to change
      const chosen = await ask.checkbox(`Repositories to update ${name}`, resolveTargets(cfg));
      if (!chosen.length) throw new Error('No repositories chosen');
      ts = resolveTargets(cfg, { repos: chosen });
    } else {
      ts = await targets(o);
    }

    let value: string;
    if (ask) {
      value = await ask.password(
        `Value for ${name} (applied to ${ts.length} repositor${ts.length === 1 ? 'y' : 'ies'})`,
      );
      if (!value) throw new Error('No value entered');
    } else if (o.valueFromEnv) {
      const v = (deps.env ?? process.env)[o.valueFromEnv];
      if (v === undefined || v === '') throw new Error(`Environment variable ${o.valueFromEnv} is empty or unset`);
      value = v;
    } else {
      value = (deps.readStdin ?? (() => readFileSync(0, 'utf8')))().replace(/\r?\n$/, '');
      if (!value) throw new Error('No value on stdin');
    }

    let yes = !!o.yes;
    if (!yes) {
      const plan = await withLoader(`Checking ${name} on GitHub…`, () =>
        rotateSecret(client(), ts, { name, environment, value, dryRun: true }),
      );
      const steps = rotationSteps(cfg, ts, name, environment);
      if (steps) {
        out(pc.bold(`Rotation steps for ${name}:`));
        for (const l of formatRotation(steps)) out(`  ${l}`);
      }
      for (const r of plan)
        out(`${r.status.padEnd(8)} ${r.repo} ${r.environment ? `env:${r.environment}/` : ''}${r.name}`);
      // an explicit confirmation in the interactive flow stands in for --yes
      if (ask && (await ask.confirm(`Write ${name} to ${ts.length} repositor${ts.length === 1 ? 'y' : 'ies'}?`)))
        yes = true;
      else return void out(pc.dim('Dry run: nothing written. Re-run with --yes to rotate.'));
    }
    const res = await withLoader(`Rotating ${name} on GitHub…`, () =>
      rotateSecret(client(), ts, { name, environment, value, dryRun: false }),
    );
    for (const r of res)
      out(
        `${r.status.padEnd(8)} ${r.repo} ${r.environment ? `env:${r.environment}/` : ''}${r.name}${r.error ? ` (${r.error})` : ''}`,
      );
    if (res.some((r) => r.status === 'failed')) process.exitCode = 1;
  });

  scan(
    narrow(
      program
        .command('report')
        .description('write a static HTML dashboard')
        .requiredOption('--html <file>', 'output file'),
    ),
  ).action(async (o) => {
    const cfg = await loadConfig(cfgPath());
    const ts = await targets(o);
    await withLoader('Fetching data from GitHub for the report…', () =>
      writeHtmlReport(client(), cfg, ts, o.html, { concurrency: conc(o, cfg) }),
    );
    out(`Wrote ${o.html}`);
  });

  return program;
}

export async function main(argv: string[] = process.argv): Promise<void> {
  try {
    await buildProgram().parseAsync(argv);
  } catch (e) {
    console.error(pc.red(e instanceof Error ? e.message : String(e)));
    process.exitCode = 1;
  }
}

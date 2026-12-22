#!/usr/bin/env node
/**
 * scripts/Google_Calendar_push.ts
 *
 * Issue #2460 — operator CLI for the Google Calendar push migration runner
 * (`workers/src/jobs/Google_Calendar_push`).
 *
 *   --state <file>      per-user push state JSON (required)
 *   --plan              print pending migrations (default)
 *   --dry-run           walk the run/rollback path without calling Google
 *   --apply             apply pending migrations up to --target (default latest)
 *   --rollback          revert applied migrations down to --target (required)
 *   --target <n>        target version
 *   --out <file>        write the resulting state JSON (apply/rollback only)
 *   --sandbox           use the in-memory Google client (rehearsal)
 *   --json              machine-readable output
 *
 * Exit codes: 0 ok, 1 run failure or ledger drift, 2 usage/input error.
 * All logic is exported; `main` only runs when executed directly.
 */

import { readFileSync, writeFileSync } from 'fs';
import {
  createGoogleCalendarPushRunner,
  createInMemoryGoogleCalendarClient,
  isGoogleCalendarPushError,
  type CalendarPushState,
  type DriftReport,
  type GoogleCalendarClient,
  type PushPlan,
  type PushRunResult,
} from '../workers/src/jobs/Google_Calendar_push';

export type GoogleCalendarPushCliMode = 'plan' | 'apply' | 'rollback';

export interface GoogleCalendarPushCliOptions {
  mode: GoogleCalendarPushCliMode;
  statePath?: string;
  targetVersion?: number;
  outPath?: string;
  dryRun: boolean;
  sandbox: boolean;
  json: boolean;
  help: boolean;
}

export interface GoogleCalendarPushCliDeps {
  readFile(path: string): string;
  writeFile(path: string, content: string): void;
  /** Real Google client, wired by the worker runtime. */
  client?: GoogleCalendarClient;
  now?: () => Date;
}

export interface GoogleCalendarPushCliResult {
  exitCode: number;
  output: string;
  state?: CalendarPushState;
}

export const USAGE = [
  'Usage: ts-node scripts/Google_Calendar_push.ts --state <file> [--plan | --apply | --rollback] [options]',
  '',
  '  --state <file>   per-user push state JSON (required)',
  '  --plan           print pending migrations (default)',
  '  --dry-run        walk the run/rollback path without calling Google',
  '  --apply          apply pending migrations up to --target (default: latest)',
  '  --rollback       revert applied migrations down to --target (required)',
  '  --target <n>     target version',
  '  --out <file>     write the resulting state JSON',
  '  --sandbox        use the in-memory Google client (rehearsal)',
  '  --json           machine-readable output',
].join('\n');

function parseVersion(raw: string | undefined): number {
  const value = raw === undefined ? NaN : Number(raw);
  if (raw === undefined || raw.trim() === '' || !Number.isInteger(value) || value < 0) {
    throw new Error(`--target must be a non-negative integer, got: ${raw ?? '(missing)'}`);
  }
  return value;
}

export function parseArgs(args: string[]): GoogleCalendarPushCliOptions {
  const options: GoogleCalendarPushCliOptions = {
    mode: 'plan',
    dryRun: false,
    sandbox: false,
    json: false,
    help: false,
  };
  let modeFlag: string | undefined;
  const setMode = (flag: string, mode: GoogleCalendarPushCliMode): void => {
    if (modeFlag && modeFlag !== flag) throw new Error(`${flag} cannot be combined with ${modeFlag}`);
    modeFlag = flag;
    options.mode = mode;
  };

  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    i += 1;
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const inline = eq > 0 ? arg.slice(eq + 1) : undefined;
    const value = (): string => {
      if (inline !== undefined) return inline;
      const next = args[i];
      if (next === undefined || next.startsWith('--')) throw new Error(`${flag} requires a value`);
      i += 1;
      return next;
    };
    switch (flag) {
      case '--state':
        options.statePath = value();
        break;
      case '--out':
        options.outPath = value();
        break;
      case '--target':
        options.targetVersion = parseVersion(value());
        break;
      case '--plan':
        setMode(flag, 'plan');
        break;
      case '--apply':
        setMode(flag, 'apply');
        break;
      case '--rollback':
        setMode(flag, 'rollback');
        break;
      case '--dry-run':
        options.dryRun = true;
        break;
      case '--sandbox':
        options.sandbox = true;
        break;
      case '--json':
        options.json = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (options.help) return options;
  if (!options.statePath) throw new Error('--state <file> is required');
  if (options.mode === 'rollback' && options.targetVersion === undefined) {
    throw new Error('--rollback requires --target <n>');
  }
  if (options.mode === 'plan' && options.dryRun) options.mode = 'apply';
  if (options.mode === 'plan' && options.outPath) throw new Error('--out is only valid with --apply or --rollback');
  return options;
}

function formatDrift(drift: DriftReport | undefined): string[] {
  if (!drift || drift.ok) return [];
  return [
    'Ledger drift detected:',
    ...drift.issues.map((issue) => {
      const refs: string[] = [];
      if (issue.ledgerId) refs.push(`ledger: ${issue.ledgerId}`);
      if (issue.registryId) refs.push(`registry: ${issue.registryId}`);
      return `  - ${issue.kind} at v${issue.version}${refs.length > 0 ? ` (${refs.join(', ')})` : ''}`;
    }),
  ];
}

export function formatPlan(plan: PushPlan): string {
  const lines = [
    `Google Calendar push plan for ${plan.userId}: v${plan.fromVersion} -> v${plan.toVersion} (latest v${plan.latestVersion})`,
  ];
  if (plan.pending.length === 0) lines.push('  Nothing to do.');
  for (const step of plan.pending) {
    lines.push(`  [${plan.direction}] v${step.version} ${step.id}: ${step.description}${step.reversible ? '' : ' (irreversible)'}`);
  }
  return [...lines, ...formatDrift(plan.drift)].join('\n');
}

export function formatRunResult(result: PushRunResult): string {
  const verb = result.direction === 'up' ? 'apply' : 'rollback';
  const lines = [
    `Google Calendar push ${verb} for ${result.state.userId}: v${result.fromVersion} -> v${result.toVersion} ` +
      `${result.ok ? 'OK' : 'FAILED'}${result.dryRun ? ' (dry run)' : ''}`,
  ];
  if (result.steps.length === 0 && result.ok) lines.push('  Nothing to do.');
  for (const step of result.steps) {
    const timing = step.status === 'planned' ? '' : ` (${step.attempts} attempt(s), ${step.durationMs}ms)`;
    lines.push(`  v${step.version} ${step.id}: ${step.status}${timing}`);
  }
  if (result.error) lines.push(`Error ${result.error.code}: ${result.error.message}`);
  return [...lines, ...formatDrift(result.drift)].join('\n');
}

function resolveClient(options: GoogleCalendarPushCliOptions, deps: GoogleCalendarPushCliDeps): GoogleCalendarClient {
  if (deps.client) return deps.client;
  // Plans and dry runs never call the client; sandbox rehearses against memory.
  if (options.sandbox || options.mode === 'plan' || options.dryRun) return createInMemoryGoogleCalendarClient();
  throw new Error('--apply/--rollback need a Google Calendar client; use --sandbox to rehearse or run via the worker');
}

/** Execute one CLI invocation. Usage/input errors throw; run failures resolve with exitCode 1. */
export async function runGoogleCalendarPushCli(
  options: GoogleCalendarPushCliOptions,
  deps: GoogleCalendarPushCliDeps
): Promise<GoogleCalendarPushCliResult> {
  if (!options.statePath) throw new Error('--state <file> is required');
  let rawState: unknown;
  try {
    rawState = JSON.parse(deps.readFile(options.statePath));
  } catch (error) {
    throw new Error(`Cannot read state file ${options.statePath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  const runner = createGoogleCalendarPushRunner({ client: resolveClient(options, deps), now: deps.now });

  if (options.mode === 'plan') {
    const plan = runner.plan(rawState, options.targetVersion);
    return {
      exitCode: plan.drift.ok ? 0 : 1,
      output: options.json ? JSON.stringify(plan, null, 2) : formatPlan(plan),
    };
  }

  const result =
    options.mode === 'rollback'
      ? await runner.rollback(rawState, { targetVersion: options.targetVersion as number, dryRun: options.dryRun })
      : await runner.run(rawState, { targetVersion: options.targetVersion, dryRun: options.dryRun });

  if (options.outPath && !options.dryRun) {
    deps.writeFile(options.outPath, `${JSON.stringify(result.state, null, 2)}\n`);
  }
  const output = options.json
    ? JSON.stringify(
        {
          ok: result.ok,
          dryRun: result.dryRun,
          direction: result.direction,
          fromVersion: result.fromVersion,
          toVersion: result.toVersion,
          steps: result.steps,
          error: result.error ? { code: result.error.code, message: result.error.message } : undefined,
          drift: result.drift,
        },
        null,
        2
      )
    : formatRunResult(result);
  return { exitCode: result.ok ? 0 : 1, output, state: result.state };
}

const defaultDeps: GoogleCalendarPushCliDeps = {
  readFile: (path) => readFileSync(path, 'utf8'),
  writeFile: (path, content) => writeFileSync(path, content, 'utf8'),
};

export async function main(
  args: string[] = process.argv.slice(2),
  deps: GoogleCalendarPushCliDeps = defaultDeps
): Promise<number> {
  try {
    const options = parseArgs(args);
    if (options.help) {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }
    const result = await runGoogleCalendarPushCli(options, deps);
    (result.exitCode === 0 ? process.stdout : process.stderr).write(`${result.output}\n`);
    return result.exitCode;
  } catch (error) {
    const message = isGoogleCalendarPushError(error)
      ? `${error.code}: ${error.message}`
      : error instanceof Error
        ? error.message
        : String(error);
    process.stderr.write(`${message}\n`);
    return 2;
  }
}

if (require.main === module) {
  void main().then((code) => {
    process.exitCode = code;
  });
}

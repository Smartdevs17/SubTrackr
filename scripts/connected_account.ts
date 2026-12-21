#!/usr/bin/env node
import {
  CONNECTED_ACCOUNT_JOB_MANIFEST,
  validateConnectedAccountManifest,
} from '../apps/mobile/src/screens/connected_account';

export interface ConnectedAccountCliOptions {
  json: boolean;
  help: boolean;
}

export function parseArgs(args: string[]): ConnectedAccountCliOptions {
  const options: ConnectedAccountCliOptions = { json: false, help: false };
  for (const arg of args) {
    if (arg === '--json') options.json = true;
    else if (arg === '--check') continue;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

export function runConnectedAccountCheck(json = false): {
  ok: boolean;
  errors: string[];
  output: string;
} {
  const errors = validateConnectedAccountManifest(CONNECTED_ACCOUNT_JOB_MANIFEST);
  const ok = errors.length === 0;
  const output = json
    ? JSON.stringify(
        {
          ok,
          version: CONNECTED_ACCOUNT_JOB_MANIFEST.version,
          jobCount: CONNECTED_ACCOUNT_JOB_MANIFEST.jobs.length,
          errors,
        },
        null,
        2
      )
    : ok
      ? `Connected account manifest is valid (${CONNECTED_ACCOUNT_JOB_MANIFEST.jobs.length} jobs).`
      : `Connected account manifest is invalid:\n${errors.map((error) => `- ${error}`).join('\n')}`;
  return { ok, errors, output };
}

export function main(args: string[] = process.argv.slice(2)): number {
  try {
    const options = parseArgs(args);
    if (options.help) {
      process.stdout.write('Usage: npm run connected-account:check [-- --json]\n');
      return 0;
    }
    const result = runConnectedAccountCheck(options.json);
    (result.ok ? process.stdout : process.stderr).write(`${result.output}\n`);
    return result.ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }
}

if (require.main === module) process.exitCode = main();

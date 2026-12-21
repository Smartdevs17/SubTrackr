#!/usr/bin/env node
/**
 * Annual anchor date CLI helper (issue #2424).
 *
 * Resolves the next annual anchor date for a subscription and prints the result
 * as JSON. Useful for ops checks and self-serve flow debugging.
 *
 * Usage:
 *   npx tsx scripts/annual_anchor_date.ts \
 *     --subscriptionId sub-1 \
 *     --anchorMonth 12 \
 *     --anchorDay 20 \
 *     [--dueWindowDays 7]
 *
 * Exit codes: 0 ok, 1 anchor resolution failed, 2 usage / input error.
 */

import {
  AnnualAnchorError,
  createAnnualAnchorClock,
  resolveAnnualAnchor,
  type AnnualAnchorInput,
  type AnnualAnchorMetric,
} from '../packages/categorization/annual_anchor_date/index';

// ---------------------------------------------------------------------------
// CLI helpers
// ---------------------------------------------------------------------------

interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

const nodeIo: CliIo = {
  stdout: (text) => process.stdout.write(`${text}\n`),
  stderr: (text) => process.stderr.write(`${text}\n`),
};

class UsageError extends Error {}

function parseFlags(args: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg?.startsWith('--')) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = 'true';
      }
    }
  }
  return flags;
}

function requireFlag(flags: Record<string, string>, key: string): string {
  const value = flags[key];
  if (value === undefined || value.trim() === '') {
    throw new UsageError(`--${key} is required`);
  }
  return value.trim();
}

function requireIntFlag(
  flags: Record<string, string>,
  key: string,
  min: number,
  max: number,
): number {
  const raw = requireFlag(flags, key);
  const value = parseInt(raw, 10);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new UsageError(`--${key} must be an integer between ${min} and ${max}`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export function run(argv: string[], io: CliIo = nodeIo): number {
  const flags = parseFlags(argv);

  if (flags['help'] === 'true') {
    io.stdout(
      'Usage: annual_anchor_date --subscriptionId <id> --anchorMonth <1-12> --anchorDay <1-31> [--dueWindowDays <n>]',
    );
    return 0;
  }

  let subscriptionId: string;
  let anchorMonth: number;
  let anchorDay: number;
  let dueWindowDays: number | undefined;

  try {
    subscriptionId = requireFlag(flags, 'subscriptionId');
    anchorMonth = requireIntFlag(flags, 'anchorMonth', 1, 12);
    anchorDay = requireIntFlag(flags, 'anchorDay', 1, 31);
    if (flags['dueWindowDays'] !== undefined) {
      dueWindowDays = requireIntFlag(flags, 'dueWindowDays', 0, 365);
    }
  } catch (error) {
    io.stderr(`Error: ${error instanceof Error ? error.message : String(error)}`);
    io.stderr(
      'Usage: annual_anchor_date --subscriptionId <id> --anchorMonth <1-12> --anchorDay <1-31> [--dueWindowDays <n>]',
    );
    return 2;
  }

  const clock = createAnnualAnchorClock();
  const metrics: AnnualAnchorMetric[] = [];

  const input: AnnualAnchorInput = {
    subscriptionId,
    anchorMonth,
    anchorDay,
    ...(dueWindowDays !== undefined ? { dueWindowDays } : {}),
    asOf: clock.toISOString(),
  };

  try {
    const anchor = resolveAnnualAnchor(input, clock, {
      metric: (entry) => metrics.push(entry),
    });

    io.stdout(
      JSON.stringify(
        {
          ok: true,
          anchor,
          metrics,
          resolvedAt: clock.toISOString(),
        },
        null,
        2,
      ),
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof AnnualAnchorError ? error.code : 'ANCHOR_FAILED';

    io.stderr(
      JSON.stringify(
        {
          ok: false,
          code,
          error: message,
        },
        null,
        2,
      ),
    );
    return 1;
  }
}

// Run when invoked directly
if (process.argv[1]?.endsWith('annual_anchor_date.ts') || process.argv[1]?.endsWith('annual_anchor_date.js')) {
  process.exit(run(process.argv.slice(2)));
}

#!/usr/bin/env node
/**
 * Guest access link snapshot check (issue #2470).
 *
 * Runs the same boot path workers use (`bootGuestAccessLinks`, strict mode)
 * over a JSON snapshot and reports what would be inlined. Fails when any
 * record is malformed, token hashes conflict, or boot itself fails.
 *
 * Usage: guest_access_link --check --input links.json [--now ISO] [--max-links N] [--json]
 */
import * as fs from 'node:fs';
import {
  bootGuestAccessLinks,
  classifyGuestAccessLinkRecord,
  GuestAccessBootError,
  sourceFromRecords,
  type GuestAccessBootStats,
  type GuestAccessLinkSourceRecord,
} from '../backend/src/services/guest_access_link';

const USAGE =
  'Usage: guest_access_link --check --input <links.json> [--now <ISO>] [--max-links <n>] [--json]\n';

export interface GuestAccessLinkCliOptions {
  inputPath?: string;
  json: boolean;
  help: boolean;
  now?: Date;
  maxLinks?: number;
}

export interface GuestAccessLinkCheckResult {
  ok: boolean;
  stats: GuestAccessBootStats | null;
  problems: string[];
}

export interface GuestAccessLinkCliResult {
  exitCode: number;
  output: string;
  result?: GuestAccessLinkCheckResult;
}

const MAX_REPORTED_PROBLEMS = 20;

export function parseGuestAccessLinkArgs(argv: ReadonlyArray<string>): GuestAccessLinkCliOptions {
  const options: GuestAccessLinkCliOptions = { json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (arg === '--check') continue;
    else if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--input' && value) {
      options.inputPath = value;
      i += 1;
    } else if (arg === '--now' && value) {
      const now = new Date(value);
      if (!Number.isFinite(now.getTime())) throw new Error(`Invalid --now: ${value}`);
      options.now = now;
      i += 1;
    } else if (arg === '--max-links' && value) {
      const n = Number(value);
      if (!Number.isInteger(n) || n <= 0) throw new Error(`Invalid --max-links: ${value}`);
      options.maxLinks = n;
      i += 1;
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

/** Accepts a JSON array of records or `{ "links": [...] }`. */
export function parseGuestAccessLinkSnapshot(raw: string): GuestAccessLinkSourceRecord[] {
  const parsed: unknown = JSON.parse(raw);
  const links = Array.isArray(parsed) ? parsed : (parsed as { links?: unknown } | null)?.links;
  if (!Array.isArray(links)) throw new Error('snapshot must be a JSON array or an object with a "links" array');
  return links as GuestAccessLinkSourceRecord[];
}

export async function checkGuestAccessLinkSnapshot(
  records: ReadonlyArray<GuestAccessLinkSourceRecord>,
  options: { now?: Date; maxLinks?: number } = {}
): Promise<GuestAccessLinkCheckResult> {
  const now = options.now ?? new Date();
  const problems: string[] = [];
  for (let i = 0; i < records.length && problems.length < MAX_REPORTED_PROBLEMS; i += 1) {
    const c = classifyGuestAccessLinkRecord(records[i], now.getTime());
    if (c.kind === 'skip' && c.reason === 'invalid') {
      problems.push(`record[${i}]${c.id ? ` (${c.id})` : ''}: ${c.detail}`);
    }
  }
  try {
    const registry = await bootGuestAccessLinks({
      source: sourceFromRecords(records),
      now: () => now,
      maxLinks: options.maxLinks,
      failureMode: 'strict',
    });
    const stats = { ...registry.snapshot().stats };
    if (stats.conflicts > 0) problems.push(`${stats.conflicts} record(s) share a token hash with another link`);
    return { ok: stats.skippedInvalid === 0 && stats.conflicts === 0, stats, problems };
  } catch (err) {
    const message =
      err instanceof GuestAccessBootError ? `${err.code}: ${err.message}` : err instanceof Error ? err.message : String(err);
    return { ok: false, stats: null, problems: [...problems, message] };
  }
}

export function formatGuestAccessLinkCheck(result: GuestAccessLinkCheckResult, json: boolean): string {
  if (json) return JSON.stringify(result, null, 2);
  const s = result.stats;
  const summary = s
    ? `loaded=${s.loaded} inlined=${s.inlined} invalid=${s.skippedInvalid} expired=${s.skippedExpired} ` +
      `revoked=${s.skippedRevoked} exhausted=${s.skippedExhausted} duplicates=${s.duplicates} conflicts=${s.conflicts}`
    : 'boot failed';
  if (result.ok) return `Guest access link snapshot is valid: ${summary}`;
  return `Guest access link snapshot is invalid: ${summary}\n${result.problems.map((p) => `- ${p}`).join('\n')}`;
}

export async function runGuestAccessLinkCli(
  argv: ReadonlyArray<string>,
  readFile: (path: string) => string = (filePath) => fs.readFileSync(filePath, 'utf8')
): Promise<GuestAccessLinkCliResult> {
  let options: GuestAccessLinkCliOptions;
  let records: GuestAccessLinkSourceRecord[];
  try {
    options = parseGuestAccessLinkArgs(argv);
    if (options.help) return { exitCode: 0, output: USAGE.trimEnd() };
    if (!options.inputPath) throw new Error('--input <links.json> is required');
    records = parseGuestAccessLinkSnapshot(readFile(options.inputPath));
  } catch (err) {
    return { exitCode: 2, output: `${err instanceof Error ? err.message : String(err)}\n${USAGE.trimEnd()}` };
  }
  const result = await checkGuestAccessLinkSnapshot(records, { now: options.now, maxLinks: options.maxLinks });
  return { exitCode: result.ok ? 0 : 1, output: formatGuestAccessLinkCheck(result, options.json), result };
}

if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  void runGuestAccessLinkCli(process.argv.slice(2)).then((r) => {
    (r.exitCode === 0 ? process.stdout : process.stderr).write(`${r.output}\n`);
    process.exitCode = r.exitCode;
  });
}

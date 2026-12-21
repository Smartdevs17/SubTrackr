#!/usr/bin/env node
/**
 * Renewal calendar view CLI (issue #2459).
 *
 * `build` normalises a subscriptions export into the canonical renewal calendar
 * view from `apps/web/components/renewal_calendar_view.ts` and optionally
 * persists it through the persistence boundary. `show` reads the persisted
 * snapshot back through the same boundary, so stored records are validated and
 * re-normalised before they are printed.
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  buildRenewalCalendarView,
  loadRenewalCalendarView,
  renewalCalendarViewId,
  renewalCalendarWindow,
  saveRenewalCalendarView,
  type RenewalCalendarObservability,
  type RenewalCalendarView,
  type RenewalCalendarViewStore,
} from '../../apps/web/components/renewal_calendar_view';

const STORE_FILE_VERSION = 1;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// File-backed persistence adapter for the RenewalCalendarViewStore port
// ---------------------------------------------------------------------------

interface StoreFile {
  version: number;
  views: Record<string, unknown>;
}

export class FileRenewalCalendarStore implements RenewalCalendarViewStore {
  constructor(private readonly filePath: string) {}

  private async readStore(): Promise<StoreFile> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { version: STORE_FILE_VERSION, views: {} };
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`Renewal calendar store at ${this.filePath} is not valid JSON`);
    }
    if (!isRecord(parsed) || parsed.version !== STORE_FILE_VERSION || !isRecord(parsed.views)) {
      throw new Error(`Renewal calendar store at ${this.filePath} is malformed`);
    }
    return { version: STORE_FILE_VERSION, views: parsed.views };
  }

  async load(viewId: string): Promise<unknown | null> {
    const store = await this.readStore();
    return Object.prototype.hasOwnProperty.call(store.views, viewId) ? store.views[viewId] : null;
  }

  async save(view: RenewalCalendarView): Promise<void> {
    const store = await this.readStore();
    store.views[view.viewId] = view;
    await mkdir(dirname(this.filePath), { recursive: true });
    const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tempPath, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
    try {
      await rename(tempPath, this.filePath);
    } catch (error) {
      await rm(tempPath, { force: true });
      throw error;
    }
  }
}

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

export type RenewalCalendarCommand = 'build' | 'show';

export interface RenewalCalendarCliOptions {
  command: RenewalCalendarCommand;
  input?: string;
  state?: string;
  owner?: string;
  now?: string;
  windowDays?: number;
  json: boolean;
  help: boolean;
}

const USAGE = `Usage: tsx scripts/renewal_calendar_view/index.ts <command> [options]

Commands:
  build    Normalise subscriptions into a renewal calendar view (default)
  show     Load a previously persisted view for the current window

Options:
  --input <path>       Subscriptions JSON file ("-" reads stdin). Required for build.
  --state <path>       JSON file used as the persistence boundary. Required for show.
  --owner <id>         Calendar owner id (default: input.ownerId or "default")
  --now <iso>          Deterministic clock (ISO-8601) for the window start
  --window-days <n>    Window length in days (default 31, max 366)
  --json               Emit JSON output
  --help, -h           Show this help
`;

const VALUE_FLAGS = new Set(['--input', '--state', '--owner', '--now', '--window-days']);

export function parseArgs(args: string[]): RenewalCalendarCliOptions {
  const options: RenewalCalendarCliOptions = { command: 'build', json: false, help: false };
  const values: Record<string, string> = {};
  let commandSeen = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`Missing value for ${arg}`);
      }
      values[arg] = value;
      index += 1;
      continue;
    }
    if (arg.startsWith('--') && arg.includes('=')) {
      const separator = arg.indexOf('=');
      const flag = arg.slice(0, separator);
      const value = arg.slice(separator + 1);
      if (!VALUE_FLAGS.has(flag)) throw new Error(`Unknown argument: ${flag}`);
      if (value.length === 0) throw new Error(`Missing value for ${flag}`);
      values[flag] = value;
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') {
      throw new Error(`Unknown argument: ${arg}`);
    }
    if (!commandSeen && (arg === 'build' || arg === 'show')) {
      options.command = arg;
      commandSeen = true;
      continue;
    }
    throw new Error(commandSeen ? `Unknown argument: ${arg}` : `Unknown command: ${arg}`);
  }

  if (values['--input'] !== undefined) options.input = values['--input'];
  if (values['--state'] !== undefined) options.state = values['--state'];
  if (values['--owner'] !== undefined) {
    if (values['--owner'].trim().length === 0) throw new Error('--owner must not be empty');
    options.owner = values['--owner'].trim();
  }
  if (values['--now'] !== undefined) options.now = values['--now'];
  if (values['--window-days'] !== undefined) {
    const raw = values['--window-days'];
    const days = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isInteger(days) || days < 1) {
      throw new Error(`--window-days must be a positive integer, received: ${raw}`);
    }
    options.windowDays = days;
  }
  return options;
}

// ---------------------------------------------------------------------------
// Input loading and formatting
// ---------------------------------------------------------------------------

export interface RenewalCalendarInput {
  readonly ownerId?: string;
  readonly subscriptions: unknown[];
}

export function parseRenewalCalendarInput(raw: string): RenewalCalendarInput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Input is not valid JSON');
  }
  if (Array.isArray(parsed)) {
    return { subscriptions: parsed };
  }
  if (isRecord(parsed) && Array.isArray(parsed.subscriptions)) {
    return {
      ...(typeof parsed.ownerId === 'string' && parsed.ownerId.trim().length > 0
        ? { ownerId: parsed.ownerId.trim() }
        : {}),
      subscriptions: parsed.subscriptions,
    };
  }
  throw new Error(
    'Input must be an array of subscriptions or an object with a "subscriptions" array'
  );
}

function formatTotals(totals: readonly { currency: string; amountMinor: number; count: number }[]) {
  return totals.length === 0
    ? 'none'
    : totals.map((total) => `${total.currency} ${total.amountMinor} (${total.count})`).join(', ');
}

export function formatRenewalCalendarText(view: RenewalCalendarView): string {
  const lines: string[] = [];
  lines.push(
    `Renewal calendar for ${view.ownerId} (${view.windowStart} → ${view.windowEndExclusive}, UTC)`
  );
  lines.push(
    `Entries: ${view.entryCount} in window, ${view.overdue.length} overdue | Totals (minor units): ${formatTotals(view.totals)}`
  );
  for (const day of view.days) {
    lines.push(`${day.date}: ${day.entries.length} renewal(s) — ${formatTotals(day.totals)}`);
    for (const entry of day.entries) {
      const cycle = entry.cycle ? `, ${entry.cycle}` : '';
      lines.push(
        `  - ${entry.name} — ${entry.currency} ${entry.amountMinor} (${entry.renewalAt}${cycle})`
      );
    }
  }
  if (view.overdue.length > 0) {
    lines.push('Overdue:');
    for (const entry of view.overdue) {
      lines.push(
        `  - ${entry.name} — ${entry.currency} ${entry.amountMinor} (due ${entry.renewalDate})`
      );
    }
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export interface RenewalCalendarCliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  readStdin(): Promise<string>;
}

function readProcessStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

const defaultIo: RenewalCalendarCliIo = {
  stdout: (text) => process.stdout.write(`${text}\n`),
  stderr: (text) => process.stderr.write(`${text}\n`),
  readStdin: readProcessStdin,
};

async function readInput(pathOrDash: string, io: RenewalCalendarCliIo): Promise<string> {
  return pathOrDash === '-' ? io.readStdin() : readFile(pathOrDash, 'utf8');
}

export async function runCli(
  options: RenewalCalendarCliOptions,
  io: RenewalCalendarCliIo = defaultIo
): Promise<number> {
  if (options.help) {
    io.stdout(USAGE);
    return 0;
  }

  const warnings: string[] = [];
  const observability: RenewalCalendarObservability = {
    log: (entry) => {
      if (entry.level !== 'info') {
        const reason = entry.details?.reason ?? entry.details?.message ?? entry.event;
        warnings.push(`${entry.event}: ${String(reason)}`);
      }
    },
  };

  if (options.command === 'build') {
    if (!options.input) {
      io.stderr('Missing required --input <path>');
      return 2;
    }
    let input: RenewalCalendarInput;
    try {
      input = parseRenewalCalendarInput(await readInput(options.input, io));
    } catch (error) {
      io.stderr(`Failed to read input: ${errorMessage(error)}`);
      return 1;
    }
    const owner = options.owner ?? input.ownerId ?? 'default';
    let view: RenewalCalendarView;
    try {
      view = buildRenewalCalendarView(owner, input.subscriptions, {
        now: options.now,
        windowDays: options.windowDays,
        observability,
      });
    } catch (error) {
      io.stderr(`Failed to build renewal calendar view: ${errorMessage(error)}`);
      return 1;
    }

    let persisted = false;
    let persistError: string | undefined;
    if (options.state) {
      const result = await saveRenewalCalendarView(
        new FileRenewalCalendarStore(options.state),
        view,
        observability
      );
      persisted = result.persisted;
      persistError = result.error;
      if (!result.persisted) {
        io.stderr(`Failed to persist renewal calendar view: ${result.error ?? 'unknown error'}`);
      }
    }
    const ok = !options.state || persisted;
    if (options.json) {
      io.stdout(
        JSON.stringify(
          {
            ok,
            owner,
            persisted,
            ...(persistError ? { error: persistError } : {}),
            warnings,
            view,
          },
          null,
          2
        )
      );
    } else {
      io.stdout(formatRenewalCalendarText(view));
      if (options.state && persisted)
        io.stdout(`Persisted view ${view.viewId} to ${options.state}`);
    }
    return ok ? 0 : 1;
  }

  // show
  if (!options.state) {
    io.stderr('Missing required --state <path>');
    return 2;
  }
  let viewId: string;
  try {
    const window = renewalCalendarWindow(options.now, options.windowDays);
    const owner = options.owner ?? 'default';
    viewId = renewalCalendarViewId(owner, window.windowStart, window.windowEndExclusive);
  } catch (error) {
    io.stderr(`Invalid window options: ${errorMessage(error)}`);
    return 2;
  }
  const result = await loadRenewalCalendarView(
    new FileRenewalCalendarStore(options.state),
    viewId,
    observability
  );
  if (result.status === 'found') {
    if (options.json) {
      io.stdout(
        JSON.stringify({ ok: true, status: 'found', warnings, view: result.view }, null, 2)
      );
    } else {
      io.stdout(formatRenewalCalendarText(result.view));
    }
    return 0;
  }
  if (result.status === 'missing') {
    if (options.json) {
      io.stdout(JSON.stringify({ ok: false, status: 'missing', viewId, warnings }, null, 2));
    } else {
      io.stderr(`No renewal calendar view persisted for ${viewId}`);
    }
    return 1;
  }
  io.stderr(`Stored renewal calendar view is unavailable (${result.reason}): ${result.message}`);
  return 1;
}

export async function main(
  args: string[] = process.argv.slice(2),
  io: RenewalCalendarCliIo = defaultIo
): Promise<number> {
  let options: RenewalCalendarCliOptions;
  try {
    options = parseArgs(args);
  } catch (error) {
    io.stderr(`${errorMessage(error)}\n\n${USAGE}`);
    return 2;
  }
  return runCli(options, io);
}

if (require.main === module) {
  void main().then((code) => {
    process.exitCode = code;
  });
}

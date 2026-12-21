#!/usr/bin/env node
/**
 * Household bundle CLI (issue #2457).
 *
 * `normalize` prints the canonical bundle. `save` and `load` go through
 * `HouseholdBundleRepository`, so writes are revisioned and checksummed and
 * reads are verified and re-normalised before anything is printed.
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import {
  HouseholdBundlePersistenceError,
  HouseholdBundleRepository,
  normalizeHouseholdBundle,
  type HouseholdBundleStore,
  type PersistedHouseholdBundle,
} from '../../packages/pricing/household_bundle';
import { HouseholdBundleValidationError } from '../../packages/subscriptions/household_bundle';

const STORE_FILE_VERSION = 1;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// File-backed persistence adapter for the HouseholdBundleStore port
// ---------------------------------------------------------------------------

interface StoreFile {
  version: number;
  records: Record<string, unknown>;
}

export class FileHouseholdBundleStore implements HouseholdBundleStore {
  constructor(private readonly filePath: string) {}

  private async readStore(): Promise<StoreFile> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { version: STORE_FILE_VERSION, records: {} };
      }
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`Household bundle store at ${this.filePath} is not valid JSON`);
    }
    if (!isRecord(parsed) || parsed.version !== STORE_FILE_VERSION || !isRecord(parsed.records)) {
      throw new Error(`Household bundle store at ${this.filePath} is malformed`);
    }
    return { version: STORE_FILE_VERSION, records: parsed.records };
  }

  async load(householdId: string): Promise<unknown | null> {
    const store = await this.readStore();
    return Object.prototype.hasOwnProperty.call(store.records, householdId)
      ? store.records[householdId]
      : null;
  }

  async save(record: PersistedHouseholdBundle): Promise<void> {
    const store = await this.readStore();
    store.records[record.householdId] = record;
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

export type HouseholdBundleCommand = 'normalize' | 'save' | 'load';

export interface HouseholdBundleCliOptions {
  command: HouseholdBundleCommand;
  input?: string;
  state?: string;
  household?: string;
  expectedRevision?: number;
  now?: string;
  json: boolean;
  help: boolean;
}

const USAGE = `Usage: tsx scripts/household_bundle/index.ts <command> [options]

Commands:
  normalize   Validate and print the canonical household bundle (default)
  save        Normalise, seal and persist a bundle
  load        Load and verify a persisted bundle

Options:
  --input <path>             Bundle JSON file ("-" reads stdin). Required for normalize/save.
  --state <path>             JSON file used as the persistence boundary. Required for save/load.
  --household <id>           Household id to load. Required for load.
  --expected-revision <n>    Optimistic concurrency guard for save (0 = must be new).
  --now <iso>                Deterministic clock (ISO-8601) for the persistedAt stamp.
  --json                     Emit JSON output
  --help, -h                 Show this help
`;

const VALUE_FLAGS = new Set(['--input', '--state', '--household', '--expected-revision', '--now']);

export function parseArgs(args: string[]): HouseholdBundleCliOptions {
  const options: HouseholdBundleCliOptions = { command: 'normalize', json: false, help: false };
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
    if (!commandSeen && (arg === 'normalize' || arg === 'save' || arg === 'load')) {
      options.command = arg;
      commandSeen = true;
      continue;
    }
    throw new Error(commandSeen ? `Unknown argument: ${arg}` : `Unknown command: ${arg}`);
  }

  if (values['--input'] !== undefined) options.input = values['--input'];
  if (values['--state'] !== undefined) options.state = values['--state'];
  if (values['--household'] !== undefined) {
    if (values['--household'].trim().length === 0) {
      throw new Error('--household must not be empty');
    }
    options.household = values['--household'].trim();
  }
  if (values['--now'] !== undefined) options.now = values['--now'];
  if (values['--expected-revision'] !== undefined) {
    const raw = values['--expected-revision'];
    const revision = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(revision)) {
      throw new Error(`--expected-revision must be a non-negative integer, received: ${raw}`);
    }
    options.expectedRevision = revision;
  }
  return options;
}

// ---------------------------------------------------------------------------
// Output formatting
// ---------------------------------------------------------------------------

function formatPersistedRecord(record: PersistedHouseholdBundle): string {
  const lines = [
    `Household ${record.householdId} (owner ${record.ownerId}) — revision ${record.revision}`,
    `Members: ${record.members.length} | Currency: ${record.currency ?? 'none'} | Persisted: ${record.persistedAt}`,
    `Checksum: ${record.checksum}`,
  ];
  for (const member of record.members) {
    const email = member.email ? ` <${member.email}>` : '';
    const subscriptions = member.subscriptions?.length
      ? ` [${member.subscriptions.join(', ')}]`
      : '';
    lines.push(`  - ${member.id}${email} (${member.role})${subscriptions}`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export interface HouseholdBundleCliIo {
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

const defaultIo: HouseholdBundleCliIo = {
  stdout: (text) => process.stdout.write(`${text}\n`),
  stderr: (text) => process.stderr.write(`${text}\n`),
  readStdin: readProcessStdin,
};

async function readBundleJson(input: string, io: HouseholdBundleCliIo): Promise<unknown> {
  const raw = input === '-' ? await io.readStdin() : await readFile(input, 'utf8');
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new Error('Input is not valid JSON');
  }
}

function useJsonError(
  options: HouseholdBundleCliOptions,
  io: HouseholdBundleCliIo,
  code: string,
  message: string,
  extra: Record<string, unknown> = {}
): void {
  if (options.json) {
    io.stdout(JSON.stringify({ ok: false, code, message, ...extra }, null, 2));
  } else {
    io.stderr(message);
  }
}

export async function runCli(
  options: HouseholdBundleCliOptions,
  io: HouseholdBundleCliIo = defaultIo
): Promise<number> {
  if (options.help) {
    io.stdout(USAGE);
    return 0;
  }

  if (options.command === 'normalize') {
    if (!options.input) {
      io.stderr('Missing required --input <path>');
      return 2;
    }
    let parsed: unknown;
    try {
      parsed = await readBundleJson(options.input, io);
    } catch (error) {
      useJsonError(options, io, 'INVALID_JSON', `Failed to read input: ${errorMessage(error)}`);
      return 1;
    }
    try {
      const bundle = normalizeHouseholdBundle(parsed);
      if (options.json) {
        io.stdout(JSON.stringify({ ok: true, bundle }, null, 2));
      } else {
        io.stdout(
          `Normalised household ${bundle.householdId}: ${bundle.members.length} member(s), currency ${bundle.currency ?? 'none'}`
        );
        io.stdout(JSON.stringify(bundle, null, 2));
      }
      return 0;
    } catch (error) {
      if (error instanceof HouseholdBundleValidationError) {
        useJsonError(options, io, 'INVALID_BUNDLE', error.message, { issues: error.issues });
        return 1;
      }
      useJsonError(options, io, 'INVALID_BUNDLE', errorMessage(error));
      return 1;
    }
  }

  if (!options.state) {
    io.stderr('Missing required --state <path>');
    return 2;
  }
  if (options.now !== undefined && !Number.isFinite(Date.parse(options.now))) {
    io.stderr(`Invalid --now value (expected ISO-8601): ${options.now}`);
    return 2;
  }
  const nowIso = options.now;
  const repository = new HouseholdBundleRepository({
    store: new FileHouseholdBundleStore(options.state),
    ...(nowIso ? { now: () => new Date(nowIso) } : {}),
  });

  if (options.command === 'save') {
    if (!options.input) {
      io.stderr('Missing required --input <path>');
      return 2;
    }
    let parsed: unknown;
    try {
      parsed = await readBundleJson(options.input, io);
    } catch (error) {
      useJsonError(options, io, 'INVALID_JSON', `Failed to read input: ${errorMessage(error)}`);
      return 1;
    }
    try {
      const result = await repository.save(parsed, {
        ...(options.expectedRevision !== undefined
          ? { expectedRevision: options.expectedRevision }
          : {}),
      });
      if (options.json) {
        io.stdout(
          JSON.stringify(
            {
              ok: true,
              created: result.created,
              revision: result.revision,
              record: result.record,
            },
            null,
            2
          )
        );
      } else {
        io.stdout(
          `Saved household ${result.record.householdId} at revision ${result.revision} (${result.created ? 'created' : 'updated'})`
        );
        io.stdout(formatPersistedRecord(result.record));
      }
      return 0;
    } catch (error) {
      if (error instanceof HouseholdBundleValidationError) {
        useJsonError(options, io, 'INVALID_BUNDLE', error.message, { issues: error.issues });
        return 1;
      }
      if (error instanceof HouseholdBundlePersistenceError) {
        useJsonError(options, io, error.code, error.message);
        return 1;
      }
      useJsonError(options, io, 'UNKNOWN', errorMessage(error));
      return 1;
    }
  }

  // load
  if (!options.household) {
    io.stderr('Missing required --household <id>');
    return 2;
  }
  try {
    const result = await repository.load(options.household);
    if (result.status === 'found') {
      if (options.json) {
        io.stdout(JSON.stringify({ ok: true, status: 'found', record: result.record }, null, 2));
      } else {
        io.stdout(formatPersistedRecord(result.record));
      }
      return 0;
    }
    if (result.status === 'missing') {
      useJsonError(
        options,
        io,
        'NOT_FOUND',
        `No household bundle stored for ${options.household}`,
        {
          status: 'missing',
        }
      );
      return 1;
    }
    useJsonError(
      options,
      io,
      result.reason.toUpperCase(),
      `Stored household bundle is unavailable (${result.reason}): ${result.message}`,
      { status: 'unavailable', reason: result.reason }
    );
    return 1;
  } catch (error) {
    if (error instanceof HouseholdBundlePersistenceError) {
      useJsonError(options, io, error.code, error.message);
      return 1;
    }
    useJsonError(options, io, 'UNKNOWN', errorMessage(error));
    return 1;
  }
}

export async function main(
  args: string[] = process.argv.slice(2),
  io: HouseholdBundleCliIo = defaultIo
): Promise<number> {
  let options: HouseholdBundleCliOptions;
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

#!/usr/bin/env node
/**
 * Issue #2494 — ledger entry signing and slashing-evidence tooling.
 *
 * Operator CLI for the signed ledger in backend/src/routes/ledger_entry.
 *
 * Usage:
 *   npx tsx scripts/ledger_entry.ts keygen --writer billing-worker-1 --out-dir ./keys
 *   npx tsx scripts/ledger_entry.ts sign --key ./keys/billing-worker-1.key.pem --entry entry.json
 *   npx tsx scripts/ledger_entry.ts verify-evidence --evidence evidence.json --public-key writer.pub.pem
 *   npx tsx scripts/ledger_entry.ts audit --chain chain.json --writers writers.json
 *
 * `writers.json` maps writer ids to public key PEM files (paths are relative to
 * the JSON file) or inline PEM strings. `chain.json` is the body of
 * `GET /ledger/chain` or a bare array of sealed entries.
 *
 * Exit codes: 0 ok, 1 verification failed, 2 usage or input error.
 */
import { createPrivateKey, generateKeyPairSync, sign as signBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { SealedAuditEntry } from '../backend/src/lib/tamperChain';
import {
  auditLedgerChain,
  checkSlashingEvidence,
  parseSignedEntry,
  signingPayload,
  toPublicKey,
  type SignedLedgerEntry,
} from '../backend/src/routes/ledger_entry';

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  readFile(file: string): string;
  writeFile(file: string, contents: string, mode?: number): void;
  exists(file: string): boolean;
}

const nodeIo: CliIo = {
  stdout: (text) => process.stdout.write(`${text}\n`),
  stderr: (text) => process.stderr.write(`${text}\n`),
  readFile: (file) => fs.readFileSync(file, 'utf8'),
  writeFile: (file, contents, mode) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents, { mode: mode ?? 0o644, flag: 'wx' });
  },
  exists: (file) => fs.existsSync(file),
};

const USAGE = `Usage: ledger_entry <command> [options]
  keygen           --writer <id> --out-dir <dir>
  sign             --key <private.pem> --entry <entry.json>
  verify-evidence  --evidence <evidence.json> --public-key <public.pem>
  audit            --chain <chain.json> --writers <writers.json>`;

class UsageError extends Error {}

function parseFlags(args: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i];
    const value = args[i + 1];
    if (!name?.startsWith('--') || value === undefined || value.startsWith('--')) {
      throw new UsageError(`Expected --flag value pairs, got "${name ?? ''}"`);
    }
    flags[name.slice(2)] = value;
  }
  return flags;
}

function required(flags: Record<string, string>, ...names: string[]): string[] {
  const missing = names.filter((name) => !flags[name]);
  if (missing.length > 0)
    throw new UsageError(`Missing ${missing.map((n) => `--${n}`).join(', ')}`);
  return names.map((name) => flags[name]);
}

function readJson(io: CliIo, file: string): unknown {
  let text: string;
  try {
    text = io.readFile(file);
  } catch {
    throw new UsageError(`Cannot read ${file}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new UsageError(`${file} is not valid JSON`);
  }
}

function keygen(io: CliIo, flags: Record<string, string>): number {
  const [writerId, outDir] = required(flags, 'writer', 'out-dir');
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(writerId)) {
    throw new UsageError('--writer must match [A-Za-z0-9][A-Za-z0-9_-]{0,63}');
  }
  const privatePath = path.join(outDir, `${writerId}.key.pem`);
  const publicPath = path.join(outDir, `${writerId}.pub.pem`);
  if (io.exists(privatePath) || io.exists(publicPath)) {
    throw new UsageError(`Refusing to overwrite existing keys for ${writerId}`);
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  io.writeFile(privatePath, privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, 0o600);
  io.writeFile(publicPath, publicKey.export({ type: 'spki', format: 'pem' }) as string, 0o644);
  io.stdout(`Wrote ${privatePath} (keep secret) and ${publicPath} (register with the ledger)`);
  return 0;
}

function sign(io: CliIo, flags: Record<string, string>): number {
  const [keyFile, entryFile] = required(flags, 'key', 'entry');
  let key;
  try {
    key = createPrivateKey(io.readFile(keyFile));
  } catch {
    throw new UsageError(`${keyFile} is not a readable private key`);
  }
  if (key.asymmetricKeyType !== 'ed25519') throw new UsageError('Signing key must be Ed25519');
  const raw = readJson(io, entryFile);
  // Validate with a placeholder signature so the same rules as the server apply.
  let signed: SignedLedgerEntry;
  try {
    signed = parseSignedEntry({ entry: raw, signature: 'A'.repeat(86) });
  } catch (error) {
    const issues = (error as { issues?: Array<{ field: string; message: string }> }).issues ?? [];
    throw new UsageError(
      [`Entry is invalid:`, ...issues.map((i) => `  ${i.field}: ${i.message}`)].join('\n')
    );
  }
  const signature = signBytes(null, signingPayload(signed.entry), key).toString('base64url');
  io.stdout(JSON.stringify({ entry: signed.entry, signature }, null, 2));
  return 0;
}

function verifyEvidence(io: CliIo, flags: Record<string, string>): number {
  const [evidenceFile, keyFile] = required(flags, 'evidence', 'public-key');
  const evidence = readJson(io, evidenceFile);
  let publicKey;
  try {
    publicKey = toPublicKey(io.readFile(keyFile));
  } catch {
    throw new UsageError(`${keyFile} is not an Ed25519 public key`);
  }
  const body =
    evidence && typeof evidence === 'object' && 'data' in evidence
      ? (evidence as { data: unknown }).data
      : evidence;
  const problems = checkSlashingEvidence(body, publicKey);
  if (problems.length > 0) {
    io.stderr(`INVALID evidence:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    return 1;
  }
  const { first } = body as { first: SignedLedgerEntry };
  io.stdout(
    `VALID evidence: writer ${first.entry.writerId} signed two different entries for sequence ${first.entry.seq}`
  );
  return 0;
}

function audit(io: CliIo, flags: Record<string, string>): number {
  const [chainFile, writersFile] = required(flags, 'chain', 'writers');
  const chainJson = readJson(io, chainFile);
  const entries = Array.isArray(chainJson)
    ? chainJson
    : (chainJson as { data?: unknown } | null)?.data;
  if (!Array.isArray(entries)) throw new UsageError(`${chainFile} does not contain a chain array`);

  const writersJson = readJson(io, writersFile);
  if (!writersJson || typeof writersJson !== 'object' || Array.isArray(writersJson)) {
    throw new UsageError(`${writersFile} must map writer ids to public keys`);
  }
  const keys: Record<string, string> = {};
  for (const [writerId, value] of Object.entries(writersJson as Record<string, unknown>)) {
    if (typeof value !== 'string') throw new UsageError(`Key for ${writerId} must be a string`);
    keys[writerId] = value.includes('BEGIN PUBLIC KEY')
      ? value
      : io.readFile(path.join(path.dirname(writersFile), value));
  }

  const report = auditLedgerChain(entries as SealedAuditEntry[], keys);
  const summary = `${report.entriesChecked} entries, ${report.slashings} slashing(s), head ${report.chain.headHash ?? 'none'}`;
  if (!report.valid) {
    io.stderr(`AUDIT FAILED (${summary}):\n${report.problems.map((p) => `  - ${p}`).join('\n')}`);
    return 1;
  }
  io.stdout(`AUDIT OK: ${summary}`);
  return 0;
}

export function run(argv: string[], io: CliIo = nodeIo): number {
  const [command, ...rest] = argv;
  try {
    const flags = parseFlags(rest);
    switch (command) {
      case 'keygen':
        return keygen(io, flags);
      case 'sign':
        return sign(io, flags);
      case 'verify-evidence':
        return verifyEvidence(io, flags);
      case 'audit':
        return audit(io, flags);
      default:
        throw new UsageError(command ? `Unknown command "${command}"` : 'No command given');
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.stderr(`${error.message}\n\n${USAGE}`);
      return 2;
    }
    throw error;
  }
}

if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  process.exitCode = run(process.argv.slice(2));
} else if (process.argv[1] && process.argv[1].endsWith('ledger_entry.ts')) {
  process.exitCode = run(process.argv.slice(2));
}

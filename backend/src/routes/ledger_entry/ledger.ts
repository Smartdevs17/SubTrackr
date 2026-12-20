/**
 * Signed ledger entries with slashing evidence.
 *
 * Privileged writers (billing workers, payment gateways, reconciliation jobs)
 * post ledger entries. Each writer has a registered Ed25519 key and a strictly
 * increasing sequence number, and signs every entry it posts. That gives three
 * guarantees:
 *
 * 1. An entry is only accepted if its writer signed exactly these bytes.
 * 2. A writer cannot rewrite history: two different entries signed for the same
 *    `(writerId, seq)` are equivocation. The pair is self-contained, publicly
 *    verifiable *slashing evidence*; the writer's key is revoked ("slashed")
 *    and everything it sends afterwards is refused.
 * 3. Accepted entries and slashing decisions are sealed into the tamper-evident
 *    chain from `backend/src/lib/tamperChain.ts`, so deleting or editing one is
 *    detectable offline (see `scripts/ledger_entry.ts`).
 *
 * Everything here is synchronous and deterministic given `now`, so it can sit
 * behind any HTTP framework (see `./routes.ts`).
 */
import { createHash, createPublicKey, verify as verifySignature, type KeyObject } from 'crypto';
import {
  canonicalStringify,
  createTamperChain,
  type ChainVerificationReport,
  type SealedAuditEntry,
  type TamperChain,
  verifyChain,
} from '../../lib/tamperChain';

export const LEDGER_SIGNING_DOMAIN = 'subtrackr.ledger-entry.v1\n';
export const MAX_ABS_AMOUNT_MINOR = 10_000_000_000_000; // 100 billion in major units
export const ENTRY_POSTED_ACTION = 'ledger.entry.posted';
export const WRITER_SLASHED_ACTION = 'ledger.writer.slashed';

const WRITER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const REFERENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{86}$/;
const ENTRY_FIELDS = [
  'writerId',
  'seq',
  'accountId',
  'amountMinor',
  'currency',
  'reference',
  'occurredAt',
];
const ENVELOPE_FIELDS = ['entry', 'signature'];

/** The statement a writer signs. `amountMinor` is signed: credits positive, debits negative. */
export interface LedgerEntry {
  writerId: string;
  seq: number;
  accountId: string;
  amountMinor: number;
  currency: string;
  /** Business reference (invoice id, payment id); unique per writer. */
  reference: string;
  occurredAt: string;
}

export interface SignedLedgerEntry {
  entry: LedgerEntry;
  /** base64url Ed25519 signature over `signingPayload(entry)`. */
  signature: string;
}

export interface SlashingEvidence {
  id: string;
  writerId: string;
  seq: number;
  /** Ordered by canonical content, so the same pair always has the same id. */
  first: SignedLedgerEntry;
  second: SignedLedgerEntry;
}

export type LedgerErrorCode =
  | 'INVALID_ENTRY'
  | 'INVALID_EVIDENCE'
  | 'INVALID_SIGNATURE'
  | 'UNKNOWN_WRITER'
  | 'WRITER_SLASHED'
  | 'EQUIVOCATION'
  | 'SEQUENCE_GAP'
  | 'DUPLICATE_REFERENCE'
  | 'INVALID_WRITER';

export interface LedgerIssue {
  field: string;
  message: string;
}

export class LedgerError extends Error {
  constructor(
    readonly code: LedgerErrorCode,
    message: string,
    readonly issues: LedgerIssue[] = [],
    readonly evidenceId?: string
  ) {
    super(message);
    this.name = 'LedgerError';
  }
}

// ── Validation ───────────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function exactFields(
  value: Record<string, unknown>,
  allowed: readonly string[],
  prefix: string,
  issues: LedgerIssue[]
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      issues.push({ field: `${prefix}${key.slice(0, 64)}`, message: 'unsupported field' });
    }
  }
  for (const key of allowed) {
    if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) {
      issues.push({ field: `${prefix}${key}`, message: 'required' });
    }
  }
}

function isValidIsoUtc(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 24 || !ISO_UTC_PATTERN.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === value.slice(0, 19);
}

/** Strictly parse an untrusted `{ entry, signature }` body. Throws `INVALID_ENTRY`. */
export function parseSignedEntry(input: unknown, label = ''): SignedLedgerEntry {
  const issues: LedgerIssue[] = [];
  if (!isPlainObject(input)) {
    throw new LedgerError('INVALID_ENTRY', 'Signed entry must be an object', [
      { field: label || 'body', message: 'must be an object' },
    ]);
  }
  exactFields(input, ENVELOPE_FIELDS, label, issues);
  if (
    input.signature !== undefined &&
    (typeof input.signature !== 'string' || !SIGNATURE_PATTERN.test(input.signature))
  ) {
    issues.push({ field: `${label}signature`, message: 'must be a base64url Ed25519 signature' });
  }

  const entry = input.entry;
  if (entry !== undefined && !isPlainObject(entry)) {
    issues.push({ field: `${label}entry`, message: 'must be an object' });
  } else if (isPlainObject(entry)) {
    const p = `${label}entry.`;
    exactFields(entry, ENTRY_FIELDS, p, issues);
    const check = (field: string, ok: boolean, message: string) => {
      if (entry[field] !== undefined && !ok) issues.push({ field: `${p}${field}`, message });
    };
    check(
      'writerId',
      typeof entry.writerId === 'string' && WRITER_ID_PATTERN.test(entry.writerId),
      'invalid writer id'
    );
    check(
      'seq',
      Number.isSafeInteger(entry.seq) && (entry.seq as number) >= 1,
      'must be a positive integer'
    );
    check(
      'accountId',
      typeof entry.accountId === 'string' && REFERENCE_PATTERN.test(entry.accountId),
      'invalid account id'
    );
    check(
      'amountMinor',
      Number.isSafeInteger(entry.amountMinor) &&
        entry.amountMinor !== 0 &&
        Math.abs(entry.amountMinor as number) <= MAX_ABS_AMOUNT_MINOR,
      'must be a non-zero integer within limits'
    );
    check(
      'currency',
      typeof entry.currency === 'string' && CURRENCY_PATTERN.test(entry.currency),
      'must be an ISO 4217 code'
    );
    check(
      'reference',
      typeof entry.reference === 'string' && REFERENCE_PATTERN.test(entry.reference),
      'invalid reference'
    );
    check('occurredAt', isValidIsoUtc(entry.occurredAt), 'must be an ISO-8601 UTC timestamp');
  }

  if (issues.length > 0) {
    throw new LedgerError('INVALID_ENTRY', 'Signed entry is invalid', issues);
  }
  const e = entry as Record<string, unknown>;
  return {
    entry: {
      writerId: e.writerId as string,
      seq: e.seq as number,
      accountId: e.accountId as string,
      amountMinor: e.amountMinor as number,
      currency: e.currency as string,
      reference: e.reference as string,
      occurredAt: e.occurredAt as string,
    },
    signature: input.signature as string,
  };
}

// ── Signatures ───────────────────────────────────────────────────────────────

/** Exact bytes a writer signs: a domain prefix plus canonical JSON. */
export function signingPayload(entry: LedgerEntry): Buffer {
  return Buffer.from(LEDGER_SIGNING_DOMAIN + canonicalStringify(entry), 'utf8');
}

export function toPublicKey(pem: string | KeyObject): KeyObject {
  let key: KeyObject;
  try {
    key = typeof pem === 'string' ? createPublicKey(pem) : pem;
  } catch {
    throw new LedgerError('INVALID_WRITER', 'Public key could not be parsed');
  }
  if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') {
    throw new LedgerError('INVALID_WRITER', 'Writer keys must be Ed25519 public keys');
  }
  return key;
}

export function isSignatureValid(signed: SignedLedgerEntry, publicKey: KeyObject): boolean {
  const signature = Buffer.from(signed.signature, 'base64url');
  if (signature.length !== 64 || signature.toString('base64url') !== signed.signature) return false;
  try {
    return verifySignature(null, signingPayload(signed.entry), publicKey, signature);
  } catch {
    return false;
  }
}

function sameEntry(a: LedgerEntry, b: LedgerEntry): boolean {
  return canonicalStringify(a) === canonicalStringify(b);
}

/** Build evidence from two conflicting signed entries. Does not check signatures. */
export function buildSlashingEvidence(
  a: SignedLedgerEntry,
  b: SignedLedgerEntry
): SlashingEvidence {
  const [first, second] = [a, b].sort((x, y) =>
    canonicalStringify(x).localeCompare(canonicalStringify(y))
  );
  const id = createHash('sha256').update(canonicalStringify({ first, second })).digest('hex');
  return { id, writerId: a.entry.writerId, seq: a.entry.seq, first, second };
}

/**
 * Check that `evidence` proves equivocation by the holder of `publicKey`:
 * both entries are validly signed, share writer and sequence, and differ.
 * Returns the problems found; an empty list means the evidence is valid.
 */
export function checkSlashingEvidence(evidence: unknown, publicKey: KeyObject): string[] {
  if (!isPlainObject(evidence)) return ['evidence must be an object'];
  const problems: string[] = [];
  let first: SignedLedgerEntry;
  let second: SignedLedgerEntry;
  try {
    first = parseSignedEntry(evidence.first, 'first.');
    second = parseSignedEntry(evidence.second, 'second.');
  } catch (error) {
    return [
      (error as Error).message,
      ...((error as LedgerError).issues ?? []).map((i) => `${i.field}: ${i.message}`),
    ];
  }
  if (first.entry.writerId !== second.entry.writerId)
    problems.push('entries have different writers');
  if (first.entry.seq !== second.entry.seq)
    problems.push('entries have different sequence numbers');
  if (sameEntry(first.entry, second.entry)) problems.push('entries are identical, not conflicting');
  if (!isSignatureValid(first, publicKey)) problems.push('first signature does not verify');
  if (!isSignatureValid(second, publicKey)) problems.push('second signature does not verify');
  if (problems.length === 0) {
    const rebuilt = buildSlashingEvidence(first, second);
    if (evidence.id !== undefined && evidence.id !== rebuilt.id)
      problems.push('evidence id does not match its contents');
  }
  return problems;
}

// ── Service ──────────────────────────────────────────────────────────────────

export interface WriterRecord {
  writerId: string;
  publicKey: KeyObject;
  status: 'active' | 'slashed';
  lastSeq: number;
  slashedAt?: string;
  evidenceId?: string;
}

export interface WriterStatus {
  writerId: string;
  status: 'active' | 'slashed';
  lastSeq: number;
  slashedAt?: string;
  evidenceId?: string;
}

export interface PostResult {
  replayed: boolean;
  writerId: string;
  seq: number;
  chainSeq: number;
  hash: string;
}

export interface LedgerMetrics {
  increment(name: string, labels?: Record<string, string>): void;
}

export interface LedgerLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
}

export interface LedgerServiceOptions {
  now?: () => number;
  metrics?: LedgerMetrics;
  logger?: LedgerLogger;
  /** Called once per slashing so the key can be revoked upstream and humans paged. */
  onSlash?: (evidence: SlashingEvidence, writer: WriterStatus) => void;
}

interface StoredEntry {
  signed: SignedLedgerEntry;
  chainSeq: number;
  hash: string;
}

export function createLedgerEntryService(options: LedgerServiceOptions = {}) {
  const now = options.now ?? Date.now;
  const chain: TamperChain = createTamperChain();
  const writers = new Map<string, WriterRecord>();
  const entries = new Map<string, StoredEntry>(); // `${writerId}#${seq}`
  const references = new Map<string, number>(); // `${writerId}#${reference}` -> seq
  const evidence = new Map<string, SlashingEvidence>();

  const count = (name: string, labels?: Record<string, string>) =>
    options.metrics?.increment(name, labels);
  const statusOf = (w: WriterRecord): WriterStatus => ({
    writerId: w.writerId,
    status: w.status,
    lastSeq: w.lastSeq,
    ...(w.slashedAt ? { slashedAt: w.slashedAt } : {}),
    ...(w.evidenceId ? { evidenceId: w.evidenceId } : {}),
  });

  function reject(
    code: LedgerErrorCode,
    message: string,
    writerId?: string,
    extra: { issues?: LedgerIssue[]; evidenceId?: string } = {}
  ): never {
    count('ledger.entry.rejected', { code });
    options.logger?.warn('ledger.entry.rejected', { code, ...(writerId ? { writerId } : {}) });
    throw new LedgerError(code, message, extra.issues, extra.evidenceId);
  }

  function slash(writer: WriterRecord, record: SlashingEvidence): void {
    const at = new Date(now()).toISOString();
    evidence.set(record.id, record);
    writer.status = 'slashed';
    writer.slashedAt = at;
    writer.evidenceId = record.id;
    chain.append({
      actor: 'system:ledger',
      action: WRITER_SLASHED_ACTION,
      resource: `writer:${writer.writerId}`,
      timestamp: at,
      metadata: { writerId: writer.writerId, seq: record.seq, evidenceId: record.id },
    });
    count('ledger.writer.slashed');
    options.logger?.warn('ledger.writer.slashed', {
      writerId: writer.writerId,
      seq: record.seq,
      evidenceId: record.id,
    });
    options.onSlash?.(record, statusOf(writer));
  }

  function registeredWriter(writerId: string): WriterRecord {
    const writer = writers.get(writerId);
    if (!writer) reject('UNKNOWN_WRITER', 'Writer is not registered', writerId);
    return writer as WriterRecord;
  }

  return {
    registerWriter(writerId: string, publicKeyPem: string | KeyObject): WriterStatus {
      if (typeof writerId !== 'string' || !WRITER_ID_PATTERN.test(writerId)) {
        throw new LedgerError(
          'INVALID_WRITER',
          'Writer id must match [A-Za-z0-9][A-Za-z0-9_-]{0,63}'
        );
      }
      if (writers.has(writerId)) {
        throw new LedgerError(
          'INVALID_WRITER',
          'Writer is already registered; register a new id to rotate keys'
        );
      }
      const record: WriterRecord = {
        writerId,
        publicKey: toPublicKey(publicKeyPem),
        status: 'active',
        lastSeq: 0,
      };
      writers.set(writerId, record);
      options.logger?.info('ledger.writer.registered', { writerId });
      return statusOf(record);
    },

    /** Validate, authenticate and append a signed entry. */
    post(body: unknown): PostResult {
      let signed: SignedLedgerEntry;
      try {
        signed = parseSignedEntry(body);
      } catch (error) {
        return reject('INVALID_ENTRY', (error as Error).message, undefined, {
          issues: (error as LedgerError).issues,
        });
      }
      const { entry } = signed;
      const writer = registeredWriter(entry.writerId);
      if (writer.status === 'slashed') {
        reject(
          'WRITER_SLASHED',
          'Writer has been slashed and can no longer post',
          writer.writerId,
          {
            evidenceId: writer.evidenceId,
          }
        );
      }
      // Authenticate before looking at history, so nobody can forge a conflict.
      if (!isSignatureValid(signed, writer.publicKey)) {
        reject('INVALID_SIGNATURE', 'Entry signature does not verify', writer.writerId);
      }

      const existing = entries.get(`${entry.writerId}#${entry.seq}`);
      if (existing) {
        if (sameEntry(existing.signed.entry, entry)) {
          count('ledger.entry.replayed');
          return {
            replayed: true,
            writerId: entry.writerId,
            seq: entry.seq,
            chainSeq: existing.chainSeq,
            hash: existing.hash,
          };
        }
        const record = buildSlashingEvidence(existing.signed, signed);
        slash(writer, record);
        reject(
          'EQUIVOCATION',
          'Writer signed two different entries for the same sequence; writer slashed',
          writer.writerId,
          {
            evidenceId: record.id,
          }
        );
      }
      if (entry.seq !== writer.lastSeq + 1) {
        reject('SEQUENCE_GAP', `Expected sequence ${writer.lastSeq + 1}`, writer.writerId);
      }
      if (references.has(`${entry.writerId}#${entry.reference}`)) {
        reject(
          'DUPLICATE_REFERENCE',
          'Reference was already posted by this writer',
          writer.writerId
        );
      }

      const sealed = chain.append({
        actor: `writer:${entry.writerId}`,
        action: ENTRY_POSTED_ACTION,
        resource: entry.accountId,
        timestamp: new Date(now()).toISOString(),
        metadata: { entry: { ...entry }, signature: signed.signature },
      });
      entries.set(`${entry.writerId}#${entry.seq}`, {
        signed,
        chainSeq: sealed.seq,
        hash: sealed.hash,
      });
      references.set(`${entry.writerId}#${entry.reference}`, entry.seq);
      writer.lastSeq = entry.seq;
      count('ledger.entry.accepted', { currency: entry.currency });
      options.logger?.info('ledger.entry.accepted', {
        writerId: entry.writerId,
        seq: entry.seq,
        chainSeq: sealed.seq,
      });
      return {
        replayed: false,
        writerId: entry.writerId,
        seq: entry.seq,
        chainSeq: sealed.seq,
        hash: sealed.hash,
      };
    },

    /**
     * Accept externally gathered evidence (for example an entry a writer sent
     * to another replica). Only evidence that verifies against the writer's
     * registered key slashes it.
     */
    submitEvidence(body: unknown): { evidence: SlashingEvidence; alreadySlashed: boolean } {
      if (!isPlainObject(body) || !isPlainObject(body.first)) {
        reject('INVALID_EVIDENCE', 'Evidence must contain two signed entries');
      }
      const candidate = body as Record<string, unknown>;
      const writerId = (candidate.first as { entry?: { writerId?: unknown } }).entry?.writerId;
      if (typeof writerId !== 'string') reject('INVALID_EVIDENCE', 'Evidence must name a writer');
      const writer = registeredWriter(writerId as string);
      const unknownKeys = Object.keys(candidate).filter(
        (key) => !['first', 'second', 'id'].includes(key)
      );
      const problems = [
        ...unknownKeys.map((key) => `unsupported field ${key.slice(0, 64)}`),
        ...checkSlashingEvidence(candidate, writer.publicKey),
      ];
      if (problems.length > 0) {
        reject('INVALID_EVIDENCE', 'Evidence does not prove equivocation', writer.writerId, {
          issues: problems.map((message) => ({ field: 'evidence', message })),
        });
      }
      const record = buildSlashingEvidence(
        parseSignedEntry(candidate.first),
        parseSignedEntry(candidate.second)
      );
      if (writer.status === 'slashed') {
        evidence.set(record.id, evidence.get(record.id) ?? record);
        return { evidence: record, alreadySlashed: true };
      }
      slash(writer, record);
      return { evidence: record, alreadySlashed: false };
    },

    getWriter(writerId: string): WriterStatus | undefined {
      const writer = writers.get(writerId);
      return writer ? statusOf(writer) : undefined;
    },

    getEvidence(id: string): SlashingEvidence | undefined {
      return evidence.get(id);
    },

    /** Sealed chain for offline audit with `scripts/ledger_entry.ts audit`. */
    exportChain(): readonly SealedAuditEntry[] {
      return chain.entries();
    },

    verify(): ChainVerificationReport {
      return chain.verify();
    },
  };
}

export type LedgerEntryService = ReturnType<typeof createLedgerEntryService>;

// ── Offline audit ────────────────────────────────────────────────────────────

export interface LedgerAuditReport {
  valid: boolean;
  chain: ChainVerificationReport;
  entriesChecked: number;
  slashings: number;
  problems: string[];
}

/**
 * Audit an exported chain: hash links (via tamperChain), every posted entry's
 * signature against the writer keys, per-writer sequence order, and that no
 * slashed writer posted afterwards.
 */
export function auditLedgerChain(
  sealed: readonly SealedAuditEntry[],
  writerKeys: Readonly<Record<string, string | KeyObject>>
): LedgerAuditReport {
  const report = verifyChain(sealed);
  const problems = report.issues.map(
    (issue) => `chain #${issue.seq}: ${issue.code} ${issue.message}`
  );
  const keys = new Map<string, KeyObject>();
  for (const [writerId, key] of Object.entries(writerKeys)) {
    try {
      keys.set(writerId, toPublicKey(key));
    } catch {
      problems.push(`writer ${writerId}: public key is not a valid Ed25519 key`);
    }
  }
  const lastSeq = new Map<string, number>();
  const slashed = new Set<string>();
  let entriesChecked = 0;
  let slashings = 0;

  for (const record of sealed) {
    const where = `chain #${record.seq}`;
    if (record.action === WRITER_SLASHED_ACTION) {
      const writerId = record.metadata?.writerId;
      if (typeof writerId === 'string') slashed.add(writerId);
      slashings += 1;
      continue;
    }
    if (record.action !== ENTRY_POSTED_ACTION) {
      problems.push(`${where}: unexpected action ${String(record.action).slice(0, 64)}`);
      continue;
    }
    entriesChecked += 1;
    let signed: SignedLedgerEntry;
    try {
      signed = parseSignedEntry(record.metadata ?? {});
    } catch (error) {
      problems.push(`${where}: ${(error as Error).message}`);
      continue;
    }
    const { writerId, seq } = signed.entry;
    if (record.actor !== `writer:${writerId}`)
      problems.push(`${where}: actor does not match writer ${writerId}`);
    if (slashed.has(writerId))
      problems.push(`${where}: writer ${writerId} posted after being slashed`);
    const key = keys.get(writerId);
    if (!key) problems.push(`${where}: no public key for writer ${writerId}`);
    else if (!isSignatureValid(signed, key))
      problems.push(`${where}: signature by ${writerId} does not verify`);
    const expected = (lastSeq.get(writerId) ?? 0) + 1;
    if (seq !== expected)
      problems.push(`${where}: writer ${writerId} sequence ${seq}, expected ${expected}`);
    lastSeq.set(writerId, seq);
  }

  return { valid: problems.length === 0, chain: report, entriesChecked, slashings, problems };
}

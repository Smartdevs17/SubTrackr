/**
 * Signed ledger entries with a nonce-bound replay guard (issue #2510).
 *
 * The HMAC covers every field that affects the money movement, including a
 * single-use nonce and an expiry. Even a privileged caller cannot replay a
 * captured entry: the signature binds the nonce, and the replay guard burns it
 * atomically with the append. Security primitives exported here are reused by
 * the other hardening modules so there is one definition of "signed once".
 */

import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { canonicalJson, sha256Hex } from '../../ml-service/app/canonical_json';

export { sha256Hex };

export const LEDGER_ENTRY_VERSION = 1;
export const LEDGER_ENTRY_SCOPE = 'ledger:write';
export const LEDGER_NONCE_HEADER = 'x-ledger-nonce';
export const LEDGER_SIGNATURE_HEADER = 'x-ledger-signature';
export const DEFAULT_LEDGER_NONCE_TTL_SECONDS = 300;
export const MAX_LEDGER_NONCE_TTL_SECONDS = 3600;
export const DEFAULT_LEDGER_CLOCK_SKEW_SECONDS = 60;
export const MIN_LEDGER_NONCE_LENGTH = 16;
export const MAX_LEDGER_NONCE_LENGTH = 128;

export type LedgerEntryErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_SIGNATURE'
  | 'UNSUPPORTED_VERSION'
  | 'NONCE_REQUIRED'
  | 'NONCE_REPLAYED'
  | 'NONCE_EXPIRED'
  | 'CLOCK_SKEW'
  | 'SCOPE_MISMATCH'
  | 'SUBJECT_MISMATCH'
  | 'MISSING_SECRET'
  | 'STORE_CONFLICT';

export class LedgerEntryError extends Error {
  readonly code: LedgerEntryErrorCode;

  constructor(code: LedgerEntryErrorCode, message: string) {
    super(message);
    this.name = 'LedgerEntryError';
    this.code = code;
  }
}

/** Error thrown by the shared primitives before a domain error can be shaped. */
export class SecurityPrimitiveError extends Error {
  readonly code: 'MISSING_SECRET' | 'INVALID_SIGNATURE';

  constructor(code: 'MISSING_SECRET' | 'INVALID_SIGNATURE', message: string) {
    super(message);
    this.name = 'SecurityPrimitiveError';
    this.code = code;
  }
}

function toBase64Url(value: string | Uint8Array): string {
  const buffer = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(value: string): Buffer {
  if (typeof value !== 'string' || value.length === 0 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new SecurityPrimitiveError('INVALID_SIGNATURE', 'Signature is not valid base64url');
  }
  const decoded = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (toBase64Url(decoded) !== value) {
    throw new SecurityPrimitiveError('INVALID_SIGNATURE', 'Signature is not canonical base64url');
  }
  return decoded;
}

export function requireSecret(secret: string, code: LedgerEntryErrorCode): void {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new LedgerEntryError(code, 'Signing secret is not configured');
  }
}

export function createNonce(bytes = 16): string {
  return randomBytes(bytes).toString('hex');
}

export function canonicalPayload(value: unknown): string {
  return canonicalJson(value);
}

/** HMAC-SHA256 over the canonical payload, encoded as unpadded base64url. */
export function signCanonical(payload: unknown, secret: string): string {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new SecurityPrimitiveError('MISSING_SECRET', 'Signing secret is not configured');
  }
  return toBase64Url(createHmac('sha256', secret).update(canonicalPayload(payload)).digest());
}

/** Constant-time comparison. Malformed or wrongly keyed signatures return false. */
export function verifyCanonicalSignature(
  payload: unknown,
  secret: string,
  signature: string,
): boolean {
  if (typeof secret !== 'string' || secret.length === 0) {
    return false;
  }
  try {
    const expected = fromBase64Url(signCanonical(payload, secret));
    const actual = fromBase64Url(signature);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

export interface ReplayCheck {
  ok: boolean;
  code?: 'NONCE_REPLAYED' | 'NONCE_EXPIRED';
}

/**
 * Single-use nonce ledger. Keys are caller-supplied scopes (for example
 * `ledger:account-1`) so identical nonces in different domains cannot collide.
 */
export class NonceReplayGuard {
  private readonly seen = new Map<string, number>();

  consume(key: string, nonce: string, expiresAtSeconds: number, nowSeconds: number): ReplayCheck {
    if (
      typeof key !== 'string' ||
      key.length === 0 ||
      typeof nonce !== 'string' ||
      nonce.length === 0
    ) {
      return { ok: false, code: 'NONCE_REPLAYED' };
    }
    const id = `${key}:${nonce}`;
    const stored = this.seen.get(id);
    if (stored !== undefined) {
      if (stored <= nowSeconds) {
        this.seen.delete(id);
        return { ok: false, code: 'NONCE_EXPIRED' };
      }
      return { ok: false, code: 'NONCE_REPLAYED' };
    }
    if (expiresAtSeconds <= nowSeconds) {
      return { ok: false, code: 'NONCE_EXPIRED' };
    }
    this.seen.set(id, expiresAtSeconds);
    return { ok: true };
  }

  has(key: string, nonce: string): boolean {
    return this.seen.has(`${key}:${nonce}`);
  }

  prune(nowSeconds: number): number {
    let removed = 0;
    for (const [id, expiresAt] of this.seen) {
      if (expiresAt <= nowSeconds) {
        this.seen.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  get size(): number {
    return this.seen.size;
  }

  reset(): void {
    this.seen.clear();
  }
}

export interface LedgerEntryInput {
  id: string;
  accountId: string;
  actorId: string;
  amountMinor: number;
  currency: string;
  type: string;
  actorScopes?: string[];
  metadata?: Record<string, string>;
}

export interface SignedLedgerEntry {
  version: number;
  id: string;
  accountId: string;
  actorId: string;
  amountMinor: number;
  currency: string;
  type: string;
  actorScopes: string[];
  metadata: Record<string, string>;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
  signature: string;
}

export interface SignLedgerEntryOptions {
  now?: number | (() => number);
  nonce?: string;
  ttlSeconds?: number;
}

export interface VerifyLedgerEntryOptions {
  now?: number | (() => number);
  clockSkewSeconds?: number;
  expectedAccountId?: string;
  expectedActorId?: string;
  expectedScope?: string;
}

export type LedgerEntryVerification =
  | { ok: true; entry: SignedLedgerEntry }
  | { ok: false; error: LedgerEntryError };

function failed(code: LedgerEntryErrorCode, message: string): LedgerEntryVerification {
  return { ok: false, error: new LedgerEntryError(code, message) };
}

export interface LedgerEntryEvent {
  type: 'issued' | 'accepted' | 'rejected' | 'replay_blocked';
  at: string;
  entryId: string;
  accountId: string;
  code?: LedgerEntryErrorCode;
  nonceHash?: string;
}

export interface LedgerEntryMetrics {
  issued: number;
  accepted: number;
  rejected: number;
  replayBlocked: number;
  byCode: Record<string, number>;
}

function nowSeconds(value: number | (() => number) | undefined): number {
  const resolved = typeof value === 'function' ? value() : value;
  const millis = resolved === undefined ? Date.now() : resolved;
  if (!Number.isFinite(millis)) {
    throw new LedgerEntryError('INVALID_INPUT', 'Invalid clock value');
  }
  return Math.floor(millis / 1000);
}

function normalizeNonce(nonce: string | undefined): string {
  const value = nonce ?? createNonce();
  if (
    typeof value !== 'string' ||
    value.length < MIN_LEDGER_NONCE_LENGTH ||
    value.length > MAX_LEDGER_NONCE_LENGTH ||
    !/^[A-Za-z0-9_-]+$/.test(value)
  ) {
    throw new LedgerEntryError('NONCE_REQUIRED', 'A valid nonce is required');
  }
  return value;
}

function validateInput(input: LedgerEntryInput): void {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new LedgerEntryError('INVALID_INPUT', 'Ledger entry must be an object');
  }
  for (const field of ['id', 'accountId', 'actorId', 'type'] as const) {
    if (typeof input[field] !== 'string' || input[field].trim().length === 0) {
      throw new LedgerEntryError('INVALID_INPUT', `${field} is required`);
    }
  }
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor === 0) {
    throw new LedgerEntryError('INVALID_INPUT', 'amountMinor must be a non-zero integer');
  }
  if (typeof input.currency !== 'string' || !/^[A-Z]{3}$/.test(input.currency)) {
    throw new LedgerEntryError('INVALID_INPUT', 'currency must be a three-letter code');
  }
  if (input.actorScopes !== undefined && !Array.isArray(input.actorScopes)) {
    throw new LedgerEntryError('INVALID_INPUT', 'actorScopes must be an array');
  }
  if (
    input.metadata !== undefined &&
    (typeof input.metadata !== 'object' || Array.isArray(input.metadata))
  ) {
    throw new LedgerEntryError('INVALID_INPUT', 'metadata must be an object');
  }
}

function signedPayload(entry: SignedLedgerEntry): Record<string, unknown> {
  return {
    version: entry.version,
    id: entry.id,
    accountId: entry.accountId,
    actorId: entry.actorId,
    amountMinor: entry.amountMinor,
    currency: entry.currency,
    type: entry.type,
    actorScopes: entry.actorScopes,
    metadata: entry.metadata,
    nonce: entry.nonce,
    issuedAt: entry.issuedAt,
    expiresAt: entry.expiresAt,
  };
}

export function signLedgerEntry(
  input: LedgerEntryInput,
  secret: string,
  options: SignLedgerEntryOptions = {},
): SignedLedgerEntry {
  requireSecret(secret, 'MISSING_SECRET');
  validateInput(input);
  const nonce = normalizeNonce(options.nonce);
  const issuedAt = nowSeconds(options.now);
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_LEDGER_NONCE_TTL_SECONDS;
  if (
    !Number.isFinite(ttlSeconds) ||
    ttlSeconds <= 0 ||
    ttlSeconds > MAX_LEDGER_NONCE_TTL_SECONDS
  ) {
    throw new LedgerEntryError('INVALID_INPUT', 'ttlSeconds is outside the allowed range');
  }
  const entry: SignedLedgerEntry = {
    version: LEDGER_ENTRY_VERSION,
    id: input.id,
    accountId: input.accountId,
    actorId: input.actorId,
    amountMinor: input.amountMinor,
    currency: input.currency,
    type: input.type,
    actorScopes: [...(input.actorScopes ?? [])].sort(),
    metadata: { ...(input.metadata ?? {}) },
    nonce,
    issuedAt,
    expiresAt: issuedAt + Math.floor(ttlSeconds),
    signature: '',
  };
  entry.signature = signCanonical(signedPayload(entry), secret);
  return entry;
}

export function verifyLedgerEntrySignature(
  entry: SignedLedgerEntry,
  secret: string,
  options: VerifyLedgerEntryOptions = {},
): LedgerEntryVerification {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return failed('INVALID_INPUT', 'Ledger entry must be an object');
  }
  if (entry.version !== LEDGER_ENTRY_VERSION) {
    return failed('UNSUPPORTED_VERSION', 'Unsupported entry version');
  }
  if (!verifyCanonicalSignature(signedPayload(entry), secret, entry.signature)) {
    return failed('INVALID_SIGNATURE', 'Ledger entry signature is invalid');
  }
  const now = nowSeconds(options.now);
  const skew = options.clockSkewSeconds ?? DEFAULT_LEDGER_CLOCK_SKEW_SECONDS;
  if (!Number.isFinite(skew) || skew < 0) {
    return failed('INVALID_INPUT', 'clockSkewSeconds must be positive');
  }
  if (entry.issuedAt > now + skew) {
    return failed('CLOCK_SKEW', 'Ledger entry is issued in the future');
  }
  if (entry.expiresAt + skew < now) {
    return failed('NONCE_EXPIRED', 'Ledger entry nonce has expired');
  }
  if (options.expectedAccountId !== undefined && options.expectedAccountId !== entry.accountId) {
    return failed('SUBJECT_MISMATCH', 'Account does not match the entry');
  }
  if (options.expectedActorId !== undefined && options.expectedActorId !== entry.actorId) {
    return failed('SUBJECT_MISMATCH', 'Actor does not match the entry');
  }
  const requiredScope = options.expectedScope ?? LEDGER_ENTRY_SCOPE;
  if (!entry.actorScopes.includes(requiredScope)) {
    return failed('SCOPE_MISMATCH', `Missing ${requiredScope} scope`);
  }
  return { ok: true, entry };
}

function freshMetrics(): LedgerEntryMetrics {
  return { issued: 0, accepted: 0, rejected: 0, replayBlocked: 0, byCode: {} };
}

export interface LedgerEntryGateOptions extends VerifyLedgerEntryOptions, SignLedgerEntryOptions {
  secret: string;
  nonceKey?: (entry: SignedLedgerEntry) => string;
  onEvent?: (event: LedgerEntryEvent) => void;
  onMetrics?: (metrics: LedgerEntryMetrics) => void;
}

/** Binds verification, replay prevention and telemetry into one call. */
export class LedgerEntryGate {
  private readonly replay = new NonceReplayGuard();
  private metrics = freshMetrics();

  constructor(private readonly options: LedgerEntryGateOptions) {
    requireSecret(options.secret, 'MISSING_SECRET');
  }

  issue(input: LedgerEntryInput): SignedLedgerEntry {
    const entry = signLedgerEntry(input, this.options.secret, {
      now: this.options.now,
      nonce: this.options.nonce,
      ttlSeconds: this.options.ttlSeconds,
    });
    this.record('issued', entry, undefined);
    return entry;
  }

  accept(
    entry: SignedLedgerEntry,
    context: { expectedAccountId?: string; expectedActorId?: string; expectedScope?: string } = {},
  ): LedgerEntryVerification {
    const result = verifyLedgerEntrySignature(entry, this.options.secret, {
      now: this.options.now,
      clockSkewSeconds: this.options.clockSkewSeconds,
      expectedAccountId: context.expectedAccountId ?? this.options.expectedAccountId,
      expectedActorId: context.expectedActorId ?? this.options.expectedActorId,
      expectedScope: context.expectedScope ?? this.options.expectedScope,
    });
    if (!result.ok) {
      this.record(
        result.error.code === 'NONCE_REPLAYED' ? 'replay_blocked' : 'rejected',
        entry,
        result.error.code,
      );
      return result;
    }
    const key = this.options.nonceKey?.(result.entry) ?? `ledger:${result.entry.accountId}`;
    const now = nowSeconds(this.options.now);
    const replay = this.replay.consume(key, result.entry.nonce, result.entry.expiresAt, now);
    if (!replay.ok) {
      const code = replay.code ?? 'NONCE_REPLAYED';
      this.record('replay_blocked', result.entry, code);
      return failed(code, 'Ledger entry nonce was already used');
    }
    this.record('accepted', result.entry, undefined);
    return result;
  }

  getMetrics(): LedgerEntryMetrics {
    return { ...this.metrics, byCode: { ...this.metrics.byCode } };
  }

  resetMetrics(): void {
    this.metrics = freshMetrics();
  }

  get nonceCount(): number {
    return this.replay.size;
  }

  private record(
    type: LedgerEntryEvent['type'],
    entry: SignedLedgerEntry,
    code: LedgerEntryErrorCode | undefined,
  ): void {
    if (type === 'issued') this.metrics.issued += 1;
    if (type === 'accepted') this.metrics.accepted += 1;
    if (type === 'rejected') this.metrics.rejected += 1;
    if (type === 'replay_blocked') this.metrics.replayBlocked += 1;
    if (code) this.metrics.byCode[code] = (this.metrics.byCode[code] ?? 0) + 1;
    this.options.onEvent?.({
      type,
      at: new Date().toISOString(),
      entryId: entry?.id ?? 'unknown',
      accountId: entry?.accountId ?? 'unknown',
      ...(code ? { code } : {}),
      ...(entry?.nonce ? { nonceHash: sha256Hex(entry.nonce) } : {}),
    });
    this.options.onMetrics?.(this.getMetrics());
  }
}

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { canonicalJson } from './canonical_json';

export { canonicalJson, sha256Hex } from './canonical_json';

export const SNOOZE_TOKEN_HEADER = 'x-snooze-token';
export const SNOOZE_TOKEN_VERSION = 1;
export const DEFAULT_SNOOZE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_CLOCK_SKEW_SECONDS = 60;

export type SnoozeTokenErrorCode =
  | 'MALFORMED'
  | 'UNSUPPORTED_VERSION'
  | 'INVALID_PAYLOAD'
  | 'INVALID_SIGNATURE'
  | 'EXPIRED'
  | 'NOT_YET_VALID'
  | 'SCOPE_MISMATCH'
  | 'SUBJECT_MISMATCH'
  | 'MISSING_SECRET';

export interface SnoozeTokenInput {
  userId: string;
  scope: string;
  reason?: string;
}

export interface SnoozeTokenPayload extends SnoozeTokenInput {
  version: number;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
}

export interface CreateSnoozeTokenOptions {
  now?: () => number;
  ttlSeconds?: number;
  nonce?: string;
}

export interface VerifySnoozeTokenOptions {
  now?: number | (() => number);
  maxAgeSeconds?: number;
  clockSkewSeconds?: number;
  expectedScope?: string;
  expectedUserId?: string;
}

export type SnoozeTokenVerification =
  | { ok: true; payload: SnoozeTokenPayload }
  | { ok: false; error: SnoozeTokenError };

export class SnoozeTokenError extends Error {
  readonly code: SnoozeTokenErrorCode;

  constructor(code: SnoozeTokenErrorCode, message: string) {
    super(message);
    this.name = 'SnoozeTokenError';
    this.code = code;
  }
}

function toBase64Url(value: string | Uint8Array): string {
  const buffer = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(value: string): Buffer {
  if (typeof value !== 'string' || value.length === 0 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new SnoozeTokenError('MALFORMED', 'Snooze token contains an invalid base64url segment');
  }
  const decoded = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (toBase64Url(decoded) !== value) {
    throw new SnoozeTokenError('MALFORMED', 'Snooze token contains a non-canonical segment');
  }
  return decoded;
}

function sign(segment: string, secret: string): string {
  return toBase64Url(createHmac('sha256', secret).update(segment).digest());
}

function toSeconds(now: number): number {
  if (!Number.isFinite(now)) {
    throw new SnoozeTokenError('INVALID_PAYLOAD', 'Invalid clock value');
  }
  return Math.floor(now / 1000);
}

function resolveNow(now: number | (() => number) | undefined): number {
  const value = typeof now === 'function' ? now() : now;
  return toSeconds(value === undefined ? Date.now() : value);
}

function requireSecret(secret: string): void {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new SnoozeTokenError('MISSING_SECRET', 'Snooze token secret is not configured');
  }
}

export function createSnoozeToken(
  input: SnoozeTokenInput,
  secret: string,
  options: CreateSnoozeTokenOptions = {},
): string {
  requireSecret(secret);
  if (!input || typeof input.userId !== 'string' || input.userId.length === 0) {
    throw new SnoozeTokenError('INVALID_PAYLOAD', 'userId is required');
  }
  if (typeof input.scope !== 'string' || input.scope.length === 0) {
    throw new SnoozeTokenError('INVALID_PAYLOAD', 'scope is required');
  }
  if (input.reason !== undefined && typeof input.reason !== 'string') {
    throw new SnoozeTokenError('INVALID_PAYLOAD', 'reason must be a string');
  }

  const ttlSeconds = options.ttlSeconds ?? DEFAULT_SNOOZE_MAX_AGE_SECONDS;
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    throw new SnoozeTokenError('INVALID_PAYLOAD', 'ttlSeconds must be positive');
  }

  const issuedAt = resolveNow(options.now);
  const payload: SnoozeTokenPayload = {
    version: SNOOZE_TOKEN_VERSION,
    userId: input.userId,
    scope: input.scope,
    issuedAt,
    expiresAt: issuedAt + Math.floor(ttlSeconds),
    nonce: options.nonce ?? toBase64Url(randomBytes(12)),
    ...(input.reason === undefined ? {} : { reason: input.reason }),
  };

  const segment = toBase64Url(canonicalJson(payload));
  return `${segment}.${sign(segment, secret)}`;
}

export function verifySnoozeToken(
  token: string,
  secret: string,
  options: VerifySnoozeTokenOptions = {},
): SnoozeTokenPayload {
  requireSecret(secret);
  if (typeof token !== 'string') {
    throw new SnoozeTokenError('MALFORMED', 'Snooze token must be a string');
  }

  const parts = token.split('.');
  if (parts.length !== 2) {
    throw new SnoozeTokenError('MALFORMED', 'Snooze token must have two segments');
  }

  const [segment, signatureSegment] = parts;
  const expected = Buffer.from(sign(segment, secret), 'base64url');
  let supplied: Buffer;
  try {
    supplied = fromBase64Url(signatureSegment);
  } catch (error) {
    if (error instanceof SnoozeTokenError && error.code === 'MALFORMED') {
      throw new SnoozeTokenError('INVALID_SIGNATURE', 'Snooze token signature is malformed');
    }
    throw error;
  }
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
    throw new SnoozeTokenError('INVALID_SIGNATURE', 'Snooze token signature does not match');
  }

  let payload: unknown;
  try {
    payload = JSON.parse(fromBase64Url(segment).toString('utf8'));
  } catch {
    throw new SnoozeTokenError('MALFORMED', 'Snooze token payload is not valid JSON');
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new SnoozeTokenError('INVALID_PAYLOAD', 'Snooze token payload must be an object');
  }

  const candidate = payload as Partial<SnoozeTokenPayload>;
  if (candidate.version !== SNOOZE_TOKEN_VERSION) {
    throw new SnoozeTokenError('UNSUPPORTED_VERSION', 'Snooze token version is not supported');
  }
  if (
    typeof candidate.userId !== 'string' ||
    candidate.userId.length === 0 ||
    typeof candidate.scope !== 'string' ||
    candidate.scope.length === 0 ||
    typeof candidate.nonce !== 'string' ||
    candidate.nonce.length === 0 ||
    !Number.isSafeInteger(candidate.issuedAt) ||
    !Number.isSafeInteger(candidate.expiresAt)
  ) {
    throw new SnoozeTokenError('INVALID_PAYLOAD', 'Snooze token is missing required claims');
  }
  if (candidate.reason !== undefined && typeof candidate.reason !== 'string') {
    throw new SnoozeTokenError('INVALID_PAYLOAD', 'Snooze token reason must be a string');
  }
  const issuedAt = candidate.issuedAt as number;
  const expiresAt = candidate.expiresAt as number;
  if (expiresAt <= issuedAt) {
    throw new SnoozeTokenError('INVALID_PAYLOAD', 'Snooze token expiry must follow issuance');
  }

  const maxAgeSeconds = options.maxAgeSeconds ?? DEFAULT_SNOOZE_MAX_AGE_SECONDS;
  if (!Number.isFinite(maxAgeSeconds) || expiresAt - issuedAt > maxAgeSeconds) {
    throw new SnoozeTokenError('INVALID_PAYLOAD', 'Snooze token exceeds the permitted lifetime');
  }

  const skew = Math.max(0, options.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS);
  const now = resolveNow(options.now);
  if (now >= expiresAt + skew) {
    throw new SnoozeTokenError('EXPIRED', 'Snooze token has expired');
  }
  if (now + skew < issuedAt) {
    throw new SnoozeTokenError('NOT_YET_VALID', 'Snooze token is not yet valid');
  }
  if (options.expectedScope !== undefined && options.expectedScope !== candidate.scope) {
    throw new SnoozeTokenError('SCOPE_MISMATCH', 'Snooze token scope does not match this route');
  }
  if (options.expectedUserId !== undefined && options.expectedUserId !== candidate.userId) {
    throw new SnoozeTokenError('SUBJECT_MISMATCH', 'Snooze token subject does not match this user');
  }

  return {
    version: SNOOZE_TOKEN_VERSION,
    userId: candidate.userId,
    scope: candidate.scope,
    issuedAt,
    expiresAt,
    nonce: candidate.nonce,
    ...(candidate.reason === undefined ? {} : { reason: candidate.reason }),
  };
}

export function tryVerifySnoozeToken(
  token: string,
  secret: string,
  options: VerifySnoozeTokenOptions = {},
): SnoozeTokenVerification {
  try {
    return { ok: true, payload: verifySnoozeToken(token, secret, options) };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof SnoozeTokenError
          ? error
          : new SnoozeTokenError('INVALID_PAYLOAD', 'Snooze token verification failed'),
    };
  }
}

export function isSnoozeActive(payload: SnoozeTokenPayload, now?: number | (() => number)): boolean {
  return resolveNow(now) < payload.expiresAt;
}

export function hashSnoozeToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

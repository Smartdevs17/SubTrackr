/**
 * Signed billing cadence.
 *
 * A billing cadence says how often a subscription is charged: every
 * `intervalCount` `interval`s, counted from `anchorAt`. Clients (the mobile app,
 * partner integrations) submit cadences, and the billing scheduler must never
 * act on one it did not issue itself. This module:
 *
 * 1. validates untrusted cadence input strictly, collecting every problem so
 *    forms can show them all at once;
 * 2. signs a validated cadence into a compact HMAC-SHA256 token that binds the
 *    subscription id, the key id and an expiry;
 * 3. verifies tokens in constant time against a keyring, so keys can rotate.
 *
 * Signing keys never leave the server. Clients may inspect a token for display
 * (`inspectBillingCadenceToken`) but only `verifyBillingCadence` grants trust.
 */
import { createHmac, timingSafeEqual } from 'crypto';
import { canonicalJson } from './canonical_json';

export const BILLING_CADENCE_TOKEN_PREFIX = 'bc1';
export const BILLING_CADENCE_TOKEN_VERSION = 1;
export const BILLING_INTERVALS = ['day', 'week', 'month', 'year'] as const;
export type BillingInterval = (typeof BILLING_INTERVALS)[number];

/** Upper bound on `intervalCount` per unit: nothing bills less than every 3 years. */
export const MAX_INTERVAL_COUNT: Readonly<Record<BillingInterval, number>> = {
  day: 365,
  week: 156,
  month: 36,
  year: 3,
};

/** Anchors must fall in [2000-01-01, 2100-01-01) UTC. */
export const MIN_ANCHOR_MS = Date.UTC(2000, 0, 1);
export const MAX_ANCHOR_MS = Date.UTC(2100, 0, 1);

export const MAX_TOKEN_LENGTH = 2048;
export const MIN_SECRET_LENGTH = 32;
export const DEFAULT_CADENCE_TTL_SECONDS = 30 * 24 * 60 * 60;
export const DEFAULT_MAX_LIFETIME_SECONDS = 90 * 24 * 60 * 60;
export const DEFAULT_CLOCK_SKEW_SECONDS = 60;

const SUBSCRIPTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const CADENCE_FIELDS = ['subscriptionId', 'interval', 'intervalCount', 'anchorAt'] as const;

export interface BillingCadence {
  subscriptionId: string;
  interval: BillingInterval;
  intervalCount: number;
  /** Epoch milliseconds, UTC. */
  anchorAt: number;
}

/** What callers may submit: `anchorAt` may also be an ISO-8601 UTC string. */
export interface BillingCadenceInput {
  subscriptionId: string;
  interval: BillingInterval;
  intervalCount: number;
  anchorAt: number | string;
}

export type CadenceIssueCode =
  | 'NOT_AN_OBJECT'
  | 'UNKNOWN_FIELD'
  | 'MISSING_FIELD'
  | 'INVALID_TYPE'
  | 'INVALID_FORMAT'
  | 'OUT_OF_RANGE';

export interface CadenceIssue {
  field: string;
  code: CadenceIssueCode;
}

export const CADENCE_ISSUE_MESSAGES: Readonly<Record<CadenceIssueCode, string>> = {
  NOT_AN_OBJECT: 'The billing cadence is missing or malformed',
  UNKNOWN_FIELD: 'The billing cadence contains an unsupported field',
  MISSING_FIELD: 'A required billing cadence field is missing',
  INVALID_TYPE: 'A billing cadence field has the wrong type',
  INVALID_FORMAT: 'A billing cadence field is not in the expected format',
  OUT_OF_RANGE: 'A billing cadence value is outside the allowed range',
};

export type CadenceValidation =
  | { ok: true; cadence: BillingCadence }
  | { ok: false; issues: CadenceIssue[] };

export type BillingCadenceErrorCode =
  | 'INVALID_CADENCE'
  | 'INVALID_KEY'
  | 'MALFORMED'
  | 'UNSUPPORTED_VERSION'
  | 'UNKNOWN_KEY'
  | 'INVALID_SIGNATURE'
  | 'EXPIRED'
  | 'NOT_YET_VALID'
  | 'SUBJECT_MISMATCH';

export class BillingCadenceError extends Error {
  readonly code: BillingCadenceErrorCode;
  readonly issues: CadenceIssue[];

  constructor(code: BillingCadenceErrorCode, message: string, issues: CadenceIssue[] = []) {
    super(message);
    this.name = 'BillingCadenceError';
    this.code = code;
    this.issues = issues;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseAnchor(value: unknown): { ms?: number; code?: CadenceIssueCode } {
  let ms: number;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) return { code: 'INVALID_FORMAT' };
    ms = value;
  } else if (typeof value === 'string') {
    if (value.length > 24 || !ISO_UTC_PATTERN.test(value)) return { code: 'INVALID_FORMAT' };
    ms = Date.parse(value);
    // Reject impossible dates such as 2026-02-31 that Date would roll over.
    if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== value.slice(0, 19)) {
      return { code: 'INVALID_FORMAT' };
    }
  } else {
    return { code: 'INVALID_TYPE' };
  }
  if (ms < MIN_ANCHOR_MS || ms >= MAX_ANCHOR_MS) return { code: 'OUT_OF_RANGE' };
  return { ms };
}

/**
 * Validate untrusted cadence input. Never throws; returns every issue found.
 * Only own enumerable fields of a plain object are read, so prototype tricks
 * (`__proto__`, class instances, getters on prototypes) cannot inject values.
 */
export function validateBillingCadence(input: unknown): CadenceValidation {
  if (!isPlainObject(input)) {
    return { ok: false, issues: [{ field: '', code: 'NOT_AN_OBJECT' }] };
  }
  const issues: CadenceIssue[] = [];
  const allowed: readonly string[] = CADENCE_FIELDS;
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) issues.push({ field: key, code: 'UNKNOWN_FIELD' });
  }
  const has = (field: string) => Object.prototype.hasOwnProperty.call(input, field);
  for (const field of CADENCE_FIELDS) {
    if (!has(field) || input[field] === undefined) {
      issues.push({ field, code: 'MISSING_FIELD' });
    }
  }

  const { subscriptionId, interval, intervalCount, anchorAt } = input;

  if (has('subscriptionId') && subscriptionId !== undefined) {
    if (typeof subscriptionId !== 'string') {
      issues.push({ field: 'subscriptionId', code: 'INVALID_TYPE' });
    } else if (!SUBSCRIPTION_ID_PATTERN.test(subscriptionId)) {
      issues.push({ field: 'subscriptionId', code: 'INVALID_FORMAT' });
    }
  }

  let unit: BillingInterval | undefined;
  if (has('interval') && interval !== undefined) {
    if (typeof interval !== 'string') {
      issues.push({ field: 'interval', code: 'INVALID_TYPE' });
    } else if (!(BILLING_INTERVALS as readonly string[]).includes(interval)) {
      issues.push({ field: 'interval', code: 'INVALID_FORMAT' });
    } else {
      unit = interval as BillingInterval;
    }
  }

  if (has('intervalCount') && intervalCount !== undefined) {
    if (typeof intervalCount !== 'number') {
      issues.push({ field: 'intervalCount', code: 'INVALID_TYPE' });
    } else if (!Number.isSafeInteger(intervalCount)) {
      issues.push({ field: 'intervalCount', code: 'INVALID_FORMAT' });
    } else if (intervalCount < 1 || (unit !== undefined && intervalCount > MAX_INTERVAL_COUNT[unit])) {
      issues.push({ field: 'intervalCount', code: 'OUT_OF_RANGE' });
    }
  }

  let anchorMs: number | undefined;
  if (has('anchorAt') && anchorAt !== undefined) {
    const parsed = parseAnchor(anchorAt);
    if (parsed.code) issues.push({ field: 'anchorAt', code: parsed.code });
    anchorMs = parsed.ms;
  }

  if (issues.length > 0) return { ok: false, issues };
  return {
    ok: true,
    cadence: {
      subscriptionId: subscriptionId as string,
      interval: unit as BillingInterval,
      intervalCount: intervalCount as number,
      anchorAt: anchorMs as number,
    },
  };
}

/** Like `validateBillingCadence`, but throws `INVALID_CADENCE` with the issues. */
export function parseBillingCadence(input: unknown): BillingCadence {
  const result = validateBillingCadence(input);
  if (!result.ok) {
    throw new BillingCadenceError('INVALID_CADENCE', 'Billing cadence is invalid', result.issues);
  }
  return result.cadence;
}

export interface BillingCadenceKey {
  id: string;
  secret: string;
}

function assertKey(key: BillingCadenceKey): void {
  if (!key || typeof key.id !== 'string' || !KEY_ID_PATTERN.test(key.id)) {
    throw new BillingCadenceError('INVALID_KEY', 'Signing key id must match [A-Za-z0-9_-]{1,32}');
  }
  if (typeof key.secret !== 'string' || key.secret.length < MIN_SECRET_LENGTH) {
    throw new BillingCadenceError(
      'INVALID_KEY',
      `Signing key secret must be at least ${MIN_SECRET_LENGTH} characters`
    );
  }
}

function hmac(secret: string, message: string): Buffer {
  return createHmac('sha256', secret).update(message).digest();
}

function decodeSegment(segment: string): Buffer {
  if (!BASE64URL_PATTERN.test(segment)) {
    throw new BillingCadenceError('MALFORMED', 'Token segment is not base64url');
  }
  const bytes = Buffer.from(segment, 'base64url');
  // Reject non-canonical encodings so one payload has exactly one token.
  if (bytes.toString('base64url') !== segment) {
    throw new BillingCadenceError('MALFORMED', 'Token segment is not canonical base64url');
  }
  return bytes;
}

function toSeconds(ms: number): number {
  return Math.floor(ms / 1000);
}

export interface SignedBillingCadence {
  version: number;
  keyId: string;
  cadence: BillingCadence;
  /** Epoch seconds. */
  issuedAt: number;
  /** Epoch seconds. */
  expiresAt: number;
}

export interface SignCadenceOptions {
  now?: number;
  ttlSeconds?: number;
}

/** Validate `input` and sign it with `key`. Throws `INVALID_CADENCE` / `INVALID_KEY`. */
export function signBillingCadence(
  input: unknown,
  key: BillingCadenceKey,
  options: SignCadenceOptions = {}
): string {
  assertKey(key);
  const cadence = parseBillingCadence(input);
  const ttl = options.ttlSeconds ?? DEFAULT_CADENCE_TTL_SECONDS;
  if (!Number.isSafeInteger(ttl) || ttl <= 0) {
    throw new BillingCadenceError('INVALID_CADENCE', 'ttlSeconds must be a positive integer');
  }
  const issuedAt = toSeconds(options.now ?? Date.now());
  const payload = {
    v: BILLING_CADENCE_TOKEN_VERSION,
    c: cadence,
    iat: issuedAt,
    exp: issuedAt + ttl,
  };
  const body = Buffer.from(canonicalJson(payload), 'utf8').toString('base64url');
  const signed = `${BILLING_CADENCE_TOKEN_PREFIX}.${key.id}.${body}`;
  return `${signed}.${hmac(key.secret, signed).toString('base64url')}`;
}

interface TokenParts {
  signedPart: string;
  keyId: string;
  body: string;
  signature: Buffer;
}

/** Structural checks only; the payload is not parsed yet. */
function splitToken(token: unknown): TokenParts {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    throw new BillingCadenceError('MALFORMED', 'Token must be a non-empty string within size limits');
  }
  const parts = token.split('.');
  if (parts.length !== 4) {
    throw new BillingCadenceError('MALFORMED', 'Token must have four segments');
  }
  const [prefix, keyId, body, signature] = parts;
  if (prefix !== BILLING_CADENCE_TOKEN_PREFIX) {
    throw new BillingCadenceError('UNSUPPORTED_VERSION', 'Token version is not supported');
  }
  if (!KEY_ID_PATTERN.test(keyId)) {
    throw new BillingCadenceError('MALFORMED', 'Token key id is malformed');
  }
  return {
    signedPart: `${prefix}.${keyId}.${body}`,
    keyId,
    body,
    signature: decodeSegment(signature),
  };
}

function parseClaims(parts: TokenParts): SignedBillingCadence {
  let payload: unknown;
  try {
    payload = JSON.parse(decodeSegment(parts.body).toString('utf8'));
  } catch (error) {
    if (error instanceof BillingCadenceError) throw error;
    throw new BillingCadenceError('MALFORMED', 'Token payload is not valid JSON');
  }
  if (!isPlainObject(payload)) {
    throw new BillingCadenceError('MALFORMED', 'Token payload must be an object');
  }
  if (Object.keys(payload).sort().join(',') !== 'c,exp,iat,v') {
    throw new BillingCadenceError('MALFORMED', 'Token payload has unexpected claims');
  }
  if (payload.v !== BILLING_CADENCE_TOKEN_VERSION) {
    throw new BillingCadenceError('UNSUPPORTED_VERSION', 'Token version is not supported');
  }
  const { iat, exp } = payload;
  if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || (exp as number) <= (iat as number)) {
    throw new BillingCadenceError('MALFORMED', 'Token timestamps are invalid');
  }
  const validation = validateBillingCadence(payload.c);
  if (!validation.ok) {
    throw new BillingCadenceError('MALFORMED', 'Token cadence is invalid', validation.issues);
  }
  // Anchors inside a token must already be normalized epoch milliseconds.
  if (typeof (payload.c as Record<string, unknown>).anchorAt !== 'number') {
    throw new BillingCadenceError('MALFORMED', 'Token cadence anchor is not normalized');
  }
  return {
    version: BILLING_CADENCE_TOKEN_VERSION,
    keyId: parts.keyId,
    cadence: validation.cadence,
    issuedAt: iat as number,
    expiresAt: exp as number,
  };
}

/**
 * Decode a token WITHOUT checking its signature or expiry. For display and
 * logging only: never schedule a charge from the result.
 */
export function inspectBillingCadenceToken(token: string): SignedBillingCadence {
  return parseClaims(splitToken(token));
}

export interface VerifyCadenceOptions {
  now?: number;
  clockSkewSeconds?: number;
  maxLifetimeSeconds?: number;
  expectedSubscriptionId?: string;
}

/**
 * Verify a token against a keyring (any key may verify; rotate by adding the
 * new key first and removing the old one after its tokens expire).
 */
export function verifyBillingCadence(
  token: string,
  keys: readonly BillingCadenceKey[],
  options: VerifyCadenceOptions = {}
): SignedBillingCadence {
  const parts = splitToken(token);
  const key = keys.find((candidate) => candidate.id === parts.keyId);
  if (!key) {
    throw new BillingCadenceError('UNKNOWN_KEY', 'Token was signed with an unknown key');
  }
  assertKey(key);
  const expected = hmac(key.secret, parts.signedPart);
  if (expected.length !== parts.signature.length || !timingSafeEqual(expected, parts.signature)) {
    throw new BillingCadenceError('INVALID_SIGNATURE', 'Token signature does not match');
  }

  // Only authenticated bytes are parsed.
  const claims = parseClaims(parts);
  const maxLifetime = options.maxLifetimeSeconds ?? DEFAULT_MAX_LIFETIME_SECONDS;
  if (claims.expiresAt - claims.issuedAt > maxLifetime) {
    throw new BillingCadenceError('EXPIRED', 'Token lifetime exceeds the permitted maximum');
  }
  const skew = Math.max(0, options.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS);
  const now = toSeconds(options.now ?? Date.now());
  if (now >= claims.expiresAt + skew) {
    throw new BillingCadenceError('EXPIRED', 'Token has expired');
  }
  if (now + skew < claims.issuedAt) {
    throw new BillingCadenceError('NOT_YET_VALID', 'Token is not yet valid');
  }
  if (
    options.expectedSubscriptionId !== undefined &&
    options.expectedSubscriptionId !== claims.cadence.subscriptionId
  ) {
    throw new BillingCadenceError('SUBJECT_MISMATCH', 'Token belongs to a different subscription');
  }
  return claims;
}

export type BillingCadenceEvent =
  | { type: 'signed'; keyId: string; subscriptionId: string; at: string; durationMs: number }
  | { type: 'verified'; keyId: string; subscriptionId: string; at: string; durationMs: number }
  | { type: 'rejected'; operation: 'sign' | 'verify'; code: BillingCadenceErrorCode; at: string; durationMs: number };

export interface BillingCadenceMetrics {
  signed: number;
  verified: number;
  rejected: number;
  rejectedByCode: Partial<Record<BillingCadenceErrorCode, number>>;
}

export interface BillingCadenceSignerOptions {
  /** The first key signs; every key verifies. */
  keys: readonly BillingCadenceKey[];
  ttlSeconds?: number;
  maxLifetimeSeconds?: number;
  clockSkewSeconds?: number;
  now?: () => number;
  /** Receives one event per call. Events never contain secrets, tokens or raw input. */
  onEvent?: (event: BillingCadenceEvent) => void;
}

export type CadenceVerification =
  | { ok: true; claims: SignedBillingCadence }
  | { ok: false; error: BillingCadenceError };

function emptyMetrics(): BillingCadenceMetrics {
  return { signed: 0, verified: 0, rejected: 0, rejectedByCode: {} };
}

export function createBillingCadenceSigner(options: BillingCadenceSignerOptions) {
  if (!Array.isArray(options?.keys) || options.keys.length === 0) {
    throw new BillingCadenceError('INVALID_KEY', 'At least one signing key is required');
  }
  const ids = new Set<string>();
  for (const key of options.keys) {
    assertKey(key);
    if (ids.has(key.id)) {
      throw new BillingCadenceError('INVALID_KEY', `Duplicate signing key id "${key.id}"`);
    }
    ids.add(key.id);
  }
  const keys = options.keys.map((key) => ({ id: key.id, secret: key.secret }));
  const now = options.now ?? Date.now;
  let metrics = emptyMetrics();

  function reject(operation: 'sign' | 'verify', error: unknown, startedAt: number): never {
    const failure =
      error instanceof BillingCadenceError
        ? error
        : new BillingCadenceError('MALFORMED', 'Billing cadence processing failed');
    metrics.rejected += 1;
    metrics.rejectedByCode[failure.code] = (metrics.rejectedByCode[failure.code] ?? 0) + 1;
    options.onEvent?.({
      type: 'rejected',
      operation,
      code: failure.code,
      at: new Date(startedAt).toISOString(),
      durationMs: now() - startedAt,
    });
    throw failure;
  }

  function verify(token: string, expectedSubscriptionId?: string): SignedBillingCadence {
    const startedAt = now();
    let claims: SignedBillingCadence;
    try {
      claims = verifyBillingCadence(token, keys, {
        now: startedAt,
        clockSkewSeconds: options.clockSkewSeconds,
        maxLifetimeSeconds: options.maxLifetimeSeconds,
        expectedSubscriptionId,
      });
    } catch (error) {
      return reject('verify', error, startedAt);
    }
    metrics.verified += 1;
    options.onEvent?.({
      type: 'verified',
      keyId: claims.keyId,
      subscriptionId: claims.cadence.subscriptionId,
      at: new Date(startedAt).toISOString(),
      durationMs: now() - startedAt,
    });
    return claims;
  }

  return {
    sign(input: unknown): string {
      const startedAt = now();
      let token: string;
      try {
        token = signBillingCadence(input, keys[0], {
          now: startedAt,
          ttlSeconds: options.ttlSeconds,
        });
      } catch (error) {
        return reject('sign', error, startedAt);
      }
      metrics.signed += 1;
      options.onEvent?.({
        type: 'signed',
        keyId: keys[0].id,
        subscriptionId: (input as BillingCadenceInput).subscriptionId,
        at: new Date(startedAt).toISOString(),
        durationMs: now() - startedAt,
      });
      return token;
    },
    verify,
    tryVerify(token: string, expectedSubscriptionId?: string): CadenceVerification {
      try {
        return { ok: true, claims: verify(token, expectedSubscriptionId) };
      } catch (error) {
        return { ok: false, error: error as BillingCadenceError };
      }
    },
    getMetrics(): BillingCadenceMetrics {
      return { ...metrics, rejectedByCode: { ...metrics.rejectedByCode } };
    },
    resetMetrics(): void {
      metrics = emptyMetrics();
    },
  };
}

export type BillingCadenceSigner = ReturnType<typeof createBillingCadenceSigner>;

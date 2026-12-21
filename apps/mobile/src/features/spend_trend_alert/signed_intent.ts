/**
 * Signed intent verification for spend-trend alerts.
 *
 * Alert actions (enable, mute, acknowledge) require an HMAC-signed intent so a
 * hostile deep link or stale push payload cannot change alert state without a
 * fresh, scoped capability.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';

export const SPEND_TREND_INTENT_VERSION = 1;
export const SPEND_TREND_INTENT_HEADER = 'x-spend-trend-intent';
export const DEFAULT_INTENT_TTL_SECONDS = 10 * 60;
export const DEFAULT_INTENT_MAX_AGE_SECONDS = 30 * 60;
export const DEFAULT_CLOCK_SKEW_SECONDS = 60;

export type SpendTrendIntentAction = 'enable' | 'mute' | 'acknowledge' | 'disable';

export const ALLOWED_INTENT_ACTIONS: readonly SpendTrendIntentAction[] = [
  'enable',
  'mute',
  'acknowledge',
  'disable',
];

export type SpendTrendIntentErrorCode =
  | 'MALFORMED'
  | 'UNSUPPORTED_VERSION'
  | 'INVALID_PAYLOAD'
  | 'INVALID_SIGNATURE'
  | 'EXPIRED'
  | 'NOT_YET_VALID'
  | 'ACTION_MISMATCH'
  | 'SUBJECT_MISMATCH'
  | 'ALERT_MISMATCH'
  | 'MISSING_SECRET'
  | 'REPLAY';

export class SpendTrendIntentError extends Error {
  readonly code: SpendTrendIntentErrorCode;

  constructor(code: SpendTrendIntentErrorCode, message: string) {
    super(message);
    this.name = 'SpendTrendIntentError';
    this.code = code;
  }
}

export interface SpendTrendIntentInput {
  userId: string;
  alertId: string;
  action: SpendTrendIntentAction;
  thresholdBps?: number;
}

export interface SpendTrendIntentPayload extends SpendTrendIntentInput {
  version: number;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
}

export interface CreateSpendTrendIntentOptions {
  now?: () => number;
  ttlSeconds?: number;
  nonce?: string;
}

export interface VerifySpendTrendIntentOptions {
  now?: number | (() => number);
  maxAgeSeconds?: number;
  clockSkewSeconds?: number;
  expectedAction?: SpendTrendIntentAction | SpendTrendIntentAction[];
  expectedUserId?: string;
  expectedAlertId?: string;
  seenNonces?: ReadonlySet<string>;
}

export type SpendTrendIntentVerification =
  | { ok: true; payload: SpendTrendIntentPayload }
  | { ok: false; error: SpendTrendIntentError };

export interface SpendTrendIntentEvent {
  type: 'issued' | 'verified' | 'rejected';
  at: string;
  alertId?: string;
  action?: string;
  code?: string;
  tokenHash?: string;
}

export interface SpendTrendIntentMetrics {
  issued: number;
  verified: number;
  rejected: number;
  byCode: Record<string, number>;
}

function toBase64Url(value: string | Uint8Array): string {
  const buffer = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(value);
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(value: string): Uint8Array {
  if (typeof value !== 'string' || value.length === 0 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new SpendTrendIntentError('MALFORMED', 'Spend-trend intent contains an invalid base64url segment');
  }
  const decoded = Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const bytes = new Uint8Array(decoded);
  if (toBase64Url(bytes) !== value) {
    throw new SpendTrendIntentError('MALFORMED', 'Spend-trend intent contains a non-canonical segment');
  }
  return bytes;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    const source = value as Record<string, unknown>;
    for (const key of Object.keys(source).sort()) {
      sorted[key] = canonicalizeValue(source[key]);
    }
    return sorted;
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

function sign(segment: string, secret: string): string {
  return toBase64Url(createHmac('sha256', secret).update(segment).digest());
}

function toSeconds(now: number): number {
  if (!Number.isFinite(now)) {
    throw new SpendTrendIntentError('INVALID_PAYLOAD', 'Invalid clock value');
  }
  return Math.floor(now / 1000);
}

function resolveNow(now: number | (() => number) | undefined): number {
  const value = typeof now === 'function' ? now() : now;
  return toSeconds(value === undefined ? Date.now() : value);
}

function requireSecret(secret: string): void {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new SpendTrendIntentError('MISSING_SECRET', 'Spend-trend intent secret is not configured');
  }
}

function assertAction(action: unknown): SpendTrendIntentAction {
  if (typeof action !== 'string' || !(ALLOWED_INTENT_ACTIONS as readonly string[]).includes(action)) {
    throw new SpendTrendIntentError('INVALID_PAYLOAD', 'action must be a supported spend-trend intent action');
  }
  return action as SpendTrendIntentAction;
}

export function hashSpendTrendIntent(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function createSpendTrendIntent(
  input: SpendTrendIntentInput,
  secret: string,
  options: CreateSpendTrendIntentOptions = {},
): string {
  requireSecret(secret);
  if (!input || typeof input.userId !== 'string' || input.userId.length === 0) {
    throw new SpendTrendIntentError('INVALID_PAYLOAD', 'userId is required');
  }
  if (typeof input.alertId !== 'string' || input.alertId.length === 0) {
    throw new SpendTrendIntentError('INVALID_PAYLOAD', 'alertId is required');
  }
  const action = assertAction(input.action);
  if (
    input.thresholdBps !== undefined &&
    (!Number.isSafeInteger(input.thresholdBps) || input.thresholdBps < 0 || input.thresholdBps > 100_000)
  ) {
    throw new SpendTrendIntentError('INVALID_PAYLOAD', 'thresholdBps must be an integer between 0 and 100000');
  }

  const ttlSeconds = options.ttlSeconds ?? DEFAULT_INTENT_TTL_SECONDS;
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > DEFAULT_INTENT_MAX_AGE_SECONDS) {
    throw new SpendTrendIntentError(
      'INVALID_PAYLOAD',
      `ttlSeconds must be between 1 and ${DEFAULT_INTENT_MAX_AGE_SECONDS}`,
    );
  }

  const issuedAt = resolveNow(options.now);
  const payload: SpendTrendIntentPayload = {
    version: SPEND_TREND_INTENT_VERSION,
    userId: input.userId,
    alertId: input.alertId,
    action,
    issuedAt,
    expiresAt: issuedAt + Math.floor(ttlSeconds),
    nonce: options.nonce ?? toBase64Url(randomBytes(12)),
    ...(input.thresholdBps === undefined ? {} : { thresholdBps: input.thresholdBps }),
  };

  const segment = toBase64Url(canonicalJson(payload));
  return `${segment}.${sign(segment, secret)}`;
}

export function verifySpendTrendIntent(
  token: string,
  secret: string,
  options: VerifySpendTrendIntentOptions = {},
): SpendTrendIntentPayload {
  requireSecret(secret);
  if (typeof token !== 'string') {
    throw new SpendTrendIntentError('MALFORMED', 'Spend-trend intent must be a string');
  }

  const parts = token.split('.');
  if (parts.length !== 2) {
    throw new SpendTrendIntentError('MALFORMED', 'Spend-trend intent must have two segments');
  }

  const [segment, signatureSegment] = parts;
  const expected = new Uint8Array(Buffer.from(sign(segment, secret), 'base64url'));
  let supplied: Uint8Array;
  try {
    supplied = fromBase64Url(signatureSegment);
  } catch (error) {
    if (error instanceof SpendTrendIntentError && error.code === 'MALFORMED') {
      throw new SpendTrendIntentError('INVALID_SIGNATURE', 'Spend-trend intent signature is malformed');
    }
    throw error;
  }
  if (expected.length !== supplied.length || !timingSafeEqual(expected, new Uint8Array(supplied))) {
    throw new SpendTrendIntentError('INVALID_SIGNATURE', 'Spend-trend intent signature does not match');
  }

  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(fromBase64Url(segment)).toString('utf8'));
  } catch {
    throw new SpendTrendIntentError('MALFORMED', 'Spend-trend intent payload is not valid JSON');
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new SpendTrendIntentError('INVALID_PAYLOAD', 'Spend-trend intent payload must be an object');
  }

  const candidate = payload as Partial<SpendTrendIntentPayload>;
  if (candidate.version !== SPEND_TREND_INTENT_VERSION) {
    throw new SpendTrendIntentError('UNSUPPORTED_VERSION', 'Spend-trend intent version is not supported');
  }
  if (
    typeof candidate.userId !== 'string' ||
    candidate.userId.length === 0 ||
    typeof candidate.alertId !== 'string' ||
    candidate.alertId.length === 0 ||
    typeof candidate.nonce !== 'string' ||
    candidate.nonce.length === 0 ||
    !Number.isSafeInteger(candidate.issuedAt) ||
    !Number.isSafeInteger(candidate.expiresAt)
  ) {
    throw new SpendTrendIntentError('INVALID_PAYLOAD', 'Spend-trend intent is missing required claims');
  }
  const action = assertAction(candidate.action);
  if (
    candidate.thresholdBps !== undefined &&
    (!Number.isSafeInteger(candidate.thresholdBps) ||
      candidate.thresholdBps < 0 ||
      candidate.thresholdBps > 100_000)
  ) {
    throw new SpendTrendIntentError('INVALID_PAYLOAD', 'Spend-trend intent thresholdBps is invalid');
  }

  const issuedAt = candidate.issuedAt as number;
  const expiresAt = candidate.expiresAt as number;
  if (expiresAt <= issuedAt) {
    throw new SpendTrendIntentError('INVALID_PAYLOAD', 'Spend-trend intent expiry must follow issuance');
  }

  const maxAgeSeconds = options.maxAgeSeconds ?? DEFAULT_INTENT_MAX_AGE_SECONDS;
  if (!Number.isFinite(maxAgeSeconds) || expiresAt - issuedAt > maxAgeSeconds) {
    throw new SpendTrendIntentError('INVALID_PAYLOAD', 'Spend-trend intent exceeds the permitted lifetime');
  }

  const skew = Math.max(0, options.clockSkewSeconds ?? DEFAULT_CLOCK_SKEW_SECONDS);
  const now = resolveNow(options.now);
  if (now >= expiresAt + skew) {
    throw new SpendTrendIntentError('EXPIRED', 'Spend-trend intent has expired');
  }
  if (now + skew < issuedAt) {
    throw new SpendTrendIntentError('NOT_YET_VALID', 'Spend-trend intent is not yet valid');
  }
  if (options.expectedUserId !== undefined && options.expectedUserId !== candidate.userId) {
    throw new SpendTrendIntentError('SUBJECT_MISMATCH', 'Spend-trend intent subject does not match this user');
  }
  if (options.expectedAlertId !== undefined && options.expectedAlertId !== candidate.alertId) {
    throw new SpendTrendIntentError('ALERT_MISMATCH', 'Spend-trend intent alert does not match this request');
  }
  if (options.expectedAction !== undefined) {
    const allowed = Array.isArray(options.expectedAction)
      ? options.expectedAction
      : [options.expectedAction];
    if (!allowed.includes(action)) {
      throw new SpendTrendIntentError('ACTION_MISMATCH', 'Spend-trend intent action does not match this route');
    }
  }
  if (options.seenNonces?.has(candidate.nonce)) {
    throw new SpendTrendIntentError('REPLAY', 'Spend-trend intent nonce has already been used');
  }

  return {
    version: SPEND_TREND_INTENT_VERSION,
    userId: candidate.userId,
    alertId: candidate.alertId,
    action,
    issuedAt,
    expiresAt,
    nonce: candidate.nonce,
    ...(candidate.thresholdBps === undefined ? {} : { thresholdBps: candidate.thresholdBps }),
  };
}

export function tryVerifySpendTrendIntent(
  token: string,
  secret: string,
  options: VerifySpendTrendIntentOptions = {},
): SpendTrendIntentVerification {
  try {
    return { ok: true, payload: verifySpendTrendIntent(token, secret, options) };
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof SpendTrendIntentError
          ? error
          : new SpendTrendIntentError('INVALID_PAYLOAD', 'Spend-trend intent verification failed'),
    };
  }
}

export function createSpendTrendIntentService(options: {
  secret: string;
  now?: () => number;
  onEvent?: (event: SpendTrendIntentEvent) => void;
  onMetrics?: (metrics: SpendTrendIntentMetrics) => void;
}) {
  let metrics: SpendTrendIntentMetrics = { issued: 0, verified: 0, rejected: 0, byCode: {} };
  const seen = new Set<string>();

  const snap = (): SpendTrendIntentMetrics => ({ ...metrics, byCode: { ...metrics.byCode } });
  const bump = (code: string): void => {
    metrics.byCode[code] = (metrics.byCode[code] ?? 0) + 1;
  };

  return {
    issue(input: SpendTrendIntentInput, createOptions: CreateSpendTrendIntentOptions = {}) {
      const token = createSpendTrendIntent(input, options.secret, {
        ...createOptions,
        now: createOptions.now ?? options.now,
      });
      metrics.issued += 1;
      bump('ISSUED');
      const tokenHash = hashSpendTrendIntent(token);
      options.onEvent?.({
        type: 'issued',
        at: new Date((options.now?.() ?? Date.now())).toISOString(),
        alertId: input.alertId,
        action: input.action,
        tokenHash,
      });
      options.onMetrics?.(snap());
      return { token, tokenHash };
    },
    verify(token: string, verifyOptions: VerifySpendTrendIntentOptions = {}) {
      const result = tryVerifySpendTrendIntent(token, options.secret, {
        ...verifyOptions,
        now: verifyOptions.now ?? options.now,
        seenNonces: seen,
      });
      if (result.ok === false) {
        const { error } = result;
        metrics.rejected += 1;
        bump(error.code);
        options.onEvent?.({
          type: 'rejected',
          at: new Date((options.now?.() ?? Date.now())).toISOString(),
          code: error.code,
          tokenHash: hashSpendTrendIntent(token),
        });
        options.onMetrics?.(snap());
        return result;
      }
      seen.add(result.payload.nonce);
      metrics.verified += 1;
      bump('VERIFIED');
      options.onEvent?.({
        type: 'verified',
        at: new Date((options.now?.() ?? Date.now())).toISOString(),
        alertId: result.payload.alertId,
        action: result.payload.action,
        tokenHash: hashSpendTrendIntent(token),
      });
      options.onMetrics?.(snap());
      return result;
    },
    getMetrics: snap,
    resetMetrics() {
      metrics = { issued: 0, verified: 0, rejected: 0, byCode: {} };
    },
  };
}

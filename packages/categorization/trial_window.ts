/**
 * Hardened trial windows (issue #2509).
 *
 * A trial grant is a signed, short-lived capability. The signature covers the
 * subscription, plan, user, duration and nonce; the replay guard burns the
 * nonce when the window is activated. A hostile client cannot extend a trial
 * by editing the payload, and a captured grant cannot unlock a second
 * subscription. The shared primitives live in `packages/subscriptions` so this
 * module adds only trial-specific rules.
 */

import {
  NonceReplayGuard,
  createNonce,
  sha256Hex,
  signCanonical,
  verifyCanonicalSignature,
} from '../subscriptions/ledger_entry';

export const TRIAL_WINDOW_VERSION = 1;
export const TRIAL_ACTIVATION_SCOPE = 'trial:activate';
export const TRIAL_WINDOW_HEADER = 'x-trial-window-token';
export const DEFAULT_TRIAL_WINDOW_DAYS = 14;
export const MAX_TRIAL_WINDOW_DAYS = 90;
export const DEFAULT_TRIAL_NONCE_TTL_SECONDS = 600;
export const MAX_TRIAL_NONCE_TTL_SECONDS = 3600;
export const DEFAULT_TRIAL_CLOCK_SKEW_SECONDS = 60;
const SECONDS_PER_DAY = 86_400;

export type TrialWindowErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_SIGNATURE'
  | 'UNSUPPORTED_VERSION'
  | 'INVALID_DURATION'
  | 'NONCE_REQUIRED'
  | 'NONCE_REPLAYED'
  | 'NONCE_EXPIRED'
  | 'CLOCK_SKEW'
  | 'SCOPE_MISMATCH'
  | 'SUBJECT_MISMATCH'
  | 'MISSING_SECRET'
  | 'WINDOW_CONFLICT';

export class TrialWindowError extends Error {
  readonly code: TrialWindowErrorCode;

  constructor(code: TrialWindowErrorCode, message: string) {
    super(message);
    this.name = 'TrialWindowError';
    this.code = code;
  }
}

export interface TrialWindowInput {
  subscriptionId: string;
  planId: string;
  userId: string;
  durationDays?: number;
  actorScopes?: string[];
}

export interface SignedTrialWindow {
  version: number;
  subscriptionId: string;
  planId: string;
  userId: string;
  durationDays: number;
  actorScopes: string[];
  nonce: string;
  issuedAt: number;
  expiresAt: number;
  startsAt: number;
  endsAt: number;
  signature: string;
}

export interface CreateTrialWindowOptions {
  now?: number | (() => number);
  nonce?: string;
  ttlSeconds?: number;
}

export interface VerifyTrialWindowOptions {
  now?: number | (() => number);
  clockSkewSeconds?: number;
  expectedSubscriptionId?: string;
  expectedPlanId?: string;
  expectedUserId?: string;
  expectedScope?: string;
}

export type TrialWindowVerification =
  | { ok: true; window: SignedTrialWindow }
  | { ok: false; error: TrialWindowError };

function failed(code: TrialWindowErrorCode, message: string): TrialWindowVerification {
  return { ok: false, error: new TrialWindowError(code, message) };
}

function nowSeconds(value: number | (() => number) | undefined): number {
  const resolved = typeof value === 'function' ? value() : value;
  const millis = resolved === undefined ? Date.now() : resolved;
  if (!Number.isFinite(millis)) {
    throw new TrialWindowError('INVALID_INPUT', 'Invalid clock value');
  }
  return Math.floor(millis / 1000);
}

function validateInput(input: TrialWindowInput): void {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TrialWindowError('INVALID_INPUT', 'Trial window must be an object');
  }
  for (const field of ['subscriptionId', 'planId', 'userId'] as const) {
    if (typeof input[field] !== 'string' || input[field].trim().length === 0) {
      throw new TrialWindowError('INVALID_INPUT', `${field} is required`);
    }
  }
  if (input.actorScopes !== undefined && !Array.isArray(input.actorScopes)) {
    throw new TrialWindowError('INVALID_INPUT', 'actorScopes must be an array');
  }
  const duration = input.durationDays ?? DEFAULT_TRIAL_WINDOW_DAYS;
  if (!Number.isSafeInteger(duration) || duration < 1 || duration > MAX_TRIAL_WINDOW_DAYS) {
    throw new TrialWindowError('INVALID_DURATION', 'durationDays is outside the allowed range');
  }
}

function signedPayload(window: SignedTrialWindow): Record<string, unknown> {
  return {
    version: window.version,
    subscriptionId: window.subscriptionId,
    planId: window.planId,
    userId: window.userId,
    durationDays: window.durationDays,
    actorScopes: window.actorScopes,
    nonce: window.nonce,
    issuedAt: window.issuedAt,
    expiresAt: window.expiresAt,
    startsAt: window.startsAt,
    endsAt: window.endsAt,
  };
}

export function createTrialWindow(
  input: TrialWindowInput,
  secret: string,
  options: CreateTrialWindowOptions = {},
): SignedTrialWindow {
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new TrialWindowError('MISSING_SECRET', 'Signing secret is not configured');
  }
  validateInput(input);
  const nonce = options.nonce ?? createNonce();
  if (typeof nonce !== 'string' || nonce.length < 16 || !/^[A-Za-z0-9_-]+$/.test(nonce)) {
    throw new TrialWindowError('NONCE_REQUIRED', 'A valid nonce is required');
  }
  const ttl = options.ttlSeconds ?? DEFAULT_TRIAL_NONCE_TTL_SECONDS;
  if (!Number.isFinite(ttl) || ttl <= 0 || ttl > MAX_TRIAL_NONCE_TTL_SECONDS) {
    throw new TrialWindowError('INVALID_INPUT', 'ttlSeconds is outside the allowed range');
  }
  const startsAt = nowSeconds(options.now);
  const durationDays = input.durationDays ?? DEFAULT_TRIAL_WINDOW_DAYS;
  const window: SignedTrialWindow = {
    version: TRIAL_WINDOW_VERSION,
    subscriptionId: input.subscriptionId,
    planId: input.planId,
    userId: input.userId,
    durationDays,
    actorScopes: [...(input.actorScopes ?? [])].sort(),
    nonce,
    issuedAt: startsAt,
    expiresAt: startsAt + Math.floor(ttl),
    startsAt,
    endsAt: startsAt + durationDays * SECONDS_PER_DAY,
    signature: '',
  };
  window.signature = signCanonical(signedPayload(window), secret);
  return window;
}

export function verifyTrialWindow(
  window: SignedTrialWindow,
  secret: string,
  options: VerifyTrialWindowOptions = {},
): TrialWindowVerification {
  if (!window || typeof window !== 'object' || Array.isArray(window)) {
    return failed('INVALID_INPUT', 'Trial window must be an object');
  }
  if (window.version !== TRIAL_WINDOW_VERSION) {
    return failed('UNSUPPORTED_VERSION', 'Unsupported trial window version');
  }
  if (
    !Number.isSafeInteger(window.durationDays) ||
    window.durationDays < 1 ||
    window.durationDays > MAX_TRIAL_WINDOW_DAYS
  ) {
    return failed('INVALID_DURATION', 'durationDays is outside the allowed range');
  }
  if (!verifyCanonicalSignature(signedPayload(window), secret, window.signature)) {
    return failed('INVALID_SIGNATURE', 'Trial window signature is invalid');
  }
  const now = nowSeconds(options.now);
  const skew = options.clockSkewSeconds ?? DEFAULT_TRIAL_CLOCK_SKEW_SECONDS;
  if (!Number.isFinite(skew) || skew < 0) {
    return failed('INVALID_INPUT', 'clockSkewSeconds must be positive');
  }
  if (window.issuedAt > now + skew) {
    return failed('CLOCK_SKEW', 'Trial window is issued in the future');
  }
  if (window.expiresAt + skew < now) {
    return failed('NONCE_EXPIRED', 'Trial window nonce has expired');
  }
  if (
    (options.expectedSubscriptionId !== undefined &&
      options.expectedSubscriptionId !== window.subscriptionId) ||
    (options.expectedPlanId !== undefined && options.expectedPlanId !== window.planId) ||
    (options.expectedUserId !== undefined && options.expectedUserId !== window.userId)
  ) {
    return failed('SUBJECT_MISMATCH', 'Trial window does not match the requested subject');
  }
  const requiredScope = options.expectedScope ?? TRIAL_ACTIVATION_SCOPE;
  if (!window.actorScopes.includes(requiredScope)) {
    return failed('SCOPE_MISMATCH', `Missing ${requiredScope} scope`);
  }
  return { ok: true, window };
}

export interface TrialWindowEvent {
  type: 'issued' | 'activated' | 'rejected' | 'replay_blocked';
  at: string;
  subscriptionId: string;
  code?: TrialWindowErrorCode;
  nonceHash?: string;
}

export interface TrialWindowMetrics {
  issued: number;
  activated: number;
  rejected: number;
  replayBlocked: number;
  byCode: Record<string, number>;
}

function freshMetrics(): TrialWindowMetrics {
  return { issued: 0, activated: 0, rejected: 0, replayBlocked: 0, byCode: {} };
}

export interface TrialWindowGateOptions extends CreateTrialWindowOptions, VerifyTrialWindowOptions {
  secret: string;
  onEvent?: (event: TrialWindowEvent) => void;
  onMetrics?: (metrics: TrialWindowMetrics) => void;
}

/** Combines signature, subject, scope and nonce checks for trial activation. */
export class TrialWindowGate {
  private readonly replay = new NonceReplayGuard();
  private metrics = freshMetrics();

  constructor(private readonly options: TrialWindowGateOptions) {
    if (typeof options.secret !== 'string' || options.secret.length === 0) {
      throw new TrialWindowError('MISSING_SECRET', 'Signing secret is not configured');
    }
  }

  issue(input: TrialWindowInput): SignedTrialWindow {
    const window = createTrialWindow(input, this.options.secret, {
      now: this.options.now,
      nonce: this.options.nonce,
      ttlSeconds: this.options.ttlSeconds,
    });
    this.record('issued', window, undefined);
    return window;
  }

  activate(
    window: SignedTrialWindow,
    context: VerifyTrialWindowOptions = {},
  ): TrialWindowVerification {
    const result = verifyTrialWindow(window, this.options.secret, {
      now: this.options.now,
      clockSkewSeconds: this.options.clockSkewSeconds,
      expectedSubscriptionId: context.expectedSubscriptionId ?? this.options.expectedSubscriptionId,
      expectedPlanId: context.expectedPlanId ?? this.options.expectedPlanId,
      expectedUserId: context.expectedUserId ?? this.options.expectedUserId,
      expectedScope: context.expectedScope ?? this.options.expectedScope,
    });
    if (!result.ok) {
      this.record(
        result.error.code === 'NONCE_REPLAYED' ? 'replay_blocked' : 'rejected',
        window,
        result.error.code,
      );
      return result;
    }
    const key = `trial:${result.window.subscriptionId}`;
    const replay = this.replay.consume(
      key,
      result.window.nonce,
      result.window.expiresAt,
      nowSeconds(this.options.now),
    );
    if (!replay.ok) {
      const code = replay.code ?? 'NONCE_REPLAYED';
      this.record('replay_blocked', result.window, code);
      return failed(code, 'Trial window nonce was already used');
    }
    this.record('activated', result.window, undefined);
    return result;
  }

  getMetrics(): TrialWindowMetrics {
    return { ...this.metrics, byCode: { ...this.metrics.byCode } };
  }

  resetMetrics(): void {
    this.metrics = freshMetrics();
  }

  get nonceCount(): number {
    return this.replay.size;
  }

  private record(
    type: TrialWindowEvent['type'],
    window: SignedTrialWindow,
    code: TrialWindowErrorCode | undefined,
  ): void {
    if (type === 'issued') this.metrics.issued += 1;
    if (type === 'activated') this.metrics.activated += 1;
    if (type === 'rejected') this.metrics.rejected += 1;
    if (type === 'replay_blocked') this.metrics.replayBlocked += 1;
    if (code) this.metrics.byCode[code] = (this.metrics.byCode[code] ?? 0) + 1;
    this.options.onEvent?.({
      type,
      at: new Date().toISOString(),
      subscriptionId: window?.subscriptionId ?? 'unknown',
      ...(code ? { code } : {}),
      ...(window?.nonce ? { nonceHash: sha256Hex(window.nonce) } : {}),
    });
    this.options.onMetrics?.(this.getMetrics());
  }
}

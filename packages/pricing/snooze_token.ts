/**
 * Pricing and entitlement policy helpers for self-serve snooze tokens (issue #2396).
 *
 * Centralizes tier-scoped duration caps, allowed notification scopes, cooldown
 * and active-snooze quotas, and fragment-first self-serve URL construction so
 * pricing surfaces and backend services share one deterministic policy boundary.
 */

export type SnoozeSelfServeTier = 'free' | 'pro' | 'team' | 'enterprise';

export type SnoozeSelfServeScope =
  'renewal-reminders' | 'price-alerts' | 'weekly-digest' | 'trial-ending' | 'billing-dunning';

export type SnoozeUrlDeliveryMode = 'fragment' | 'query';

export interface SnoozeTierPolicy {
  readonly tier: SnoozeSelfServeTier;
  /** Default snooze duration when caller omits an explicit duration. */
  readonly defaultDurationSeconds: number;
  /** Minimum snooze duration permitted in self-serve flows. */
  readonly minDurationSeconds: number;
  /** Maximum snooze duration permitted for this plan tier. */
  readonly maxDurationSeconds: number;
  /** Minimum cooldown between consecutive snoozes on the same scope. */
  readonly cooldownSeconds: number;
  /** Maximum concurrent active snoozes across scopes for one user. */
  readonly maxActiveSnoozes: number;
  /** Scopes eligible for self-serve snoozing on this tier. */
  readonly allowedScopes: readonly SnoozeSelfServeScope[];
}

const HOUR = 60 * 60;
const DAY = 24 * HOUR;

export const SNOOZE_TIER_POLICIES: Readonly<Record<SnoozeSelfServeTier, SnoozeTierPolicy>> =
  Object.freeze({
    free: Object.freeze({
      tier: 'free',
      defaultDurationSeconds: 3 * DAY,
      minDurationSeconds: HOUR,
      maxDurationSeconds: 7 * DAY,
      cooldownSeconds: 12 * HOUR,
      maxActiveSnoozes: 2,
      allowedScopes: Object.freeze([
        'renewal-reminders',
        'weekly-digest',
      ] as SnoozeSelfServeScope[]),
    }),
    pro: Object.freeze({
      tier: 'pro',
      defaultDurationSeconds: 7 * DAY,
      minDurationSeconds: HOUR,
      maxDurationSeconds: 30 * DAY,
      cooldownSeconds: 2 * HOUR,
      maxActiveSnoozes: 5,
      allowedScopes: Object.freeze([
        'renewal-reminders',
        'price-alerts',
        'weekly-digest',
        'trial-ending',
      ] as SnoozeSelfServeScope[]),
    }),
    team: Object.freeze({
      tier: 'team',
      defaultDurationSeconds: 14 * DAY,
      minDurationSeconds: HOUR,
      maxDurationSeconds: 60 * DAY,
      cooldownSeconds: HOUR,
      maxActiveSnoozes: 10,
      allowedScopes: Object.freeze([
        'renewal-reminders',
        'price-alerts',
        'weekly-digest',
        'trial-ending',
      ] as SnoozeSelfServeScope[]),
    }),
    enterprise: Object.freeze({
      tier: 'enterprise',
      defaultDurationSeconds: 14 * DAY,
      minDurationSeconds: HOUR,
      maxDurationSeconds: 90 * DAY,
      cooldownSeconds: 0,
      maxActiveSnoozes: 25,
      allowedScopes: Object.freeze([
        'renewal-reminders',
        'price-alerts',
        'weekly-digest',
        'trial-ending',
        'billing-dunning',
      ] as SnoozeSelfServeScope[]),
    }),
  });

export type SnoozePricingErrorCode =
  'INVALID_INPUT' | 'POLICY_VIOLATION' | 'COOLDOWN_ACTIVE' | 'QUOTA_EXCEEDED';

export class SnoozePricingError extends Error {
  readonly code: SnoozePricingErrorCode;

  constructor(code: SnoozePricingErrorCode, message: string) {
    super(message);
    Object.setPrototypeOf(this, SnoozePricingError.prototype);
    this.name = 'SnoozePricingError';
    this.code = code;
  }
}

export interface SelfServeSnoozePlanInput {
  tier?: SnoozeSelfServeTier;
  scope: string;
  durationSeconds?: number;
  activeSnoozeCount?: number;
  lastSnoozedAtSeconds?: number;
  nowSeconds?: number;
  policyOverride?: SnoozeTierPolicy;
}

export interface SelfServeSnoozePlan {
  readonly tier: SnoozeSelfServeTier;
  readonly scope: SnoozeSelfServeScope;
  readonly durationSeconds: number;
  readonly expiresAtSeconds: number;
  readonly remainingActiveSlots: number;
}

export interface BuildSelfServeSnoozeUrlInput {
  baseUrl: string;
  token: string;
  scope?: string;
  delivery?: SnoozeUrlDeliveryMode;
  allowInsecureLocalhost?: boolean;
}

const TOKEN_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_URL_TOKEN_LEN = 4096;

export function getSnoozeTierPolicy(tier: SnoozeSelfServeTier = 'free'): SnoozeTierPolicy {
  const policy = SNOOZE_TIER_POLICIES[tier];
  if (!policy) {
    throw new SnoozePricingError('INVALID_INPUT', `unsupported tier: ${String(tier)}`);
  }
  return policy;
}

export function validateSnoozeScope(
  scope: unknown,
  policy: SnoozeTierPolicy
): SnoozeSelfServeScope {
  if (typeof scope !== 'string' || scope.trim().length === 0) {
    throw new SnoozePricingError('INVALID_INPUT', 'scope must be a non-empty string');
  }
  const normalized = scope.trim() as SnoozeSelfServeScope;
  if (!policy.allowedScopes.includes(normalized)) {
    throw new SnoozePricingError(
      'POLICY_VIOLATION',
      `scope ${normalized} is not enabled for the ${policy.tier} tier`
    );
  }
  return normalized;
}

export function resolveSnoozeDurationSeconds(
  durationSeconds: number | undefined,
  policy: SnoozeTierPolicy
): number {
  const value = durationSeconds ?? policy.defaultDurationSeconds;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new SnoozePricingError('INVALID_INPUT', 'durationSeconds must be a positive number');
  }
  const whole = Math.floor(value);
  if (whole < policy.minDurationSeconds) {
    throw new SnoozePricingError(
      'POLICY_VIOLATION',
      `durationSeconds must be at least ${policy.minDurationSeconds}`
    );
  }
  if (whole > policy.maxDurationSeconds) {
    throw new SnoozePricingError(
      'POLICY_VIOLATION',
      `durationSeconds cannot exceed ${policy.maxDurationSeconds} for the ${policy.tier} tier`
    );
  }
  return whole;
}

export function planSelfServeSnooze(input: SelfServeSnoozePlanInput): SelfServeSnoozePlan {
  if (!input || typeof input !== 'object') {
    throw new SnoozePricingError('INVALID_INPUT', 'plan input must be an object');
  }
  const policy = input.policyOverride ?? getSnoozeTierPolicy(input.tier ?? 'free');
  const scope = validateSnoozeScope(input.scope, policy);
  const durationSeconds = resolveSnoozeDurationSeconds(input.durationSeconds, policy);
  const nowSeconds =
    input.nowSeconds !== undefined ? input.nowSeconds : Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(nowSeconds) || nowSeconds < 0) {
    throw new SnoozePricingError('INVALID_INPUT', 'nowSeconds must be a non-negative safe integer');
  }

  const activeCount = input.activeSnoozeCount ?? 0;
  if (!Number.isSafeInteger(activeCount) || activeCount < 0) {
    throw new SnoozePricingError(
      'INVALID_INPUT',
      'activeSnoozeCount must be a non-negative integer'
    );
  }
  if (activeCount >= policy.maxActiveSnoozes) {
    throw new SnoozePricingError(
      'QUOTA_EXCEEDED',
      `active snooze limit (${policy.maxActiveSnoozes}) reached for the ${policy.tier} tier`
    );
  }

  if (input.lastSnoozedAtSeconds !== undefined) {
    if (!Number.isSafeInteger(input.lastSnoozedAtSeconds) || input.lastSnoozedAtSeconds < 0) {
      throw new SnoozePricingError(
        'INVALID_INPUT',
        'lastSnoozedAtSeconds must be a non-negative integer'
      );
    }
    const elapsed = nowSeconds - input.lastSnoozedAtSeconds;
    if (policy.cooldownSeconds > 0 && elapsed < policy.cooldownSeconds) {
      throw new SnoozePricingError(
        'COOLDOWN_ACTIVE',
        `snooze cooldown active for another ${policy.cooldownSeconds - Math.max(0, elapsed)}s`
      );
    }
  }

  return Object.freeze({
    tier: policy.tier,
    scope,
    durationSeconds,
    expiresAtSeconds: nowSeconds + durationSeconds,
    remainingActiveSlots: policy.maxActiveSnoozes - activeCount - 1,
  });
}

export function buildSelfServeSnoozeUrl(input: BuildSelfServeSnoozeUrlInput): string {
  if (!input || typeof input !== 'object') {
    throw new SnoozePricingError('INVALID_INPUT', 'url input must be an object');
  }
  const rawBase = typeof input.baseUrl === 'string' ? input.baseUrl.trim().replace(/\/+$/, '') : '';
  if (!rawBase) {
    throw new SnoozePricingError('INVALID_INPUT', 'baseUrl must be a non-empty string');
  }
  const token = typeof input.token === 'string' ? input.token.trim() : '';
  if (!token || token.length > MAX_URL_TOKEN_LEN || !TOKEN_SHAPE.test(token)) {
    throw new SnoozePricingError('INVALID_INPUT', 'token must be a valid two-segment snooze token');
  }

  let parsed: URL;
  try {
    parsed = new globalThis.URL(`${rawBase}/snooze`);
  } catch {
    throw new SnoozePricingError('INVALID_INPUT', 'baseUrl must be a valid origin or base URL');
  }

  const allowHttp =
    (input.allowInsecureLocalhost ?? true) &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && allowHttp)) {
    throw new SnoozePricingError('POLICY_VIOLATION', 'self-serve snooze URLs require HTTPS');
  }

  if (input.scope !== undefined) {
    const trimmedScope = input.scope.trim();
    if (!trimmedScope) {
      throw new SnoozePricingError('INVALID_INPUT', 'scope must be non-empty when provided');
    }
    parsed.searchParams.set('scope', trimmedScope);
  }

  const delivery = input.delivery ?? 'fragment';
  if (delivery === 'fragment') {
    parsed.hash = `token=${encodeURIComponent(token)}`;
  } else if (delivery === 'query') {
    parsed.searchParams.set('token', token);
  } else {
    throw new SnoozePricingError('INVALID_INPUT', `unsupported delivery mode: ${String(delivery)}`);
  }
  return parsed.toString();
}

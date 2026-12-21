/**
 * Pricing-facing trial window types, policy guardrails, and duration math.
 *
 * Isolates pricing rules so subscription trial migrations and billing surfaces
 * validate against a single typed contract.
 */

export type TrialDurationCode = 'seven_days' | 'fourteen_days' | 'twenty_one_days' | 'thirty_days';

export type TrialFeatureAccess = 'full' | 'limited';

export type TrialPaymentRequirement = 'required' | 'optional' | 'deferred';

export type TrialWindowTier = 'free' | 'starter' | 'pro' | 'enterprise';

export interface TrialWindowSpec {
  planId: string;
  tier: TrialWindowTier;
  durationDays: number;
  gracePeriodDays: number;
  featureAccess: TrialFeatureAccess;
  paymentRequirement: TrialPaymentRequirement;
  autoConvertOnExpiry: boolean;
  version: number;
}

export interface TrialWindowBounds {
  planId: string;
  durationDays: number;
  gracePeriodDays: number;
  startsAtMs: number;
  endsAtMs: number;
  graceEndsAtMs: number;
  startsAtIso: string;
  endsAtIso: string;
  graceEndsAtIso: string;
}

export interface TrialWindowPricingPolicy {
  minDurationDays: number;
  maxDurationDays: number;
  maxGracePeriodDays: number;
  allowedFeatureAccess: TrialFeatureAccess[];
  allowedPaymentRequirements: TrialPaymentRequirement[];
}

export const DAY_MS = 24 * 60 * 60 * 1000;

export const TRIAL_DURATION_CODE_DAYS: Record<TrialDurationCode, number> = {
  seven_days: 7,
  fourteen_days: 14,
  twenty_one_days: 21,
  thirty_days: 30,
};

export const DEFAULT_TRIAL_WINDOW_PRICING_POLICY: TrialWindowPricingPolicy = {
  minDurationDays: 1,
  maxDurationDays: 90,
  maxGracePeriodDays: 14,
  allowedFeatureAccess: ['full', 'limited'],
  allowedPaymentRequirements: ['required', 'optional', 'deferred'],
};

export type TrialWindowPricingErrorCode = 'INVALID_INPUT' | 'POLICY_VIOLATION';

export class TrialWindowPricingError extends Error {
  readonly code: TrialWindowPricingErrorCode;

  constructor(code: TrialWindowPricingErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'TrialWindowPricingError';
  }
}

function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TrialWindowPricingError('INVALID_INPUT', `${field} must be a non-empty string`);
  }
  return value.trim();
}

export function resolveDurationDays(duration: number | TrialDurationCode): number {
  if (typeof duration === 'string') {
    if (Object.prototype.hasOwnProperty.call(TRIAL_DURATION_CODE_DAYS, duration)) {
      return TRIAL_DURATION_CODE_DAYS[duration];
    }
    throw new TrialWindowPricingError('INVALID_INPUT', `Unknown trial duration code: ${duration}`);
  }
  if (!Number.isInteger(duration) || duration <= 0) {
    throw new TrialWindowPricingError('INVALID_INPUT', 'durationDays must be a positive integer');
  }
  return duration;
}

export function assertValidTrialWindowSpec(
  spec: TrialWindowSpec,
  policy: TrialWindowPricingPolicy = DEFAULT_TRIAL_WINDOW_PRICING_POLICY
): TrialWindowSpec {
  const planId = assertNonEmptyString(spec.planId, 'planId');
  const durationDays = resolveDurationDays(spec.durationDays);

  if (durationDays < policy.minDurationDays || durationDays > policy.maxDurationDays) {
    throw new TrialWindowPricingError(
      'POLICY_VIOLATION',
      `durationDays must be between ${policy.minDurationDays} and ${policy.maxDurationDays}`
    );
  }
  if (!Number.isInteger(spec.gracePeriodDays) || spec.gracePeriodDays < 0) {
    throw new TrialWindowPricingError(
      'INVALID_INPUT',
      'gracePeriodDays must be a non-negative integer'
    );
  }
  if (spec.gracePeriodDays > policy.maxGracePeriodDays) {
    throw new TrialWindowPricingError(
      'POLICY_VIOLATION',
      `gracePeriodDays cannot exceed ${policy.maxGracePeriodDays}`
    );
  }
  if (!policy.allowedFeatureAccess.includes(spec.featureAccess)) {
    throw new TrialWindowPricingError(
      'POLICY_VIOLATION',
      `featureAccess ${spec.featureAccess} is not allowed`
    );
  }
  if (!policy.allowedPaymentRequirements.includes(spec.paymentRequirement)) {
    throw new TrialWindowPricingError(
      'POLICY_VIOLATION',
      `paymentRequirement ${spec.paymentRequirement} is not allowed`
    );
  }
  if (!Number.isInteger(spec.version) || spec.version < 1) {
    throw new TrialWindowPricingError('INVALID_INPUT', 'version must be a positive integer');
  }

  return {
    ...spec,
    planId,
    durationDays,
  };
}

export function computeTrialWindowBounds(
  spec: TrialWindowSpec,
  startedAt: Date | string | number,
  policy: TrialWindowPricingPolicy = DEFAULT_TRIAL_WINDOW_PRICING_POLICY
): TrialWindowBounds {
  const validSpec = assertValidTrialWindowSpec(spec, policy);
  const startsAtMs =
    startedAt instanceof Date
      ? startedAt.getTime()
      : typeof startedAt === 'number'
        ? startedAt
        : Date.parse(startedAt);

  if (!Number.isFinite(startsAtMs)) {
    throw new TrialWindowPricingError('INVALID_INPUT', 'startedAt must be a valid timestamp');
  }

  const endsAtMs = startsAtMs + validSpec.durationDays * DAY_MS;
  const graceEndsAtMs = endsAtMs + validSpec.gracePeriodDays * DAY_MS;

  return {
    planId: validSpec.planId,
    durationDays: validSpec.durationDays,
    gracePeriodDays: validSpec.gracePeriodDays,
    startsAtMs,
    endsAtMs,
    graceEndsAtMs,
    startsAtIso: new Date(startsAtMs).toISOString(),
    endsAtIso: new Date(endsAtMs).toISOString(),
    graceEndsAtIso: new Date(graceEndsAtMs).toISOString(),
  };
}

export function isWithinTrialGracePeriod(
  bounds: TrialWindowBounds,
  nowMs: number = Date.now()
): boolean {
  return nowMs >= bounds.endsAtMs && nowMs < bounds.graceEndsAtMs;
}

export function planTrialWindowForTier(
  planId: string,
  tier: TrialWindowTier,
  overrides: Partial<Omit<TrialWindowSpec, 'planId' | 'tier'>> = {},
  policy: TrialWindowPricingPolicy = DEFAULT_TRIAL_WINDOW_PRICING_POLICY
): TrialWindowSpec {
  const defaultsByTier: Record<TrialWindowTier, Omit<TrialWindowSpec, 'planId' | 'tier'>> = {
    free: {
      durationDays: 7,
      gracePeriodDays: 0,
      featureAccess: 'limited',
      paymentRequirement: 'optional',
      autoConvertOnExpiry: false,
      version: 1,
    },
    starter: {
      durationDays: 14,
      gracePeriodDays: 3,
      featureAccess: 'full',
      paymentRequirement: 'deferred',
      autoConvertOnExpiry: false,
      version: 1,
    },
    pro: {
      durationDays: 14,
      gracePeriodDays: 5,
      featureAccess: 'full',
      paymentRequirement: 'required',
      autoConvertOnExpiry: true,
      version: 1,
    },
    enterprise: {
      durationDays: 30,
      gracePeriodDays: 7,
      featureAccess: 'full',
      paymentRequirement: 'optional',
      autoConvertOnExpiry: false,
      version: 1,
    },
  };

  return assertValidTrialWindowSpec(
    {
      planId,
      tier,
      ...defaultsByTier[tier],
      ...overrides,
    },
    policy
  );
}

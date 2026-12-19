export type PaymentFailureReason =
  | 'transient_network'
  | 'processor_unavailable'
  | 'insufficient_funds'
  | 'card_declined'
  | 'expired_card'
  | 'auth_required'
  | 'hard_decline'
  | 'unknown';

export type BackoffPolicy = 'fixed' | 'linear' | 'exponential' | 'exponential_jitter';

export interface RetryPolicy {
  reason: PaymentFailureReason;
  retryable: boolean;
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  backoff: BackoffPolicy;
  jitterRatio: number;
}

export interface RetryDecision {
  retryable: boolean;
  attempt: number;
  maxAttempts: number;
  nextDelayMs: number | null;
  reason: PaymentFailureReason;
  terminal: boolean;
  policy: RetryPolicy;
}

export interface RetryContext {
  attempt: number;
  reason: PaymentFailureReason;
  now?: Date;
  random?: () => number;
}

export const DEFAULT_PAYMENT_RETRY_POLICIES: Record<PaymentFailureReason, RetryPolicy> = {
  transient_network: {
    reason: 'transient_network',
    retryable: true,
    maxAttempts: 5,
    baseDelayMs: 30_000,
    maxDelayMs: 30 * 60_000,
    backoff: 'exponential_jitter',
    jitterRatio: 0.3,
  },
  processor_unavailable: {
    reason: 'processor_unavailable',
    retryable: true,
    maxAttempts: 5,
    baseDelayMs: 60_000,
    maxDelayMs: 60 * 60_000,
    backoff: 'exponential_jitter',
    jitterRatio: 0.2,
  },
  insufficient_funds: {
    reason: 'insufficient_funds',
    retryable: true,
    maxAttempts: 5,
    baseDelayMs: 60 * 60_000,
    maxDelayMs: 48 * 60 * 60_000,
    backoff: 'exponential_jitter',
    jitterRatio: 0.2,
  },
  card_declined: {
    reason: 'card_declined',
    retryable: true,
    maxAttempts: 3,
    baseDelayMs: 2 * 60 * 60_000,
    maxDelayMs: 72 * 60 * 60_000,
    backoff: 'exponential',
    jitterRatio: 0,
  },
  expired_card: {
    reason: 'expired_card',
    retryable: false,
    maxAttempts: 1,
    baseDelayMs: 24 * 60 * 60_000,
    maxDelayMs: 24 * 60 * 60_000,
    backoff: 'fixed',
    jitterRatio: 0,
  },
  auth_required: {
    reason: 'auth_required',
    retryable: true,
    maxAttempts: 2,
    baseDelayMs: 15 * 60_000,
    maxDelayMs: 60 * 60_000,
    backoff: 'linear',
    jitterRatio: 0,
  },
  hard_decline: {
    reason: 'hard_decline',
    retryable: false,
    maxAttempts: 1,
    baseDelayMs: 0,
    maxDelayMs: 0,
    backoff: 'fixed',
    jitterRatio: 0,
  },
  unknown: {
    reason: 'unknown',
    retryable: true,
    maxAttempts: 2,
    baseDelayMs: 60 * 60_000,
    maxDelayMs: 24 * 60 * 60_000,
    backoff: 'exponential',
    jitterRatio: 0,
  },
};

export function getRetryPolicy(
  reason: PaymentFailureReason,
  overrides?: Partial<Record<PaymentFailureReason, Partial<RetryPolicy>>>,
): RetryPolicy {
  const base = DEFAULT_PAYMENT_RETRY_POLICIES[reason];
  const override = overrides?.[reason];
  return override ? { ...base, ...override, reason } : base;
}

export function computeBackoffMs(policy: RetryPolicy, attempt: number, random: () => number = Math.random): number {
  const n = Math.max(1, attempt);
  let delay = policy.baseDelayMs;
  switch (policy.backoff) {
    case 'fixed':
      delay = policy.baseDelayMs;
      break;
    case 'linear':
      delay = policy.baseDelayMs * n;
      break;
    case 'exponential':
      delay = policy.baseDelayMs * Math.pow(2, n - 1);
      break;
    case 'exponential_jitter': {
      const exp = policy.baseDelayMs * Math.pow(2, n - 1);
      const spread = exp * policy.jitterRatio;
      delay = exp + (random() * 2 - 1) * spread;
      break;
    }
  }
  delay = Math.max(0, Math.min(policy.maxDelayMs, Math.round(delay)));
  return delay;
}

export function decideRetry(
  ctx: RetryContext,
  overrides?: Partial<Record<PaymentFailureReason, Partial<RetryPolicy>>>,
): RetryDecision {
  const policy = getRetryPolicy(ctx.reason, overrides);
  const attempt = Math.max(1, ctx.attempt);
  const terminal = !policy.retryable || attempt >= policy.maxAttempts;
  const nextDelayMs = terminal ? null : computeBackoffMs(policy, attempt, ctx.random ?? Math.random);
  return {
    retryable: policy.retryable && !terminal,
    attempt,
    maxAttempts: policy.maxAttempts,
    nextDelayMs,
    reason: ctx.reason,
    terminal,
    policy,
  };
}

export function normalizeFailureReason(input: string | undefined | null): PaymentFailureReason {
  const v = (input || '').toLowerCase().trim();
  if (!v) return 'unknown';
  if (v.includes('timeout') || v.includes('network') || v.includes('econn') || v.includes('fetch')) return 'transient_network';
  if (v.includes('unavailable') || v.includes('503') || v.includes('502') || v.includes('gateway')) return 'processor_unavailable';
  if (v.includes('insufficient')) return 'insufficient_funds';
  if (v.includes('expired')) return 'expired_card';
  if (v.includes('auth') || v.includes('3ds') || v.includes('sca')) return 'auth_required';
  if (v.includes('stolen') || v.includes('fraud') || v.includes('do_not_honor') || v.includes('hard')) return 'hard_decline';
  if (v.includes('declin')) return 'card_declined';
  return 'unknown';
}

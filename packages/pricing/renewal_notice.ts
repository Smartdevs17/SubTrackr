/**
 * packages/pricing/renewal_notice.ts
 *
 * Issue #2488 — pricing-facing adapter for coalesced renewal notices.
 *
 * Pricing surfaces (plan pages, checkout) classify renewal intents too, but
 * they must not duplicate the categorisation engine or its write path. This
 * adapter turns a validated price change into the shared `RenewalNoticeInput`
 * contract, hands it to the categorisation debouncer and adds the pricing-only
 * concerns: detecting no-op price changes (no notice), formatting deterministic
 * amount deltas and enforcing pricing notice policy limits.
 */

import {
  createRenewalNoticeDebouncer,
  noopRenewalNoticeLogger,
  noopRenewalNoticeMetrics,
  noticeWriteKey,
  RenewalNoticeError,
  type RenewalNoticeDebouncer,
  type RenewalNoticeDebouncerOptions,
  type RenewalNoticeInput,
  type RenewalNoticeKind,
  type RenewalNoticeWrite,
} from '../categorization/renewal_notice';

export {
  RenewalNoticeError,
  noticeWriteKey,
  type RenewalNoticeInput,
  type RenewalNoticeWrite,
};

// ---------------------------------------------------------------------------
// Pricing contracts
// ---------------------------------------------------------------------------

export interface RenewalPriceChange {
  readonly subscriptionId: string;
  readonly userId?: string;
  readonly currency: string;
  readonly previousAmountMinor: number;
  readonly nextAmountMinor: number;
  /** ISO-8601 instant the new price takes effect. */
  readonly effectiveAt: string;
}

export interface RenewalPriceNoticePolicy {
  /** Lead time required before `effectiveAt` for a price-change notice. */
  readonly minLeadTimeMs: number;
  /** Kinds pricing surfaces are allowed to emit. */
  readonly allowedKinds: readonly RenewalNoticeKind[];
}

export const DEFAULT_RENEWAL_PRICE_NOTICE_POLICY: Readonly<RenewalPriceNoticePolicy> = Object.freeze({
  minLeadTimeMs: 24 * 60 * 60 * 1000,
  allowedKinds: Object.freeze(['price_change', 'upcoming'] as readonly RenewalNoticeKind[]),
});

export class PricingRenewalNoticeError extends Error {
  readonly code: 'INVALID_PRICE_CHANGE' | 'POLICY_VIOLATION' | 'INVALID_INPUT';

  constructor(code: PricingRenewalNoticeError['code'], message: string) {
    super(message);
    this.name = 'PricingRenewalNoticeError';
    this.code = code;
  }
}

export interface RenewalPriceNoticePlan {
  /** False when the price change carries no user-visible delta (no notice). */
  readonly requiresNotice: boolean;
  readonly input: RenewalNoticeInput;
  readonly key: string;
  readonly amountDeltaMinor: number;
  readonly amountDeltaLabel: string;
}

// ---------------------------------------------------------------------------
// Validation and planning
// ---------------------------------------------------------------------------

function assertMinorUnits(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new PricingRenewalNoticeError(
      'INVALID_PRICE_CHANGE',
      `${field} must be a non-negative safe integer`
    );
  }
  return value;
}

function assertIsoDate(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || Number.isNaN(Date.parse(value))) {
    throw new PricingRenewalNoticeError('INVALID_INPUT', `${field} must be an ISO-8601 date`);
  }
  return value.trim();
}

/** Deterministic, locale-free delta label, e.g. `+2.49 USD` / `-1.00 EUR`. */
export function formatAmountDeltaMinor(
  previousAmountMinor: number,
  nextAmountMinor: number,
  currency: string
): string {
  const delta = Math.round(nextAmountMinor) - Math.round(previousAmountMinor);
  const sign = delta > 0 ? '+' : delta < 0 ? '-' : '';
  const abs = Math.abs(delta);
  const whole = Math.floor(abs / 100);
  const cents = String(abs % 100).padStart(2, '0');
  return `${sign}${whole}.${cents} ${currency.toUpperCase()}`;
}

/**
 * Plan the renewal notice a pricing surface should emit for a price change.
 *
 * No-op price changes return `requiresNotice: false` with the same input shape
 * so callers can log the decision without special-casing branching.
 */
export function planRenewalPriceNotice(
  change: RenewalPriceChange,
  options: { policy?: RenewalPriceNoticePolicy; now?: number | (() => number) } = {}
): RenewalPriceNoticePlan {
  if (change === null || typeof change !== 'object') {
    throw new PricingRenewalNoticeError('INVALID_INPUT', 'a price change object is required');
  }
  const policy = options.policy ?? DEFAULT_RENEWAL_PRICE_NOTICE_POLICY;
  const subscriptionId =
    typeof change.subscriptionId === 'string' ? change.subscriptionId.trim() : '';
  if (subscriptionId.length === 0) {
    throw new PricingRenewalNoticeError('INVALID_INPUT', 'subscriptionId is required');
  }
  if (typeof change.userId === 'string' && change.userId.trim().length === 0) {
    throw new PricingRenewalNoticeError('INVALID_INPUT', 'userId must be non-empty when present');
  }
  const currency =
    typeof change.currency === 'string' ? change.currency.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new PricingRenewalNoticeError('INVALID_PRICE_CHANGE', 'currency must be an ISO-4217 code');
  }
  const previousAmountMinor = assertMinorUnits(change.previousAmountMinor, 'previousAmountMinor');
  const nextAmountMinor = assertMinorUnits(change.nextAmountMinor, 'nextAmountMinor');
  const effectiveAt = assertIsoDate(change.effectiveAt, 'effectiveAt');

  const resolvedNow =
    typeof options.now === 'function' ? options.now() : options.now ?? Date.now();
  if (Date.parse(effectiveAt) - resolvedNow < policy.minLeadTimeMs) {
    throw new PricingRenewalNoticeError(
      'POLICY_VIOLATION',
      `price changes require at least ${policy.minLeadTimeMs}ms of lead time before ${effectiveAt}`
    );
  }

  const input: RenewalNoticeInput = {
    subscriptionId,
    kind: 'price_change',
    scheduledFor: effectiveAt,
    payloadRevision: `${currency}:${previousAmountMinor}:${nextAmountMinor}:${effectiveAt}`,
    ...(change.userId === undefined ? {} : { userId: change.userId }),
  };
  return Object.freeze({
    requiresNotice: nextAmountMinor !== previousAmountMinor,
    input,
    key: noticeWriteKey(input),
    amountDeltaMinor: nextAmountMinor - previousAmountMinor,
    amountDeltaLabel: formatAmountDeltaMinor(previousAmountMinor, nextAmountMinor, currency),
  });
}

/**
 * Create a pricing-scoped debouncer on top of the shared categorisation
 * engine, so pricing notices ride the same coalesced write path.
 */
export function createRenewalPriceNoticeDebouncer(
  options: RenewalNoticeDebouncerOptions & {
    policy?: RenewalPriceNoticePolicy;
    now?: () => number;
  }
): RenewalNoticeDebouncer & { enqueuePriceChange(change: RenewalPriceChange, atMs?: number): ReturnType<RenewalNoticeDebouncer['enqueue']> } {
  const policy = options.policy ?? DEFAULT_RENEWAL_PRICE_NOTICE_POLICY;
  const resolvedNow = options.now ?? (() => Date.now());
  const debouncer = createRenewalNoticeDebouncer({
    ...options,
    metrics: { ...noopRenewalNoticeMetrics, ...options.metrics },
    logger: { ...noopRenewalNoticeLogger, ...options.logger },
  });
  return Object.freeze({
    ...debouncer,
    enqueuePriceChange(change: RenewalPriceChange, atMs?: number) {
      const at = typeof atMs === 'number' && Number.isFinite(atMs) ? atMs : resolvedNow();
      const plan = planRenewalPriceNotice(change, { policy, now: at });
      if (!plan.requiresNotice) {
        return { queued: false, coalesced: false, pending: debouncer.pendingCount() };
      }
      return debouncer.enqueue(plan.input, at);
    },
  });
}

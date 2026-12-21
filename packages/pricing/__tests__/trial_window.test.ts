import {
  assertValidTrialWindowSpec,
  computeTrialWindowBounds,
  planTrialWindowForTier,
  resolveDurationDays,
  TrialWindowPricingError,
} from '../trial_window';

describe('pricing trial window helpers', () => {
  it('plans default trial windows by tier and resolves duration codes', () => {
    const pro = planTrialWindowForTier('plan_pro', 'pro');
    expect(pro.durationDays).toBe(14);
    expect(pro.gracePeriodDays).toBe(5);
    expect(pro.autoConvertOnExpiry).toBe(true);
    expect(resolveDurationDays('twenty_one_days')).toBe(21);
  });

  it('computes exact ISO bounds from start timestamp', () => {
    const spec = planTrialWindowForTier('plan_starter', 'starter');
    const bounds = computeTrialWindowBounds(spec, '2026-01-01T00:00:00.000Z');
    expect(bounds.startsAtIso).toBe('2026-01-01T00:00:00.000Z');
    expect(bounds.endsAtIso).toBe('2026-01-15T00:00:00.000Z');
    expect(bounds.graceEndsAtIso).toBe('2026-01-18T00:00:00.000Z');
  });

  it('rejects out-of-policy duration and grace period values', () => {
    expect(() =>
      assertValidTrialWindowSpec({
        planId: 'plan_bad',
        tier: 'pro',
        durationDays: 120,
        gracePeriodDays: 2,
        featureAccess: 'full',
        paymentRequirement: 'required',
        autoConvertOnExpiry: true,
        version: 1,
      })
    ).toThrow(TrialWindowPricingError);

    expect(() =>
      computeTrialWindowBounds(planTrialWindowForTier('plan_free', 'free'), 'invalid-date')
    ).toThrow('startedAt must be a valid timestamp');
  });
});

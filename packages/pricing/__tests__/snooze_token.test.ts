import {
  buildSelfServeSnoozeUrl,
  getSnoozeTierPolicy,
  planSelfServeSnooze,
  resolveSnoozeDurationSeconds,
  SNOOZE_TIER_POLICIES,
  SnoozePricingError,
  validateSnoozeScope,
} from '../snooze_token';

describe('packages/pricing/snooze_token', () => {
  const NOW = 1_760_000_000;

  it('plans a valid self-serve snooze using tier defaults', () => {
    const plan = planSelfServeSnooze({
      tier: 'free',
      scope: 'renewal-reminders',
      nowSeconds: NOW,
      activeSnoozeCount: 1,
    });
    expect(plan).toEqual({
      tier: 'free',
      scope: 'renewal-reminders',
      durationSeconds: 3 * 86_400,
      expiresAtSeconds: NOW + 3 * 86_400,
      remainingActiveSlots: 0,
    });
  });

  it('enforces tier scope entitlements and duration bounds', () => {
    const free = getSnoozeTierPolicy('free');
    expect(() => validateSnoozeScope('billing-dunning', free)).toThrow(SnoozePricingError);
    expect(() => resolveSnoozeDurationSeconds(120, free)).toThrow(/at least 3600/);
    expect(() => resolveSnoozeDurationSeconds(10 * 86_400, free)).toThrow(/cannot exceed/);

    const enterprise = SNOOZE_TIER_POLICIES.enterprise;
    expect(validateSnoozeScope('billing-dunning', enterprise)).toBe('billing-dunning');
    expect(resolveSnoozeDurationSeconds(60 * 86_400, enterprise)).toBe(60 * 86_400);
  });

  it('enforces active snooze quota and per-scope cooldown windows', () => {
    expect(() =>
      planSelfServeSnooze({
        tier: 'free',
        scope: 'weekly-digest',
        activeSnoozeCount: 2,
        nowSeconds: NOW,
      })
    ).toThrow(/active snooze limit/);

    expect(() =>
      planSelfServeSnooze({
        tier: 'pro',
        scope: 'price-alerts',
        lastSnoozedAtSeconds: NOW - 1800,
        nowSeconds: NOW,
      })
    ).toThrow(/cooldown active/);

    expect(
      planSelfServeSnooze({
        tier: 'enterprise',
        scope: 'billing-dunning',
        lastSnoozedAtSeconds: NOW,
        nowSeconds: NOW,
      }).scope
    ).toBe('billing-dunning');
  });

  it('builds fragment-first HTTPS URLs and rejects insecure non-localhost origins or malformed tokens', () => {
    expect(
      buildSelfServeSnoozeUrl({
        baseUrl: 'https://app.subtrackr.io/',
        token: 'abc_123.def-456',
        scope: 'renewal-reminders',
      })
    ).toBe('https://app.subtrackr.io/snooze?scope=renewal-reminders#token=abc_123.def-456');

    expect(
      buildSelfServeSnoozeUrl({
        baseUrl: 'http://localhost:3000',
        token: 'abc_123.def-456',
        delivery: 'query',
      })
    ).toBe('http://localhost:3000/snooze?token=abc_123.def-456');

    expect(() =>
      buildSelfServeSnoozeUrl({
        baseUrl: 'http://app.subtrackr.io',
        token: 'abc_123.def-456',
      })
    ).toThrow(/HTTPS/);
    expect(() =>
      buildSelfServeSnoozeUrl({
        baseUrl: 'https://app.subtrackr.io',
        token: 'not-a-valid-token',
      })
    ).toThrow(SnoozePricingError);
  });
});

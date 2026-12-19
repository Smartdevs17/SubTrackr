import {
  buildGuestAccessUrl,
  clampGuestAccessTtlMinutes,
  DEFAULT_GUEST_ACCESS_PRICING_POLICY,
  GuestAccessPricingError,
  normalizeGuestAccessScopes,
  planGuestAccessShare,
} from '../guest_access_link';

describe('pricing guest access link', () => {
  it('builds a share URL with encoded resource and token', () => {
    expect(
      buildGuestAccessUrl({
        baseUrl: 'https://app.subtrackr.test/',
        token: 'tok_abc',
        resourceId: 'sub/1',
      })
    ).toBe('https://app.subtrackr.test/share/subscriptions/sub%2F1?token=tok_abc');
  });

  it('applies defaults and clamps ttl by policy', () => {
    expect(planGuestAccessShare()).toEqual({ ttlMinutes: 60, scopes: ['read:subscription'] });
    expect(clampGuestAccessTtlMinutes(30)).toBe(30);
    expect(() => clampGuestAccessTtlMinutes(60 * 24 + 1)).toThrow(GuestAccessPricingError);
  });

  it('rejects disallowed scopes and empty values', () => {
    expect(() =>
      normalizeGuestAccessScopes(['read:subscription', 'read:subscription'])
    ).not.toThrow();
    expect(normalizeGuestAccessScopes(['read:subscription', 'read:subscription'])).toEqual([
      'read:subscription',
    ]);
    expect(() =>
      normalizeGuestAccessScopes(['read:subscription', 'write:subscription' as any])
    ).toThrow('scope write:subscription is not allowed');
    expect(() => buildGuestAccessUrl({ baseUrl: '', token: 't', resourceId: 'r' })).toThrow(
      'baseUrl must be a non-empty string'
    );
  });

  it('respects custom policy', () => {
    const policy = {
      ...DEFAULT_GUEST_ACCESS_PRICING_POLICY,
      maxTtlMinutes: 15,
      defaultScopes: ['read:usage'] as const,
    };
    expect(planGuestAccessShare({ policy })).toEqual({ ttlMinutes: 15, scopes: ['read:usage'] });
  });
});

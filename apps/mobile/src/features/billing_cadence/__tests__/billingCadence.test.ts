import { signBillingCadence } from '../../../../../../ml-service/app/billing_cadence';
import {
  buildBillingCadenceRequest,
  DEFAULT_REFRESH_WINDOW_MS,
  describeCadence,
  readStoredCadence,
  type BillingCadenceFormValues,
} from '..';

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const DAY_MS = 24 * 60 * 60 * 1000;
const KEY = { id: 'k2026', secret: 'mobile-test-signing-secret-0123456789' };

const base: BillingCadenceFormValues = {
  subscriptionId: 'sub_123',
  billingCycle: 'monthly',
  anchorAt: new Date(Date.UTC(2027, 0, 1)),
};

describe('buildBillingCadenceRequest', () => {
  it.each([
    ['weekly', 'week', 1],
    ['monthly', 'month', 1],
    ['quarterly', 'month', 3],
    ['yearly', 'year', 1],
    ['annual', 'year', 1],
  ])('maps the %s billing cycle', (billingCycle, interval, intervalCount) => {
    expect(buildBillingCadenceRequest({ ...base, billingCycle })).toEqual({
      ok: true,
      cadence: {
        subscriptionId: 'sub_123',
        interval,
        intervalCount,
        anchorAt: Date.UTC(2027, 0, 1),
      },
      issues: [],
      messages: [],
    });
  });

  it('accepts a custom cadence within the server limits', () => {
    const result = buildBillingCadenceRequest({
      ...base,
      billingCycle: 'custom',
      customInterval: 'week',
      customCount: 2,
      anchorAt: '2027-01-01T00:00:00Z',
    });
    expect(result.ok).toBe(true);
    expect(result.cadence).toMatchObject({ interval: 'week', intervalCount: 2 });
  });

  it('returns field-labelled messages for every problem', () => {
    const result = buildBillingCadenceRequest({
      subscriptionId: '',
      billingCycle: 'custom',
      customInterval: 'week',
      customCount: 500,
      anchorAt: new Date(Number.NaN),
    });
    expect(result.ok).toBe(false);
    expect(result.issues).toEqual([
      { field: 'subscriptionId', code: 'INVALID_FORMAT' },
      { field: 'intervalCount', code: 'OUT_OF_RANGE' },
      { field: 'anchorAt', code: 'INVALID_FORMAT' },
    ]);
    expect(result.messages).toEqual([
      'Subscription: A billing cadence field is not in the expected format',
      'Repeat every: A billing cadence value is outside the allowed range',
      'First charge date: A billing cadence field is not in the expected format',
    ]);
  });

  it('rejects unknown cycles, an incomplete custom cycle and bad input', () => {
    expect(buildBillingCadenceRequest({ ...base, billingCycle: 'fortnightly' }).issues).toEqual([
      { field: 'billingCycle', code: 'INVALID_FORMAT' },
    ]);
    expect(buildBillingCadenceRequest({ ...base, billingCycle: 'toString' }).ok).toBe(false);
    expect(buildBillingCadenceRequest({ ...base, billingCycle: 'custom' }).issues).toEqual([
      { field: 'interval', code: 'MISSING_FIELD' },
      { field: 'intervalCount', code: 'MISSING_FIELD' },
    ]);
    expect(buildBillingCadenceRequest(null as never).issues).toEqual([
      { field: '', code: 'NOT_AN_OBJECT' },
    ]);
  });
});

describe('readStoredCadence', () => {
  it('summarizes a server-issued token for display without claiming it is verified', () => {
    const token = signBillingCadence(
      { subscriptionId: 'sub_123', interval: 'month', intervalCount: 3, anchorAt: NOW },
      KEY,
      { now: NOW, ttlSeconds: 30 * 24 * 60 * 60 }
    );
    expect(readStoredCadence(token, NOW)).toEqual({
      cadence: { subscriptionId: 'sub_123', interval: 'month', intervalCount: 3, anchorAt: NOW },
      keyId: 'k2026',
      expiresAt: new Date(NOW + 30 * DAY_MS),
      needsRefresh: false,
      verified: false,
    });
    expect(
      readStoredCadence(token, NOW + 30 * DAY_MS - DEFAULT_REFRESH_WINDOW_MS)?.needsRefresh
    ).toBe(true);
  });

  it('returns null for corrupted cache entries', () => {
    for (const token of ['', 'garbage', 'bc1.k2026.e30.AAAA', 'bc2.a.b.c']) {
      expect(readStoredCadence(token, NOW)).toBeNull();
    }
  });
});

describe('describeCadence', () => {
  it('produces short labels', () => {
    expect(describeCadence({ interval: 'month', intervalCount: 1 })).toBe('Every month');
    expect(describeCadence({ interval: 'week', intervalCount: 2 })).toBe('Every 2 weeks');
  });
});

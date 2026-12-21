import { calculateUpgradeProration, UpgradeProrateError, validateUpgradeProrateQuote } from '../index';

const base = {
  quoteId: 'q1',
  subscriptionId: 'sub_1',
  currentPlanId: 'basic',
  targetPlanId: 'pro',
  unitAmountCents: 3000,
  remainingCycleDays: 10,
  cycleDays: 30,
  currency: 'usd',
  issuedAt: '2026-01-01T00:00:00.000Z',
};

describe('upgrade_prorate', () => {
  it('calculates prorated charge for a fresh quote', () => {
    const result = calculateUpgradeProration(base, { now: Date.parse('2026-01-01T00:04:00.000Z') });
    expect(result).toMatchObject({
      quoteId: 'q1',
      currency: 'USD',
      proratedChargeCents: 1000,
      netChargeCents: 1000,
      quoteAgeMs: 240000,
    });
  });

  it('rejects stale quotes', () => {
    expect(() =>
      calculateUpgradeProration(base, { now: Date.parse('2026-01-01T01:00:00.000Z'), policy: { maxQuoteAgeMs: 5 * 60 * 1000 } }),
    ).toThrow(UpgradeProrateError);
    try {
      calculateUpgradeProration(base, { now: Date.parse('2026-01-01T01:00:00.000Z'), policy: { maxQuoteAgeMs: 5 * 60 * 1000 } });
    } catch (error) {
      expect((error as UpgradeProrateError).code).toBe('STALE_QUOTE');
    }
  });

  it('rejects missing or invalid issuedAt when required', () => {
    expect(() => validateUpgradeProrateQuote({ ...base, issuedAt: undefined })).toThrow(expect.objectContaining({ code: 'INVALID_QUOTE' }));
    expect(() => validateUpgradeProrateQuote({ ...base, issuedAt: 'nope' })).toThrow(expect.objectContaining({ code: 'INVALID_QUOTE' }));
  });

  it('rejects invalid quote shapes', () => {
    expect(() => validateUpgradeProrateQuote({ ...base, remainingCycleDays: 31 })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() => validateUpgradeProrateQuote({ ...base, targetPlanId: 'basic' })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

import { UpgradeProrateService } from '../upgrade_prorate';
import { UpgradeProrateError } from '../../../../packages/categorization/upgrade_prorate';

const quote = {
  quoteId: 'q1',
  subscriptionId: 'sub_1',
  currentPlanId: 'basic',
  targetPlanId: 'pro',
  unitAmountCents: 3000,
  remainingCycleDays: 10,
  cycleDays: 30,
  currency: 'USD',
  issuedAt: '2026-01-01T00:00:00.000Z',
};

describe('UpgradeProrateService', () => {
  it('returns a priced quote and records metrics', () => {
    const logger = { info: jest.fn(), warn: jest.fn() };
    const metrics = { increment: jest.fn(), observe: jest.fn() };
    const service = new UpgradeProrateService({
      now: () => Date.parse('2026-01-01T00:01:00.000Z'),
      logger,
      metrics,
      policy: { maxQuoteAgeMs: 5 * 60 * 1000 },
    });

    const result = service.quote(quote);
    expect(result.netChargeCents).toBe(1000);
    expect(metrics.increment).toHaveBeenCalledWith('upgrade_prorate.accepted_total', 1);
    expect(logger.info).toHaveBeenCalled();
  });

  it('rejects stale quotes with observability', () => {
    const logger = { info: jest.fn(), warn: jest.fn() };
    const metrics = { increment: jest.fn(), observe: jest.fn() };
    const service = new UpgradeProrateService({
      now: () => Date.parse('2026-01-01T01:00:00.000Z'),
      logger,
      metrics,
      policy: { maxQuoteAgeMs: 60 * 1000 },
    });

    expect(() => service.quote(quote)).toThrow(UpgradeProrateError);
    expect(metrics.increment).toHaveBeenCalledWith('upgrade_prorate.rejected_total', 1, { reason: 'stale_quote' });
    expect(logger.warn).toHaveBeenCalled();
  });
});

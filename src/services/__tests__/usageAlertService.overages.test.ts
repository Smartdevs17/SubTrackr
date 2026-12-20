import { QuotaMetric } from '../../types/usage';
import type { UsageThreshold } from '../../types/usageAlerts';
import { evaluateOverages } from '../usageAlertService';

const makeThreshold = (subscriptionId = 'subscription-1'): UsageThreshold => ({
  id: `threshold-${subscriptionId}`,
  subscriptionId,
  metric: QuotaMetric.API_CALLS,
  warningPercent: 80,
  criticalPercent: 95,
  overagePercent: 100,
  enabled: true,
  costPerUnit: 0.25,
});

describe('evaluateOverages', () => {
  it('creates a priced notification for enabled usage above its limit', () => {
    const result = evaluateOverages(
      { 'subscription-1:ApiCalls': { current: 120, limit: 100 } },
      [makeThreshold()]
    );

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      subscriptionId: 'subscription-1',
      metric: QuotaMetric.API_CALLS,
      overageAmount: 20,
      overageCost: 5,
      isAcknowledged: false,
    });
  });

  it('skips disabled, missing, invalid, and non-overage readings', () => {
    const thresholds = [
      { ...makeThreshold('disabled'), enabled: false },
      makeThreshold('equal'),
      makeThreshold('invalid-current'),
      makeThreshold('invalid-limit'),
      makeThreshold('missing'),
    ];
    const result = evaluateOverages(
      {
        'disabled:ApiCalls': { current: 110, limit: 100 },
        'equal:ApiCalls': { current: 100, limit: 100 },
        'invalid-current:ApiCalls': { current: Number.NaN, limit: 100 },
        'invalid-limit:ApiCalls': { current: 110, limit: 0 },
      },
      thresholds
    );

    expect(result).toEqual([]);
  });
});

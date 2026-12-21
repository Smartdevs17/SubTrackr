import { computeBackoffMs, decideRetry, getRetryPolicy, normalizeFailureReason, DEFAULT_PAYMENT_RETRY_POLICIES } from '../index';
import { processPaymentRetryJob } from '../worker';

describe('payment_retry policy', () => {
  test('normalizes common failure reasons', () => {
    expect(normalizeFailureReason('Network timeout')).toBe('transient_network');
    expect(normalizeFailureReason('card_expired')).toBe('expired_card');
    expect(normalizeFailureReason('insufficient_funds')).toBe('insufficient_funds');
    expect(normalizeFailureReason('authentication_required')).toBe('auth_required');
    expect(normalizeFailureReason('do_not_honor')).toBe('hard_decline');
    expect(normalizeFailureReason('gateway 503 unavailable')).toBe('processor_unavailable');
    expect(normalizeFailureReason(undefined)).toBe('unknown');
  });

  test('hard declines are terminal', () => {
    const d = decideRetry({ attempt: 1, reason: 'hard_decline' });
    expect(d.retryable).toBe(false);
    expect(d.terminal).toBe(true);
    expect(d.nextDelayMs).toBeNull();
  });

  test('expired card is not retried', () => {
    const d = decideRetry({ attempt: 1, reason: 'expired_card' });
    expect(d.retryable).toBe(false);
    expect(d.terminal).toBe(true);
  });

  test('transient network uses bounded exponential jitter', () => {
    const policy = getRetryPolicy('transient_network');
    const d1 = computeBackoffMs(policy, 1, () => 0.5);
    const d2 = computeBackoffMs(policy, 2, () => 0.5);
    const d3 = computeBackoffMs(policy, 3, () => 0.5);
    expect(d1).toBe(30_000);
    expect(d2).toBe(60_000);
    expect(d3).toBe(120_000);
    const jitterLow = computeBackoffMs(policy, 2, () => 0);
    const jitterHigh = computeBackoffMs(policy, 2, () => 1);
    expect(jitterLow).toBeLessThan(d2);
    expect(jitterHigh).toBeGreaterThan(d2);
    expect(jitterHigh).toBeLessThanOrEqual(policy.maxDelayMs);
  });

  test('respects maxAttempts', () => {
    const d = decideRetry({ attempt: 5, reason: 'transient_network' });
    expect(d.terminal).toBe(true);
    expect(d.retryable).toBe(false);
  });

  test('override can tighten policy', () => {
    const d = decideRetry({ attempt: 1, reason: 'unknown' }, { unknown: { maxAttempts: 1, retryable: false } });
    expect(d.terminal).toBe(true);
  });

  test('default policies cover all reasons', () => {
    const reasons = Object.keys(DEFAULT_PAYMENT_RETRY_POLICIES);
    expect(reasons).toEqual(expect.arrayContaining([
      'transient_network', 'processor_unavailable', 'insufficient_funds',
      'card_declined', 'expired_card', 'auth_required', 'hard_decline', 'unknown',
    ]));
  });
});

describe('processPaymentRetryJob', () => {
  const baseJob = {
    id: 'job_1',
    subscriptionId: 'sub_1',
    invoiceId: 'inv_1',
    idempotencyKey: 'idem_1',
    attempt: 1,
    reason: 'network timeout',
    amountCents: 1200,
    currency: 'USD',
  };

  test('returns succeeded when charge ok', async () => {
    const schedule = jest.fn();
    const res = await processPaymentRetryJob(baseJob, {
      charge: async () => ({ ok: true, providerChargeId: 'ch_1' }),
      schedule,
      random: () => 0.5,
    });
    expect(res.status).toBe('succeeded');
    expect(schedule).not.toHaveBeenCalled();
  });

  test('schedules retry for transient failure', async () => {
    const schedule = jest.fn();
    const res = await processPaymentRetryJob(baseJob, {
      charge: async () => ({ ok: false, reason: 'network timeout' }),
      schedule,
      random: () => 0.5,
    });
    expect(res.status).toBe('scheduled');
    expect(res.nextDelayMs).toBeGreaterThan(0);
    expect(schedule).toHaveBeenCalledTimes(1);
    const [nextJob, delay] = schedule.mock.calls[0];
    expect(nextJob.attempt).toBe(2);
    expect(nextJob.idempotencyKey).toBe('idem_1');
    expect(delay).toBe(res.nextDelayMs);
  });

  test('terminal for hard decline', async () => {
    const schedule = jest.fn();
    const res = await processPaymentRetryJob({ ...baseJob, reason: 'card_expired' }, {
      charge: async () => ({ ok: false, reason: 'card_expired' }),
      schedule,
    });
    expect(res.status).toBe('terminal');
    expect(schedule).not.toHaveBeenCalled();
  });

  test('terminal when attempts exhausted', async () => {
    const schedule = jest.fn();
    const res = await processPaymentRetryJob({ ...baseJob, attempt: 5, reason: 'network timeout' }, {
      charge: async () => ({ ok: false, reason: 'network timeout' }),
      schedule,
      random: () => 0.5,
    });
    expect(res.status).toBe('terminal');
    expect(schedule).not.toHaveBeenCalled();
  });
});

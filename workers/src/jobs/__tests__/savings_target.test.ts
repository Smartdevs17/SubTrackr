import { createSavingsTargetJob } from '../savings_target';

const policy = {
  allowedAudiences: ['savings-api'],
  allowedOrigins: ['https://app.subtrackr.test'],
};

describe('savings_target job', () => {
  it('accepts valid payloads and persists', async () => {
    const persist = jest.fn();
    const metrics = { increment: jest.fn() };
    const logger = { info: jest.fn(), warn: jest.fn() };
    const job = createSavingsTargetJob({ policy, persist, metrics, logger });

    const result = await job({
      requestId: 'r1',
      headers: { origin: 'https://app.subtrackr.test' },
      body: {
        targetId: 't1',
        userId: 'u1',
        amountCents: 1000,
        currency: 'USD',
        claims: { audience: 'savings-api', origin: 'https://app.subtrackr.test' },
      },
    });

    expect(result).toEqual({ ok: true, requestId: 'r1' });
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({ targetId: 't1', amountCents: 1000 }));
    expect(metrics.increment).toHaveBeenCalledWith('savings_target.job_accepted_total', 1);
  });

  it('rejects bad audience/origin claims without persisting', async () => {
    const persist = jest.fn();
    const metrics = { increment: jest.fn() };
    const job = createSavingsTargetJob({ policy, persist, metrics, logger: { info: jest.fn(), warn: jest.fn() } });

    const result = await job({
      requestId: 'r2',
      headers: { origin: 'https://evil.test' },
      body: {
        targetId: 't1',
        userId: 'u1',
        amountCents: 1000,
        currency: 'USD',
        claims: { audience: 'savings-api', origin: 'https://evil.test' },
      },
    });

    expect(result.ok).toBe(false);
    expect(result.code).toBe('INVALID_ORIGIN');
    expect(persist).not.toHaveBeenCalled();
    expect(metrics.increment).toHaveBeenCalledWith('savings_target.job_rejected_total', 1, { reason: 'invalid_origin' });
  });
});

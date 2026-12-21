import {
  buildSubscriptionFingerprint,
  createDuplicateWarningLoader,
  detectDuplicateWarning,
} from '../duplicate_warning';

describe('duplicate warning request-scoped loader', () => {
  it('builds a stable normalized fingerprint key', () => {
    const a = buildSubscriptionFingerprint({
      userId: 'user-1',
      name: '  Netflix  Premium ',
      amount: 15.2,
      currency: 'usd',
      billingCycle: 'Monthly',
    });
    const b = buildSubscriptionFingerprint({
      userId: 'user-1',
      name: 'netflix premium',
      amount: 15.2,
      currency: 'USD',
      billingCycle: 'monthly',
    });

    expect(a.key).toBe('user-1|netflix premium|15.20|USD|monthly');
    expect(a.key).toBe(b.key);
  });

  it('detects exact and strong duplicates', () => {
    const fingerprint = {
      userId: 'user-1',
      name: 'Spotify',
      amount: 9.99,
      currency: 'USD',
      billingCycle: 'monthly',
    };

    expect(
      detectDuplicateWarning(fingerprint, {
        id: 'sub-1',
        userId: 'user-1',
        name: 'Spotify',
        amount: 9.99,
        currency: 'usd',
        billingCycle: 'monthly',
        status: 'active',
      })?.confidence,
    ).toBe('exact');

    expect(
      detectDuplicateWarning(fingerprint, {
        id: 'sub-2',
        userId: 'user-1',
        name: 'Spotify Premium',
        amount: 9.99,
        currency: 'USD',
        billingCycle: 'monthly',
        status: 'active',
      })?.confidence,
    ).toBe('strong');

    expect(
      detectDuplicateWarning(fingerprint, {
        id: 'sub-3',
        userId: 'user-1',
        name: 'Apple Music',
        amount: 9.99,
        currency: 'USD',
        billingCycle: 'monthly',
        status: 'active',
      }),
    ).toBeNull();
  });

  it('dedupes loads per fingerprint within a request scope', async () => {
    const source = {
      findCandidates: jest.fn().mockResolvedValue([
        {
          id: 'sub-1',
          userId: 'user-1',
          name: 'Netflix',
          amount: 15.99,
          currency: 'USD',
          billingCycle: 'monthly',
          status: 'active' as const,
        },
      ]),
    };
    const logger = { info: jest.fn(), warn: jest.fn() };
    const metrics = { increment: jest.fn() };
    const loader = createDuplicateWarningLoader(source, { logger, metrics });

    const input = {
      userId: 'user-1',
      name: 'Netflix',
      amount: 15.99,
      currency: 'USD',
      billingCycle: 'monthly',
    };

    const [first, second] = await Promise.all([loader.load(input), loader.load(input)]);

    expect(source.findCandidates).toHaveBeenCalledTimes(1);
    expect(first).toHaveLength(1);
    expect(second).toEqual(first);
    expect(loader.size()).toBe(1);
    expect(metrics.increment).toHaveBeenCalledWith('duplicate_warning.cache_miss_total', 1);
    expect(metrics.increment).toHaveBeenCalledWith('duplicate_warning.cache_hit_total', 1);
    expect(logger.warn).toHaveBeenCalledWith(
      'duplicate_warning.detected',
      expect.objectContaining({ count: 1 }),
    );
  });

  it('loads many fingerprints and keeps per-key caching', async () => {
    const source = {
      findCandidates: jest.fn().mockResolvedValue([]),
    };
    const loader = createDuplicateWarningLoader(source);

    const a = { userId: 'u1', name: 'A', amount: 1, currency: 'USD', billingCycle: 'monthly' };
    const b = { userId: 'u1', name: 'B', amount: 2, currency: 'USD', billingCycle: 'monthly' };

    await loader.loadMany([a, b, a]);
    expect(source.findCandidates).toHaveBeenCalledTimes(2);
    expect(loader.size()).toBe(2);
  });

  it('evicts failed loads so the same request can retry', async () => {
    const source = {
      findCandidates: jest
        .fn()
        .mockRejectedValueOnce(new Error('temporary'))
        .mockResolvedValueOnce([]),
    };
    const logger = { info: jest.fn(), warn: jest.fn() };
    const metrics = { increment: jest.fn() };
    const loader = createDuplicateWarningLoader(source, { logger, metrics });

    const input = { userId: 'u1', name: 'A', amount: 1, currency: 'USD', billingCycle: 'monthly' };

    await expect(loader.load(input)).rejects.toThrow('temporary');
    await expect(loader.load(input)).resolves.toEqual([]);
    expect(source.findCandidates).toHaveBeenCalledTimes(2);
    expect(metrics.increment).toHaveBeenCalledWith('duplicate_warning.load_error_total', 1);
  });
});

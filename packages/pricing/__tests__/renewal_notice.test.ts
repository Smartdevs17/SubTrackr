import {
  createRenewalPriceNoticeDebouncer,
  DEFAULT_RENEWAL_PRICE_NOTICE_POLICY,
  formatAmountDeltaMinor,
  planRenewalPriceNotice,
  PricingRenewalNoticeError,
  type RenewalPriceChange,
} from '../renewal_notice';

const NOW = Date.parse('2026-12-01T12:00:00.000Z');

function change(overrides: Partial<RenewalPriceChange> = {}): RenewalPriceChange {
  return {
    subscriptionId: 'sub-1',
    currency: 'usd',
    previousAmountMinor: 1_999,
    nextAmountMinor: 2_499,
    // 30 days after NOW — safely clears the default 1-day and 7-day lead-time policies
    effectiveAt: '2027-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('pricing renewal notice adapter', () => {
  it('plans a coalescable price-change notice', () => {
    const plan = planRenewalPriceNotice(change(), { now: NOW });
    expect(plan.requiresNotice).toBe(true);
    expect(plan.amountDeltaMinor).toBe(500);
    expect(plan.amountDeltaLabel).toBe('+5.00 USD');
    expect(plan.key).toBe('renewal-notice:sub-1:price_change:2027-01-01');
    expect(plan.input.payloadRevision).toBe('USD:1999:2499:2027-01-01T00:00:00.000Z');
    expect(plan.input.kind).toBe('price_change');
  });

  it('skips no-op price changes while keeping the contract', () => {
    const plan = planRenewalPriceNotice(change({ nextAmountMinor: 1_999 }), { now: NOW });
    expect(plan.requiresNotice).toBe(false);
    expect(plan.amountDeltaLabel).toBe('0.00 USD');
    expect(plan.key).toContain('price_change');
  });

  it('formats locale-free deltas', () => {
    expect(formatAmountDeltaMinor(2_499, 1_999, 'eur')).toBe('-5.00 EUR');
    expect(formatAmountDeltaMinor(0, 1, 'jpy')).toBe('+0.01 JPY');
    expect(formatAmountDeltaMinor(5, 5, 'usd')).toBe('0.00 USD');
  });

  it('validates price changes with typed errors', () => {
    const expectations: ReadonlyArray<[RenewalPriceChange, string]> = [
      [change({ subscriptionId: '' }), 'INVALID_INPUT'],
      [change({ currency: 'dollars' }), 'INVALID_PRICE_CHANGE'],
      [change({ previousAmountMinor: -1 }), 'INVALID_PRICE_CHANGE'],
      [change({ nextAmountMinor: 1.5 }), 'INVALID_PRICE_CHANGE'],
      [change({ effectiveAt: 'next tuesday' }), 'INVALID_INPUT'],
      [change({ userId: '' }), 'INVALID_INPUT'],
    ];
    for (const [payload, code] of expectations) {
      expect(() => planRenewalPriceNotice(payload, { now: NOW })).toThrow(PricingRenewalNoticeError);
      try {
        planRenewalPriceNotice(payload, { now: NOW });
      } catch (error) {
        expect((error as PricingRenewalNoticeError).code).toBe(code);
      }
    }
    expect(() => planRenewalPriceNotice(null as never, { now: NOW })).toThrow(
      PricingRenewalNoticeError
    );
  });

  it('enforces the pricing lead-time policy', () => {
    // With NOW = 2026-12-01 and effectiveAt = 2027-01-01, lead-time is ~31 days.
    // A 7-day policy should still pass; a policy requiring 45 days should fail.
    const strictPolicy = { ...DEFAULT_RENEWAL_PRICE_NOTICE_POLICY, minLeadTimeMs: 45 * 24 * 60 * 60 * 1000 };
    expect(() => planRenewalPriceNotice(change(), { now: NOW })).not.toThrow();
    expect(() => planRenewalPriceNotice(change(), { now: NOW, policy: strictPolicy })).toThrow(
      'at least 3888000000ms of lead time'
    );
  });

  it('routes pricing notices through the shared coalescing engine', async () => {
    const writes: unknown[][] = [];
    const debouncer = createRenewalPriceNoticeDebouncer({
      writer: {
        write: async (batch: readonly unknown[]) => {
          writes.push([...batch]);
          return { written: batch.length };
        },
      },
      config: { windowMs: 0 },
    });

    const queued = debouncer.enqueuePriceChange(change(), 0);
    expect(queued.queued).toBe(true);
    const duplicate = debouncer.enqueuePriceChange(change(), 0);
    expect(duplicate).toEqual({ queued: false, coalesced: true, pending: 1 });
    const skipped = debouncer.enqueuePriceChange(change({ nextAmountMinor: 1_999 }), 0);
    expect(skipped).toEqual({ queued: false, coalesced: false, pending: 1 });

    const flushed = await debouncer.flush(1);
    expect(flushed).toEqual({ written: 1, batches: 1, deferred: 0, failed: 0 });
    expect(writes).toHaveLength(1);
    expect(debouncer.pendingCount()).toBe(0);
  });
});

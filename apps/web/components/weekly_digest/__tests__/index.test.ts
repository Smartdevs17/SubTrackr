import { buildWeeklyDigest } from '../../../../packages/subscriptions/weekly_digest';
import {
  createInitialWeeklyDigestState,
  formatDigestAmount,
  formatWeekRange,
  reduceWeeklyDigestState,
  visibleCurrencyTotals,
  visibleDigestEntries,
} from '../index';

const NOW = Date.parse('2026-12-17T00:00:00.000Z');

describe('weekly digest web view model', () => {
  it('reduces the load lifecycle and keeps state immutable', () => {
    const initial = createInitialWeeklyDigestState();
    const loading = reduceWeeklyDigestState(initial, { type: 'load' });
    const digest = buildWeeklyDigest(
      [{ id: 'a', name: 'A', renewalAt: '2026-12-15T00:00:00.000Z', amount: 4, currency: 'USD' }],
      { now: () => NOW },
    );
    const ready = reduceWeeklyDigestState(loading, { type: 'success', digest });
    const failed = reduceWeeklyDigestState(ready, { type: 'failure', error: 'boom' });

    expect(initial.status).toBe('idle');
    expect(ready.status).toBe('ready');
    expect(failed.status).toBe('error');
    expect(failed.error).toBe('boom');
    expect(failed.digest).toBe(digest);
    expect(ready).not.toBe(loading);
    expect(reduceWeeklyDigestState(failed, { type: 'clear' })).toEqual(initial);
  });

  it('filters entries and totals by currency', () => {
    const digest = buildWeeklyDigest(
      [
        { id: 'a', name: 'A', renewalAt: '2026-12-15T00:00:00.000Z', amount: 4, currency: 'USD' },
        { id: 'b', name: 'B', renewalAt: '2026-12-16T00:00:00.000Z', amount: 2, currency: 'EUR' },
      ],
      { now: () => NOW },
    );
    const ready = reduceWeeklyDigestState(createInitialWeeklyDigestState(), {
      type: 'success',
      digest,
    });

    expect(visibleDigestEntries(ready)).toHaveLength(2);
    const filtered = reduceWeeklyDigestState(ready, { type: 'select-currency', currency: 'EUR' });
    expect(visibleDigestEntries(filtered).map((e) => e.id)).toEqual(['b']);
    expect(visibleCurrencyTotals(filtered)).toEqual([{ currency: 'EUR', amount: 2, count: 1 }]);
  });

  it('formats amounts and week ranges deterministically', () => {
    expect(formatDigestAmount(12.5, 'usd')).toBe('USD 12.50');
    expect(formatDigestAmount(-3, 'EUR')).toBe('-EUR 3.00');
    expect(formatWeekRange({
      weekStart: '2026-12-14T00:00:00.000Z',
      weekEndExclusive: '2026-12-21T00:00:00.000Z',
      generatedAt: '2026-12-17T00:00:00.000Z',
    })).toBe('2026-12-14 – 2026-12-20');
  });
});

import {
  buildWeeklyDigest,
  WeeklyDigestError,
  weekWindow,
  weeklyDigestId,
} from '../weekly_digest';

const NOW = Date.parse('2026-12-17T13:45:00.000Z'); // Wednesday
const clock = { now: () => new Date(NOW) };

describe('weekly digest builder', () => {
  it('computes a Monday-to-Monday UTC window', () => {
    expect(weekWindow(NOW)).toEqual({
      weekStart: '2026-12-14T00:00:00.000Z',
      weekEndExclusive: '2026-12-21T00:00:00.000Z',
      generatedAt: '2026-12-17T13:45:00.000Z',
    });
    expect(weeklyDigestId({ weekStart: '2026-12-14T00:00:00.000Z' })).toBe('digest_2026-12-14');
  });

  it('builds sorted entries with per-currency totals', () => {
    const logger = { info: jest.fn(), warn: jest.fn() };
    const metrics = { increment: jest.fn() };
    const digest = buildWeeklyDigest(
      [
        { id: 'b', name: 'Beta', renewalAt: '2026-12-16T10:00:00.000Z', amount: 12.5, currency: 'usd' },
        { id: 'a', name: 'Alpha', renewalAt: '2026-12-15T10:00:00.000Z', amount: 5, currency: 'USD' },
        { id: 'c', name: 'Gamma', renewalAt: '2026-12-18T10:00:00.000Z', amount: 3, currency: 'EUR' },
      ],
      { now: clock.now, logger, metrics },
    );

    expect(digest.included).toBe(3);
    expect(digest.skipped).toBe(0);
    expect(digest.entries.map((e) => e.id)).toEqual(['a', 'b', 'c']);
    expect(digest.entries[0].day).toBe('2026-12-15');
    expect(digest.totals).toEqual([
      { currency: 'EUR', amount: 3, count: 1 },
      { currency: 'USD', amount: 17.5, count: 2 },
    ]);
    expect(logger.info).toHaveBeenCalledWith('weekly_digest.generated', expect.objectContaining({ included: 3 }));
    expect(metrics.increment).toHaveBeenCalledWith('weekly_digest.entries_total', 3);
  });

  it('skips cancelled, out-of-window and malformed subscriptions without dropping valid rows', () => {
    const logger = { info: jest.fn(), warn: jest.fn() };
    const digest = buildWeeklyDigest(
      [
        { id: 'keep', name: 'Keep', renewalAt: '2026-12-15T00:00:00.000Z', amount: 9 },
        { id: 'cancelled', name: 'Gone', renewalAt: '2026-12-15T00:00:00.000Z', status: 'cancelled' },
        { id: 'late', name: 'Late', renewalAt: '2026-12-22T00:00:00.000Z' },
        { id: 'bad', name: 'Bad', renewalAt: 'not-a-date' },
        { id: '', name: 'No id', renewalAt: '2026-12-15T00:00:00.000Z' },
      ],
      { now: clock.now, logger },
    );

    expect(digest.entries.map((e) => e.id)).toEqual(['keep']);
    expect(digest.skipped).toBe(4);
    expect(logger.warn).toHaveBeenCalledWith('weekly_digest.entry_skipped', expect.objectContaining({ reason: expect.any(String) }));
  });

  it('rejects invalid top-level input', () => {
    expect(() => buildWeeklyDigest(null as unknown as [], { now: clock.now })).toThrow(WeeklyDigestError);
    expect(() => weekWindow('bogus')).toThrow('reference must be a valid date');
  });
});

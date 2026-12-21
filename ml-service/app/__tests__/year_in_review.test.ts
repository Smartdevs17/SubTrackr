import { buildYearInReview, YearInReviewError } from '../year_in_review';

describe('buildYearInReview', () => {
  it('aggregates only the requested UTC year and keeps currencies separate', () => {
    const report = buildYearInReview({
      userId: ' user-1 ',
      year: 2026,
      subscriptions: [
        { id: 'music', name: 'Music' },
        { id: 'video', name: 'Video' },
      ],
      charges: [
        {
          subscriptionId: 'music',
          amountCents: 500,
          currency: 'usd',
          chargedAt: '2026-01-01T00:30:00+02:00',
        },
        {
          subscriptionId: 'music',
          amountCents: 999,
          currency: 'usd',
          chargedAt: '2026-01-02T00:30:00+02:00',
        },
        {
          subscriptionId: 'music',
          amountCents: 1_000,
          currency: 'USD',
          chargedAt: '2026-12-31T23:59:59Z',
        },
        {
          subscriptionId: 'video',
          amountCents: 1_500,
          currency: 'EUR',
          chargedAt: '2026-06-15T12:00:00Z',
        },
        {
          subscriptionId: 'video',
          amountCents: 500,
          currency: 'EUR',
          chargedAt: '2027-01-01T00:00:00Z',
        },
      ],
    });

    expect(report).toEqual({
      userId: 'user-1',
      year: 2026,
      chargeCount: 3,
      subscriptionCount: 2,
      currencies: [
        {
          currency: 'EUR',
          totalSpendCents: 1_500,
          chargeCount: 1,
          monthlySpendCents: [0, 0, 0, 0, 0, 1_500, 0, 0, 0, 0, 0, 0],
          topSubscriptions: [
            { subscriptionId: 'video', name: 'Video', spendCents: 1_500, chargeCount: 1 },
          ],
        },
        {
          currency: 'USD',
          totalSpendCents: 1_999,
          chargeCount: 2,
          monthlySpendCents: [999, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1_000],
          topSubscriptions: [
            { subscriptionId: 'music', name: 'Music', spendCents: 1_999, chargeCount: 2 },
          ],
        },
      ],
    });
  });

  it('returns an empty report when the user has no charges for that year', () => {
    expect(
      buildYearInReview({
        userId: 'user-1',
        year: 2026,
        subscriptions: [],
        charges: [],
      })
    ).toEqual({
      userId: 'user-1',
      year: 2026,
      chargeCount: 0,
      subscriptionCount: 0,
      currencies: [],
    });
  });

  it('rejects invalid years, malformed charges, and unknown subscriptions', () => {
    const input = {
      userId: 'user-1',
      year: 2026,
      subscriptions: [{ id: 'music', name: 'Music' }],
      charges: [
        {
          subscriptionId: 'music',
          amountCents: 10,
          currency: 'USD',
          chargedAt: '2026-01-01T00:00:00Z',
        },
      ],
    };

    expect(() => buildYearInReview({ ...input, year: 0 })).toThrow(YearInReviewError);
    expect(() =>
      buildYearInReview({
        ...input,
        charges: [{ ...input.charges[0], amountCents: 0 }],
      })
    ).toThrow(/positive safe integer/);
    expect(() =>
      buildYearInReview({
        ...input,
        charges: [{ ...input.charges[0], subscriptionId: 'missing' }],
      })
    ).toThrow(/unknown subscription/);
    expect(() =>
      buildYearInReview({
        ...input,
        charges: [{ ...input.charges[0], chargedAt: '2026-05-01' }],
      })
    ).toThrow(/ISO-8601 date with a timezone/);
    expect(() =>
      buildYearInReview({
        ...input,
        charges: [{ ...input.charges[0], chargedAt: '2026-02-30T00:00:00Z' }],
      })
    ).toThrow(/valid ISO-8601 date/);
  });
});

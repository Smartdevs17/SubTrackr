import {
  ANNUAL_ANCHOR_SCHEMA_VERSION,
  AnnualAnchorError,
  createAnnualAnchorClock,
  formatAnnualAnchor,
  isAnnualAnchorDue,
  nextAnnualAnchorDate,
  resolveAnnualAnchor,
  type AnnualAnchorLogEntry,
  type AnnualAnchorMetric,
  type AnnualAnchorTrace,
} from '../index';

const at = '2026-06-15T12:00:00.000Z';
const clock = () => createAnnualAnchorClock(() => new Date(at));

describe('annual anchor clock', () => {
  it('exposes one clock with date, ISO and year views', () => {
    const fixed = clock();
    expect(fixed.now().toISOString()).toBe(at);
    expect(fixed.toISOString()).toBe(at);
    expect(fixed.year()).toBe(2026);
  });

  it('rejects an invalid clock source', () => {
    const broken = createAnnualAnchorClock(() => 'not-a-date');
    expect(() => broken.now()).toThrow(
      new AnnualAnchorError('INVALID_CLOCK', 'annual anchor clock returned an invalid date')
    );
  });
});

describe('annual anchor resolution', () => {
  it('resolves this year’s upcoming anchor and reports telemetry once', () => {
    const logs: AnnualAnchorLogEntry[] = [];
    const metrics: AnnualAnchorMetric[] = [];
    const traces: AnnualAnchorTrace[] = [];
    const result = resolveAnnualAnchor(
      { subscriptionId: 'sub-1', anchorMonth: 12, anchorDay: 1 },
      clock(),
      {
        log: (entry) => logs.push(entry),
        metric: (entry) => metrics.push(entry),
        trace: (entry) => traces.push(entry),
      }
    );

    expect(result).toEqual({
      subscriptionId: 'sub-1',
      anchorYear: 2026,
      anchorDate: '2026-12-01',
      asOf: at,
      daysUntil: 169,
      due: false,
      schemaVersion: ANNUAL_ANCHOR_SCHEMA_VERSION,
    });
    expect(logs).toEqual([
      {
        level: 'info',
        event: 'annual_anchor.resolved',
        subscriptionId: 'sub-1',
        details: { anchorDate: '2026-12-01', daysUntil: 169 },
      },
    ]);
    expect(metrics).toEqual([
      {
        name: 'annual_anchor.resolutions',
        value: 1,
        tags: { subscriptionId: 'sub-1', due: 'false' },
      },
    ]);
    expect(traces[0]).toMatchObject({
      event: 'annual_anchor.resolved',
      at,
      anchorDate: '2026-12-01',
    });
  });

  it('marks an anchor inside the due window', () => {
    const result = resolveAnnualAnchor(
      { subscriptionId: 'sub-1', anchorMonth: 12, anchorDay: 1, asOf: '2026-11-30T12:00:00.000Z' },
      clock()
    );
    expect(result).toMatchObject({ daysUntil: 1, due: true });
    expect(
      isAnnualAnchorDue({
        subscriptionId: 'sub-1',
        anchorMonth: 12,
        anchorDay: 1,
        asOf: '2026-11-30T12:00:00.000Z',
      })
    ).toBe(true);
  });

  it('rolls a passed anchor into the next year', () => {
    expect(
      resolveAnnualAnchor(
        {
          subscriptionId: 'sub-1',
          anchorMonth: 1,
          anchorDay: 15,
          asOf: '2026-12-15T00:00:00.000Z',
        },
        clock()
      )
    ).toMatchObject({ anchorYear: 2027, anchorDate: '2027-01-15' });
  });

  it('skips non-leap years for a February 29 anchor', () => {
    expect(nextAnnualAnchorDate(2, 29, 0, 2026)).toEqual({ year: 2028, date: '2028-02-29' });
    expect(
      resolveAnnualAnchor({ subscriptionId: 'sub-1', anchorMonth: 2, anchorDay: 29 }, clock())
        .anchorDate
    ).toBe('2028-02-29');
  });

  it('does not read the clock when an explicit asOf is supplied', () => {
    const source = jest.fn(() => {
      throw new Error('clock must not be read');
    });
    const result = resolveAnnualAnchor(
      { subscriptionId: 'sub-1', anchorMonth: 1, anchorDay: 1, asOf: '2026-01-01T00:00:00.000Z' },
      createAnnualAnchorClock(source)
    );
    expect(result.anchorDate).toBe('2026-01-01');
    expect(source).not.toHaveBeenCalled();
  });

  it('rejects invalid input with typed errors and rejection telemetry', () => {
    const metrics: AnnualAnchorMetric[] = [];
    const observability = { metric: (entry: AnnualAnchorMetric) => metrics.push(entry) };
    expect(() =>
      resolveAnnualAnchor(
        { subscriptionId: '', anchorMonth: 1, anchorDay: 1 },
        clock(),
        observability
      )
    ).toThrow(new AnnualAnchorError('INVALID_INPUT', 'subscriptionId must be a non-empty string'));
    expect(() =>
      resolveAnnualAnchor(
        { subscriptionId: 's', anchorMonth: 13, anchorDay: 1 },
        clock(),
        observability
      )
    ).toThrow(
      new AnnualAnchorError('INVALID_MONTH', 'anchorMonth must be an integer from 1 to 12')
    );
    expect(() =>
      resolveAnnualAnchor(
        { subscriptionId: 's', anchorMonth: 1, anchorDay: 0 },
        clock(),
        observability
      )
    ).toThrow(new AnnualAnchorError('INVALID_DAY', 'anchorDay must be an integer from 1 to 31'));
    expect(() =>
      resolveAnnualAnchor(
        { subscriptionId: 's', anchorMonth: 1, anchorDay: 1, dueWindowDays: -1 },
        clock(),
        observability
      )
    ).toThrow(new AnnualAnchorError('INVALID_WINDOW', 'dueWindowDays must be 0-365'));
    expect(() =>
      resolveAnnualAnchor(
        { subscriptionId: 's', anchorMonth: 1, anchorDay: 1, asOf: 'bad' },
        clock(),
        observability
      )
    ).toThrow(new AnnualAnchorError('INVALID_AS_OF', 'asOf must be an ISO-8601 date'));
    expect(metrics).toHaveLength(5);
    expect(metrics[0]?.name).toBe('annual_anchor.rejections');
  });

  it('formats the anchor date in UTC', () => {
    expect(formatAnnualAnchor('2026-12-01')).toBe('December 1, 2026');
  });
});

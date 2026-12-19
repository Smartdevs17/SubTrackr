import {
  buildSubscriptionFeed,
  escapeICalText,
  foldICalLine,
  formatICalDate,
  ICalFeedWorker,
  InMemoryFeedStore,
  validateICalFeed,
  type FeedDefinition,
  type ICalFeedEvent,
  type SubscriptionRenewal,
} from '../index';

const NOW = new Date('2026-01-02T03:04:05.000Z');

const subscriptions: SubscriptionRenewal[] = [
  {
    id: 'sub-1',
    name: 'Team; Pro, plan',
    renewsAt: '2026-01-05T00:00:00.000Z',
    amount: 12.5,
    currency: 'USD',
    billingCycle: 'monthly',
  },
  {
    id: 'sub-2',
    name: 'Archived',
    renewsAt: '2026-02-05T00:00:00.000Z',
    status: 'cancelled',
  },
];

describe('iCal feed builder', () => {
  it('builds a valid, deterministic RFC 5545 feed', () => {
    const first = buildSubscriptionFeed(subscriptions, { now: NOW, alarmMinutesBefore: 15 });
    const second = buildSubscriptionFeed(subscriptions, { now: NOW, alarmMinutesBefore: 15 });

    expect(first.ical).toBe(second.ical);
    expect(first.etag).toBe(second.etag);
    expect(first.etag).toMatch(/^[a-f0-9]{64}$/);
    expect(first.eventCount).toBe(1);
    expect(first.ical).toContain('BEGIN:VCALENDAR\r\nVERSION:2.0');
    expect(first.ical).toContain('SUMMARY:Team\\; Pro\\, plan renewal');
    expect(first.ical).toContain('DTSTART:20260105T000000Z');
    expect(first.ical).toContain('TRIGGER:-PT15M');
    expect(first.ical).not.toContain('Archived');
    expect(validateICalFeed(first.ical)).toEqual({ valid: true, errors: [] });
  });

  it('escapes text, folds long lines and formats UTC timestamps', () => {
    expect(escapeICalText('a\\b;c,d\ne')).toBe('a\\\\b\\;c\\,d\\ne');
    expect(formatICalDate(NOW)).toBe('20260102T030405Z');
    const folded = foldICalLine(`SUMMARY:${'é'.repeat(60)}`, 24);
    const lines = folded.split('\r\n');
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.slice(1).every((line) => line.startsWith(' '))).toBe(true);
    expect(lines.every((line) => Buffer.byteLength(line, 'utf8') <= 24)).toBe(true);
  });

  it('rejects invalid dates and options', () => {
    expect(() =>
      buildSubscriptionFeed([{ id: 'x', name: 'X', renewsAt: 'not-a-date' }], { now: NOW })
    ).toThrow(expect.objectContaining({ code: 'INVALID_DATE' }));
    expect(() =>
      buildSubscriptionFeed(subscriptions, { now: NOW, eventDurationMinutes: 0 })
    ).toThrow(expect.objectContaining({ code: 'INVALID_OPTIONS' }));
    expect(validateICalFeed('BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n').valid).toBe(
      false
    );
  });
});

describe('iCal feed worker', () => {
  const feeds: FeedDefinition[] = [
    { id: 'primary', calendarName: 'Primary renewals', subscriptionIds: ['sub-1'] },
    { id: 'broken', calendarName: 'Broken' },
  ];

  function setup() {
    const store = new InMemoryFeedStore();
    let current = subscriptions.map((subscription) => ({ ...subscription }));
    const source = {
      list: jest.fn(async (feed: FeedDefinition) => {
        if (feed.id === 'broken') {
          throw new Error('upstream unavailable');
        }
        return current;
      }),
    };
    const events: ICalFeedEvent[] = [];
    const worker = new ICalFeedWorker({
      source,
      store,
      feeds,
      now: () => NOW.getTime(),
      onEvent: (event) => events.push(event),
    });
    return {
      store,
      source,
      events,
      worker,
      setSubscriptions(next: SubscriptionRenewal[]) {
        current = next;
      },
    };
  }

  it('publishes snapshots, skips unchanged feeds and reports failures', async () => {
    const { store, events, worker } = setup();

    const first = await worker.tick();
    expect(first.published).toBe(1);
    expect(first.unchanged).toBe(0);
    expect(first.failures).toEqual([
      { feedId: 'broken', code: 'SOURCE_FAILED', message: 'upstream unavailable' },
    ]);
    expect(store.snapshot('primary')?.eventCount).toBe(1);
    expect(validateICalFeed(store.snapshot('primary')?.ical ?? '')).toEqual({
      valid: true,
      errors: [],
    });

    const second = await worker.tick();
    expect(second.published).toBe(0);
    expect(second.unchanged).toBe(1);
    expect(events.map((event) => event.type)).toContain('unchanged');
    expect(worker.getMetrics()).toMatchObject({ ticks: 2, built: 2, published: 1, failed: 2 });

    worker.resetMetrics();
    expect(worker.getMetrics().ticks).toBe(0);
  });

  it('republishes when the feed content changes and stops cleanly', async () => {
    const { store, worker, setSubscriptions } = setup();
    await worker.tick();
    setSubscriptions([
      {
        ...subscriptions[0],
        renewsAt: '2026-03-05T00:00:00.000Z',
      },
    ]);
    const result = await worker.tick();
    expect(result.published).toBe(1);
    expect(store.snapshot('primary')?.ical).toContain('DTSTART:20260305T000000Z');

    const stopSpy = jest.spyOn(global, 'clearInterval');
    worker.start();
    worker.stop();
    expect(stopSpy).toHaveBeenCalled();
    stopSpy.mockRestore();
  });
});

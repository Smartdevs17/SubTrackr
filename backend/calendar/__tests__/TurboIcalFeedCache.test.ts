import { parseICalFeed } from '../../../mobile/src/features/iCal_feed';
import { TurboIcalFeedCache } from '../domain/TurboIcalFeedCache';

describe('TurboIcalFeedCache', () => {
  it('returns a cache hit until the TTL expires', () => {
    let now = 1_000;
    const cache = new TurboIcalFeedCache(100, () => now);
    let creates = 0;

    const first = cache.getOrCreate('connection-1', () => {
      creates += 1;
      return 'first';
    });
    const hit = cache.getOrCreate('connection-1', () => {
      creates += 1;
      return 'second';
    });

    now = 1_101;
    const expired = cache.getOrCreate('connection-1', () => {
      creates += 1;
      return 'refreshed';
    });

    expect(first).toEqual({ value: 'first', hit: false });
    expect(hit).toEqual({ value: 'first', hit: true });
    expect(expired).toEqual({ value: 'refreshed', hit: false });
    expect(creates).toBe(2);
  });

  it('invalidates a connection feed', () => {
    const cache = new TurboIcalFeedCache();
    cache.getOrCreate('connection-1', () => 'feed');
    cache.invalidate('connection-1');
    expect(cache.size()).toBe(0);
  });

  it('rejects a non-positive TTL', () => {
    expect(() => new TurboIcalFeedCache(0)).toThrow('TTL must be positive');
  });
});

describe('iCal mobile feed parser', () => {
  it('unfolds continuation lines and parses VEVENT properties', () => {
    const events = parseICalFeed(
      [
        'BEGIN:VCALENDAR',
        'BEGIN:VEVENT',
        'UID:renewal-1',
        'SUMMARY:Cloud ',
        ' Storage',
        'DTSTART:20270101T120000Z',
        'DTEND:20270101T130000Z',
        'DESCRIPTION:Renews ',
        ' monthly',
        'END:VEVENT',
        'END:VCALENDAR',
      ].join('\r\n'),
    );

    expect(events).toEqual([
      {
        uid: 'renewal-1',
        summary: 'Cloud Storage',
        start: '20270101T120000Z',
        end: '20270101T130000Z',
        description: 'Renews monthly',
      },
    ]);
  });
});

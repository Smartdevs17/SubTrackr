import {
  AbuseIntakeError,
  createAbuseIntakeService,
  DEFAULT_ABUSE_INTAKE_POLICY,
  InMemoryAbuseStore,
  type AbuseIntakeEvent,
} from '../index';

const NOW = 1_700_000_000_000;

function makeService(opts?: { maxOpenReportsBeforeBlock?: number }) {
  const store = new InMemoryAbuseStore();
  const events: AbuseIntakeEvent[] = [];
  const service = createAbuseIntakeService({
    store,
    now: () => NOW,
    policy: opts
      ? { ...DEFAULT_ABUSE_INTAKE_POLICY, maxOpenReportsBeforeBlock: opts.maxOpenReportsBeforeBlock ?? 3 }
      : undefined,
    onEvent: (e) => events.push(e),
  });
  return { store, events, service };
}

describe('iCal feed abuse-report intake', () => {
  it('accepts a valid report and stores it', () => {
    const { service } = makeService();
    const report = service.report({
      id: 'r1',
      feedId: 'feed-1',
      reporterId: 'user-a',
      category: 'spam',
      details: 'Sending me unwanted renewals',
    });
    expect(report.status).toBe('open');
    expect(report.feedId).toBe('feed-1');
    expect(service.listByFeed('feed-1')).toHaveLength(1);
  });

  it('auto-blocks a feed when the threshold is crossed', () => {
    const { service } = makeService({ maxOpenReportsBeforeBlock: 2 });
    service.report({ id: 'r1', feedId: 'feed-2', reporterId: 'user-b', category: 'spam' });
    expect(service.isFeedBlocked('feed-2')).toBe(false);
    service.report({ id: 'r2', feedId: 'feed-2', reporterId: 'user-b', category: 'phishing' });
    expect(service.isFeedBlocked('feed-2')).toBe(true);
  });

  it('rejects duplicate reports for the same id', () => {
    const { service } = makeService();
    service.report({ id: 'dup', feedId: 'feed-3', reporterId: 'user-c', category: 'spam' });
    expect(() =>
      service.report({ id: 'dup', feedId: 'feed-3', reporterId: 'user-c', category: 'spam' })
    ).toThrow(AbuseIntakeError);
  });

  it('rejects an unsupported category', () => {
    const { service } = makeService();
    expect(() =>
      service.report({ id: 'r3', feedId: 'feed-4', reporterId: 'user-d', category: 'violence' as any })
    ).toThrow(/not allowed/);
  });

  it('rejects details that exceed the max length', () => {
    const { service } = makeService();
    expect(() =>
      service.report({
        id: 'r4',
        feedId: 'feed-5',
        reporterId: 'user-e',
        category: 'other',
        details: 'x'.repeat(1001),
      })
    ).toThrow(/exceed/);
  });

  it('marks a report as actioned after review', () => {
    const { service } = makeService();
    service.report({ id: 'r5', feedId: 'feed-6', reporterId: 'user-f', category: 'malware' });
    const updated = service.review('r5', 'actioned');
    expect(updated.status).toBe('actioned');
    expect(updated.reviewedAt).toBe(NOW);
  });

  it('dismisses a report', () => {
    const { service } = makeService();
    service.report({ id: 'r6', feedId: 'feed-7', reporterId: 'user-g', category: 'other' });
    const dismissed = service.review('r6', 'dismissed');
    expect(dismissed.status).toBe('dismissed');
  });

  it('throws when reviewing a non-existent report', () => {
    const { service } = makeService();
    expect(() => service.review('missing', 'actioned')).toThrow(/not found/);
  });

  it('emits the correct event sequence when a feed gets blocked', () => {
    const { service, events } = makeService({ maxOpenReportsBeforeBlock: 1 });
    service.report({ id: 'r7', feedId: 'feed-8', reporterId: 'user-h', category: 'spam' });
    expect(events.map((e) => e.type)).toEqual(['reported', 'blocked']);
  });

  it('tracks metrics and allows reset', () => {
    const { service } = makeService();
    service.report({ id: 'm1', feedId: 'feed-9', reporterId: 'user-i', category: 'spam' });
    service.review('m1', 'actioned');
    expect(service.getMetrics()).toMatchObject({ reported: 1, reviewed: 1 });
    service.resetMetrics();
    expect(service.getMetrics()).toEqual({ reported: 0, blocked: 0, reviewed: 0, dismissed: 0 });
  });

  it('AbuseIntakeError carries the right code', () => {
    const error = new AbuseIntakeError('FEED_BLOCKED', 'blocked');
    expect(error.code).toBe('FEED_BLOCKED');
    expect(error.name).toBe('AbuseIntakeError');
  });
});

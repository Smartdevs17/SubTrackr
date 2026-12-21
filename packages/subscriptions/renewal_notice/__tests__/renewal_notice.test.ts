import {
  DEFAULT_RENEWAL_NOTICE_CACHE_CONFIG,
  normalizeRenewalNoticeRecord,
  RenewalNoticeCache,
  RenewalNoticeCacheError,
  renewalNoticeCacheKey,
  type RenewalNoticeRecord,
  type RenewalNoticeSource,
} from '../index';

const BASE_NOW = 1_750_000_000_000;

function makeRecord(overrides: Partial<RenewalNoticeRecord> = {}): RenewalNoticeRecord {
  return {
    subscriptionId: 'sub-1',
    userId: 'user-1',
    kind: 'upcoming',
    renewalDate: '2026-06-15T10:00:00.000Z',
    templateId: 'tpl-renewal-upcoming',
    subject: 'Your subscription renews soon',
    body: 'Your plan renews for 15.99 USD on 2026-06-15.',
    amountMinor: 1599,
    currency: 'usd',
    revision: 1,
    updatedAt: '2026-06-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeSource(
  pages: readonly (readonly RenewalNoticeRecord[])[],
  extra?: Partial<RenewalNoticeSource>
): RenewalNoticeSource & { batchCalls: number; loadOneCalls: number } {
  const byKey = new Map<string, RenewalNoticeRecord>();
  for (const page of pages) {
    for (const item of page) {
      try {
        const key = renewalNoticeCacheKey(item.subscriptionId, item.kind, item.renewalDate);
        byKey.set(key, item);
      } catch {
        // intentionally allow malformed records in test pages
      }
    }
  }

  const source = {
    batchCalls: 0,
    loadOneCalls: 0,
    async loadBootBatch(cursor: string | undefined, _limit: number) {
      source.batchCalls += 1;
      const index = cursor === undefined ? 0 : Number(cursor);
      const items = pages[index] ?? [];
      const nextCursor = index + 1 < pages.length ? String(index + 1) : undefined;
      return { items, nextCursor };
    },
    async loadOne(subscriptionId: string, kind: RenewalNoticeRecord['kind'], renewalDate: string) {
      source.loadOneCalls += 1;
      const key = renewalNoticeCacheKey(subscriptionId, kind, renewalDate);
      return byKey.get(key);
    },
    ...extra,
  };

  return source;
}

describe('RenewalNoticeCache', () => {
  it('computes deterministic UTC-day bucketed cache keys', () => {
    const k1 = renewalNoticeCacheKey('sub-42', 'upcoming', '2026-07-01T01:00:00.000Z');
    const k2 = renewalNoticeCacheKey('sub-42', 'upcoming', '2026-07-01T23:59:59.000Z');
    expect(k1).toBe('renewal-notice:sub-42:upcoming:2026-07-01');
    expect(k1).toBe(k2);
  });

  it('rejects invalid config and invalid record shapes with typed errors', () => {
    expect(() => new RenewalNoticeCache({ config: { maxEntries: 0 } })).toThrow(
      RenewalNoticeCacheError
    );
    expect(() => new RenewalNoticeCache({ config: { ttlMs: -1 } })).toThrow(
      RenewalNoticeCacheError
    );
    expect(() => normalizeRenewalNoticeRecord(makeRecord({ currency: 'INVALID' }))).toThrow(
      RenewalNoticeCacheError
    );
    expect(() => normalizeRenewalNoticeRecord(makeRecord({ amountMinor: -5 }))).toThrow(
      RenewalNoticeCacheError
    );
  });

  it('warms paginated records at boot and serves hits with zero source calls', async () => {
    const r1 = makeRecord({ subscriptionId: 'sub-1' });
    const r2 = makeRecord({ subscriptionId: 'sub-2', kind: 'price_change' });
    const source = makeSource([[r1], [r2]]);
    const cache = new RenewalNoticeCache({ now: () => BASE_NOW });

    const report = await cache.warmAtBoot(source);

    expect(report).toMatchObject({
      ok: true,
      status: 'ok',
      loaded: 2,
      skippedInvalid: 0,
      evicted: 0,
      cacheSize: 2,
      truncated: false,
    });
    expect(source.batchCalls).toBe(2);

    const hit1 = await cache.getOrLoad(source, 'sub-1', 'upcoming', '2026-06-15');
    const hit2 = await cache.getOrLoad(source, 'sub-2', 'price_change', '2026-06-15');
    expect(hit1.cacheHit).toBe(true);
    expect(hit1.record?.currency).toBe('USD');
    expect(hit2.cacheHit).toBe(true);
    expect(source.loadOneCalls).toBe(0);
  });

  it('skips malformed records during boot warm-up without failing the batch', async () => {
    const valid = makeRecord({ subscriptionId: 'sub-ok' });
    const invalid = { ...makeRecord({ subscriptionId: 'sub-bad' }), currency: '12' };
    const source = makeSource([[valid, invalid as RenewalNoticeRecord]]);
    const warnings: string[] = [];
    const cache = new RenewalNoticeCache({
      now: () => BASE_NOW,
      logger: {
        info: () => {},
        warn: (msg) => warnings.push(msg),
        error: () => {},
      },
    });

    const report = await cache.warmAtBoot(source);

    expect(report.ok).toBe(true);
    expect(report.status).toBe('partial');
    expect(report.loaded).toBe(1);
    expect(report.skippedInvalid).toBe(1);
    expect(warnings).toContain('renewal_notice.boot_warmup.invalid_record');
  });

  it('enforces LRU capacity eviction and TTL expiration', () => {
    let clock = BASE_NOW;
    const evicted: { key: string; reason: string }[] = [];
    const cache = new RenewalNoticeCache({
      config: { maxEntries: 2, ttlMs: 1_000 },
      now: () => clock,
      metrics: {
        recordBootWarmup: () => {},
        recordCacheHit: () => {},
        recordCacheMiss: () => {},
        recordCacheEviction: (key, reason) => evicted.push({ key, reason }),
        recordFallbackLoad: () => {},
      },
    });

    cache.set(makeRecord({ subscriptionId: 'sub-a' }));
    cache.set(makeRecord({ subscriptionId: 'sub-b' }));
    // Touch sub-a so sub-b becomes least-recently-used.
    expect(cache.getByTuple('sub-a', 'upcoming', '2026-06-15')).toBeDefined();

    cache.set(makeRecord({ subscriptionId: 'sub-c' }));
    expect(cache.getByTuple('sub-b', 'upcoming', '2026-06-15')).toBeUndefined();
    expect(cache.getByTuple('sub-a', 'upcoming', '2026-06-15')).toBeDefined();
    expect(evicted.some((e) => e.reason === 'capacity')).toBe(true);

    // Advance past TTL.
    clock += 1_500;
    expect(cache.getByTuple('sub-a', 'upcoming', '2026-06-15')).toBeUndefined();
    expect(evicted.some((e) => e.reason === 'expired')).toBe(true);
  });

  it('ignores stale revisions while allowing newer revisions', () => {
    const cache = new RenewalNoticeCache({ now: () => BASE_NOW });
    const first = cache.set(makeRecord({ revision: 5, subject: 'v5' }));
    expect(first.stored).toBe(true);

    const stale = cache.set(makeRecord({ revision: 3, subject: 'v3' }));
    expect(stale.stored).toBe(false);
    expect(stale.reason).toBe('stale_revision');
    expect(cache.getByTuple('sub-1', 'upcoming', '2026-06-15')?.subject).toBe('v5');

    const newer = cache.set(makeRecord({ revision: 6, subject: 'v6' }));
    expect(newer.stored).toBe(true);
    expect(cache.getByTuple('sub-1', 'upcoming', '2026-06-15')?.subject).toBe('v6');
  });

  it('caps boot warm-up at bootMaxRecords', async () => {
    const page1 = [
      makeRecord({ subscriptionId: 'sub-1' }),
      makeRecord({ subscriptionId: 'sub-2' }),
    ];
    const page2 = [makeRecord({ subscriptionId: 'sub-3' })];
    const source = makeSource([page1, page2]);
    const cache = new RenewalNoticeCache({
      config: { bootMaxRecords: 2, bootBatchSize: 2 },
      now: () => BASE_NOW,
    });

    const report = await cache.warmAtBoot(source);
    expect(report.loaded).toBe(2);
    expect(report.truncated).toBe(true);
    expect(report.status).toBe('partial');
    expect(source.batchCalls).toBe(1);
  });

  it('fails open on boot source error by default and fails closed when configured', async () => {
    const failingSource: RenewalNoticeSource = {
      async loadBootBatch() {
        throw new Error('db connection refused');
      },
      async loadOne() {
        return makeRecord({ subscriptionId: 'sub-fallback' });
      },
    };

    const failOpenCache = new RenewalNoticeCache({
      config: { failOpenOnBootError: true },
      now: () => BASE_NOW,
    });
    const openReport = await failOpenCache.warmAtBoot(failingSource);
    expect(openReport.ok).toBe(false);
    expect(openReport.status).toBe('failed');
    expect(openReport.error).toContain('db connection refused');

    const fallback = await failOpenCache.getOrLoad(
      failingSource,
      'sub-fallback',
      'upcoming',
      '2026-06-15'
    );
    expect(fallback.cacheHit).toBe(false);
    expect(fallback.record?.subscriptionId).toBe('sub-fallback');

    const failClosedCache = new RenewalNoticeCache({
      config: { failOpenOnBootError: false },
      now: () => BASE_NOW,
    });
    await expect(failClosedCache.warmAtBoot(failingSource)).rejects.toThrow(
      RenewalNoticeCacheError
    );
  });

  it('deduplicates concurrent fallback loads for the same key (single-flight)', async () => {
    let loadCount = 0;
    const source: RenewalNoticeSource = {
      async loadBootBatch() {
        return { items: [] };
      },
      async loadOne() {
        loadCount += 1;
        await new Promise((r) => setTimeout(r, 15));
        return makeRecord({ subscriptionId: 'sub-flight' });
      },
    };

    const cache = new RenewalNoticeCache({ now: () => BASE_NOW });
    const [a, b, c] = await Promise.all([
      cache.getOrLoad(source, 'sub-flight', 'upcoming', '2026-06-15'),
      cache.getOrLoad(source, 'sub-flight', 'upcoming', '2026-06-15'),
      cache.getOrLoad(source, 'sub-flight', 'upcoming', '2026-06-15'),
    ]);

    expect(loadCount).toBe(1);
    expect(a.record?.subscriptionId).toBe('sub-flight');
    expect(b.record?.subscriptionId).toBe('sub-flight');
    expect(c.record?.subscriptionId).toBe('sub-flight');
  });

  it('invalidates by subscription and exposes default config', () => {
    expect(DEFAULT_RENEWAL_NOTICE_CACHE_CONFIG.maxEntries).toBe(5_000);
    const cache = new RenewalNoticeCache({ now: () => BASE_NOW });
    cache.set(makeRecord({ subscriptionId: 'sub-x', kind: 'upcoming' }));
    cache.set(makeRecord({ subscriptionId: 'sub-x', kind: 'final_reminder' }));
    cache.set(makeRecord({ subscriptionId: 'sub-y', kind: 'upcoming' }));

    const removed = cache.invalidateBySubscription('sub-x');
    expect(removed).toBe(2);
    expect(cache.stats().size).toBe(1);
    expect(cache.stats().invalidations).toBe(2);
  });
});

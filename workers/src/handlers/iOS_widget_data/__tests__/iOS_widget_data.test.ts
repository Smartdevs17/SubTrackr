import {
  createWidgetDataHandler,
  rowContentHash,
  snapshotHash,
  toMonthlyMinor,
  validateSubscriptionInput,
  WidgetDataError,
  WidgetRowCache,
  type WidgetSubscriptionInput,
} from '../index';

const sub = (overrides: Partial<WidgetSubscriptionInput> = {}): WidgetSubscriptionInput => ({
  id: 'sub-1',
  name: 'Netflix',
  amountMinor: 1_499,
  currency: 'USD',
  billingCycle: 'monthly',
  nextBillingDate: '2026-12-20T00:00:00.000Z',
  ...overrides,
});

const NOW = Date.parse('2026-12-01T12:00:00.000Z');

describe('iOS widget data handler', () => {
  describe('validateSubscriptionInput', () => {
    it('accepts valid inputs', () => {
      expect(() => validateSubscriptionInput(sub())).not.toThrow();
      expect(() => validateSubscriptionInput(sub({ status: 'paused', currency: 'eur' }))).not.toThrow();
    });

    it('rejects each invalid field with a typed error', () => {
      const cases: ReadonlyArray<[Partial<WidgetSubscriptionInput>, string]> = [
        [{ id: '<bad>' }, 'INVALID_SUBSCRIPTION'],
        [{ id: '' }, 'INVALID_SUBSCRIPTION'],
        [{ name: '' }, 'INVALID_SUBSCRIPTION'],
        [{ name: 'x'.repeat(129) }, 'INVALID_SUBSCRIPTION'],
        [{ amountMinor: -1 }, 'INVALID_AMOUNT'],
        [{ amountMinor: 1.5 }, 'INVALID_AMOUNT'],
        [{ currency: 'dollar' }, 'INVALID_CURRENCY'],
        [{ billingCycle: 'biweekly' as never }, 'INVALID_BILLING_CYCLE'],
        [{ nextBillingDate: 'soon' }, 'INVALID_DATE'],
        [{ status: 'churned' as never }, 'INVALID_STATUS'],
      ];
      for (const [override, code] of cases) {
        expect(() => validateSubscriptionInput(sub(override))).toThrow(WidgetDataError);
        try {
          validateSubscriptionInput(sub(override));
        } catch (error) {
          expect((error as WidgetDataError).code).toBe(code);
        }
      }
    });
  });

  describe('rowContentHash / snapshotHash', () => {
    it('produces different hashes for different content', () => {
      expect(rowContentHash(sub())).toBe(rowContentHash(sub()));
      expect(rowContentHash(sub({ amountMinor: 2_000 }))).not.toBe(rowContentHash(sub()));
      expect(rowContentHash(sub({ status: 'paused' }))).not.toBe(rowContentHash(sub()));
    });

    it('snapshot hash changes when any row changes', () => {
      const handler = createWidgetDataHandler({}, {}, {});
      const r1 = handler.build([sub()], NOW).snapshot;
      const r2 = handler.build([sub({ amountMinor: 2_000 })], NOW).snapshot;
      expect(r1.snapshotHash).not.toBe(r2.snapshotHash);
    });

    it('snapshot hash is stable for the same input', () => {
      const handler = createWidgetDataHandler();
      const h1 = snapshotHash(handler.build([sub()], NOW).snapshot.subscriptions);
      const h2 = snapshotHash(handler.build([sub()], NOW).snapshot.subscriptions);
      expect(h1).toBe(h2);
    });
  });

  describe('toMonthlyMinor', () => {
    it('converts each billing cycle', () => {
      expect(toMonthlyMinor(1_200, 'monthly')).toBe(1_200);
      expect(toMonthlyMinor(14_400, 'yearly')).toBe(1_200);
      expect(toMonthlyMinor(300, 'weekly')).toBe(1299);
      expect(toMonthlyMinor(3_600, 'quarterly')).toBe(1_200);
    });
  });

  describe('WidgetRowCache', () => {
    it('returns null on a miss and the row on a hit', () => {
      const cache = new WidgetRowCache(10);
      expect(cache.get('sub-1', 'hash1', NOW)).toBeNull();
      const row = { id: 'sub-1', name: 'Netflix', amountMinor: 100, currency: 'USD', billingCycle: 'monthly', nextBillingDate: '2026-12-20', status: 'active' as const, contentHash: 'hash1' };
      cache.set(row, NOW);
      expect(cache.get('sub-1', 'hash1', NOW)).toEqual(row);
      expect(cache.get('sub-1', 'hash2', NOW)).toBeNull();
    });

    it('evicts LRU entries when over capacity', () => {
      const cache = new WidgetRowCache(2);
      const makeRow = (id: string) => ({
        id, name: id, amountMinor: 0, currency: 'USD', billingCycle: 'monthly', nextBillingDate: '2026-12-20', status: 'active' as const, contentHash: id,
      });
      cache.set(makeRow('a'), 1);
      cache.set(makeRow('b'), 2);
      cache.set(makeRow('c'), 3);
      expect(cache.size).toBe(2);
      expect(cache.get('a', 'a', 4)).toBeNull();
    });

    it('prunes stale entries not in the active set', () => {
      const cache = new WidgetRowCache(10);
      const r = (id: string) => ({ id, name: id, amountMinor: 0, currency: 'USD', billingCycle: 'monthly', nextBillingDate: '2026-12-20', status: 'active' as const, contentHash: id });
      cache.set(r('a'), NOW);
      cache.set(r('b'), NOW);
      cache.set(r('c'), NOW);
      const pruned = cache.pruneStale(new Set(['b']));
      expect(pruned).toBe(2);
      expect(cache.size).toBe(1);
    });

    it('rejects invalid capacity', () => {
      expect(() => new WidgetRowCache(0)).toThrow(WidgetDataError);
      expect(() => new WidgetRowCache(-1)).toThrow(WidgetDataError);
    });
  });

  describe('createWidgetDataHandler', () => {
    it('builds a correct snapshot with all summary fields', () => {
      const subs: WidgetSubscriptionInput[] = [
        sub({ id: 'sub-1', amountMinor: 1_499, status: 'active' }),
        sub({ id: 'sub-2', amountMinor: 999, currency: 'EUR', status: 'paused' }),
        sub({ id: 'sub-3', amountMinor: 12_000, billingCycle: 'yearly', nextBillingDate: '2026-12-05T00:00:00.000Z' }),
      ];
      const { snapshot, unchanged } = createWidgetDataHandler().build(subs, NOW);
      expect(unchanged).toBe(false);
      expect(snapshot.subscriptions).toHaveLength(3);
      expect(snapshot.cacheHits).toBe(0);
      expect(snapshot.cacheMisses).toBe(3);
      expect(Object.isFrozen(snapshot)).toBe(true);
      expect(Object.isFrozen(snapshot.subscriptions)).toBe(true);

      const { summary } = snapshot;
      expect(summary.activeCount).toBe(2);
      expect(summary.monthlyTotalsByCurrency['USD']).toBe(1_499 + Math.round(12_000 / 12));
      expect(summary.monthlyTotalsByCurrency['EUR']).toBeUndefined();
      expect(summary.renewingWithin7Days).toBe(1);
      expect(summary.nextRenewalAt).toBe('2026-12-05T00:00:00.000Z');
    });

    it('reports unchanged=true and skips the write on a re-run with the same data', () => {
      const handler = createWidgetDataHandler();
      const first = handler.build([sub()], NOW);
      expect(first.unchanged).toBe(false);
      const second = handler.build([sub()], NOW + 1);
      expect(second.unchanged).toBe(true);
      expect(second.snapshot).toBe(first.snapshot);
    });

    it('reuses cached rows on a partial change', () => {
      const handler = createWidgetDataHandler();
      handler.build([sub({ id: 'sub-1' }), sub({ id: 'sub-2' })], NOW);
      const { snapshot } = handler.build([sub({ id: 'sub-1' }), sub({ id: 'sub-2', amountMinor: 2_000 })], NOW + 1);
      expect(snapshot.cacheHits).toBe(1);
      expect(snapshot.cacheMisses).toBe(1);
    });

    it('records freshness window correctly', () => {
      const handler = createWidgetDataHandler({ snapshotTtlMs: 10_000 });
      handler.build([sub()], NOW);
      expect(handler.isFresh(NOW + 9_999)).toBe(true);
      expect(handler.isFresh(NOW + 10_000)).toBe(false);
      expect(handler.isFresh(NOW + 10_001)).toBe(false);
    });

    it('prunes stale cache entries when subscriptions are removed', () => {
      const handler = createWidgetDataHandler();
      handler.build([sub({ id: 'sub-1' }), sub({ id: 'sub-2' })], NOW);
      expect(handler.cache.size).toBe(2);
      handler.build([sub({ id: 'sub-1' })], NOW + 1);
      expect(handler.cache.size).toBe(1);
    });

    it('records metrics on each build', () => {
      const events: string[] = [];
      const metrics = {
        recordBuild: (hits: number, misses: number) => events.push(`build:${hits}:${misses}`),
        recordCacheEviction: (n: number) => events.push(`evict:${n}`),
      };
      const handler = createWidgetDataHandler({}, metrics);
      handler.build([sub()], NOW);
      handler.build([sub()], NOW + 1);
      expect(events).toEqual(['build:0:1', 'build:1:0']);
    });

    it('rejects an invalid config', () => {
      expect(() => createWidgetDataHandler({ cacheMaxEntries: 0 })).toThrow(WidgetDataError);
      expect(() => createWidgetDataHandler({ cacheMaxEntries: -1 })).toThrow(WidgetDataError);
    });

    it('rejects a non-array input', () => {
      expect(() => createWidgetDataHandler().build(null as never)).toThrow(WidgetDataError);
    });
  });
});

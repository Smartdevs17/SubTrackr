import { createSharedPayerBoundary } from '../index';

describe('shared payer Suspense boundary', () => {
  it('returns fallback inline on miss and hydrates in background', async () => {
    let resolve!: (v: any) => void;
    const resolver = { resolve: jest.fn(() => new Promise((r) => { resolve = r; })) };
    const boundary = createSharedPayerBoundary({ resolver, now: () => new Date('2026-01-01T00:00:00Z') });

    const inline = boundary.readInline('hh-1');
    expect(inline.status).toBe('fallback');
    expect(inline.source).toBe('fallback');
    expect(inline.payer.householdId).toBe('hh-1');

    resolve({ payerId: 'p1', householdId: 'hh-1', displayName: 'Alex', shareRatio: 0.5, currency: 'USD', updatedAt: '2026-01-01T00:00:00Z' });
    const hydrated = await boundary.hydrate('hh-1');
    expect(hydrated.status).toBe('resolved');
    expect(hydrated.payer.payerId).toBe('p1');
    expect(resolver.resolve).toHaveBeenCalledTimes(1);
  });

  it('serves cached value inline after resolve', async () => {
    const resolver = { resolve: jest.fn(async () => ({ payerId: 'p2', householdId: 'hh-2', displayName: 'Sam', shareRatio: 1, currency: 'EUR', updatedAt: '2026-01-01T00:00:00Z' })) };
    const boundary = createSharedPayerBoundary({ resolver, now: () => new Date('2026-01-01T00:00:00Z'), ttlMs: 60000 });
    await boundary.hydrate('hh-2');
    const inline = boundary.readInline('hh-2');
    expect(inline.status).toBe('inline');
    expect(inline.source).toBe('cache');
    expect(boundary.getMetrics().inlineHits).toBeGreaterThanOrEqual(1);
  });

  it('coalesces concurrent resolves', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const resolver = { resolve: jest.fn(async () => { await gate; return { payerId: 'p3', householdId: 'hh-3', displayName: 'Jo', shareRatio: 1, currency: 'USD', updatedAt: '2026-01-01T00:00:00Z' }; }) };
    const boundary = createSharedPayerBoundary({ resolver, now: () => new Date('2026-01-01T00:00:00Z') });

    const p1 = boundary.hydrate('hh-3');
    const p2 = boundary.hydrate('hh-3');
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.payer.payerId).toBe('p3');
    expect(r2.payer.payerId).toBe('p3');
    expect(resolver.resolve).toHaveBeenCalledTimes(1);
    expect(boundary.getMetrics().coalescedResolves).toBe(1);
  });
});

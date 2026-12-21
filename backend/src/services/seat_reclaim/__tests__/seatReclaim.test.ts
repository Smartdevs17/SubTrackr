import {
  createSeatReclaimService,
  decideSeatReclaim,
  InMemorySeatReclaimStore,
  SeatReclaimError,
  DEFAULT_SEAT_RECLAIM_POLICY,
  type SeatReclaimCandidate,
} from '../index';

const NOW = new Date('2026-04-01T00:00:00.000Z');

function candidate(overrides: Partial<SeatReclaimCandidate> = {}): SeatReclaimCandidate {
  return {
    seatId: 'seat-1',
    subscriptionId: 'sub-1',
    userId: 'user-1',
    status: 'active',
    lastActiveAt: new Date('2026-01-01T00:00:00.000Z').getTime(),
    freshUntil: new Date('2026-05-01T00:00:00.000Z').getTime(),
    ...overrides,
  };
}

describe('seat reclaim (typed boundary)', () => {
  it('marks an inactive active seat as reclaimable', () => {
    const decision = decideSeatReclaim(candidate(), NOW, DEFAULT_SEAT_RECLAIM_POLICY);
    expect(decision).toEqual({
      seatId: 'seat-1',
      eligible: true,
      reason: 'inactive',
      evaluatedAt: NOW.toISOString(),
    });
  });

  it('marks an expired seat as reclaimable', () => {
    const decision = decideSeatReclaim(
      candidate({
        status: 'expired',
        lastActiveAt: NOW.getTime(),
        freshUntil: new Date('2026-03-01T00:00:00.000Z').getTime(),
      }),
      NOW,
      DEFAULT_SEAT_RECLAIM_POLICY,
    );
    expect(decision.eligible).toBe(true);
    expect(decision.reason).toBe('expired');
  });

  it('skips active seats that are still within the inactivity window', () => {
    const decision = decideSeatReclaim(
      candidate({ lastActiveAt: new Date('2026-03-20T00:00:00.000Z').getTime() }),
      NOW,
      DEFAULT_SEAT_RECLAIM_POLICY,
    );
    expect(decision).toEqual({
      seatId: 'seat-1',
      eligible: false,
      reason: null,
      evaluatedAt: NOW.toISOString(),
    });
  });

  it('reclaims an eligible seat through the service boundary', () => {
    const store = new InMemorySeatReclaimStore();
    store.seed([candidate()]);
    const logger = { info: jest.fn(), warn: jest.fn() };
    const metrics = { increment: jest.fn() };
    const service = createSeatReclaimService({
      store,
      clock: { now: () => NOW },
      logger,
      metrics,
    });

    const result = service.reclaim('seat-1');

    expect(result.reclaimed).toBe(true);
    expect(result.reason).toBe('inactive');
    expect(store.get('seat-1')?.status).toBe('revoked');
    expect(metrics.increment).toHaveBeenCalledWith(
      'seat_reclaim.reclaimed_total',
      1,
      { reason: 'inactive' },
    );
    expect(logger.info).toHaveBeenCalledWith(
      'seat_reclaim.reclaimed',
      expect.objectContaining({ seatId: 'seat-1', reason: 'inactive' }),
    );
  });

  it('returns a non-reclaimed decision for an ineligible seat', () => {
    const store = new InMemorySeatReclaimStore();
    store.seed([candidate({ lastActiveAt: NOW.getTime() })]);
    const service = createSeatReclaimService({ store, clock: { now: () => NOW } });

    const result = service.reclaim('seat-1');
    expect(result.reclaimed).toBe(false);
    expect(result.reason).toBeNull();
    expect(store.get('seat-1')?.status).toBe('active');
  });

  it('throws a typed NOT_FOUND error for unknown seats', () => {
    const store = new InMemorySeatReclaimStore();
    const service = createSeatReclaimService({ store, clock: { now: () => NOW } });

    expect(() => service.reclaim('missing')).toThrow(SeatReclaimError);
    expect(() => service.reclaim('missing')).toThrow(/seat missing not found/);
  });

  it('reclaims inactive seats in a subscription batch', () => {
    const store = new InMemorySeatReclaimStore();
    store.seed([
      candidate({ seatId: 'seat-1', lastActiveAt: new Date('2026-01-01T00:00:00.000Z').getTime() }),
      candidate({ seatId: 'seat-2', lastActiveAt: new Date('2026-03-25T00:00:00.000Z').getTime() }),
      candidate({ seatId: 'seat-3', status: 'expired', freshUntil: new Date('2026-03-01T00:00:00.000Z').getTime() }),
    ]);
    const service = createSeatReclaimService({ store, clock: { now: () => NOW } });

    const report = service.reclaimInactive('sub-1');

    expect(report.evaluated).toBe(3);
    expect(report.reclaimed).toBe(2);
    expect(report.skipped).toBe(1);
    expect(store.get('seat-1')?.status).toBe('revoked');
    expect(store.get('seat-2')?.status).toBe('active');
    expect(store.get('seat-3')?.status).toBe('revoked');
  });

  it('rejects invalid input at the boundary', () => {
    const store = new InMemorySeatReclaimStore();
    const service = createSeatReclaimService({ store, clock: { now: () => NOW } });
    expect(() => service.reclaim('')).toThrow(/seatId must be a non-empty string/);
    expect(() => service.reclaimInactive('')).toThrow(/subscriptionId must be a non-empty string/);
  });
});

import {
  createSeatReclaimController,
  createSeatReclaimService,
  InMemorySeatReclaimStore,
} from './seat_reclaim';

const NOW = new Date('2026-04-01T00:00:00.000Z');

describe('seat reclaim web controller', () => {
  it('reclaims an eligible seat through the typed boundary', () => {
    const store = new InMemorySeatReclaimStore();
    store.seed([
      {
        seatId: 'seat-1',
        subscriptionId: 'sub-1',
        userId: 'user-1',
        status: 'active',
        lastActiveAt: new Date('2026-01-01T00:00:00.000Z').getTime(),
        freshUntil: new Date('2026-05-01T00:00:00.000Z').getTime(),
      },
    ]);
    const service = createSeatReclaimService({ store, clock: { now: () => NOW } });
    const controller = createSeatReclaimController({ service });

    const result = controller.reclaim('seat-1');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.reclaimed).toBe(true);
    expect(result.data.reason).toBe('inactive');
  });

  it('returns field errors for missing seats', () => {
    const store = new InMemorySeatReclaimStore();
    const service = createSeatReclaimService({ store, clock: { now: () => NOW } });
    const controller = createSeatReclaimController({ service });

    const result = controller.reclaim('missing');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('NOT_FOUND');
    expect(result.fieldErrors.seatId).toMatch(/not found/);
  });

  it('runs a batch reclaim and reports the summary', () => {
    const store = new InMemorySeatReclaimStore();
    store.seed([
      {
        seatId: 'seat-1',
        subscriptionId: 'sub-1',
        userId: 'user-1',
        status: 'active',
        lastActiveAt: new Date('2026-01-01T00:00:00.000Z').getTime(),
        freshUntil: new Date('2026-05-01T00:00:00.000Z').getTime(),
      },
      {
        seatId: 'seat-2',
        subscriptionId: 'sub-1',
        userId: 'user-2',
        status: 'active',
        lastActiveAt: new Date('2026-03-28T00:00:00.000Z').getTime(),
        freshUntil: new Date('2026-05-01T00:00:00.000Z').getTime(),
      },
    ]);
    const service = createSeatReclaimService({ store, clock: { now: () => NOW } });
    const controller = createSeatReclaimController({ service });

    const result = controller.reclaimInactive('sub-1');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.evaluated).toBe(2);
    expect(result.data.reclaimed).toBe(1);
    expect(result.data.skipped).toBe(1);
  });
});

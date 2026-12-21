import {
  createAddOnSeatController,
  AddOnSeatError,
  InMemorySeatStore,
  isSeatFresh,
  DEFAULT_STALENESS_POLICY,
  type SeatEvent,
} from '../index';

const NOW = 1_700_000_000_000;

function makeController(nowFn?: () => number) {
  const store = new InMemorySeatStore();
  const events: SeatEvent[] = [];
  const controller = createAddOnSeatController({
    store,
    now: nowFn ?? (() => NOW),
    onEvent: (e) => events.push(e),
  });
  return { store, events, controller };
}

describe('add-on seat controller', () => {
  it('grants a seat and reads it back while fresh', () => {
    const { controller } = makeController();
    const result = controller.grant({
      id: 'seat-1',
      subscriptionId: 'sub-1',
      userId: 'user-1',
      addOnId: 'addon-extra',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.status).toBe('active');
    expect(result.data.etag).toMatch(/^[a-f0-9]{32}$/);

    const read = controller.get('seat-1');
    expect(read.ok).toBe(true);
  });

  it('rejects a stale seat', () => {
    let tick = NOW;
    const { controller } = makeController(() => tick);

    controller.grant({
      id: 'seat-1',
      subscriptionId: 'sub-1',
      userId: 'user-1',
      addOnId: 'addon-x',
      ttlSeconds: 60,
    });

    tick = NOW + 90_000; // past freshUntil + skew
    const result = controller.get('seat-1');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('STALE_SEAT');
    expect(result.fieldErrors.seat).toContain('stale');
  });

  it('revokes a seat and prevents double-revoke', () => {
    const { controller } = makeController();
    controller.grant({ id: 's2', subscriptionId: 'sub-1', userId: 'u', addOnId: 'a' });
    const revoke1 = controller.revoke({ seatId: 's2', revokedBy: 'admin' });
    expect(revoke1.ok).toBe(true);

    const revoke2 = controller.revoke({ seatId: 's2', revokedBy: 'admin' });
    expect(revoke2.ok).toBe(false);
    if (!revoke2.ok) expect(revoke2.code).toBe('INVALID_STATE');
  });

  it('refreshes a seat extending its freshUntil', () => {
    let tick = NOW;
    const { controller } = makeController(() => tick);

    controller.grant({ id: 's3', subscriptionId: 'sub-1', userId: 'u', addOnId: 'a', ttlSeconds: 60 });
    tick = NOW + 50_000; // still fresh — just barely

    const refreshed = controller.refresh('s3', 300);
    expect(refreshed.ok).toBe(true);
    if (!refreshed.ok) return;
    expect(refreshed.data.freshUntil).toBe(tick + 300_000);
  });

  it('prevents granting duplicate seat ids', () => {
    const { controller } = makeController();
    controller.grant({ id: 'dup', subscriptionId: 'sub-1', userId: 'u', addOnId: 'a' });
    const result = controller.grant({ id: 'dup', subscriptionId: 'sub-1', userId: 'u', addOnId: 'a' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('ALREADY_EXISTS');
  });

  it('validates required fields', () => {
    const { controller } = makeController();
    const r = controller.grant({ id: '', subscriptionId: 'sub-1', userId: 'u', addOnId: 'a' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('INVALID_INPUT');
  });

  it('enforces policy on ttlSeconds', () => {
    const { controller } = makeController();
    const r = controller.grant({
      id: 's4',
      subscriptionId: 'sub-1',
      userId: 'u',
      addOnId: 'a',
      ttlSeconds: 999_999,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('POLICY_VIOLATION');
  });

  it('lists seats by subscription', () => {
    const { controller } = makeController();
    controller.grant({ id: 'a1', subscriptionId: 'sub-x', userId: 'u1', addOnId: 'extra' });
    controller.grant({ id: 'a2', subscriptionId: 'sub-x', userId: 'u2', addOnId: 'extra' });
    controller.grant({ id: 'a3', subscriptionId: 'sub-y', userId: 'u3', addOnId: 'extra' });
    expect(controller.listBySubscription('sub-x').map((s) => s.id)).toEqual(['a1', 'a2']);
  });

  it('tracks metrics and allows reset', () => {
    const { controller } = makeController();
    controller.grant({ id: 'm1', subscriptionId: 'sub-1', userId: 'u', addOnId: 'a' });
    controller.revoke({ seatId: 'm1', revokedBy: 'admin' });
    expect(controller.getMetrics()).toMatchObject({ granted: 1, revoked: 1 });
    controller.resetMetrics();
    expect(controller.getMetrics()).toEqual({ granted: 0, revoked: 0, staleRejected: 0, refreshed: 0 });
  });

  it('isSeatFresh works independently of the service', () => {
    const seat = {
      id: 'x',
      subscriptionId: 's',
      userId: 'u',
      addOnId: 'a',
      grantedAt: NOW,
      freshUntil: NOW + 60_000,
      status: 'active' as const,
      etag: 'abc',
    };
    // 50s after grant — well within freshUntil
    expect(isSeatFresh(seat, NOW + 50_000, DEFAULT_STALENESS_POLICY)).toBe(true);
    // 80s after grant — past freshUntil (60s) + clockSkew (10s) = 70s
    expect(isSeatFresh(seat, NOW + 80_000, DEFAULT_STALENESS_POLICY)).toBe(false);
  });

  it('AddOnSeatError carries the right code', () => {
    const error = new AddOnSeatError('STALE_SEAT', 'stale');
    expect(error.code).toBe('STALE_SEAT');
    expect(error.name).toBe('AddOnSeatError');
    expect(error).toBeInstanceOf(Error);
  });
});

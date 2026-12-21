import {
  AnnualAnchorJobError,
  InMemoryAnnualAnchorStore,
  createAnnualAnchorClock,
  runAnnualAnchorDateJob,
  type AnnualAnchorJobPayload,
} from '../index';

const AT = '2026-12-01T09:00:00.000Z';
const clock = createAnnualAnchorClock(() => new Date(AT));

const basePayload: AnnualAnchorJobPayload = {
  subscriptionId: 'sub-1',
  anchorMonth: 12,
  anchorDay: 20,
  dueWindowDays: 7,
};

describe('runAnnualAnchorDateJob', () => {
  it('resolves and stores the anchor on the happy path', async () => {
    const store = new InMemoryAnnualAnchorStore();
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const metrics = { increment: jest.fn() };

    const result = await runAnnualAnchorDateJob(basePayload, {
      clock,
      store,
      logger,
      metrics,
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe('resolved');
    expect(result.anchor).toBeDefined();
    expect(result.anchor?.anchorDate).toBe('2026-12-20');

    const saved = store.load('sub-1');
    expect(saved).toEqual(result.anchor);

    expect(logger.info).toHaveBeenCalledWith(
      'annual_anchor_date.job_completed',
      expect.objectContaining({ subscriptionId: 'sub-1', due: true }),
    );
    expect(metrics.increment).toHaveBeenCalledWith(
      'annual_anchor_date.job_completed_total',
      1,
      { due: 'true' },
    );
  });

  it('marks the anchor as due when within the dueWindowDays', async () => {
    const store = new InMemoryAnnualAnchorStore();
    // Anchor is 2026-12-20, today is 2026-12-15 — 5 days away, within 7-day window
    const nearClock = createAnnualAnchorClock(() => new Date('2026-12-15T00:00:00.000Z'));
    const result = await runAnnualAnchorDateJob(basePayload, { clock: nearClock, store });
    expect(result.ok).toBe(true);
    expect(result.anchor?.due).toBe(true);
  });

  it('marks the anchor as not due when outside the dueWindowDays', async () => {
    const store = new InMemoryAnnualAnchorStore();
    // Anchor is 2026-12-20, today is 2026-01-01 — far away
    const farClock = createAnnualAnchorClock(() => new Date('2026-01-01T00:00:00.000Z'));
    const result = await runAnnualAnchorDateJob(basePayload, { clock: farClock, store });
    expect(result.ok).toBe(true);
    expect(result.anchor?.due).toBe(false);
  });

  it('returns failed for an invalid subscriptionId', async () => {
    const store = new InMemoryAnnualAnchorStore();
    const result = await runAnnualAnchorDateJob(
      { ...basePayload, subscriptionId: '' },
      { clock, store },
    );
    expect(result.ok).toBe(false);
    expect(result.code).toBe('INVALID_INPUT');
    expect(result.error).toMatch(/subscriptionId/);
  });

  it('returns failed for an out-of-range anchorMonth', async () => {
    const store = new InMemoryAnnualAnchorStore();
    const result = await runAnnualAnchorDateJob(
      { ...basePayload, anchorMonth: 13 },
      { clock, store },
    );
    expect(result.ok).toBe(false);
    expect(result.code).toBe('INVALID_INPUT');
  });

  it('returns failed for an out-of-range anchorDay', async () => {
    const store = new InMemoryAnnualAnchorStore();
    const result = await runAnnualAnchorDateJob(
      { ...basePayload, anchorDay: 0 },
      { clock, store },
    );
    expect(result.ok).toBe(false);
    expect(result.code).toBe('INVALID_INPUT');
  });

  it('isolates store failures with STORE_FAILED code', async () => {
    const failStore: import('../index').AnnualAnchorJobStore = {
      save: async () => { throw new Error('disk full'); },
    };
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const result = await runAnnualAnchorDateJob(basePayload, {
      clock,
      store: failStore,
      logger,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('STORE_FAILED');
    expect(result.error).toMatch(/disk full/);
    expect(logger.error).toHaveBeenCalledWith(
      'annual_anchor_date.job_failed',
      expect.objectContaining({ code: 'STORE_FAILED' }),
    );
  });

  it('emits observability metrics via the deps.metrics callback', async () => {
    const store = new InMemoryAnnualAnchorStore();
    const metrics = { increment: jest.fn() };
    await runAnnualAnchorDateJob(basePayload, { clock, store, metrics });
    const names = metrics.increment.mock.calls.map((c) => c[0] as string);
    expect(names).toContain('annual_anchor.annual_anchor.due');
    expect(names).toContain('annual_anchor_date.job_completed_total');
  });

  it('AnnualAnchorJobError carries the correct code', () => {
    const err = new AnnualAnchorJobError('INVALID_INPUT', 'bad input');
    expect(err.code).toBe('INVALID_INPUT');
    expect(err.name).toBe('AnnualAnchorJobError');
    expect(err instanceof AnnualAnchorJobError).toBe(true);
  });
});

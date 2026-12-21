import {
  createIncludedAllotmentAdapter,
  IncludedAllotmentError,
} from '../index';

describe('included allotment trait adapter', () => {
  it('seeds and reads an allotment', async () => {
    const adapter = createIncludedAllotmentAdapter();
    adapter.seed({
      subscriptionId: 'sub_1',
      meter: 'seats',
      includedUnits: 10,
      consumedUnits: 2,
      periodStart: '2026-04-01T00:00:00.000Z',
      periodEnd: '2026-05-01T00:00:00.000Z',
    });

    const record = await adapter.getAllotment('sub_1', 'seats');
    expect(record).not.toBeNull();
    expect(record?.remainingUnits).toBe(8);
  });

  it('consumes units and reports remaining balance', async () => {
    const logger = { info: jest.fn(), warn: jest.fn() };
    const metrics = { increment: jest.fn() };
    const adapter = createIncludedAllotmentAdapter({
      now: () => new Date('2026-04-15T00:00:00.000Z'),
      logger,
      metrics,
    });
    adapter.seed({
      subscriptionId: 'sub_1',
      meter: 'api_calls',
      includedUnits: 100,
      consumedUnits: 40,
      periodStart: '2026-04-01T00:00:00.000Z',
      periodEnd: '2026-05-01T00:00:00.000Z',
    });

    const next = await adapter.consume({ subscriptionId: 'sub_1', meter: 'api_calls', units: 10 });
    expect(next.consumedUnits).toBe(50);
    expect(next.remainingUnits).toBe(50);
    expect(metrics.increment).toHaveBeenCalledWith('included_allotment.consumed_total', 1, {
      meter: 'api_calls',
    });
    expect(logger.info).toHaveBeenCalledWith(
      'included_allotment.consumed',
      expect.objectContaining({ subscriptionId: 'sub_1', meter: 'api_calls', units: 10 }),
    );
  });

  it('rejects consumption when the allotment is exceeded', async () => {
    const adapter = createIncludedAllotmentAdapter();
    adapter.seed({
      subscriptionId: 'sub_1',
      meter: 'api_calls',
      includedUnits: 5,
      consumedUnits: 5,
      periodStart: '2026-04-01T00:00:00.000Z',
      periodEnd: '2026-05-01T00:00:00.000Z',
    });

    await expect(
      adapter.consume({ subscriptionId: 'sub_1', meter: 'api_calls', units: 1 }),
    ).rejects.toMatchObject({
      name: 'IncludedAllotmentError',
      code: 'ALLOTMENT_EXCEEDED',
    });
  });

  it('validates inputs at the boundary', async () => {
    const adapter = createIncludedAllotmentAdapter();
    await expect(adapter.getAllotment('', 'm')).rejects.toBeInstanceOf(IncludedAllotmentError);
    await expect(
      adapter.consume({ subscriptionId: 'sub_1', meter: 'm', units: 0 }),
    ).rejects.toThrow(/units must be a positive finite number/);
  });
});

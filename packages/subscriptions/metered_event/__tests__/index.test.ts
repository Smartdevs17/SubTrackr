import { createMeteredEventLedger, MeteredEventError } from '../index';

describe('metered event ledger', () => {
  const base = {
    id: 'evt_1',
    subscriptionId: 'sub_1',
    meter: 'api_calls',
    quantity: 3,
    occurredAt: '2026-01-02T00:00:00.000Z',
  };

  it('records a valid event and exposes it via list/get', () => {
    const metrics = { increment: jest.fn() };
    const logger = { info: jest.fn(), warn: jest.fn() };
    const ledger = createMeteredEventLedger({
      now: () => new Date('2026-01-03T00:00:00.000Z'),
      metrics,
      logger,
    });

    const result = ledger.record({ ...base, metadata: { region: 'us' } });

    expect(result.duplicate).toBe(false);
    expect(result.event).toMatchObject({
      ...base,
      source: 'api',
      recordedAt: '2026-01-03T00:00:00.000Z',
      metadata: { region: 'us' },
    });
    expect(ledger.get('evt_1')?.quantity).toBe(3);
    expect(ledger.list({ subscriptionId: 'sub_1' })).toHaveLength(1);
    expect(metrics.increment).toHaveBeenCalledWith('metered_event.recorded_total', 1, {
      meter: 'api_calls',
      source: 'api',
    });
    expect(logger.info).toHaveBeenCalled();
  });

  it('rejects invalid input', () => {
    const ledger = createMeteredEventLedger();
    expect(() => ledger.record({ ...base, quantity: 0 })).toThrow(MeteredEventError);
    expect(() => ledger.record({ ...base, quantity: -1 })).toThrow(
      'quantity must be a positive finite number'
    );
    expect(() => ledger.record({ ...base, occurredAt: 'nope' })).toThrow(
      'occurredAt must be an ISO-8601 date'
    );
    expect(() => ledger.record({ ...base, meter: '' })).toThrow('meter must be a non-empty string');
    expect(() => ledger.record({ ...base, metadata: { bad: { nested: true } } as any })).toThrow(
      'metadata.bad has an unsupported value'
    );
  });

  it('rejects duplicate event ids', () => {
    const metrics = { increment: jest.fn() };
    const ledger = createMeteredEventLedger({
      metrics,
      logger: { info: jest.fn(), warn: jest.fn() },
    });
    ledger.record(base);
    expect(() => ledger.record({ ...base, quantity: 9 })).toThrow(/already recorded/);
    expect(metrics.increment).toHaveBeenCalledWith('metered_event.duplicate_total', 1, {
      meter: 'api_calls',
    });
  });

  it('aggregates by meter and uses the turbo cache for repeated window reads', () => {
    const metrics = { increment: jest.fn() };
    const ledger = createMeteredEventLedger({
      metrics,
      logger: { info: jest.fn(), warn: jest.fn() },
    });
    ledger.record(base);
    ledger.record({ ...base, id: 'evt_2', quantity: 2, occurredAt: '2026-01-05T00:00:00.000Z' });
    ledger.record({ ...base, id: 'evt_3', meter: 'storage_gb', quantity: 10 });

    const window = { subscriptionId: 'sub_1', meter: 'api_calls' as const };
    const first = ledger.aggregate(window);
    const second = ledger.aggregate(window);

    expect(first).toEqual([
      {
        subscriptionId: 'sub_1',
        meter: 'api_calls',
        totalQuantity: 5,
        eventCount: 2,
        from: undefined,
        to: undefined,
      },
    ]);
    expect(second).toEqual(first);
    expect(metrics.increment).toHaveBeenCalledWith('metered_event.cache_miss_total', 1, {
      meter: 'api_calls',
    });
    expect(metrics.increment).toHaveBeenCalledWith('metered_event.cache_hit_total', 1, {
      meter: 'api_calls',
    });

    // write invalidates cache
    ledger.record({ ...base, id: 'evt_4', quantity: 1, occurredAt: '2026-01-06T00:00:00.000Z' });
    const third = ledger.aggregate(window);
    expect(third[0].totalQuantity).toBe(6);
  });

  it('filters by window and returns stable per-meter aggregates', () => {
    const ledger = createMeteredEventLedger({ logger: { info: jest.fn(), warn: jest.fn() } });
    ledger.record(base);
    ledger.record({ ...base, id: 'evt_2', occurredAt: '2026-02-01T00:00:00.000Z', quantity: 1 });
    ledger.record({ ...base, id: 'evt_3', meter: 'storage_gb', quantity: 8 });

    const filtered = ledger.list({
      subscriptionId: 'sub_1',
      from: '2026-01-01T00:00:00.000Z',
      to: '2026-01-31T23:59:59.999Z',
    });
    expect(filtered.map((e) => e.id)).toEqual(['evt_1']);

    const all = ledger.aggregate({ subscriptionId: 'sub_1' });
    expect(all.map((a) => a.meter)).toEqual(['api_calls', 'storage_gb']);
    expect(all.find((a) => a.meter === 'api_calls')?.totalQuantity).toBe(4);
  });
});

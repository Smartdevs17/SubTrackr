import type { NextFunction, Request, Response } from 'express';
import {
  createPriceChangeRoutingMiddleware,
  getPriceChangeRoute,
  type PriceChangeRoutingEvent,
} from '../index';

const BASE_OPTIONS = {
  rolloutId: 'annual-plan-2026',
  defaultPriceId: 'price_default',
  regions: {
    US: { currentPriceId: 'price_us_v1', newPriceId: 'price_us_v2', enabled: true },
    'GB-ENG': { currentPriceId: 'price_gb_v1', newPriceId: 'price_gb_v2', enabled: false },
  },
  resolveRegion: (req: Request) => (req as Request & { trustedRegion?: string }).trustedRegion,
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  now: () => 1_800_000_000_000,
};

function requestWith(region?: string): Request {
  return { trustedRegion: region } as unknown as Request;
}

const response = {} as Response;

describe('price change routing middleware', () => {
  it('routes enabled regions to the new price and disabled regions to the current price', () => {
    const events: PriceChangeRoutingEvent[] = [];
    const metricSnapshots: Array<{ requests: number; newPrice: number }> = [];
    const middleware = createPriceChangeRoutingMiddleware({
      ...BASE_OPTIONS,
      onEvent: (event) => events.push(event),
      onMetrics: (metrics) => metricSnapshots.push(metrics),
    });

    const enabledRequest = requestWith('us');
    const enabledNext = jest.fn() as unknown as NextFunction;
    middleware(enabledRequest, response, enabledNext);
    expect(getPriceChangeRoute(enabledRequest)).toMatchObject({
      region: 'US',
      priceId: 'price_us_v2',
      variant: 'new',
      reason: 'region-enabled',
    });
    expect(enabledNext).toHaveBeenCalledTimes(1);

    const disabledRequest = requestWith('GB-ENG');
    middleware(disabledRequest, response, jest.fn() as unknown as NextFunction);
    expect(getPriceChangeRoute(disabledRequest)).toMatchObject({
      region: 'GB-ENG',
      priceId: 'price_gb_v1',
      variant: 'current',
      reason: 'region-disabled',
    });
    expect(events).toHaveLength(2);
    expect(metricSnapshots).toEqual([
      { requests: 1, newPrice: 1, currentPrice: 0, fallback: 0, errors: 0 },
      { requests: 2, newPrice: 1, currentPrice: 1, fallback: 0, errors: 0 },
    ]);
    expect(middleware.getMetrics()).toEqual({
      requests: 2,
      newPrice: 1,
      currentPrice: 1,
      fallback: 0,
      errors: 0,
    });
  });

  it.each([
    [undefined, 'region-missing'],
    ['not a region', 'region-invalid'],
    ['CA', 'region-unconfigured'],
  ] as const)('uses the baseline price for region %s', (region, reason) => {
    const middleware = createPriceChangeRoutingMiddleware(BASE_OPTIONS);
    const req = requestWith(region);

    middleware(req, response, jest.fn() as unknown as NextFunction);

    expect(getPriceChangeRoute(req)).toMatchObject({
      priceId: 'price_default',
      variant: 'fallback',
      reason,
    });
    expect(middleware.getMetrics().fallback).toBe(1);
  });

  it('forwards resolver errors to Express and records an error event', () => {
    const events: PriceChangeRoutingEvent[] = [];
    const failure = new Error('geo service unavailable');
    const middleware = createPriceChangeRoutingMiddleware({
      ...BASE_OPTIONS,
      resolveRegion: () => {
        throw failure;
      },
      onEvent: (event) => events.push(event),
    });
    const next = jest.fn() as unknown as NextFunction;

    middleware(requestWith(), response, next);

    expect(next).toHaveBeenCalledWith(failure);
    expect(events[0]).toMatchObject({
      type: 'resolution-error',
      reason: 'region-resolution-failed',
      errorCode: 'REGION_RESOLUTION_FAILED',
      rolloutId: 'annual-plan-2026',
    });
    expect(middleware.getMetrics()).toMatchObject({ requests: 0, errors: 1 });
  });

  it('rejects invalid routing configuration and snapshots metrics', () => {
    expect(() =>
      createPriceChangeRoutingMiddleware({
        ...BASE_OPTIONS,
        regions: { US: { currentPriceId: ' ', newPriceId: 'price_new', enabled: true } },
      }),
    ).toThrow('Current and new price IDs are required for US');

    const middleware = createPriceChangeRoutingMiddleware(BASE_OPTIONS);
    middleware(requestWith('US'), response, jest.fn() as unknown as NextFunction);
    const snapshot = middleware.getMetrics();
    snapshot.requests = 99;
    expect(middleware.getMetrics().requests).toBe(1);
    middleware.resetMetrics();
    expect(middleware.getMetrics().requests).toBe(0);
  });
});

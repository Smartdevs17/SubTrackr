import { createIncludedAllotmentAdapter } from '../../../packages/subscriptions/included_allotment';
import {
  createIncludedAllotmentClock,
  registerIncludedAllotmentRoutes,
} from '../included_allotment';

type Handler = (req: any, res: any) => any;

function makeRouter() {
  const routes: Record<string, Handler> = {};
  return {
    routes,
    get(path: string, handler: Handler) {
      routes[`GET ${path}`] = handler;
    },
    post(path: string, handler: Handler) {
      routes[`POST ${path}`] = handler;
    },
  };
}

function makeRes() {
  const res: any = {};
  res.statusCode = 200;
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: unknown) => {
    res.body = body;
    return res;
  };
  return res;
}

describe('included_allotment routes', () => {
  it('reads and consumes an allotment through the trait boundary', async () => {
    const allotment = createIncludedAllotmentAdapter({
      now: () => new Date('2026-04-01T00:00:00.000Z'),
      logger: { info: jest.fn(), warn: jest.fn() },
      metrics: { increment: jest.fn() },
    });
    allotment.seed({
      subscriptionId: 'sub_1',
      meter: 'api_calls',
      includedUnits: 100,
      consumedUnits: 10,
      periodStart: '2026-04-01T00:00:00.000Z',
      periodEnd: '2026-05-01T00:00:00.000Z',
    });

    const router = makeRouter();
    registerIncludedAllotmentRoutes(router, {
      allotment,
      clock: createIncludedAllotmentClock(() => new Date('2026-04-02T00:00:00.000Z')),
    });

    const readRes = makeRes();
    await router.routes['GET /subscriptions/:subscriptionId/allotments/:meter'](
      {
        params: { subscriptionId: 'sub_1', meter: 'api_calls' },
        log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      },
      readRes,
    );
    expect(readRes.statusCode).toBe(200);
    expect(readRes.body.data.remainingUnits).toBe(90);
    expect(readRes.body.meta.at).toBe('2026-04-02T00:00:00.000Z');

    const consumeRes = makeRes();
    await router.routes['POST /subscriptions/:subscriptionId/allotments/:meter/consume'](
      {
        params: { subscriptionId: 'sub_1', meter: 'api_calls' },
        body: { units: 15 },
        log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      },
      consumeRes,
    );
    expect(consumeRes.statusCode).toBe(200);
    expect(consumeRes.body.data.consumedUnits).toBe(25);
    expect(consumeRes.body.data.remainingUnits).toBe(75);
  });

  it('maps not-found and exceeded errors', async () => {
    const allotment = createIncludedAllotmentAdapter();
    allotment.seed({
      subscriptionId: 'sub_1',
      meter: 'api_calls',
      includedUnits: 10,
      consumedUnits: 9,
      periodStart: '2026-04-01T00:00:00.000Z',
      periodEnd: '2026-05-01T00:00:00.000Z',
    });
    const router = makeRouter();
    registerIncludedAllotmentRoutes(router, { allotment });

    const missingRes = makeRes();
    await router.routes['GET /subscriptions/:subscriptionId/allotments/:meter'](
      { params: { subscriptionId: 'sub_1', meter: 'sms' } },
      missingRes,
    );
    expect(missingRes.statusCode).toBe(404);
    expect(missingRes.body.error.code).toBe('NOT_FOUND');

    const exceededRes = makeRes();
    await router.routes['POST /subscriptions/:subscriptionId/allotments/:meter/consume'](
      {
        params: { subscriptionId: 'sub_1', meter: 'api_calls' },
        body: { units: 5 },
        log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      },
      exceededRes,
    );
    expect(exceededRes.statusCode).toBe(409);
    expect(exceededRes.body.error.code).toBe('ALLOTMENT_EXCEEDED');
  });
});

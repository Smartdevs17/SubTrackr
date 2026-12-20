import { createMeteredEventLedger } from '../../../packages/subscriptions/metered_event';
import { registerMeteredEventRoutes } from '../metered_event';

type Handler = (req: any, res: any) => any;

function makeRouter() {
  const routes: Record<string, Handler> = {};
  return {
    routes,
    post(path: string, handler: Handler) {
      routes[`POST ${path}`] = handler;
    },
    get(path: string, handler: Handler) {
      routes[`GET ${path}`] = handler;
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

describe('metered_event routes', () => {
  it('records, lists, and aggregates events', async () => {
    const ledger = createMeteredEventLedger({
      now: () => new Date('2026-01-03T00:00:00.000Z'),
      logger: { info: jest.fn(), warn: jest.fn() },
      metrics: { increment: jest.fn() },
    });
    const router = makeRouter();
    registerMeteredEventRoutes(router, { ledger });

    const recordRes = makeRes();
    await router.routes['POST /metered-events'](
      {
        body: { id: 'evt_1', subscriptionId: 'sub_1', meter: 'api_calls', quantity: 2, occurredAt: '2026-01-01T00:00:00.000Z' },
        log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      },
      recordRes,
    );
    expect(recordRes.statusCode).toBe(201);
    expect(recordRes.body.data.id).toBe('evt_1');

    const listRes = makeRes();
    await router.routes['GET /subscriptions/:subscriptionId/metered-events'](
      { params: { subscriptionId: 'sub_1' }, query: { meter: 'api_calls' } },
      listRes,
    );
    expect(listRes.statusCode).toBe(200);
    expect(listRes.body.meta.count).toBe(1);

    const aggRes = makeRes();
    await router.routes['GET /subscriptions/:subscriptionId/metered-events/aggregate'](
      { params: { subscriptionId: 'sub_1' }, query: { meter: 'api_calls' } },
      aggRes,
    );
    expect(aggRes.statusCode).toBe(200);
    expect(aggRes.body.data[0].totalQuantity).toBe(2);
  });

  it('maps validation and duplicate errors to HTTP statuses', async () => {
    const ledger = createMeteredEventLedger({ logger: { info: jest.fn(), warn: jest.fn() } });
    const router = makeRouter();
    registerMeteredEventRoutes(router, { ledger });

    const badRes = makeRes();
    await router.routes['POST /metered-events'](
      { body: { id: 'evt_1' }, log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } },
      badRes,
    );
    expect(badRes.statusCode).toBe(400);
    expect(badRes.body.error.code).toBe('INVALID_EVENT');

    // seed then duplicate
    await router.routes['POST /metered-events'](
      {
        body: { id: 'evt_1', subscriptionId: 'sub_1', meter: 'm', quantity: 1, occurredAt: '2026-01-01T00:00:00.000Z' },
        log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      },
      makeRes(),
    );
    const dupRes = makeRes();
    await router.routes['POST /metered-events'](
      {
        body: { id: 'evt_1', subscriptionId: 'sub_1', meter: 'm', quantity: 1, occurredAt: '2026-01-01T00:00:00.000Z' },
        log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      },
      dupRes,
    );
    expect(dupRes.statusCode).toBe(409);
    expect(dupRes.body.error.code).toBe('DUPLICATE_EVENT');
  });

  it('rejects missing subscriptionId param', async () => {
    const router = makeRouter();
    registerMeteredEventRoutes(router, {
      ledger: createMeteredEventLedger({ logger: { info: jest.fn(), warn: jest.fn() } }),
    });
    const res = makeRes();
    await router.routes['GET /subscriptions/:subscriptionId/metered-events']({ params: {}, query: {} }, res);
    expect(res.statusCode).toBe(400);
  });
});

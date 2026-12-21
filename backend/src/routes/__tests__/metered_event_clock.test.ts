import { createMeteredEventLedger } from '../../../packages/subscriptions/metered_event';
import {
  createMeteredEventClock,
  createMeteredEventDependencies,
  registerMeteredEventRoutes,
} from '../metered_event';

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
  const res: any = { statusCode: 200 };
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

const NOW = '2026-12-19T12:00:00.000Z';

describe('metered event single clock', () => {
  it('builds one clock for the ledger, metadata and logs', async () => {
    const clock = createMeteredEventClock(() => NOW);
    const logger = { info: jest.fn(), warn: jest.fn() };
    const metrics = { increment: jest.fn() };
    const deps = createMeteredEventDependencies({ now: () => NOW, logger, metrics });
    expect(deps.clock.toISOString()).toBe(NOW);

    const router = makeRouter();
    registerMeteredEventRoutes(router, { ...deps, clock });
    const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const res = makeRes();
    await router.routes['POST /metered-events'](
      {
        body: { id: 'evt_1', subscriptionId: 'sub_1', meter: 'api_calls', quantity: 2, occurredAt: NOW },
        log,
      },
      res,
    );

    expect(res.body.meta.at).toBe(NOW);
    expect(log.info).toHaveBeenCalledWith(
      'metered_event.route.recorded',
      expect.objectContaining({ at: NOW, eventId: 'evt_1' })
    );
    expect(logger.info).toHaveBeenCalledWith('metered_event.recorded', expect.any(Object));
    const recorded = deps.ledger.get('evt_1');
    expect(recorded?.recordedAt).toBe(NOW);
    expect(metrics.increment).toHaveBeenCalledWith('metered_event.recorded_total', 1, expect.any(Object));
  });

  it('keeps the ledger injectable for existing callers', async () => {
    const ledger = createMeteredEventLedger({ now: () => new Date(NOW) });
    const router = makeRouter();
    registerMeteredEventRoutes(router, { ledger, clock: createMeteredEventClock(() => NOW) });
    const res = makeRes();
    await router.routes['GET /subscriptions/:subscriptionId/metered-events'](
      { params: {}, query: {} },
      res,
    );
    expect(res.statusCode).toBe(400);
    expect(res.body.error.code).toBe('INVALID_EVENT');
  });

  it('rejects an invalid clock instead of silently using a wrong time', () => {
    const clock = createMeteredEventClock(() => 'not-a-date');
    expect(() => clock.toISOString()).toThrow('invalid date');
  });
});

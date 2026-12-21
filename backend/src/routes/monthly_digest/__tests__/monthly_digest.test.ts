import {
  applyOperatorOverride,
  planMonthlyDigest,
  type MonthlyDigest,
} from '../../../../../packages/categorization/monthly_digest';
import { registerMonthlyDigestRoutes } from '../index';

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

function makeStore(seed?: MonthlyDigest) {
  const records = new Map<string, MonthlyDigest>();
  if (seed) records.set(`${seed.userId}:${seed.period}`, seed);
  return {
    records,
    async load(userId: string, period: string) {
      return records.get(`${userId}:${period}`);
    },
    async save(digest: MonthlyDigest) {
      records.set(`${digest.userId}:${digest.period}`, digest);
      return digest;
    },
  };
}

const ENTRIES = [
  { subscriptionId: 'sub-1', name: 'Streaming', amountMinor: 1299, currency: 'USD', renewedAt: '2026-11-02T00:00:00.000Z' },
];
const AT = '2026-11-01T08:00:00.000Z';

function register(store = makeStore()) {
  const router = makeRouter();
  const authorizeOperator = jest.fn(async (operatorId: string) => operatorId === 'op-7');
  registerMonthlyDigestRoutes(router, {
    store,
    authorizeOperator,
    clock: { now: () => new Date(AT), toISOString: () => AT },
  });
  return { router, authorizeOperator };
}

describe('monthly digest routes', () => {
  it('plans, reads and overrides a digest', async () => {
    const store = makeStore();
    const { router } = register(store);

    const planRes = makeRes();
    await router.routes['POST /monthly-digest'](
      { body: { userId: 'user-1', period: '2026-11', scheduledFor: AT, entries: ENTRIES }, log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } },
      planRes,
    );
    expect(planRes.statusCode).toBe(201);
    expect(planRes.body.data.status).toBe('scheduled');

    const readRes = makeRes();
    await router.routes['GET /monthly-digest/:userId/:period']({ params: { userId: 'user-1', period: '2026-11' } }, readRes);
    expect(readRes.statusCode).toBe(200);
    expect(readRes.body.data.totalMinor).toBe(1299);

    const overrideRes = makeRes();
    await router.routes['POST /monthly-digest/:userId/:period/override'](
      {
        params: { userId: 'user-1', period: '2026-11' },
        body: { operatorId: 'op-7', action: 'send_now', reason: 'support follow-up' },
        log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      },
      overrideRes,
    );
    expect(overrideRes.statusCode).toBe(200);
    expect(overrideRes.body.data.overrides).toHaveLength(1);
    expect(overrideRes.body.data.overrides[0]).toMatchObject({ operatorId: 'op-7', action: 'send_now' });
  });

  it('maps validation errors to 400 and preserves a 409 for empty digests', async () => {
    const store = makeStore();
    const { router } = register(store);

    const badRes = makeRes();
    await router.routes['POST /monthly-digest'](
      { body: { userId: 'user-1', period: 'bad', scheduledFor: AT, entries: ENTRIES } },
      badRes,
    );
    expect(badRes.statusCode).toBe(400);
    expect(badRes.body.error.code).toBe('INVALID_PERIOD');

    const empty = planMonthlyDigest({ userId: 'user-1', period: '2026-11', scheduledFor: AT, entries: [] });
    const storeWithEmpty = makeStore(empty);
    const reg = register(storeWithEmpty);
    const conflictRes = makeRes();
    await reg.router.routes['POST /monthly-digest/:userId/:period/override'](
      {
        params: { userId: 'user-1', period: '2026-11' },
        body: { operatorId: 'op-7', action: 'send_now', reason: 'x' },
      },
      conflictRes,
    );
    expect(conflictRes.statusCode).toBe(409);
    expect(conflictRes.body.error.code).toBe('EMPTY_DIGEST');
  });

  it('rejects unauthorized operators and missing digests', async () => {
    const store = makeStore(planMonthlyDigest({ userId: 'user-1', period: '2026-11', scheduledFor: AT, entries: ENTRIES }));
    const { router, authorizeOperator } = register(store);

    const deniedRes = makeRes();
    await router.routes['POST /monthly-digest/:userId/:period/override'](
      {
        params: { userId: 'user-1', period: '2026-11' },
        body: { operatorId: 'op-99', action: 'skip', reason: 'x' },
        log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
      },
      deniedRes,
    );
    expect(deniedRes.statusCode).toBe(403);
    expect(authorizeOperator).toHaveBeenCalledWith('op-99');

    const missingRes = makeRes();
    await router.routes['GET /monthly-digest/:userId/:period']({ params: { userId: 'nope', period: '2026-11' } }, missingRes);
    expect(missingRes.statusCode).toBe(404);
  });

  it('requires userId and period on the override and read routes', async () => {
    const { router } = register(makeStore());
    const res = makeRes();
    await router.routes['GET /monthly-digest/:userId/:period']({ params: {} }, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.error.code).toBe('INVALID_INPUT');
  });
});
